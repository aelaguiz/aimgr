import { readFile } from "node:fs/promises";
import { withAgyAccountFacts } from "../../status/agy-pool.js";
import {
  assertAgyRouteMatches,
  prepareAgyKeyHome,
  listAgyConnections,
  validateAgyLabel,
  enrollAgyConnection,
  readAgyConnection,
  withAgyConnection,
} from "../../credentials/agy-local.js";
import { resumeFreshAgy } from "./agy-resume-fresh.js";
import { runWithAgyPodSkills } from "./pod-skills.js";
import { inspectAgyRuntime } from "../../privacy/agy-artifacts.js";
import { runAgyNative } from "../../privacy/agy-native-invocation.js";
import { readAimgrConfig } from "../../config/aimgr-config.js";
import { ensureAgyAccountMetadata, readAgyAccountMetadata, setAgyPlanTiers } from "../../coordination/agy-metadata.js";
import { GEMINI_API_PROVIDER } from "../../core/constants.js";
import { closeRedisStore, connectRedisStore, readApiBudgetMetadata, readApiCredentialRecord } from "../../coordination/redis-store.js";
import { agyProfileRef } from "../../network/agy-native-route.js";
import { readGeminiConsoleBalances } from "../../pool/console-balance.js";
import { checkGeminiCredits } from "../../pool/gemini-credit.js";
import { includeAgyKeys, readLocalAgyStatus } from "../../status/agy-view.js";
import { clearAgyObservation, writeAgyUsageCache } from "../../status/agy-observation.js";
import { collectAgyUsageStatus, refreshAgyUsage } from "../../status/agy-usage.js";
import { renderLocalAgyStatusLines } from "../../status/table.js";

const conversationId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

async function publishEnrollment(redis, label, connectRedisStoreImpl = connectRedisStore) {
  let store;
  try {
    store = await connectRedisStoreImpl(redis);
    await ensureAgyAccountMetadata(store, { label });
    return true;
  } catch {
    return false;
  } finally {
    await closeRedisStore(store).catch(() => {});
  }
}

export async function handleAgy(context) {
  const { argv, opts, positional, env, stdout, stderr, setExitCode, cwd = process.cwd(), homeDir, nowMs = Date.now() } = context;
  const [, operation, label, ...extra] = positional;
  const subscriptionOnly = opts.agySubscriptionOnly;
  if (subscriptionOnly && label === undefined) {
    throw new Error("--subscription-only requires an explicit Antigravity subscription label.");
  }
  const autoSelect = operation === "run" && label === undefined;
  const privacy = operation === "privacy";
  const resume = operation === "resume";
  const logout = operation === "logout";
  const fresh = operation === "resume-fresh";
  if (privacy && label !== "status") throw new Error("Usage: aim agy privacy status [--json]");
  if (!["login", "status", "refresh", "run", "resume", "resume-fresh", "logout", "privacy", "set-plans"].includes(operation)
      || (label === undefined && operation !== "status" && !autoSelect) || extra.length !== Number(resume || fresh)) {
    throw new Error("Use `aim agy login <label>`, `aim agy status [<label>] [--json]`, `aim agy refresh <label>`, `aim agy run [label] [-- --print <prompt>]`, `aim agy resume <label> <conversation-id> [-- --print <prompt>]`, `aim agy resume-fresh <label> <conversation-id> [--to <label>] [-- --model <model> --effort <level>]`, or `aim agy logout <label>`.");
  }
  const [sessionId] = extra;
  if ((resume || fresh) && !conversationId.test(sessionId)) throw new Error("Antigravity resume needs the native conversation UUID.");
  for (let i = 0; i < argv.length && argv[i] !== "--"; i += 1) {
    const argument = argv[i];
    if ((argument === "--home" || (fresh && argument === "--to")) && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      i += 1;
    } else if (argument.startsWith("-")
      && !(argument === "--json" && (operation === "status" || privacy))
      && !(argument === "--model-only" && operation === "run")
      && !(argument === "--subscription-only" && subscriptionOnly)) {
      throw new Error("Use `--json` with Antigravity status, `--model-only` with `run`, and put native launch arguments after `--`.");
    }
  }
  if (operation !== "run" && !resume && !fresh && opts.afterDoubleDash.length) {
    throw new Error("Put native Antigravity arguments after `--` on `aim agy run`, `aim agy resume` or `aim agy resume-fresh`.");
  }
  if (privacy) {
    const report = inspectAgyRuntime();
    if (opts.json) stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else if (report.runtime) stdout.write(`Antigravity ${report.runtime.version} is approved for this release.\n`);
    else stdout.write(`${report.refusal ?? "Antigravity requires Linux x64 or macOS arm64."}\n`);
    return;
  }
  const { config } = readAimgrConfig({ homeDir });
  if (operation === "set-plans") {
    const tiers = JSON.parse(await readFile(label, "utf8"));
    const count = await withStore(store => setAgyPlanTiers(store, tiers));
    stdout.write(`Verified Antigravity tiers for ${count} enrolled subscriptions.\n`);
    return;
  }
  if (label !== undefined) validateAgyLabel(label);
  async function withStore(use) {
    const store = await (context.connectRedisStoreImpl ?? connectRedisStore)(config.redis);
    try { return await use(store); }
    finally { await closeRedisStore(store); }
  }
  const checkCredits = (store, keys, okMs, askedMs = nowMs) =>
    checkGeminiCredits(store, keys, { config, okMs, nowMs: askedMs, fetchImpl: context.fetchImpl });
  let roster = [];
  const geminiKeys = !subscriptionOnly && config.redis.url
    ? await withStore(async store => {
      if (operation === "status") roster = await readAgyAccountMetadata(store).catch(() => []);
      const keys = (await readApiBudgetMetadata(store)).filter(record => record.provider === GEMINI_API_PROVIDER);
      const balances = await readGeminiConsoleBalances(store, keys);
      // Starting work on an account aim chose needs a fresher answer than showing status. A named account needs none.
      const credits = operation === "status" ? await checkCredits(store, keys.filter(key => label === undefined || key.label === label))
        : autoSelect || (fresh && !opts.agyDestination) ? await checkCredits(store, keys, 60_000) : {};
      return keys.map(key => ({ ...key, reading: balances[key.gemini.billingAccount], credit: credits[key.label] }));
    }).catch(() => [])
    : [];
  const keyFor = label => geminiKeys.find(record => record.label === label);
  const keyConnection = label => {
    const record = keyFor(label);
    if (!record) return null;
    const connection = prepareAgyKeyHome(homeDir, label, { profileRef: agyProfileRef(config, label) });
    return { ...connection, gemini: record.gemini };
  };
  const readConnection = label => {
    const key = keyConnection(label);
    if (key) return key;
    const connection = readAgyConnection(homeDir, label);
    if (connection.kind === "api-key") {
      throw new Error(subscriptionOnly
        ? `Antigravity connection ${label} is a Gemini API key. Choose an enrolled subscription.`
        : `Gemini API key ${label} is not available in shared Redis.`);
    }
    return connection;
  };
  const usageOptions = { homeDir, config, env, nowMs, runAgyNativeImpl: context.runAgyNativeImpl,
    readLocalAgyStatusImpl: context.readLocalAgyStatusImpl };
  if (operation === "status") {
    if (subscriptionOnly) readConnection(label);
    const local = await collectAgyUsageStatus({ ...usageOptions, label, roster });
    local.connections = local.connections.map(row => withAgyAccountFacts(row, nowMs));
    const report = subscriptionOnly ? local : includeAgyKeys(local, geminiKeys, homeDir, label);
    stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderLocalAgyStatusLines(report, nowMs).join("\n")}\n`);
    return;
  }

  const launch = context.runAgyNativeImpl ?? runAgyNative;
  const runNative = async (request) => {
    const result = await launchNative(request);
    // Google may have refused the key. Ask, so every machine skips it from now on.
    const key = result?.exitCode !== 0 && keyFor(request.label);
    if (key) await withStore(store => checkCredits(store, [key], 0, Date.now())).catch(() => {});
    return result;
  };
  const launchNative = async (request) => {
    if (keyFor(request.label)) {
      const record = await withStore(store => readApiCredentialRecord(store, { provider: GEMINI_API_PROVIDER, label: request.label }));
      if (!record?.credential?.apiKey) throw new Error("Gemini API key is no longer enrolled.");
      request = { ...request, geminiApiKey: record.credential.apiKey };
    }
    if (!request.modelOnly && ["run", "resume"].includes(request.operation)) {
      return runWithAgyPodSkills(request, launch);
    }
    return launch(request);
  };
  const invocation = { operation, cwd, homeDir, config, env, stdout, stderr };
  if (fresh) {
    const result = await resumeFreshAgy({ label, sessionId, destination: opts.agyDestination, args: opts.afterDoubleDash, runNative, invocation,
      readConnection, listConnections: () => [
        ...listAgyConnections(homeDir).filter(connection => connection.kind !== "api-key"),
        ...includeAgyKeys({ connections: [] }, geminiKeys, homeDir).connections.filter(key => key.availability === "ready"),
      ].sort((a, b) => a.label.localeCompare(b.label)),
      isInteractive: context.isInteractive ?? (process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY) });
    if (result.exitCode !== 0) setExitCode(result.exitCode ?? 1);
    return;
  }
  if (keyFor(label) && ["login", "logout", "refresh"].includes(operation)) {
    if (operation === "refresh") throw new Error("Read Gemini API key spend with `aim keys balance gemini`.");
    throw new Error("Gemini API keys do not use Antigravity sign-in or sign-out.");
  }
  if (operation === "login") {
    const { redis } = config;
    const { alreadyEnrolled, archiveName } = await enrollAgyConnection(homeDir, label, async (accountHome, profileRef) => {
      const result = await runNative({ ...invocation, label, profileRef, accountHome, args: [] });
      if (result?.exitCode !== 0 || typeof result.account !== "string" || !result.account.trim()) {
        throw new Error(`Antigravity sign-in did not verify a Google account. Run \`aim agy login ${label}\` to try again.`);
      }
    }, { profileRef: agyProfileRef(config, label) });
    let local = `Enrolled Antigravity connection ${label} locally.`;
    if (alreadyEnrolled) local = `Antigravity connection ${label} is already enrolled locally.`;
    else if (archiveName) local = `Signed in to Antigravity connection ${label} with a fresh local home.`;
    if (archiveName) local += ` Previous local history was kept at \`.aimgr/agy/${archiveName}\` under the selected home.`;
    if (!redis.url) {
      stdout.write(`${local} The shared roster is unavailable because Redis is unconfigured.\n`);
    } else if (await publishEnrollment(redis, label, context.connectRedisStoreImpl)) {
      stdout.write(`${local} The label is in the shared roster.\n`);
    } else {
      stdout.write(`${local} The shared roster is unavailable. Run \`aim agy login ${label}\` to retry roster publication.\n`);
    }
    return;
  }

  async function useConnection(connection) {
    const { label } = connection;
    if (connection.kind === "api-key" && (logout || operation === "refresh")) throw new Error("Gemini API keys do not use Antigravity sign-out or quota checks.");
    if (autoSelect && connection.status !== "ready") return;
    if (connection.status === "not-enrolled") throw new Error(`Run \`aim agy login ${label}\` to enroll this connection.`);
    if (connection.status === "needs-sign-in") {
      if (logout) {
        stdout.write(`Antigravity connection ${label} is signed out locally.\n`);
        return;
      }
      throw new Error(`Antigravity connection ${label} is signed out. Run \`aim agy login ${label}\` to sign in.`);
    }
    if (connection.status !== "ready") throw new Error(`Antigravity connection ${label} has invalid local state.`);
    const { accountHome, profileRef } = connection;
    assertAgyRouteMatches(label, agyProfileRef(config, label), profileRef);
    if (operation === "refresh") {
      writeAgyUsageCache(accountHome, await refreshAgyUsage(connection, usageOptions));
      return;
    }
    if (autoSelect) stderr.write(`Using Antigravity account ${label}.\n`);
    const result = await runNative({ ...invocation, label, profileRef, accountHome, sessionId,
      args: opts.afterDoubleDash, modelOnly: Boolean(opts.modelOnly) });
    if (result?.exitCode !== 0) {
      setExitCode(Number.isInteger(result?.exitCode) ? result.exitCode : 1);
    } else if (logout) {
      if (readAgyConnection(homeDir, label).status !== "needs-sign-in") {
        throw new Error(`Antigravity did not clear the local grant for ${label}.`);
      }
      clearAgyObservation(accountHome);
      stdout.write(`Antigravity connection ${label} signed out.\n`);
    }
    return true;
  }
  if (autoSelect) {
    const readStatus = context.readLocalAgyStatusImpl ?? readLocalAgyStatus;
    const { connections } = includeAgyKeys(readStatus(homeDir, { config }), geminiKeys, homeDir);
    const ready = connections.filter(row => row.availability === "ready");
    // Vary the starting account so equally available accounts share fresh sessions.
    const start = Math.floor(Math.random() * ready.length);
    for (let offset = 0; offset < ready.length; offset += 1) {
      const candidate = ready[(start + offset) % ready.length];
      if (await useConnection(readConnection(candidate.label))) return;
    }
    throw new Error("No Antigravity account is available on this machine. Run `aim agy status` to see why, or `aim agy login <label>` to add an account.");
  }
  // Any number of sessions can run on one account at once.
  if (operation === "run" || resume) await useConnection(readConnection(label));
  else await withAgyConnection(homeDir, label, useConnection);
  if (operation === "refresh") {
    const report = readLocalAgyStatus(homeDir, { config, label });
    stdout.write(`${renderLocalAgyStatusLines(report, nowMs).join("\n")}\n`);
  }
}
