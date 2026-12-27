import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import lockfile from "proper-lockfile";
import { resolveCodexWatchThresholdPct } from "../../core/watch-options.js";
import { resolveCodexWatchIntervalSeconds } from "../../core/watch-options.js";
import { getRedisConfig } from "../../config/aimgr-config.js";
import { closeRedisStore, connectRedisStore, readApiCredentialRecord, REDIS_CONNECTION_POLICY_ONE_SHOT } from "../../coordination/redis-store.js";
import { closeRedisRuntime, writeRedisLocalStateFromView } from "../../coordination/runtime.js";
import { readOpenAiBudgetSpend } from "../../pool/budget-spend.js";
import { watchCodexPoolSelectionOnce } from "../../pool/watch.js";
import { sanitizeForStatus } from "../../core/sanitize.js";
import { normalizeLabel } from "../../core/normalize.js";
import { resolveAimgrStateDir } from "../../io/paths.js";
import { activateCodexLabelSelection } from "../../targets/codex-cli.js";
import { keepHerdrPaneName } from "../../targets/herdr-pane-name.js";
import { accountNoteFor, formatAccountNote } from "../../status/account-notes.js";
import { resolveBlobPolicy } from "../../targets/codex-thread-copy.js";
import { loadCodexRuntime } from "../../coordination/codex-runtime.js";
import { ensureCodexAccountMetadata } from "../../coordination/codex-metadata.js";
import { codexMemberBinding, codexMemberDigest, decodeJwtPayload } from "../../credentials/jwt.js";
import { loginCodexManually } from "../../credentials/codex-manual-login.js";
import { maintainLocalCodexCredential, saveLocalCodexLogin, logoutLocalCodexCredential } from "../../credentials/codex-local.js";
import { createManualCallbackStdioProtocol, readNonEmptyLineFromStdin, parseManualCallbackStdioInput, writeJsonLine } from "../manual-callback-stdio.js";
import { OPENAI_API_PROVIDER, OPENAI_CODEX_PROVIDER } from "../../core/constants.js";
import { readCodexEnvironment } from "../../privacy/codex-environment.js";
import { codexArguments } from "../../privacy/codex-arguments.js";
import { parseCodexSettings } from "../../io/codex-settings-toml.js";
import { resolveCodexModelArgs } from "../../core/codex-models.js";
import { CODEX_BUDGET_THREAD_BOUNDARY, codexBudgetAccountPaths, codexBudgetHomeLabel, codexBudgetHomesDir,
  codexSharedHome, prepareCodexAccountState } from "../../privacy/codex-account-state.js";
import { assertCodexMaintenanceClear } from "../../privacy/codex-maintenance.js";
import { inspectCodexPrivacyStatus, formatCodexPrivacyStatus } from "../../privacy/codex-status.js";
import { resolveParentSessionEnvironment } from "../../session-owner.js";
import {
  MAX_COPY_MB_DEFAULT,
  CodexThreadCopyError,
  buildRewriteMap,
  carryThreadGoal,
  planThreadCopy,
  publishCodexThreadCopy,
  scanThreadRollout,
} from "../../targets/codex-thread-copy.js";
import { findRolloutPathById, isCodexSessionId, listSpawnedSubagentIds, readMostRecentThreadIdForCwd } from "../../targets/codex-rollout.js";
import { admitBudgetLaunch } from "../budget-admission.js";
import { runPodSkillsRenderer } from "./pod-skills.js";
import { runCodexWork } from "./codex-work.js";

function explicitCodexLabel(positional) {
  const subcmd = String(positional[1] ?? "").trim().toLowerCase();
  const requested = String(positional[2] ?? "").trim();
  return requested && (subcmd === "use" || (subcmd === "run" && requested.toLowerCase() !== "resume"))
    ? normalizeLabel(requested) : null;
}

async function activateCodexForContext(context, { reuseCurrentLabel = false } = {}) {
  const { positional, homeDir, env, probeUsageSnapshotsByProviderImpl, activateCodexPoolSelectionImpl, connectRedisStoreImpl } = context;
  const lockPath = path.join(resolveAimgrStateDir({ homeDir }), "codex-selection.lock");
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(lockPath)) fs.writeFileSync(lockPath, "\n", { mode: 0o600 });
  const release = await lockfile.lock(lockPath, {
    retries: { retries: 20, factor: 1.5, minTimeout: 100, maxTimeout: 2_000, randomize: true },
    stale: 30_000,
  });
  try {
    const runtime = await loadCodexRuntime({ ...context, maintain: true });
    try {
      const subcmd = String(positional[1] ?? "").trim().toLowerCase();
      const explicitLabel = explicitCodexLabel(positional);
      const activated = explicitLabel
        ? activateCodexLabelSelection({ state: runtime.state, homeDir, env, label: explicitLabel })
        : await activateCodexPoolSelectionImpl({
            state: runtime.state,
            homeDir,
            env,
            probeUsageSnapshotsByProviderImpl,
            // A routine may keep its current account. A new run prefers an
            // alternate in the selected tier but can use the lone current one.
            avoidCurrentLabel: subcmd !== "__routine-use",
            reuseCurrentLabel,
            selectLeastUsed: true,
          });
      writeRedisLocalStateFromView({ homeDir, state: runtime.state, localState: runtime.localState });
      const label = activated.receipt?.label;
      const accountNote = label ? accountNoteFor(runtime.accountNotes, OPENAI_CODEX_PROVIDER, label) : null;
      return { activated, accountNote, accountNotesAvailable: runtime.accountNotes !== null };
    } finally {
      await closeRedisRuntime(runtime);
    }
  } finally {
    await release();
  }
}

async function handleRedisCodexUse(context) {
  const { stdout, setExitCode } = context;
  const result = await activateCodexForContext(context);
  stdout.write(`${JSON.stringify(sanitizeForStatus({ ok: result.activated.status !== "blocked", ...result }), null, 2)}\n`);
  if (result.activated.status === "blocked") setExitCode(1);
}

// Sessions run at Codex's standard tier unless the launch asks for another (Amir, 2026-11-27: pods "should not be
// spending my Codex fast mode tokens"; his own c/cr shortcuts pass service_tier="fast"). Passed per launch, so a
// tier written into a config or profile file, by a session that toggled Fast, reaches no session AI Manager starts.
const STANDARD_TIER = ["-c", 'service_tier="default"'];

export function withCodexServiceTier(args) {
  const setsTier = args.some((arg, i) => /^service_tier\s*=/.test(String(arg))
    && ["-c", "--config"].includes(String(args[i - 1]))
    || /^--config=service_tier\s*=/.test(String(arg)));
  return setsTier ? args : [...STANDARD_TIER, ...args];
}

// Direct launches can bypass the Pod Base command that supplies a seat's
// skill flags. Use the installed Pod Base renderer because Codex ignores
// project-level skill selectors.
function podSessionArgs(args, homeDir, { modelOnly = false } = {}) {
  const parsed = codexArguments(args);
  const action = parsed.execSubcommand ?? parsed.command;
  const continuing = ["resume", "fork"].includes(action);
  const starting = !modelOnly && [null, "exec", "e", "review"].includes(action);
  if (parsed.inspection || !(continuing || starting)) return args;
  const fresh = runPodSkillsRenderer({ homeDir, cwd: parsed.cwd, runtime: "codex" });
  if (!fresh) return args;
  // Replace the old skill flags before adding the settings Pod Base rendered.
  const keys = new Set(fresh.filter((_, i) => i % 2).map(value => value.split("=", 1)[0]));
  const kept = [...args];
  const options = parsed.optionSpans.filter(option => option.kind === "config");
  for (let i = options.length - 1; i >= 0; i--) {
    const { start, end } = options[i];
    if (keys.has(parsed.config[i].split("=", 1)[0].trim())) kept.splice(start, end - start);
  }
  return [...fresh, ...kept];
}

// Codex merges an empty mcp_servers with its config file, so each server there is switched off by name.
function noMcpArgs(homeDir) {
  let text;
  try { text = fs.readFileSync(path.join(homeDir, ".codex", "config.toml"), "utf8"); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  return Object.keys(parseCodexSettings(text).value.mcp_servers ?? {})
    .flatMap(name => ["-c", `mcp_servers.${/^[\w-]+$/.test(name) ? name : JSON.stringify(name)}.enabled=false`]);
}

function codexRunArgs({ positional, afterDoubleDash, homeDir, budget = false, modelOnly = false, noMcp = false }) {
  const passthrough = resolveCodexModelArgs(Array.isArray(afterDoubleDash) ? afterDoubleDash : [], { homeDir });
  const subcmd = String(positional[1] ?? "").trim().toLowerCase();
  const requestedResume = subcmd === "resume" || String(positional[2] ?? "").trim().toLowerCase() === "resume";
  if (subcmd === "run" && positional.length > 3 && !requestedResume) {
    throw new Error("`aim codex run` accepts one account label or `resume <id>`. Pass Codex arguments after `--`.");
  }
  const defaults = budget ? ["--yolo"] : ["-p", "yolo"];
  const off = noMcp && !modelOnly ? noMcpArgs(homeDir) : [];
  if (requestedResume) {
    const sessionId = subcmd === "resume" ? positional[2] : positional[3];
    return [...off, ...withCodexServiceTier(podSessionArgs([...defaults, "resume", ...(sessionId ? [String(sessionId)] : []), ...passthrough], homeDir))];
  }
  return [...off, ...withCodexServiceTier(podSessionArgs(passthrough.length > 0 ? passthrough : defaults, homeDir, { modelOnly }))];
}

// Keep the selected account's prepared home through launch and handoff.
function codexLaunchEnv(context, prepared) {
  if (!prepared?.codexHome) throw new Error("Codex launch has no prepared account home.");
  const baseEnv = { ...context.env };
  const parent = resolveParentSessionEnvironment(baseEnv);
  delete baseEnv.PD_PARENT_RUNTIME;
  return {
    ...baseEnv,
    ...parent,
    CODEX_HOME: prepared.codexHome,
  };
}

function findBudgetThreadLabel(homeDir, threadId, fsImpl = fs) {
  if (!isCodexSessionId(threadId)) return null;
  const root = codexBudgetHomesDir(homeDir);
  let homes;
  try { homes = fsImpl.readdirSync(root, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  return homes.find(home => home.isDirectory()
    && findRolloutPathById({ codexHome: path.join(root, home.name), threadId, fsImpl }))?.name ?? null;
}

async function prepareBudgetCodexLaunch(context, { label, continuing, selector, sourceBudget }) {
  const { homeDir, opts, fetchImpl, nowMs, connectRedisStoreImpl = connectRedisStore } = context;
  const { redis } = getRedisConfig({ homeDir });
  const store = await connectRedisStoreImpl({ ...redis, connectionPolicy: REDIS_CONNECTION_POLICY_ONE_SHOT });
  try {
    const record = await readApiCredentialRecord(store, { provider: OPENAI_API_PROVIDER, label });
    if (!record) {
      if (sourceBudget) throw new Error(CODEX_BUDGET_THREAD_BOUNDARY);
      return null;
    }
    if (opts.codexMember && continuing && selector && sourceBudget !== label) {
      throw new Error(CODEX_BUDGET_THREAD_BOUNDARY);
    }
    const apiKey = await admitBudgetLaunch({ homeDir, store, record, member: opts.codexMember,
      readSpend: readOpenAiBudgetSpend, fetchImpl, nowMs });
    const environment = (context.readCodexEnvironmentImpl ?? readCodexEnvironment)();
    const prepared = codexBudgetAccountPaths({ homeDir, label, createdAt: record.createdAt, environment });
    const launchEnv = {
      ...codexLaunchEnv(context, prepared),
      CODEX_SQLITE_HOME: prepared.codexHome,
      OPENAI_API_KEY: apiKey,
    };
    for (const name of ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "CODEX_THREAD_ID", "OPENAI_BASE_URL"]) delete launchEnv[name];
    return { prepared, env: launchEnv,
      args: codexRunArgs({ positional: context.positional, afterDoubleDash: opts.afterDoubleDash, homeDir,
        budget: true, modelOnly: opts.modelOnly, noMcp: opts.noMcp }) };
  } finally {
    await closeRedisStore(store);
  }
}

async function handleRedisCodexRun(context) {
  const { homeDir, env, opts, stdout, setExitCode, runCodexInteractiveImpl } = context;
  const args = codexRunArgs({
    positional: context.positional,
    afterDoubleDash: opts.afterDoubleDash,
    homeDir,
    modelOnly: opts.modelOnly,
    noMcp: opts.noMcp,
  });
  const parsed = codexArguments(args);
  const threadAction = parsed.execSubcommand ?? parsed.command;
  const resuming = threadAction === "resume" && !parsed.inspection;
  const continuing = ["resume", "fork"].includes(threadAction) && !parsed.inspection;
  const resumedThread = parsed.positionals[parsed.execSubcommand ? 1 : 0];
  const selector = continuing && !parsed.last ? resumedThread : null;
  const sourceBudget = findBudgetThreadLabel(homeDir, selector, context.fsImpl);
  const inheritedBudget = codexBudgetHomeLabel(homeDir, env?.CODEX_HOME);
  const explicitLabel = explicitCodexLabel(context.positional);
  const budgetLabel = explicitLabel ?? sourceBudget ?? (continuing && !selector ? inheritedBudget : null);
  if (sourceBudget && explicitLabel && sourceBudget !== explicitLabel) throw new Error(CODEX_BUDGET_THREAD_BOUNDARY);
  if (!explicitLabel && budgetLabel && !opts.codexMember) {
    throw new Error(`${CODEX_BUDGET_THREAD_BOUNDARY} Resume budget account "${budgetLabel}" with --member <pod>/<member>.`);
  }
  const budgetLaunch = budgetLabel && await prepareBudgetCodexLaunch(context, { label: budgetLabel, continuing, selector, sourceBudget });
  if (budgetLaunch) {
    if (stdout.isTTY) stdout.write(`[aim] Codex budget account: ${budgetLabel}\n`);
    const launched = await launchKeepingHerdrPaneName(context, { giveBack: resuming }, () => runCodexInteractiveImpl({
      homeDir, cwd: process.cwd(), ...budgetLaunch, parentLaunchEnv: env, modelOnly: Boolean(opts.modelOnly),
    }));
    if (launched?.code !== 0) setExitCode(Number.isInteger(launched?.code) ? launched.code : 1);
    return;
  }
  if (inheritedBudget !== null || codexBudgetHomeLabel(homeDir, env?.CODEX_SQLITE_HOME) !== null) {
    throw new Error(CODEX_BUDGET_THREAD_BOUNDARY);
  }
  const result = await activateCodexForContext(context, {
    reuseCurrentLabel: !["resume", "fork"].includes(threadAction),
  });
  if (result.activated.status === "blocked") {
    stdout.write(`${JSON.stringify(sanitizeForStatus({ ok: false, ...result }), null, 2)}\n`);
    setExitCode(1);
    return;
  }
  const { label, previousLabel } = result.activated.receipt;
  const noteOutput = args.includes("--json") ? context.stderr : stdout;
  if (result.accountNote) noteOutput.write(`[aim] ${formatAccountNote({ provider: OPENAI_CODEX_PROVIDER, label, note: result.accountNote })}\n`);
  else if (!result.accountNotesAvailable) noteOutput.write("[aim] Account notes unavailable.\n");
  if (stdout.isTTY) {
    stdout.write(`[aim] Codex account: ${label}${previousLabel ? ` (previous: ${previousLabel})` : ""}\n`);
  }
  if (resuming) {
    // Deliberate manual path. Same thread id under a different account links the accounts on
    // the Codex servers; `resume-fresh` is the default that avoids it (CLAUDE.md, rotation rule).
    stdout.write(`[aim] WARNING: ${resumedThread ? `thread ${resumedThread}` : "the selected thread"} will continue under account ${label}${previousLabel ? ` (was ${previousLabel})` : ""}. `
      + "Codex will send this thread id and session id under the new account, which links the two accounts. "
      + `Use \`aim codex resume-fresh ${resumedThread ?? "<thread-id>"}\` to avoid that.\n`);
  }
  const launched = await launchKeepingHerdrPaneName(context, { giveBack: resuming }, () => runCodexInteractiveImpl({
    homeDir: context.homeDir,
    cwd: process.cwd(),
    env: codexLaunchEnv(context, result.activated.prepared),
    parentLaunchEnv: env,
    prepared: result.activated.prepared,
    args,
    modelOnly: Boolean(context.opts.modelOnly),
  }));
  if (launched?.code !== 0) setExitCode(Number.isInteger(launched?.code) ? launched.code : 1);
}

// While Codex runs in a Herdr pane, note the name its agent carries; a resume gives back the
// name the pane last carried (targets/herdr-pane-name.js).
async function launchKeepingHerdrPaneName(context, { giveBack }, launch) {
  const paneName = (context.keepHerdrPaneNameImpl ?? keepHerdrPaneName)({ env: context.env ?? {}, homeDir: context.homeDir,
    cwd: process.cwd(), kind: "codex", giveBack });
  if (paneName.note) context.stdout?.write?.(`${paneName.note}\n`);
  try {
    return await launch();
  } finally {
    paneName.stop();
  }
}

async function runRedisCodexWatchOnce(context, { thresholdPct }) {
  const { homeDir, env, probeUsageSnapshotsByProviderImpl, activateCodexPoolSelectionImpl, connectRedisStoreImpl } = context;
  const runtime = await loadCodexRuntime({ ...context, maintain: true });
  try {
    const watched = await watchCodexPoolSelectionOnce(
      {
        state: runtime.state,
        homeDir,
        env,
        thresholdPct,
      },
      {
        probeUsageSnapshotsByProviderImpl,
        activateCodexPoolSelectionImpl,
      },
    );
    writeRedisLocalStateFromView({ homeDir, state: runtime.state, localState: runtime.localState });
    return { watched };
  } finally {
    await closeRedisRuntime(runtime);
  }
}

async function handleRedisCodexWatch(context) {
  const { opts, positional, stdout, setExitCode, sleepImpl, watchLoopMaxIterations } = context;
  if (String(positional[2] ?? "").trim()) {
    throw new Error("`aim codex watch <label>` is not supported. Use `aim codex watch` and let AIM decide when to rotate.");
  }
  const thresholdPct = resolveCodexWatchThresholdPct(opts.rotateBelowWeeklyRemainingPct);
  if (opts.once) {
    const result = await runRedisCodexWatchOnce(context, { thresholdPct });
    stdout.write(`${JSON.stringify(sanitizeForStatus({ ok: result.watched.status !== "blocked", ...result }), null, 2)}\n`);
    if (result.watched.status === "blocked") {
      setExitCode(1);
    }
    return;
  }

  const intervalSeconds = resolveCodexWatchIntervalSeconds(opts.intervalSeconds);
  const maxIterations =
    Number.isFinite(Number(watchLoopMaxIterations)) && Number(watchLoopMaxIterations) > 0
      ? Math.floor(Number(watchLoopMaxIterations))
      : Number.POSITIVE_INFINITY;
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    const result = await runRedisCodexWatchOnce(context, { thresholdPct });
    stdout.write(`${JSON.stringify(sanitizeForStatus({ ok: result.watched.status !== "blocked", ...result }), null, 2)}\n`);
    if (iteration + 1 >= maxIterations) break;
    await sleepImpl(intervalSeconds * 1000);
  }
}


function resumeFreshPassthrough(context) {
  return Array.isArray(context.opts?.afterDoubleDash) ? context.opts.afterDoubleDash : [];
}

function formatBytes(bytes) {
  if (!Number.isFinite(Number(bytes))) return "unknown";
  const value = Number(bytes);
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

function assertCopyDiskSpace({ dir, requiredBytes, fsImpl }) {
  if (typeof fsImpl.statfsSync !== "function") return { checked: false, requiredBytes };
  let stat = null;
  try {
    stat = fsImpl.statfsSync(dir);
  } catch {
    return { checked: false, requiredBytes };
  }
  const freeBytes = Number(stat.bsize) * Number(stat.bavail);
  if (Number.isFinite(freeBytes) && freeBytes < requiredBytes) {
    throw new CodexThreadCopyError(
      `Not enough free disk space in ${dir}: the copy needs about ${formatBytes(requiredBytes)} and ${formatBytes(freeBytes)} is free`,
      { code: "insufficient_disk", details: { freeBytes, requiredBytes } },
    );
  }
  return { checked: true, freeBytes, requiredBytes };
}

function resumeFreshPlanSummary({ plan, scan, disk, policy, profileName }) {
  return {
    ok: true,
    dryRun: true,
    rotated: false,
    source: {
      id: plan.sourceId,
      path: plan.sourcePath,
      bytes: plan.sourceBytes,
      historyMode: plan.historyMode,
      lines: scan.lineCount,
      compactedLines: scan.compactedLines,
      childThreads: scan.childThreadIds.length,
    },
    target: { id: plan.newId, path: plan.targetPath },
    scan: {
      ids: scan.ids.length,
      createTimes: scan.createTimes,
      reasoningItems: scan.reasoningItems,
      compactionItems: scan.compactionItems,
      encryptedBlobs: scan.encryptedBlobs,
    },
    scrub: {
      dropReasoning: policy.dropReasoning,
      dropCompaction: policy.dropCompaction,
      dropServerBlobs: policy.dropReasoning && policy.dropCompaction,
      maxCopyMb: plan.maxCopyMb,
    },
    disk,
  };
}

function describeBlobPolicy({ scan, policy, copy }) {
  const parts = [];
  const reasoning = copy ? copy.droppedReasoning : scan.reasoningItems;
  const compactions = copy ? copy.keptCompactions : scan.compactedLines;
  parts.push(policy.dropReasoning
    ? `${reasoning} reasoning blob(s) dropped (--keep-reasoning keeps them)`
    : `${scan.reasoningItems} reasoning blob(s) kept (--keep-reasoning)`);
  if (scan.compactedLines > 0) {
    parts.push(policy.dropCompaction
      ? `${scan.compactedLines} compaction blob(s) DROPPED: pre-compaction memory is lost (--drop-compaction)`
      : `${compactions} compaction blob(s) kept so the pre-compaction memory survives (--drop-compaction removes them)`);
  }
  return parts.join("; ");
}

// Let Pod Base resolve its own dated local receipts. No assignment, account or
// previous thread identifier is added to the new rollout or launch environment.
function carryPodAssignment(home, plan) {
  const root = path.join(home, ".devcluster", "pod-dashboard");
  const directory = path.join(home, ".aimgr", "session-scopes", "codex");
  if (!fs.existsSync(path.join(root, "fleet", "session_scope.py")) ||
      ![path.basename(plan.sourcePath), plan.sourceId + ".jsonl"].some(name => fs.existsSync(path.join(directory, name)))) return;
  const script = [
    "import sys",
    "sys.path.insert(0, sys.argv[1])",
    "from fleet.session_scope import carry_codex_assignment",
    "carry_codex_assignment(sys.argv[2], sys.argv[3], home=sys.argv[4])",
  ].join("\n");
  // Recording work is optional on older fleet installs. It cannot block resume.
  spawnSync("python3", ["-I", "-B", "-c", script, root, path.basename(plan.sourcePath, ".jsonl"),
    path.basename(plan.targetPath, ".jsonl"), home], { stdio: "ignore", timeout: 1500 });
}

async function handleRedisCodexResumeFresh(context) {
  const {
    positional,
    opts,
    stdout,
    setExitCode,
    homeDir,
    env,
    runCodexInteractiveImpl,
    spawnSyncImpl,
    fsImpl = fs,
    randomBytesImpl,
    nowMs = Date.now(),
  } = context;
  if (findBudgetThreadLabel(homeDir, positional[2], fsImpl)) throw new Error(CODEX_BUDGET_THREAD_BOUNDARY);
  const environment = (context.readCodexEnvironmentImpl ?? readCodexEnvironment)();
  const codexHome = codexSharedHome({ homeDir, env, environment });
  const lastRequested = Boolean(opts.codexResumeFreshLast);
  const dryRun = Boolean(opts.codexResumeFreshDryRun);
  const archiveSource = Boolean(opts.codexResumeFreshArchiveSource);
  const skipGoal = Boolean(opts.codexResumeFreshNoGoal);
  const policy = resolveBlobPolicy({
    keepReasoning: Boolean(opts.codexResumeFreshKeepReasoning),
    dropCompaction: Boolean(opts.codexResumeFreshDropCompaction),
  });
  const maxCopyMb = opts.codexResumeFreshMaxCopyMb;
  const profileName = "yolo";
  const requested = String(positional[2] ?? "").trim();
  if (requested && !isCodexSessionId(requested)) {
    throw new Error(`\`aim codex resume-fresh\` needs a Codex thread id, got: ${requested || "<empty>"}`);
  }
  if (requested && lastRequested) {
    throw new Error("`aim codex resume-fresh` accepts a session id or --last, not both.");
  }
  if (!requested && !lastRequested) {
    throw new Error("Usage: aim codex resume-fresh <session-id> | aim codex resume-fresh --last [-- <codex args...>]");
  }
  const passthrough = resumeFreshPassthrough(context);

  // 1. Resolve and scan the source first: read-only, so --dry-run is side-effect free and a bad
  //    source fails before anything is rotated or written.
  const sourceId = requested || readMostRecentThreadIdForCwd({
    codexHome,
    cwd: process.cwd(),
    spawnSyncImpl,
    homeDir,
    fsImpl,
  });
  if (!sourceId) {
    throw new CodexThreadCopyError(
      "No recent Codex thread found for this working directory; pass an explicit session id",
      { code: "no_recent_thread" },
    );
  }
  if (!requested && findBudgetThreadLabel(homeDir, sourceId, fsImpl)) throw new Error(CODEX_BUDGET_THREAD_BOUNDARY);
  const plan = planThreadCopy({
    codexHome,
    sourceId,
    nowMs,
    maxCopyMb: maxCopyMb ?? MAX_COPY_MB_DEFAULT,
    randomBytesImpl,
    spawnSyncImpl,
    homeDir,
    fsImpl,
  });
  if (codexBudgetHomeLabel(homeDir, plan.sourcePath) !== null) throw new Error(CODEX_BUDGET_THREAD_BOUNDARY);
  // Child thread ids (state DB spawn edges plus every agent_thread_id in the file) are retired
  // with everything else; the children themselves stay under the old account and are never resumed.
  const childIds = listSpawnedSubagentIds({ codexHome, threadId: plan.sourceId, spawnSyncImpl, homeDir, fsImpl });
  const scan = scanThreadRollout({ plan, fsImpl, extraIds: childIds });
  const disk = assertCopyDiskSpace({
    dir: plan.targetDir,
    requiredBytes: plan.sourceBytes * 2 + 64 * 1024 * 1024,
    fsImpl,
  });

  if (dryRun) {
    const summary = resumeFreshPlanSummary({
      plan,
      scan,
      disk,
      policy,
      profileName,
    });
    if (stdout.isTTY) {
      stdout.write(`[aim] dry run: no account rotation, no copy, no launch\n`);
      stdout.write(`[aim] source thread ${plan.sourceId} (${scan.lineCount} lines, ${formatBytes(plan.sourceBytes)}, ${plan.historyMode}${scan.compactedLines > 0 ? `, ${scan.compactedLines} compacted` : ""})\n`);
      stdout.write(`[aim] would create ${plan.newId} at ${plan.targetPath}\n`);
      stdout.write(`[aim] would retire ${scan.ids.length} identifier(s) (${scan.childThreadIds.length} child thread id(s)) and ${scan.createTimes} create_time value(s)\n`);
      stdout.write(`[aim] blobs: ${describeBlobPolicy({ scan, policy })}\n`);
      stdout.write(`[aim] disk free ${formatBytes(disk.freeBytes ?? 0)}\n`);
    } else {
      stdout.write(`${JSON.stringify(sanitizeForStatus(summary), null, 2)}\n`);
    }
    return;
  }

  const args = withCodexServiceTier(podSessionArgs(["-p", profileName, "resume", plan.newId, ...passthrough], homeDir));

  // 2. Rotate: a blocked pool must not leave a stray thread behind.
  const activation = await activateCodexForContext(context);
  if (activation.activated.status === "blocked") {
    stdout.write(`${JSON.stringify(sanitizeForStatus({ ok: false, ...activation }), null, 2)}\n`);
    setExitCode(1);
    return;
  }

  // Native launch admission enforces administrator-owned privacy settings.
  // Copy, then prove the copy carries no retired identifier.
  const map = buildRewriteMap({ scan, newId: plan.newId, nowMs, randomBytesImpl });
  const { copy, verification } = publishCodexThreadCopy({
    homeDir,
    plan,
    scan,
    map,
    nowMs,
    fsImpl,
    policy,
    randomBytesImpl,
    onProgress: stdout.isTTY
      ? ({ bytesSeen, bytesTotal }) => stdout.write(`[aim] copying ${formatBytes(bytesSeen)} of ${formatBytes(bytesTotal)}\n`)
      : undefined,
  });

  // 5. Carry the goal (fresh goal id) so /goal continuity survives the rotation.
  const goal = skipGoal
    ? { carried: false, reason: "disabled" }
    : carryThreadGoal({
        codexHome,
        sourceId: plan.sourceId,
        newId: plan.newId,
        nowMs,
        spawnSyncImpl,
        homeDir,
        randomBytesImpl,
        fsImpl,
      });

  // 6. Launch the new thread on the rotated account.
  const { label, previousLabel } = activation.activated.receipt;
  const noteOutput = args.includes("--json") ? context.stderr : stdout;
  if (activation.accountNote) noteOutput.write(`[aim] ${formatAccountNote({ provider: OPENAI_CODEX_PROVIDER, label, note: activation.accountNote })}\n`);
  else if (!activation.accountNotesAvailable) noteOutput.write("[aim] Account notes unavailable.\n");
  if (stdout.isTTY) {
    stdout.write(`[aim] Codex account: ${label}${previousLabel ? ` (previous: ${previousLabel})` : ""}\n`);
    stdout.write(`[aim] new thread ${plan.newId} from ${plan.sourceId} (${copy.lines} lines, ${formatBytes(copy.bytes)}${copy.dropped > 0 ? `, dropped ${copy.dropped}` : ""})\n`);
    stdout.write(`[aim] source thread untouched${goal.carried ? "; goal carried with a fresh goal id" : goal.reason === "no_goal" ? "" : `; goal not carried (${goal.reason})`}\n`);
    if (copy.sourceGrew) {
      stdout.write(`[aim] source was live: copied the snapshot up to ${formatBytes(copy.sourceBytesCopied)} of ${formatBytes(copy.sourceBytesNow)} (later turns are not in the copy)\n`);
    }
    stdout.write(`[aim] blobs: ${describeBlobPolicy({ scan, policy, copy })}\n`);
    if (scan.childThreadIds.length > 0) {
      stdout.write(`[aim] ${scan.childThreadIds.length} child thread id(s) retired; the subagent threads stay under the old account and are not carried\n`);
    }
    stdout.write(`[aim] still shared with the old account by design: repo remote and HEAD, cwd, client version, egress IP, timing, and the transcript text\n`);
    if (verification.blobMentions.length > 0) {
      stdout.write(`[aim] note: ${verification.blobMentions.length} old id(s) kept inside blob-bearing items by design\n`);
    }
    if (verification.contentMentions.length > 0) {
      stdout.write(`[aim] note: the copied transcript still mentions a retired id ${verification.contentMentions.length} time(s) inside conversation content\n`);
    }
  }
  // An AIM invocation started from another Codex inherits that thread's ID.
  // This is a new thread on a rotated account; do not carry the old identity
  // into Codex or into Herdr's session-start hook.
  const freshLaunchEnv = codexLaunchEnv(context, activation.activated.prepared);
  delete freshLaunchEnv.CODEX_THREAD_ID;
  carryPodAssignment(homeDir, plan);
  const launched = await launchKeepingHerdrPaneName(context, { giveBack: true }, () => runCodexInteractiveImpl({
    homeDir,
    cwd: process.cwd(),
    env: freshLaunchEnv,
    parentLaunchEnv: context.env,
    prepared: activation.activated.prepared,
    args,
    resumeFreshThreadId: plan.newId,
  }));
  if (archiveSource) {
    // Shared history and the selected account do not establish who owns this
    // thread. Only use the creator recorded by native Codex in the source.
    const accountId = plan.meta.raw.creator_account_id;
    const warning = `[aim] could not archive source thread ${plan.sourceId}`;
    if (typeof accountId !== "string" || !accountId.trim()) {
      context.stderr.write(`${warning} because its rollout does not record the creating account.\n`);
    } else {
      try {
        const creator = plan.meta.raw.creator_user_id;
        const source = { homeDir, env: { CODEX_HOME: codexHome }, environment, accountId };
        if (creator) source.memberBinding = codexMemberDigest(accountId, creator);
        const local = await maintainLocalCodexCredential(source, { fetchJsonWithTimeoutImpl: context.fetchJsonWithTimeoutImpl, signal: context.signal });
        if (local.status !== "ready") {
          context.stderr.write(`${warning} because its creating account needs a healthy local login.\n`);
        } else {
          const sourcePlan = decodeJwtPayload(local.credential.access)?.["https://api.openai.com/auth"]?.chatgpt_plan_type;
          if (!creator && /business|team|enterprise/.test(sourcePlan)) throw new Error("Missing creator member.");
          const prepared = prepareCodexAccountState({ ...source, legacyMember: local.credential.legacyMember });
          const archiveEnv = codexLaunchEnv(context, prepared);
          delete archiveEnv.CODEX_THREAD_ID;
          const archived = await runCodexInteractiveImpl({
            homeDir, cwd: process.cwd(), env: archiveEnv, prepared, args: ["archive", plan.sourceId],
          });
          if (archived?.code !== 0) context.stderr.write(`${warning}\n`);
        }
      } catch {
        context.stderr.write(`${warning}\n`);
      }
    }
  }
  if (launched?.code !== 0) setExitCode(Number.isInteger(launched?.code) ? launched.code : 1);
}

async function handleCodexLocalLogin(context) {
  const label = normalizeLabel(context.positional[2]);
  let runtime = await loadCodexRuntime(context);
  try {
    const existing = runtime.snapshot.credentials.find(record => record.label === label);
    const environment = runtime.environment;
    // Browser authorization can take minutes; the bounded Redis connection
    // must not idle through it or its expired socket will discard a good login.
    await closeRedisRuntime(runtime);
    runtime = null;
    const handoff = context.opts.manualCallbackStdio
      ? createManualCallbackStdioProtocol({ stdin: context.stdin, stdout: context.stdout, label, provider: OPENAI_CODEX_PROVIDER })
      : { emitAuthUrl: ({ url }) => context.stdout.write(`Open this URL in the account's existing browser, then paste the full callback URL here:\n${url}\n`),
          readCallbackUrl: async options => parseManualCallbackStdioInput(await readNonEmptyLineFromStdin(context.stdin, options)) };
    const credential = await loginCodexManually({ ...handoff,
      expectedAccountId: existing?.identity?.accountId,
      fetchJsonWithTimeoutImpl: context.fetchJsonWithTimeoutImpl, signal: context.signal });
    runtime = await loadCodexRuntime(context);
    if (runtime.environment.binding !== environment.binding) throw new Error("The local Codex environment changed during login. Sign in again on this machine.");
    const plan = decodeJwtPayload(credential.access)?.["https://api.openai.com/auth"]?.chatgpt_plan_type ?? "";
    const workspace = /business|team|enterprise/.test(plan) || runtime.snapshot.credentials.some(
      item => item.identity.accountId === credential.accountId && (item.label !== label || item.identity.memberBinding));
    const memberBinding = workspace ? codexMemberBinding(credential) : null;
    if (workspace && !memberBinding) throw new Error("Codex workspace login is missing the member identity.");
    await ensureCodexAccountMetadata(runtime.store, { label, memberBinding, accountId: credential.accountId });
    saveLocalCodexLogin({ homeDir: context.homeDir, env: context.env, environment: runtime.environment, label, memberBinding, accountId: credential.accountId }, credential);
    const result = { type: "result", ok: true, label, provider: OPENAI_CODEX_PROVIDER, authority: "environment-local" };
    if (context.opts.manualCallbackStdio || context.opts.json) writeJsonLine(context.stdout, result);
    else context.stdout.write(`Codex ${label} is signed in on this machine.\n`);
  } catch (error) {
    if (!context.opts.manualCallbackStdio) throw error;
    writeJsonLine(context.stdout, { type: "error", ok: false, label, error: error.message });
    context.setExitCode(1);
  } finally { await closeRedisRuntime(runtime); }
}

async function handleCodexLocalLogout(context) {
  const label = normalizeLabel(context.positional[2]);
  const runtime = await loadCodexRuntime(context);
  try {
    const record = runtime.snapshot.credentials.find(item => item.label === label);
    if (!record?.identity?.accountId || record.identity.unbound) throw new Error(`Unknown Codex label: ${label}.`);
    const result = logoutLocalCodexCredential({ homeDir: context.homeDir, env: context.env, environment: runtime.environment, memberBinding: record.identity.memberBinding, accountId: record.identity.accountId });
    if (!result.committed) throw new Error("Codex login changed while signing out. Retry the command.");
    context.stdout.write(`Codex ${label} is signed out on this machine.\n`);
  } finally { await closeRedisRuntime(runtime); }
}

export async function handleCodex(context) {
  const { positional } = context;
  const subcmd = String(positional[1] ?? "").trim().toLowerCase();
  if (subcmd === "privacy") {
    if (positional[2] !== "status" || positional.length !== 3) throw new Error("Usage: aim codex privacy status [--json]");
    const status = inspectCodexPrivacyStatus({ pinnedArtifactSet: context.env.AIMGR_CODEX_ARTIFACT_SET });
    context.stdout.write(context.opts.json ? JSON.stringify(status, null, 2) + "\n" : formatCodexPrivacyStatus(status));
    if (!status.ready) context.setExitCode(1);
    return;
  }
  if (subcmd === "mcp-migrate" || subcmd === "mcp-recover") {
    context.stdout.write("Nothing to do: AIM keeps Codex MCP sign-ins in ~/.codex/.credentials.json and never moves them into the OS keychain.\n");
    return;
  }
  if (!subcmd) {
    throw new Error("Missing codex subcommand. Usage: aim codex use | aim codex run | aim codex resume | aim codex resume-fresh | aim codex watch");
  }
  if (subcmd === "login") return handleCodexLocalLogin(context);
  if (subcmd === "logout") return handleCodexLocalLogout(context);
  assertCodexMaintenanceClear();
  if (subcmd === "__work-run") return runCodexWork(context);
  if (subcmd === "watch") {
    await handleRedisCodexWatch(context);
    return;
  }
  if (subcmd === "run" || subcmd === "resume") {
    await handleRedisCodexRun(context);
    return;
  }
  if (subcmd === "resume-fresh") {
    await handleRedisCodexResumeFresh(context);
    return;
  }
  if (subcmd === "__routine-use" && positional.length !== 2) {
    throw new Error("Routine Codex selection does not accept an account label.");
  }
  if (subcmd !== "use" && subcmd !== "__routine-use") {
    throw new Error(`Unsupported codex subcommand: ${subcmd} (supported: login, logout, use, run, resume, resume-fresh, watch).`);
  }
  await handleRedisCodexUse(context);
}
