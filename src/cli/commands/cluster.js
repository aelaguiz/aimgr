import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { readAimgrConfig } from "../../config/aimgr-config.js";
import { closeRedisStore, connectRedisStore, REDIS_CONNECTION_POLICY_OBSERVE } from "../../coordination/redis-store.js";
import { sanitizeForStatus } from "../../core/sanitize.js";
import { buildClusterPools, renderClusterStatusText } from "../../status/cluster-view.js";
import { retainClusterReadings } from "../../status/cluster-cache.js";
import { readStatusPoolPace } from "../../status/pool-pace.js";
import { buildRedisStatusView } from "../../status/redis-view.js";

// Match the AIM machines in docs/FLEET.md and the addresses in devcluster's
// fixer.toml. The Air is personal and not an AIM target.
export const AIM_FLEET = Object.freeze([
  { name: "m5", target: "aelaguiz@amir-m5.fairy-salmon.ts.net" },
  { name: "home", target: "aelaguiz@home.fairy-salmon.ts.net" },
  { name: "m3-max", target: "aelaguiz@amirs-m3-max-new.fairy-salmon.ts.net" },
  { name: "m3-36gb", target: "aelaguiz@amir-m3-36gb.fairy-salmon.ts.net" },
  { name: "mini-1", target: "aelaguiz@amir-mini-1.fairy-salmon.ts.net" },
  { name: "mini-2", target: "aelaguiz@amir-mini-2.fairy-salmon.ts.net" },
  { name: "mini-3", target: "aelaguiz@amir-mini-3.fairy-salmon.ts.net" },
  { name: "mini-4", target: "aelaguiz@amir-mini-4.fairy-salmon.ts.net" },
  { name: "mini-5", target: "aelaguiz@amir-mini-5.fairy-salmon.ts.net" },
  { name: "studio", target: "agents@amirs-mac-studio.fairy-salmon.ts.net" },
  { name: "old-m1", target: "aelaguiz@amir-old-m1.fairy-salmon.ts.net" },
]);

// An upgraded Mac returns both reports in a single status process. Only a
// legacy host can ignore the hint and return an unwrapped general report.
export const CLAUDE_STATUS_SEPARATOR = "--- aim cluster: claude status ---";
const execFileAsync = promisify(execFile);

async function remoteStatus(target, refreshCodexLabel, recordPace) {
  const refreshArg = refreshCodexLabel ? ` --refresh-codex ${refreshCodexLabel}` : "";
  // Leave time for the cluster history lookup within the 45s capture.
  const deadline = Date.now() + 37_000;
  const run = async command => (await execFileAsync("ssh", [
    "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=10",
    "-o", "ServerAliveCountMax=2", target, command,
  ], { timeout: Math.max(1, deadline - Date.now()), maxBuffer: 16 * 1024 * 1024 })).stdout;
  const report = await run(`AIM_CLUSTER_STATUS=${recordPace ? "record" : "read"} "$HOME/.local/bin/aim" status --json --all-accounts${refreshArg}`);
  if (Object.hasOwn(JSON.parse(report), "view")) return report;
  const claude = await run('"$HOME/.local/bin/aim" claude status --json; exit 0').catch(() => "");
  return `${report.trim()}\n${CLAUDE_STATUS_SEPARATOR}\n${claude}`;
}

export function parseRemoteStatus(output) {
  const [viewText, claudeText] = String(output ?? "").split(`\n${CLAUDE_STATUS_SEPARATOR}\n`);
  const view = JSON.parse(viewText);
  if (claudeText === undefined) {
    if (!view?.view || !Object.hasOwn(view, "claude")) throw new Error("Incomplete status response.");
    return view;
  }
  let claude = null;
  try { claude = JSON.parse(claudeText); } catch { /* The general report remains usable. */ }
  return { view, claude };
}

// Pace comes from the shared reading history, as it does for `aim status`.
// Without the store the pools still go out, with no pace.
async function clusterPoolPace(context, pools, nowMs) {
  let store = null;
  try {
    const redis = readAimgrConfig({ homeDir: context.homeDir }).config.redis;
    if (redis.url) store = await (context.connectRedisStoreImpl ?? connectRedisStore)({
      url: redis.url,
      keyPrefix: redis.keyPrefix,
      connectionPolicy: REDIS_CONNECTION_POLICY_OBSERVE,
    });
  } catch { /* The current readings do not depend on the history. */ }
  try {
    await readStatusPoolPace(store, pools, nowMs, { recordPace: context.opts.recordPace === true });
  } finally {
    try { await closeRedisStore(store); } catch { /* nothing to report */ }
  }
}

export async function handleCluster(context) {
  const { positional, opts, homeDir, stdout, setExitCode } = context;
  if (positional[1] === "record-opening") {
    if (positional.length !== 3 || opts.json || opts.compact || opts.accounts || opts.allAccounts
        || opts.assignments || opts.afterDoubleDash.length) throw new Error("Usage: aim cluster record-opening FILE");
    const { recordOpening } = await import("../../status/pool-opening.js");
    await recordOpening(context, JSON.parse(await readFile(positional[2], "utf8")));
    stdout.write("Verified subscription opening recorded in the existing weekly history.\n");
    return;
  }
  if (positional.length !== 2 || positional[1] !== "status" || opts.compact
      || opts.accounts || opts.allAccounts || opts.assignments || opts.afterDoubleDash.length) {
    throw new Error("Usage: aim cluster status [--json]");
  }
  if (opts.recordPace && !opts.json) throw new Error("Usage: aim cluster status --json --record-pace");
  const [refreshHost, refreshLabel] = (opts.refreshCodex ?? "").split("/");
  if (opts.refreshCodex && (!opts.json || !refreshLabel || !AIM_FLEET.some(({ name }) => name === refreshHost))) {
    throw new Error("Usage: aim cluster status --json --refresh-codex HOST/ACCOUNT");
  }
  let localMachine;
  try {
    localMachine = (await readFile(path.join(homeDir, ".devcluster", "machine"), "utf8")).trim();
  } catch {
    throw new Error("Cannot identify this machine: ~/.devcluster/machine is unavailable.");
  }
  if (!AIM_FLEET.some((machine) => machine.name === localMachine)) {
    throw new Error(`Machine ${localMachine || "(empty)"} is not in the AIM fleet.`);
  }
  const startedAtMs = Number.isFinite(context.nowMs) ? context.nowMs : Date.now();
  const runRemote = context.clusterRemoteStatusImpl ?? remoteStatus;
  const runLocal = context.clusterLocalStatusImpl ?? (async (refreshCodexLabel) => {
    const { view, claudeUsageStatus } = await buildRedisStatusView({
      homeDir: context.homeDir,
      env: context.env,
      probeUsageSnapshotsByProviderImpl: context.probeUsageSnapshotsByProviderImpl,
      fetchJsonWithTimeoutImpl: context.fetchJsonWithTimeoutImpl,
      fetchImpl: context.fetchImpl,
      connectRedisStoreImpl: context.connectRedisStoreImpl,
      readCodexEnvironmentImpl: context.readCodexEnvironmentImpl,
      readClaudeEnvironmentImpl: context.readClaudeEnvironmentImpl,
      runAgyNativeImpl: context.runAgyNativeImpl,
      readLocalAgyStatusImpl: context.readLocalAgyStatusImpl,
      nowMs: startedAtMs,
      includeBlocked: true, forCluster: true, recordPace: opts.recordPace === true,
      refreshCodexLabel,
    });
    return { view: sanitizeForStatus(view), claude: claudeUsageStatus?.source === "unavailable" ? null : claudeUsageStatus };
  });
  const results = await Promise.all(AIM_FLEET.map(async (machine) => {
    try {
      const refresh = machine.name === refreshHost ? refreshLabel : undefined;
      const status = machine.name === localMachine
        ? await runLocal(refresh) : parseRemoteStatus(await runRemote(machine.target, refresh, opts.recordPace === true));
      if (!Array.isArray(status?.view?.accounts)) {
        throw new Error("incomplete status response");
      }
      const claude = Array.isArray(status.claude?.accounts) ? status.claude : null;
      return { ...machine, view: status.view, claude };
    } catch (error) {
      // SSH stderr can contain paths or arbitrary remote output; report a bounded reason.
      const reason = error?.killed || error?.code === "ETIMEDOUT" ? "timed out"
        : error?.code === 255 ? "SSH connection failed" : "status unavailable";
      return { ...machine, error: reason };
    }
  }));
  // Anchor the snapshot after collecting the machines. A cutoff before SSH
  // would drop exactly the fresh provider observations this command requests.
  const nowMs = context.nowImpl?.() ?? Date.now();
  const pools = buildClusterPools(results, { nowMs });
  const { claude, codex } = pools;
  await clusterPoolPace(context, { claude, codex }, nowMs);
  const cacheError = retainClusterReadings({ homeDir, pools, machines: results, nowMs, recordPace: opts.recordPace });
  if (opts.json) {
    stdout.write(`${JSON.stringify({
      checkedAtMs: nowMs,
      ...(cacheError ? { clusterCacheError: cacheError } : {}),
      machines: results.map(({ name, error, claude }) => ({
        name,
        ...(error ? { error } : !claude ? { claudeError: "status unavailable" } : {}),
      })),
      pools,
    })}\n`);
  } else {
    stdout.write(renderClusterStatusText(results, { nowMs, pools }));
  }
  if (results.some((result) => result.error || !result.claude)) setExitCode(1);
}
