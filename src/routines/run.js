import { randomUUID, createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import {
  resolveAimgrRoutineBootstrapLockPath,
  resolveAimgrRoutineLocksDir,
  resolveAimgrRoutineRunsDir,
  resolveManagedPrimeAgentDir,
} from "../io/paths.js";
import { writeJsonFileIfChanged } from "../io/json-store.js";
import {
  createPrimeSessionObserver,
  readLatestPrimeUserText,
  readPrimeLatestTurn,
  readPrimeSessionProfile,
  resolvePrimeSessionDir,
} from "../targets/prime-sessions.js";
import { preparePrimeInvocation, resolvePrimeLauncher } from "../targets/prime-launcher.js";
import { prepareCodexNativeInvocation } from "../privacy/codex-native-invocation.js";
import { assertCodexMaintenanceClear } from "../privacy/codex-maintenance.js";
import { prepareCodexAccountState } from "../privacy/codex-account-state.js";
import { readCodexEnvironment } from "../privacy/codex-environment.js";
import { findRolloutPathById } from "../targets/codex-rollout.js";
import { isPrimeKeyBackedProvider } from "../core/constants.js";
import { readRoutineDefinition } from "./config.js";
import { deriveRoutineOccurrence } from "./schedule.js";
import { recoverRoutineLockAfterRestart } from "./locks.js";
import { codexRoutineArgs, startCodexRoutineTurn } from "./codex.js";
import {
  formatClaudeRoutineParkNotice,
  prepareInteractiveClaudeRoutine,
  createClaudeRoutineEventReader,
  runClaudeRoutineSession,
} from "./claude.js";
import { runClaudeCli } from "../targets/claude-runner.js";
import { captureRoutineCaller } from "../launch-evidence.js";

const PIN_PROMPT = "AIM routine binding check. Do not use tools. Reply exactly AIM_ROUTINE_PIN_OK.";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function safeError(error) {
  return String(error?.message ?? error).replace(/[\r\n]+/g, " ").slice(0, 1000);
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function ensureRoutineDirs({ homeDir }) {
  for (const directory of [
    resolveAimgrRoutineRunsDir({ homeDir }),
    resolveAimgrRoutineLocksDir({ homeDir }),
  ]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(directory, 0o700);
    } catch {
      // Best effort on non-POSIX filesystems.
    }
  }
}

function receiptPathFor({ homeDir, fireKey }) {
  if (!/^[A-Za-z0-9+_.-]+$/.test(fireKey)) throw new Error("Invalid routine fire key.");
  return path.join(resolveAimgrRoutineRunsDir({ homeDir }), `${fireKey}.json`);
}

function lockPathFor({ homeDir, routineId }) {
  return path.join(resolveAimgrRoutineLocksDir({ homeDir }), routineId);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeReceipt(filePath, receipt) {
  writeJsonFileIfChanged(filePath, receipt, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best effort on non-POSIX filesystems.
  }
  return receipt;
}

function createReceipt(filePath, receipt) {
  let fd;
  try {
    fd = fs.openSync(filePath, "wx", 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function configuredReceipt(routine) {
  return {
    ...(routine.agent === "codex" ? { agent: "codex", profile: routine.profile } : {}),
    ...(routine.agent === "claude" ? { agent: "claude" } : {}),
    calendar: routine.calendar,
    cwd: routine.cwd,
    promptFile: routine.promptFile,
    provider: routine.provider,
    model: routine.model,
    thinking: routine.thinking,
    herdrSession: routine.herdrSession,
    spaceTitleFormat: routine.spaceTitleFormat,
    timeLimitMinutes: routine.timeLimitMinutes,
  };
}

function emitReceipt(context, receipt) {
  if (context.opts.json) {
    const { caller, ...publicReceipt } = receipt;
    context.stdout.write(`${JSON.stringify(publicReceipt, null, 2)}\n`);
    return;
  }
  context.stdout.write(
    `AIM routine ${receipt.routineId}: ${receipt.outcome} · ${receipt.fireKey} · ${receipt.receiptPath}\n`,
  );
}

function resolveAimNodeCommand(context) {
  if (Array.isArray(context.routineAimCommand) && context.routineAimCommand.length > 0) {
    return context.routineAimCommand.map(String);
  }
  return [process.execPath, path.resolve(process.argv[1])];
}

function runJsonSync(command, args, options, spawnSyncImpl = spawnSync) {
  const result = spawnSyncImpl(command, args, {
    ...options,
    encoding: "utf8",
  });
  if (result?.error) throw result.error;
  if (result?.status !== 0) {
    const detail = String(result?.stderr ?? result?.stdout ?? "").trim();
    throw new Error(`${path.basename(command)} failed${detail ? `: ${detail}` : ""}`);
  }
  try {
    return JSON.parse(String(result.stdout ?? ""));
  } catch {
    throw new Error(`${path.basename(command)} returned invalid JSON.`);
  }
}

function runStatusSync(command, args, options, spawnSyncImpl = spawnSync) {
  const result = spawnSyncImpl(command, args, { ...options, encoding: "utf8" });
  if (result?.error) throw result.error;
  if (result?.status !== 0) {
    const detail = String(result?.stderr ?? result?.stdout ?? "").trim();
    throw new Error(`${path.basename(command)} failed${detail ? `: ${detail}` : ""}`);
  }
}

function verifyHerdrSessionReady(response) {
  const result = response?.result;
  if (result?.type !== "workspace_list" || !Array.isArray(result.workspaces)) {
    throw new Error("Herdr workspace list returned an unexpected response.");
  }
  if (!result.workspaces.some((workspace) => workspace?.focused === true)) {
    throw new Error("Herdr session has no existing focused workspace; refusing a create that would steal focus.");
  }
}

function herdrIds(response, { expectedTitle, expectedCwd }) {
  const result = response?.result;
  const workspace = result?.workspace;
  const tab = result?.tab;
  const pane = result?.root_pane;
  if (result?.type !== "workspace_created" || !workspace || !tab || !pane) {
    throw new Error("Herdr workspace create returned an unexpected response.");
  }
  const workspaceId = String(workspace.workspace_id ?? "");
  const tabId = String(tab.tab_id ?? "");
  const paneId = String(pane.pane_id ?? "");
  if (!workspaceId || !tabId || !paneId) {
    throw new Error("Herdr workspace create response is missing opaque IDs.");
  }
  if (
    workspace.label !== expectedTitle
    || workspace.focused !== false
    || pane.focused !== false
    || path.resolve(pane.cwd ?? "") !== path.resolve(expectedCwd)
    || String(tab.workspace_id ?? "") !== workspaceId
    || String(pane.workspace_id ?? "") !== workspaceId
    || String(pane.tab_id ?? "") !== tabId
  ) {
    throw new Error("Herdr workspace create response failed title/cwd/focus/cross-link verification.");
  }
  return { workspaceId, tabId, paneId, title: workspace.label };
}

function sendHerdrSocketRequest(socketPath, request, timeoutMs = HERDR_API_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let settled = false;
    let buffer = "";
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      finish(new Error(`Herdr workspace move exceeded ${timeoutMs}ms.`));
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.once("error", (error) => finish(error));
    socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      try {
        finish(null, JSON.parse(buffer.slice(0, newline)));
      } catch {
        finish(new Error("Herdr workspace move returned invalid JSON."));
      }
    });
    socket.once("end", () => {
      if (!settled) finish(new Error("Herdr workspace move ended without a response."));
    });
  });
}

async function moveHerdrWorkspaceToTop({ routine, workspaceId, context }) {
  const sessions = runJsonSync("herdr", ["session", "list", "--json"], {
    cwd: routine.cwd,
    env: context.env,
    timeout: HERDR_API_TIMEOUT_MS,
  }, context.spawnSyncImpl)?.sessions;
  const session = Array.isArray(sessions)
    ? sessions.find((candidate) => candidate?.name === routine.herdrSession)
    : null;
  if (!session?.running || typeof session.socket_path !== "string" || !path.isAbsolute(session.socket_path)) {
    throw new Error(`Herdr session ${routine.herdrSession} has no running API socket.`);
  }
  const response = await sendHerdrSocketRequest(session.socket_path, {
    id: `aimgr:routine:workspace-top:${randomUUID()}`,
    method: "workspace.move",
    params: { workspace_id: workspaceId, insert_index: 0 },
  });
  const workspaces = response?.result?.workspaces;
  if (
    response?.error
    || response?.result?.type !== "workspace_list"
    || !Array.isArray(workspaces)
    || workspaces[0]?.workspace_id !== workspaceId
  ) {
    const detail = response?.error?.message ?? response?.error?.code ?? "unexpected response";
    throw new Error(`Herdr could not move the routine Space to the top: ${detail}.`);
  }
  return { requested: "top", verified: true, position: 1 };
}

// A key-backed Prime provider is pinned by provider and model from the managed
// Prime model catalog. It has no AIM account to select, so this lane verifies the
// declared model and leaves credential failure to the pin turn, which fails closed.
function selectKeyBackedPrimeAccount(routine, context) {
  const modelsPath = path.join(
    resolveManagedPrimeAgentDir({ homeDir: context.homeDir, env: context.env }),
    "models.json",
  );
  let catalog;
  try {
    catalog = readJson(modelsPath);
  } catch (error) {
    throw new Error(`Prime provider ${routine.provider} needs a readable model catalog at ${modelsPath}.`);
  }
  const declaredModels = catalog?.providers?.[routine.provider]?.models;
  const declared = Array.isArray(declaredModels)
    && declaredModels.some((entry) => entry?.id === routine.model);
  if (!declared) {
    throw new Error(`Prime provider ${routine.provider} does not declare model ${routine.model} in ${modelsPath}.`);
  }
  return { binding: null, identityFingerprint: null, keyBacked: true };
}

function selectAccount(routine, context) {
  if (routine.agent === "codex" && routine.provider === "deepseek") {
    // Codex resolves this provider's API key from its existing profile/env.
    // Never rotate or project an unrelated ChatGPT account for an API job.
    const prepared = prepareCodexAccountState({ homeDir: context.homeDir, env: context.env,
      accountId: "api-provider:deepseek", environment: (context.readCodexEnvironmentImpl ?? readCodexEnvironment)() });
    return { binding: null, keyBacked: true, codexHome: prepared.codexHome, prepared: { ...prepared, keyBacked: true } };
  }
  if (routine.agent === "prime" && isPrimeKeyBackedProvider(routine.provider)) {
    return selectKeyBackedPrimeAccount(routine, context);
  }
  const [command, ...prefix] = resolveAimNodeCommand(context);
  const flavor = routine.provider === "anthropic" ? "claude" : "codex";
  const output = runJsonSync(command, [
    ...prefix,
    ...(routine.agent === "codex" ? ["codex", "__routine-use"] : ["prime", "use", flavor]),
    "--home",
    context.homeDir,
  ], {
    cwd: routine.cwd,
    env: context.env,
    timeout: ACCOUNT_SELECTION_TIMEOUT_MS,
  }, context.spawnSyncImpl);
  if (routine.agent === "codex") {
    const selected = output?.activated?.receipt;
    const prepared = output?.activated?.prepared;
    if (!output?.ok || !selected?.label || !selected?.accountId) {
      throw new Error("AIM did not select an eligible Codex account.");
    }
    if (!prepared?.codexHome || prepared.accountId !== selected.accountId) {
      throw new Error("AIM did not carry the selected Codex account into its prepared launch.");
    }
    return { binding: selected.label, accountId: selected.accountId, codexHome: prepared.codexHome, prepared };
  }
  const selected = output?.receipt?.providers?.find((entry) => (
    entry.provider === routine.provider && typeof entry.binding === "string"
  ));
  if (!output?.ok || !selected) {
    throw new Error(`AIM did not select an eligible ${routine.provider} account.`);
  }
  const authPath = path.join(
    resolveManagedPrimeAgentDir({ homeDir: context.homeDir, env: context.env }),
    "auth.json",
  );
  const descriptor = readJson(authPath)?.[routine.provider];
  if (
    descriptor?.type !== "external"
    || descriptor?.source !== "aimgr"
    || descriptor.binding !== selected.binding
    || typeof descriptor.expectedIdentityFingerprint !== "string"
  ) {
    throw new Error(`Prime AIM descriptor did not preserve the selected ${routine.provider} identity.`);
  }
  return {
    binding: selected.binding,
    identityFingerprint: descriptor.expectedIdentityFingerprint,
  };
}

const BOOTSTRAP_LOCK_WAIT_MS = 60_000;
const ACCOUNT_SELECTION_TIMEOUT_MS = 60_000;
const PIN_TIMEOUT_MS = 120_000;
const PROMPT_ADMISSION_TIMEOUT_MS = 30_000;
const NOTIFY_ATTEMPTS = 3;
const NOTIFY_RETRY_MS = 20_000;
const NOTIFY_TIMEOUT_MS = 60_000;
// How long a scheduled Claude session may sit idle after a turn before AIM
// stops it and releases the account (Amir, 2026-09-24). Unattended jobs went at
// most 29 minutes between transcript writes while their background agents ran.
const CLAUDE_PARK_AFTER_MS = Object.freeze({
  done: 10 * 60 * 1_000,
  "needs-input": 30 * 60 * 1_000,
  blocked: 10 * 60 * 1_000,
  failed: 10 * 60 * 1_000,
  quiet: 60 * 60 * 1_000,
  idle: 60 * 60 * 1_000,
  stuck: 3 * 60 * 60 * 1_000,
});
const LIFECYCLE_POLL_MS = 250;
const HERDR_API_TIMEOUT_MS = 3_000;
const CODEX_STOP_GRACE_MS = 5_000;

// A job that finished with nobody in its Space closes that Space; finished
// Spaces were piling up in Herdr (Amir, 2026-11-03). The worker runs inside the
// Space, so Herdr may end this process when the close lands: every receipt
// write that matters happens first, and a receipt left at "requested" means the
// close took this process with it. A Space someone renamed, split or gave
// another tab is theirs now and stays.
function closeRoutineSpace({ routine, receiptPath, receipt, context }) {
  const herdrSpawnSync = context.routineHerdrSpawnSyncImpl ?? spawnSync;
  const options = { cwd: routine.cwd, env: context.env, timeout: HERDR_API_TIMEOUT_MS };
  const { session, workspaceId, title } = receipt.herdr;
  const record = (close) => writeReceipt(receiptPath, {
    ...receipt,
    herdr: { ...receipt.herdr, close: { ...receipt.herdr.close, ...close } },
  });
  try {
    const space = runJsonSync("herdr", ["--session", session, "workspace", "get", workspaceId], options, herdrSpawnSync)
      ?.result?.workspace;
    if (space?.workspace_id !== workspaceId || space?.label !== title) {
      return record({ status: "kept", reason: "renamed or replaced", at: new Date().toISOString() });
    }
    if (space.tab_count !== 1 || space.pane_count !== 1) {
      return record({ status: "kept", reason: "has another tab or pane", at: new Date().toISOString() });
    }
    receipt = record({ status: "requested", requestedAt: new Date().toISOString() });
    // Herdr hangs up everything in a Space it closes, including this close
    // command, so a hangup is the proof it closed (seen on Herdr 0.9.0). With
    // no hangup, the Space is closed only if Herdr can no longer find it.
    const close = herdrSpawnSync("herdr", ["--session", session, "workspace", "close", workspaceId], {
      ...options, encoding: "utf8",
    });
    const gone = () => {
      const after = herdrSpawnSync("herdr", ["--session", session, "workspace", "get", workspaceId], {
        ...options, encoding: "utf8",
      });
      return after?.signal === "SIGHUP" || /"workspace_not_found"/.test(`${after?.stdout ?? ""}${after?.stderr ?? ""}`);
    };
    if (close?.signal === "SIGHUP" || gone()) {
      return record({ status: "closed", closedAt: new Date().toISOString() });
    }
    const detail = String(close?.error?.message ?? (close?.stderr || close?.stdout || "")).trim()
      || `close ended with ${close?.signal ?? `exit ${close?.status}`}`;
    return record({ status: "failed", error: safeError(detail), at: new Date().toISOString() });
  } catch (error) {
    return record({ status: "failed", error: safeError(error), at: new Date().toISOString() });
  }
}

// A finished Codex job stays open for a reply as long as a finished Claude job
// does. A new turn in its thread means someone is using it, and AIM leaves it
// alone from then on.
async function watchCodexFollowUp({ context, tui, readNewRolloutEvents }) {
  if (!readNewRolloutEvents) return { outcome: "unwatched" };
  const graceMs = privateTimeout(context, "codexFollowUpMs", CLAUDE_PARK_AFTER_MS.done);
  const pollMs = privateTimeout(context, "pollMs", LIFECYCLE_POLL_MS);
  const deadline = Date.now() + graceMs;
  while (tui.isRunning()) {
    let events;
    try {
      events = readNewRolloutEvents();
    } catch (error) {
      return { outcome: "unwatched", error: safeError(error) };
    }
    if (events.some((event) => event.type === "event_msg" && event.payload?.type === "task_started")) {
      return { outcome: "joined", at: new Date().toISOString() };
    }
    if (Date.now() >= deadline) {
      tui.terminate();
      const stopped = await Promise.race([
        tui.exit.then(() => true),
        lifecycleSleep(context, privateTimeout(context, "codexStopGraceMs", CODEX_STOP_GRACE_MS)).then(() => false),
      ]);
      if (!stopped) tui.terminate("SIGKILL");
      return { outcome: "stopped", at: new Date().toISOString() };
    }
    await Promise.race([tui.exit, lifecycleSleep(context, pollMs)]);
  }
  return { outcome: "exited" };
}

function openCodexRolloutTail(codexHome, threadId) {
  try {
    const rollout = findRolloutPathById({ codexHome, threadId });
    return rollout?.path && !rollout.archived
      ? createClaudeRoutineEventReader(rollout.path, { fromEnd: true })
      : null;
  } catch {
    return null;
  }
}

async function acquireBootstrapLock(lockPath, lockfileImpl = lockfile) {
  await recoverRoutineLockAfterRestart(lockPath);
  let compromised = null;
  const lockTarget = path.join(path.dirname(lockPath), "routine-bootstrap");
  let release;
  try {
    release = await lockfileImpl.lock(lockTarget, {
      realpath: false,
      lockfilePath: lockPath,
      stale: Number.MAX_SAFE_INTEGER,
      update: 1_000,
      retries: {
        retries: BOOTSTRAP_LOCK_WAIT_MS / 250,
        factor: 1,
        minTimeout: 250,
        maxTimeout: 250,
        randomize: false,
      },
      onCompromised: (error) => {
        compromised = error;
      },
    });
  } catch (error) {
    if (error?.code === "ELOCKED") {
      throw new Error(`Routine bootstrap lock remained busy for ${BOOTSTRAP_LOCK_WAIT_MS}ms.`);
    }
    throw error;
  }
  return {
    assertHealthy() {
      if (compromised) throw new Error("Routine bootstrap lock was compromised.");
    },
    async release() {
      await release();
    },
  };
}

function releaseOwnership(lockPath, token) {
  try {
    const owner = readJson(path.join(lockPath, "owner.json"));
    if (owner.token !== token) return;
    fs.rmSync(lockPath, { recursive: true, force: true });
  } catch {
    // Do not release another occurrence's ownership.
  }
}

async function markParentFailure({ context, routine, receiptPath, receipt, error, lockPath, token }) {
  const failed = writeReceipt(receiptPath, {
    ...receipt,
    outcome: "failed_before_prompt",
    completedAt: new Date().toISOString(),
    error: safeError(error),
    exitCode: 1,
    needsAttention: false,
  });
  releaseOwnership(lockPath, token);
  const ownerNotice = await notifyRoutineOwner({ context, routine, receipt: failed, stopped: true });
  return ownerNotice ? writeReceipt(receiptPath, { ...failed, ownerNotice }) : failed;
}

export async function launchRoutineOccurrence(context) {
  if (context.positional.length !== 3) {
    throw new Error("Usage: aim routine run <id> [--manual] [--json]");
  }
  const routineId = String(context.positional[2] ?? "").trim();
  const { routine } = readRoutineDefinition({ homeDir: context.homeDir, id: routineId });
  if (!fs.existsSync(routine.cwd) || !fs.statSync(routine.cwd).isDirectory()) {
    throw new Error(`Routine ${routineId} cwd is unavailable: ${routine.cwd}`);
  }
  if (!fs.existsSync(routine.promptFile) || !fs.statSync(routine.promptFile).isFile()) {
    throw new Error(`Routine ${routineId} promptFile is unavailable: ${routine.promptFile}`);
  }
  const promptSource = fs.readFileSync(routine.promptFile, "utf8");
  const effectivePrompt = promptSource.trim();
  if (!effectivePrompt) {
    throw new Error(`Routine ${routineId} promptFile is empty after trimming.`);
  }

  ensureRoutineDirs({ homeDir: context.homeDir });
  const occurrence = deriveRoutineOccurrence(routine, {
    now: context.routineNow ?? new Date(),
    manual: context.opts.routineManual === true,
  });
  const receiptPath = receiptPathFor({ homeDir: context.homeDir, fireKey: occurrence.fireKey });
  const baseReceipt = {
    schemaVersion: 2,
    routineId,
    fireKey: occurrence.fireKey,
    manual: occurrence.manual,
    scheduledAt: occurrence.scheduledAt.toISOString(),
    scheduledLocal: occurrence.scheduledLocal,
    actualStart: new Date().toISOString(),
    configured: configuredReceipt(routine),
    observed: null,
    herdr: null,
    prime: null,
    initialTurn: null,
    interactiveTui: null,
    prompt: {
      sourceSha256: sha256(promptSource),
      effectiveSha256: sha256(effectivePrompt),
      admittedAt: null,
      persistedSha256: null,
    },
    receiptPath,
    outcome: occurrence.admitted ? "claiming" : "missed_window",
    exitCode: occurrence.admitted ? null : 0,
    needsAttention: false,
  };

  if (!createReceipt(receiptPath, baseReceipt)) {
    const existing = readJson(receiptPath);
    emitReceipt(context, { ...existing, outcome: "duplicate", receiptPath });
    return;
  }
  if (!occurrence.admitted) {
    emitReceipt(context, baseReceipt);
    return;
  }

  const token = randomUUID();
  const lockPath = lockPathFor({ homeDir: context.homeDir, routineId });
  await recoverRoutineLockAfterRestart(lockPath);
  try {
    fs.mkdirSync(lockPath, { mode: 0o700 });
    writeJsonFileIfChanged(path.join(lockPath, "owner.json"), {
      token,
      fireKey: occurrence.fireKey,
      receiptPath,
      createdAt: new Date().toISOString(),
    }, { mode: 0o600 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const skipped = writeReceipt(receiptPath, {
      ...baseReceipt,
      outcome: "overlap",
      completedAt: new Date().toISOString(),
      exitCode: 0,
    });
    emitReceipt(context, skipped);
    return;
  }

  let currentReceipt = baseReceipt;
  if (occurrence.manual && ["claude", "codex"].includes(routine.agent)) {
    const caller = await captureRoutineCaller({ homeDir: context.homeDir, env: context.env,
      fireKey: occurrence.fireKey, readProcesses: context.routineReadProcessesImpl });
    if (caller) currentReceipt = { ...currentReceipt, caller };
  }
  try {
    if (routine.agent === "codex") assertCodexMaintenanceClear();
    const listResponse = runJsonSync("herdr", [
      "--session",
      routine.herdrSession,
      "workspace",
      "list",
    ], { cwd: routine.cwd, env: context.env }, context.spawnSyncImpl);
    verifyHerdrSessionReady(listResponse);
    const createResponse = runJsonSync("herdr", [
      "--session",
      routine.herdrSession,
      "workspace",
      "create",
      "--cwd",
      routine.cwd,
      "--label",
      occurrence.title,
      "--no-focus",
    ], { cwd: routine.cwd, env: context.env }, context.spawnSyncImpl);
    const ids = herdrIds(createResponse, {
      expectedTitle: occurrence.title,
      expectedCwd: routine.cwd,
    });
    let workspaceOrder;
    try {
      const moveImpl = context.routineWorkspaceMoveImpl ?? moveHerdrWorkspaceToTop;
      workspaceOrder = await moveImpl({ routine, workspaceId: ids.workspaceId, context });
    } catch (error) {
      workspaceOrder = { requested: "top", verified: false, error: safeError(error) };
      context.stderr?.write?.(`AIM routine ${routineId}: Space created but could not move to top: ${safeError(error)}\n`);
    }
    currentReceipt = writeReceipt(receiptPath, {
      ...currentReceipt,
      herdr: {
        session: routine.herdrSession,
        title: ids.title,
        workspaceId: ids.workspaceId,
        tabId: ids.tabId,
        paneId: ids.paneId,
        workspaceOrder,
      },
      outcome: "space_created",
    });
  } catch (error) {
    const failed = await markParentFailure({ context, routine, receiptPath, receipt: currentReceipt, error, lockPath, token });
    emitReceipt(context, failed);
    context.setExitCode(1);
    return;
  }

  const [aimCommand, ...aimPrefix] = resolveAimNodeCommand(context);
  const workerCommand = [
    aimCommand,
    ...aimPrefix,
    "routine",
    "__execute",
    routineId,
    occurrence.fireKey,
    token,
    "--home",
    context.homeDir,
  ].map(shellQuote).join(" ");
  currentReceipt = writeReceipt(receiptPath, {
    ...currentReceipt,
    outcome: "queued",
  });
  try {
    runStatusSync("herdr", [
      "--session",
      routine.herdrSession,
      "pane",
      "run",
      currentReceipt.herdr.paneId,
      workerCommand,
    ], { cwd: routine.cwd, env: context.env }, context.spawnSyncImpl);
  } catch (error) {
    const failed = await markParentFailure({ context, routine, receiptPath, receipt: currentReceipt, error, lockPath, token });
    emitReceipt(context, failed);
    context.setExitCode(1);
    return;
  }
  emitReceipt(context, readJson(receiptPath));
}

function startStreaming(command, args, {
  cwd,
  env,
  stdinText = null,
  stdout = process.stdout,
  stderr = process.stderr,
  spawnImpl = spawn,
  timeoutMs = null,
  abandonOnTimeout = false,
  detached = false,
} = {}) {
  const child = spawnImpl(command, args, {
    cwd,
    env,
    detached,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let errorOutput = "";
  let settled = false;
  let timedOut = false;
  child.stdout?.on("data", (chunk) => {
    const text = chunk.toString();
    output += text;
    stdout.write(text);
  });
  child.stderr?.on("data", (chunk) => {
    const text = chunk.toString();
    errorOutput += text;
    stderr.write(text);
  });
  const result = new Promise((resolve) => {
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          if (!abandonOnTimeout) {
            child.kill?.("SIGTERM");
            return;
          }
          // Its own children can hold these pipes open, so don't wait for close.
          child.kill?.("SIGKILL");
          for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy?.();
          finish({ status: 1, stdout: output, stderr: errorOutput, timedOut, error: null });
        }, timeoutMs)
      : null;
    child.once("error", (error) => finish({
      status: 1,
      stdout: output,
      stderr: errorOutput,
      timedOut,
      error,
    }));
    child.once("close", (code) => finish({
      status: Number.isInteger(code) ? code : 1,
      stdout: output,
      stderr: errorOutput,
      timedOut,
      error: null,
    }));
  });
  // A command may exit without reading its input; its exit code is the result.
  child.stdin?.on?.("error", () => {});
  if (stdinText !== null) child.stdin?.end(stdinText);
  else child.stdin?.end();
  return { child, result, isSettled: () => settled };
}

async function runStreaming(command, args, options = {}) {
  const result = await startStreaming(command, args, options).result;
  if (result.error) throw result.error;
  return result;
}

function parsePrintedSessionId(output) {
  for (const line of String(output ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.type === "session" && typeof entry.id === "string") return entry.id;
    } catch {
      // Prime may emit ordinary diagnostics around JSON-mode output.
    }
  }
  throw new Error("Prime pin run did not emit a session header.");
}

function verifyWorkerConfiguration(routine, receipt) {
  const configured = configuredReceipt(routine);
  if (JSON.stringify(configured) !== JSON.stringify(receipt.configured)) {
    throw new Error("Routine configuration changed after the occurrence was claimed.");
  }
}

function verifyWorkerEnvironment(routine, receipt, env, cwd) {
  if (path.resolve(cwd) !== path.resolve(routine.cwd)) {
    throw new Error(`Routine worker cwd mismatch: expected=${routine.cwd} actual=${cwd}.`);
  }
  const expected = receipt.herdr;
  // Herdr's unnamed session is "default" and sets no HERDR_SESSION in its panes.
  const observedSession = String(env.HERDR_SESSION || "default");
  const observedWorkspace = String(env.HERDR_WORKSPACE_ID ?? "");
  const observedPane = String(env.HERDR_PANE_ID ?? "");
  if (
    observedSession !== expected.session
    || observedWorkspace !== expected.workspaceId
    || observedPane !== expected.paneId
  ) {
    throw new Error(
      `Routine worker Herdr mismatch: expected=${expected.session}/${expected.workspaceId}/${expected.paneId} actual=${observedSession}/${observedWorkspace}/${observedPane}.`,
    );
  }
}

function verifyPrimeProfile(profile, routine, selectedAccount) {
  const mismatches = [];
  if (profile.provider !== routine.provider) mismatches.push(`provider=${profile.provider}`);
  if (profile.model !== routine.model) mismatches.push(`model=${profile.model}`);
  if (profile.thinking !== routine.thinking) mismatches.push(`thinking=${profile.thinking}`);
  if (path.resolve(profile.cwd ?? "") !== path.resolve(routine.cwd)) mismatches.push(`cwd=${profile.cwd}`);
  if (!selectedAccount.keyBacked) {
    if (profile.binding !== selectedAccount.binding) mismatches.push(`binding=${profile.binding}`);
    if (
      selectedAccount.identityFingerprint
      && profile.identityFingerprint !== selectedAccount.identityFingerprint
    ) {
      mismatches.push(`identityFingerprint=${profile.identityFingerprint}`);
    }
  } else if (profile.binding !== null || profile.keyBacked !== true) {
    mismatches.push(`keyBacked=${profile.binding ?? profile.keyBacked}`);
  }
  if (mismatches.length) {
    throw new Error(`Prime pin mismatch: ${mismatches.join(", ")}.`);
  }
}

function readOwner(lockPath, token, fireKey) {
  const ownerPath = path.join(lockPath, "owner.json");
  if (!fs.existsSync(ownerPath)) throw new Error("Routine ownership is missing.");
  const owner = readJson(ownerPath);
  if (owner.token !== token || owner.fireKey !== fireKey) {
    throw new Error("Routine ownership token does not match.");
  }
  return owner;
}

function privateTimeout(context, key, fallback) {
  const value = context.routineTimeouts?.[key];
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function initialTurnTimeoutMs(context, routine) {
  return privateTimeout(context, "initialTurnMs", routine.timeLimitMinutes * 60_000);
}

// What kills a run often takes its terminal a moment later. Until the returned
// function is called, neither a termination signal nor output to a terminal
// that has gone ends the worker.
function surviveTermination(onSignal = () => {}) {
  const ignoreLostTerminal = () => {};
  const handlers = ["SIGTERM", "SIGHUP"].map((name) => [name, () => onSignal(name)]);
  for (const [name, handler] of handlers) process.on(name, handler);
  for (const stream of [process.stdout, process.stderr]) stream.on("error", ignoreLostTerminal);
  return () => {
    for (const [name, handler] of handlers) process.removeListener(name, handler);
    for (const stream of [process.stdout, process.stderr]) stream.removeListener("error", ignoreLostTerminal);
  };
}

// Nobody watches a scheduled run's terminal, so a run that stops short tells
// its owner through the routine's own command, which gets the message on stdin.
// Returns what happened for the receipt; a failed notice never changes the run.
async function notifyRoutineOwner({ context, routine, receipt, stopped }) {
  if (!routine.notifyCommand) return null;
  const [command, ...args] = routine.notifyCommand;
  const message = [
    `AI Manager: the scheduled agent ${routine.id} ${stopped
      ? "stopped before it finished"
      : "needs attention and is still open"}.`,
    `Reason: ${receipt.error ?? receipt.parked?.detail ?? receipt.outcome}`,
    `Started: ${receipt.actualStart}. Terminal: ${receipt.herdr?.title ?? "none"}.`,
    `Receipt on ${os.hostname()}: ${receipt.receiptPath}`,
    ...(stopped ? ["Work it started elsewhere, such as a build, may still be going. Check what it left unfinished."] : []),
  ].join("\n");
  const timeoutMs = privateTimeout(context, "notifyMs", NOTIFY_TIMEOUT_MS);
  let error = null;
  for (let attempt = 1; attempt <= NOTIFY_ATTEMPTS; attempt += 1) {
    try {
      const result = await runStreaming(command, args, {
        cwd: routine.cwd,
        env: context.env,
        stdinText: `${message}\n`,
        // `aim routine run --json` keeps stdout for its receipt.
        stdout: context.stderr ?? process.stderr,
        stderr: context.stderr ?? process.stderr,
        timeoutMs,
        abandonOnTimeout: true,
        // Its own session, so losing the run's terminal can't take it down too.
        detached: true,
      });
      if (result.status === 0 && !result.timedOut) return { status: "sent", attempts: attempt, at: new Date().toISOString() };
      error = result.timedOut
        ? `${command} took longer than ${timeoutMs}ms.`
        : `${command} exited ${result.status}: ${(result.stderr || result.stdout).trim()}`;
    } catch (caught) {
      error = caught;
    }
    if (attempt < NOTIFY_ATTEMPTS) await lifecycleSleep(context, NOTIFY_RETRY_MS);
  }
  context.stderr?.write?.(`AIM routine ${routine.id} could not tell its owner: ${safeError(error)}\n`);
  return { status: "failed", attempts: NOTIFY_ATTEMPTS, error: safeError(error), at: new Date().toISOString() };
}

function lifecycleSleep(context, milliseconds) {
  const sleepImpl = context.routineSleepImpl
    ?? ((delay) => new Promise((resolve) => setTimeout(resolve, delay)));
  return sleepImpl(milliseconds);
}

function startInteractiveAgent(command, args, { cwd, env, stdio = "inherit", spawnImpl = spawn } = {}) {
  const child = spawnImpl(command, args, {
    cwd,
    env,
    stdio,
    detached: false,
  });
  let running = true;
  const exit = new Promise((resolve) => {
    const finish = (value) => {
      if (!running) return;
      running = false;
      resolve(value);
    };
    child.once("error", (error) => finish({ code: 1, signal: null, error }));
    child.once("close", (code, signal) => finish({
      code: Number.isInteger(code) ? code : 1,
      signal: signal ?? null,
      error: null,
    }));
  });
  return {
    child,
    exit,
    isRunning: () => running,
    terminate(signal = "SIGTERM") {
      if (running) child.kill?.(signal);
    },
  };
}

async function waitForPromptAdmission({ context, sessionPath, baselineSha256, effectiveSha256, tui }) {
  const timeoutMs = privateTimeout(context, "promptAdmissionMs", PROMPT_ADMISSION_TIMEOUT_MS);
  const pollMs = privateTimeout(context, "pollMs", LIFECYCLE_POLL_MS);
  const deadline = Date.now() + timeoutMs;
  let lastReadError = null;
  const readPersistedPrompt = createPrimeSessionObserver(sessionPath, readLatestPrimeUserText);
  while (Date.now() < deadline) {
    try {
      const persisted = readPersistedPrompt();
      const persistedSha256 = persisted === null ? null : sha256(persisted);
      if (persistedSha256 === effectiveSha256) return persistedSha256;
      if (persistedSha256 !== null && persistedSha256 !== baselineSha256) {
        throw new Error("Prime persisted a different user message while admitting the routine prompt.");
      }
    } catch (error) {
      if (/different user message/.test(String(error?.message ?? ""))) throw error;
      lastReadError = error;
    }
    if (!tui.isRunning()) {
      const exited = await tui.exit;
      throw new Error(`Prime interactive TUI exited during prompt admission with code ${exited.code}.`);
    }
    await lifecycleSleep(context, pollMs);
  }
  const detail = lastReadError ? ` Last read error: ${safeError(lastReadError)}` : "";
  throw new Error(`Routine prompt admission was not proven within ${timeoutMs}ms.${detail}`);
}

async function waitForInitialTurnSettlement({ context, routine, sessionPath, effectiveSha256, tui }) {
  const timeoutMs = initialTurnTimeoutMs(context, routine);
  const pollMs = privateTimeout(context, "pollMs", LIFECYCLE_POLL_MS);
  const deadline = Date.now() + timeoutMs;
  let lastReadError = null;
  const readLatestTurn = createPrimeSessionObserver(sessionPath, readPrimeLatestTurn);
  while (Date.now() < deadline) {
    try {
      const turn = readLatestTurn();
      const userSha256 = turn.userText === null ? null : sha256(turn.userText);
      if (userSha256 !== effectiveSha256) {
        throw new Error("Prime active turn changed before the routine initial turn settled.");
      }
      const stopReason = turn.assistant?.stopReason;
      if (["stop", "length"].includes(stopReason)) {
        return { status: "idle", stopReason };
      }
      if (stopReason && stopReason !== "toolUse") {
        throw new Error(`Prime initial turn ended with stopReason=${stopReason}.`);
      }
    } catch (error) {
      if (/active turn changed|stopReason=/.test(String(error?.message ?? ""))) throw error;
      lastReadError = error;
    }
    if (!tui.isRunning()) {
      const exited = await tui.exit;
      throw new Error(`Prime interactive TUI exited before initial-turn settlement with code ${exited.code}.`);
    }
    await lifecycleSleep(context, pollMs);
  }
  const detail = lastReadError ? ` Last read error: ${safeError(lastReadError)}` : "";
  throw new Error(`Prime initial turn did not settle within ${timeoutMs}ms.${detail}`);
}

// The receipt reflects the latest turn end: the first idle turn is not the end
// of a job that is still waiting on its background agents.
function claudeTurnEndReceipt(event) {
  const jobStatus = event.jobStatus ?? null;
  const failed = event.type === "StopFailure";
  const outcome = failed || jobStatus?.state === "blocked"
    ? "needs_attention"
    : jobStatus?.state === "needs-input" ? "needs_input" : "completed";
  const error = failed
    ? `Claude turn failed: ${event.error ?? "unknown error"}.`
    : jobStatus?.state === "blocked" ? `Claude job blocked: ${jobStatus.detail ?? "no reason given"}.` : null;
  return {
    outcome, completedAt: event.at, needsAttention: outcome !== "completed", exitCode: outcome === "completed" ? 0 : 1, error,
    lastTurn: {
      endedAt: event.at, stopReason: event.type, jobStatus,
      backgroundTasks: event.backgroundTasks ?? null, sessionCrons: event.sessionCrons ?? null,
    },
  };
}

// An interrupted turn fires no Stop, so an open turn with no activity for the
// idle limit is treated as abandoned rather than held forever.
function claudeParkReason(lastTurnEnd, personJoined, turnOpen) {
  if ((lastTurnEnd.backgroundTasks ?? 0) > 0 || (lastTurnEnd.sessionCrons ?? 0) > 0) return "stuck";
  if (turnOpen) return personJoined ? "idle" : "quiet";
  if (lastTurnEnd.type === "StopFailure") return "failed";
  const state = lastTurnEnd.jobStatus?.state;
  if (personJoined) return state ?? "idle";
  return state ?? "quiet";
}

function claudeParkLimitMs(context, reason, personJoined) {
  const key = personJoined && reason !== "stuck" && reason !== "failed" ? "idle" : reason;
  return privateTimeout(context, `claudePark.${key}`, CLAUDE_PARK_AFTER_MS[key]);
}

function transcriptModifiedMs(transcriptPath) {
  try {
    return transcriptPath ? fs.statSync(transcriptPath).mtimeMs : 0;
  } catch {
    return 0;
  }
}

export async function executeRoutineWorker(context) {
  if (context.positional.length !== 5) {
    throw new Error("Invalid private routine worker invocation.");
  }
  const routineId = String(context.positional[2] ?? "");
  const fireKey = String(context.positional[3] ?? "");
  const token = String(context.positional[4] ?? "");
  const { routine } = readRoutineDefinition({ homeDir: context.homeDir, id: routineId });
  const receiptPath = receiptPathFor({ homeDir: context.homeDir, fireKey });
  const lockPath = lockPathFor({ homeDir: context.homeDir, routineId });
  const bootstrapLock = resolveAimgrRoutineBootstrapLockPath({ homeDir: context.homeDir });
  readOwner(lockPath, token, fireKey);
  let receipt = readJson(receiptPath);
  let bootstrapLease = null;
  let tui = null;
  let nativeTurn = null;
  let codexInvocation = null;
  let promptSubmissionStarted = false;
  let ownershipReleased = false;
  // Runs alongside the session, so a slow notice never delays reading or
  // closing it. The receipt gets the outcome as soon as it is known.
  let ownerTold = null;
  let stopSurviving = null;
  const tellOwner = async ({ stopped }) => {
    try {
      const ownerNotice = await notifyRoutineOwner({ context, routine, receipt, stopped });
      if (ownerNotice) receipt = writeReceipt(receiptPath, { ...receipt, ownerNotice });
    } catch (error) {
      context.stderr?.write?.(`AIM routine ${routineId} could not record its notice: ${safeError(error)}\n`);
    }
  };
  // Runs inside the signal handler: when a Space closes, Herdr force-kills this
  // worker half a second later, so the notice can't wait for the agent to stop.
  const recordKill = (reason) => {
    try {
      receipt = writeReceipt(receiptPath, {
        ...receipt,
        outcome: promptSubmissionStarted ? "needs_attention" : "failed_before_prompt",
        needsAttention: promptSubmissionStarted,
        exitCode: 1,
        completedAt: new Date().toISOString(),
        error: safeError(reason),
      });
    } catch (error) {
      context.stderr?.write?.(`AIM routine ${routineId} could not record its end: ${safeError(error)}\n`);
    }
    ownerTold ??= tellOwner({ stopped: true });
  };
  const releaseRoutineOwnership = () => {
    if (ownershipReleased) return;
    releaseOwnership(lockPath, token);
    ownershipReleased = true;
  };

  try {
    verifyWorkerConfiguration(routine, receipt);
    if (routine.agent === "codex") assertCodexMaintenanceClear();
    verifyWorkerEnvironment(routine, receipt, context.env, context.cwd ?? process.cwd());
    receipt = writeReceipt(receiptPath, {
      ...receipt,
      workerStartedAt: new Date().toISOString(),
      outcome: "waiting_for_bootstrap",
    });
    bootstrapLease = await acquireBootstrapLock(bootstrapLock, context.routineLockfileImpl);
    bootstrapLease.assertHealthy();
    if (routine.agent === "claude") {
      const promptSource = fs.readFileSync(routine.promptFile, "utf8");
      const effectivePrompt = promptSource.trim();
      if (!effectivePrompt || sha256(promptSource) !== receipt.prompt.sourceSha256
        || sha256(effectivePrompt) !== receipt.prompt.effectiveSha256) {
        throw new Error("Routine prompt changed after the occurrence was claimed.");
      }
      const sessionId = randomUUID();
      const eventsPath = receiptPath.replace(/\.json$/, ".claude.jsonl");
      const runSession = context.routineClaudeSessionImpl ?? runClaudeRoutineSession;
      let closeSpace = false;
      await runSession(context, { cwd: routine.cwd, model: routine.model, jobName: receipt.routineId, async runSession(launch) {
        const interactiveLaunch = prepareInteractiveClaudeRoutine({ launch, routine, sessionId, eventsPath });
        bootstrapLease.assertHealthy();
        await bootstrapLease.release();
        bootstrapLease = null;
        receipt = writeReceipt(receiptPath, {
          ...receipt,
          selectedAccount: { binding: launch.label, configDir: launch.configDir },
          claude: { sessionId, eventsPath, configDir: launch.configDir },
          outcome: "starting_claude",
          interactiveTui: { status: "starting", startedAt: new Date().toISOString(), sessionId },
        });
        let exited = false;
        // AIM stops a finished or abandoned session through the same cancellation
        // path as a lost lease, so the supervisor saves and the account is released.
        const parkController = new AbortController();
        const killController = new AbortController();
        let killedBy = null;
        const claudeSignal = AbortSignal.any([launch.signal, parkController.signal, killController.signal].filter(Boolean));
        const interactiveExit = Promise.resolve().then(() => (context.runClaudeCliImpl ?? runClaudeCli)({
          ...interactiveLaunch,
          launchKind: receipt.manual ? "manual_routine" : "scheduled_job",
          signal: claudeSignal, args: [...interactiveLaunch.args, "--", effectivePrompt],
        })).then((result) => { exited = true; return result; }, (error) => {
          exited = true;
          return { status: 1, error };
        });
        let settled = false;
        const readNewEvents = createClaudeRoutineEventReader(eventsPath);
        let observerError = null;
        const timeoutMs = initialTurnTimeoutMs(context, routine);
        const deadline = Date.now() + timeoutMs;
        let timedOut = false;
        let lastTurnEnd = null;
        let turnOpen = false;
        let personJoined = false;
        let lastEventMs = Date.now();
        let parked = null;
        const readLatestEvents = () => {
          for (const event of readNewEvents()) {
            if (event.sessionId !== sessionId) continue;
            lastEventMs = Date.now();
            if (event.type === "SessionStart") {
              receipt = writeReceipt(receiptPath, {
                ...receipt,
                claude: { ...receipt.claude, transcriptPath: event.transcriptPath, model: event.model ?? routine.model },
                interactiveTui: { ...receipt.interactiveTui, readyAt: event.at },
              });
            } else if (event.type === "UserPromptSubmit" && !promptSubmissionStarted
              && event.promptSha256 === receipt.prompt.effectiveSha256) {
              promptSubmissionStarted = true;
              receipt = writeReceipt(receiptPath, {
                ...receipt,
                claude: { ...receipt.claude, transcriptPath: event.transcriptPath },
                prompt: { ...receipt.prompt, admittedAt: event.at, submittedSha256: event.promptSha256 },
                outcome: "prompt_admitted",
              });
            } else if (event.type === "UserPromptSubmit" && settled) {
              // Later user messages and background notifications are normal
              // and never invalidate the original prompt. They open a turn.
              turnOpen = true;
              if (event.promptSource === "user" && !personJoined) {
                personJoined = true;
                receipt = writeReceipt(receiptPath, { ...receipt, personJoinedAt: event.at });
              }
            } else if (promptSubmissionStarted && ["Stop", "StopFailure"].includes(event.type)) {
              if (!settled) {
                settled = true;
                receipt = writeReceipt(receiptPath, {
                  ...receipt,
                  initialTurn: { status: event.type === "StopFailure" ? "error" : "idle", stopReason: event.type, settledAt: event.at },
                });
                releaseRoutineOwnership();
              }
              turnOpen = false;
              lastTurnEnd = event;
              receipt = writeReceipt(receiptPath, { ...receipt, ...claudeTurnEndReceipt(event) });
            }
          }
        };
        // An idle turn isn't the end: only a job that said it was done, with
        // nothing still running, lost nothing when it was killed.
        const finished = () => settled && claudeParkReason(lastTurnEnd, personJoined, turnOpen) === "done";
        stopSurviving = surviveTermination((name) => {
          if (exited || killedBy) return;
          try {
            readLatestEvents();
          } catch (error) {
            context.stderr?.write?.(`AIM routine observation failed: ${safeError(error)}.\n`);
          }
          killedBy = name;
          killController.abort();
          if (personJoined) return;
          // AIM was already closing the session, so its own reason stands.
          if (parked) {
            if (receipt.outcome !== "completed") ownerTold ??= tellOwner({ stopped: true });
          } else if (!finished()) recordKill(new Error(`Claude routine interrupted by ${name}.`));
        });
        try {
          receipt = writeReceipt(receiptPath, {
            ...receipt, interactiveTui: { ...receipt.interactiveTui, status: "live" },
          });
          for (;;) {
            readLatestEvents();
            if (exited) break;
            if (!killedBy && !settled && !timedOut && Date.now() >= deadline) {
              timedOut = true;
              receipt = writeReceipt(receiptPath, {
                ...receipt, outcome: "needs_attention", needsAttention: true,
                error: `Claude initial turn has not settled after ${timeoutMs}ms. The interactive session remains available.`,
              });
              ownerTold = tellOwner({ stopped: false });
            }
            if (!killedBy && settled && !parked && lastTurnEnd) {
              const reason = claudeParkReason(lastTurnEnd, personJoined, turnOpen);
              const limitMs = claudeParkLimitMs(context, reason, personJoined);
              const idleMs = Date.now() - Math.max(lastEventMs, transcriptModifiedMs(receipt.claude.transcriptPath));
              if (idleMs >= limitMs) {
                const detail = turnOpen ? null : lastTurnEnd.type === "StopFailure"
                  ? `Error: ${lastTurnEnd.error ?? "unknown"}.`
                  : lastTurnEnd.jobStatus?.detail ?? null;
                parked = { at: new Date().toISOString(), reason, idleMs, detail };
                const unfinished = reason === "quiet" || reason === "stuck";
                receipt = writeReceipt(receiptPath, {
                  ...receipt, parked,
                  ...(unfinished ? {
                    outcome: "needs_attention", needsAttention: true, exitCode: 1,
                    error: reason === "stuck"
                      ? `Claude waited ${Math.round(idleMs / 60_000)} min on background work with no activity.`
                      : `Claude went quiet for ${Math.round(idleMs / 60_000)} min without an AIM-JOB status line.`,
                  } : {}),
                });
                parkController.abort();
              }
            }
            await Promise.race([interactiveExit, lifecycleSleep(context, privateTimeout(context, "pollMs", LIFECYCLE_POLL_MS))]);
          }
        } catch (error) {
          observerError = error;
          try {
            receipt = writeReceipt(receiptPath, {
              ...receipt, outcome: "needs_attention", needsAttention: true,
              error: `Routine observation failed: ${safeError(error)}. The interactive session remains available.`,
            });
          } catch {
            // A receipt write failure must not terminate the user's Claude UI.
          }
          context.stderr?.write?.(`AIM routine observation failed: ${safeError(error)}. Claude remains interactive.\n`);
        }
        // Keep the account lease alive for the actual interactive process until
        // it exits: the job parks it above, or the user closes it.
        const ended = await interactiveExit;
        const failedExit = !parked && (ended?.status !== 0 || Boolean(ended?.signal));
        // The session can be killed without this worker being signalled.
        killedBy ??= !parked && !launch.signal?.aborted && ended?.signal !== "SIGINT" ? ended?.signal ?? null : null;
        const cutOff = Boolean(killedBy) && !parked && !personJoined && !finished();
        const needsAttention = !settled || receipt.needsAttention || failedExit;
        receipt = writeReceipt(receiptPath, {
          ...receipt,
          ...(settled ? {} : {
            outcome: promptSubmissionStarted ? "needs_attention" : "failed_before_prompt",
            initialTurn: { status: promptSubmissionStarted ? "uncertain" : "not_started", settledAt: new Date().toISOString() },
            error: safeError(observerError ?? ended?.error ?? new Error(killedBy
              ? `Claude routine interrupted by ${killedBy}.`
              : "Claude exited before the scheduled turn settled.")),
            completedAt: new Date().toISOString(),
          }),
          ...(settled && cutOff ? {
            outcome: "needs_attention", error: `Claude routine interrupted by ${killedBy}.`,
          } : {}),
          needsAttention, exitCode: needsAttention ? 1 : 0,
          interactiveTui: {
            ...receipt.interactiveTui, status: "exited", exitedAt: new Date().toISOString(),
            exitCode: ended?.status ?? 1, exitSignal: ended?.signal ?? null,
            ...(parked ? { stoppedBy: "aim" } : {}),
            ...(ended?.error ? { error: safeError(ended.error) } : {}),
          },
        });
        releaseRoutineOwnership();
        // Someone who typed into the session or pressed Ctrl-C already knows.
        const stoppedByPerson = !parked && !launch.signal?.aborted && !killedBy && ended?.signal === "SIGINT";
        if (receipt.outcome !== "completed" && !ownerTold && !personJoined && !stoppedByPerson) {
          ownerTold = tellOwner({ stopped: true });
        }
        if (parked) {
          context.stdout?.write?.(formatClaudeRoutineParkNotice({
            routineId: receipt.routineId, reason: parked.reason, detail: parked.detail,
            label: launch.label, sessionId, at: parked.at,
          }));
        }
        if (needsAttention) context.setExitCode(1);
        closeSpace = parked?.reason === "done" && !personJoined && !needsAttention;
        return { status: needsAttention ? 1 : 0, signal: null };
      } });
      await ownerTold;
      // Only after the account is handed back and the receipt is final.
      if (closeSpace) receipt = closeRoutineSpace({ routine, receiptPath, receipt, context });
      return receipt;
    }
    const account = selectAccount(routine, context);
    receipt = writeReceipt(receiptPath, {
      ...receipt,
      selectedAccount: account,
      outcome: "verifying_pin",
    });

    if (routine.agent === "codex") {
      const codexEnv = { ...context.env, CODEX_HOME: account.codexHome };
      // Routine auth comes from the AIM-selected file, including exec runs
      // launched from shells which also carry API credentials.
      delete codexEnv.CODEX_API_KEY;
      const promptSource = fs.readFileSync(routine.promptFile, "utf8");
      const effectivePrompt = promptSource.trim();
      if (!effectivePrompt || sha256(promptSource) !== receipt.prompt.sourceSha256
        || sha256(effectivePrompt) !== receipt.prompt.effectiveSha256) {
        throw new Error("Routine prompt changed after the occurrence was claimed.");
      }
      const eventsPath = receiptPath.replace(/\.json$/, ".codex.jsonl");
      const commonArgs = codexRoutineArgs(routine);
      const prepareCodexInvocation = context.prepareCodexNativeInvocationImpl ?? prepareCodexNativeInvocation;
      codexInvocation = await prepareCodexInvocation({ prepared: account.prepared, homeDir: context.homeDir,
        cwd: routine.cwd, env: codexEnv,
        args: [...commonArgs, "exec", "--json", "--color", "never", "--skip-git-repo-check", "-"],
      });
      receipt = writeReceipt(receiptPath, {
        ...receipt,
        codex: { sessionId: null, eventsPath, codexHome: account.codexHome },
        outcome: "starting_codex",
      });
      let killedBy = null;
      stopSurviving = surviveTermination((name) => { killedBy ??= name; });
      nativeTurn = startCodexRoutineTurn({
        // Ctrl-C comes from someone who already knows.
        onKill: (reason) => { if (!/interrupted by SIGINT/.test(reason.message)) recordKill(reason); },
        command: codexInvocation.command,
        args: codexInvocation.args,
        cwd: codexInvocation.cwd,
        env: codexInvocation.env,
        stdio: ["pipe", "pipe", "pipe", codexInvocation.environmentFd],
        prompt: effectivePrompt,
        eventsPath,
        stdout: context.stdout,
        stderr: context.stderr ?? process.stderr,
        spawnImpl: context.spawnImpl,
        timeoutMs: initialTurnTimeoutMs(context, routine),
        killGraceMs: privateTimeout(context, "killGraceMs", 5_000),
        onEvent(event) {
          if (event.type === "thread.started") {
            receipt = writeReceipt(receiptPath, {
              ...receipt,
              codex: { ...receipt.codex, sessionId: event.thread_id },
            });
          } else if (event.type === "turn.started") {
            promptSubmissionStarted = true;
            receipt = writeReceipt(receiptPath, {
              ...receipt,
              prompt: { ...receipt.prompt, admittedAt: new Date().toISOString(), stdinSha256: sha256(effectivePrompt) },
              outcome: "prompt_admitted",
            });
          }
        },
      });
      codexInvocation.closeEnvironment();
      const ready = await nativeTurn.ready;
      bootstrapLease.assertHealthy();
      await bootstrapLease.release();
      bootstrapLease = null;
      const result = await nativeTurn.result;
      if (ready.error || result.error) throw ready.error ?? result.error;
      receipt = writeReceipt(receiptPath, {
        ...receipt,
        codex: { ...receipt.codex, usage: result.usage },
        initialTurn: { status: "idle", stopReason: "turn.completed", settledAt: new Date().toISOString() },
        outcome: "completed",
        completedAt: new Date().toISOString(),
        exitCode: 0,
        needsAttention: false,
        interactiveTui: killedBy ? null : { status: "starting", startedAt: new Date().toISOString(), sessionId: result.sessionId },
      });
      releaseRoutineOwnership();
      // Killed just after the job finished: nothing was lost, so just end.
      if (killedBy) return receipt;
      stopSurviving();
      stopSurviving = null;
      // Read the thread from its current end, so only turns after the job count.
      const readNewRolloutEvents = openCodexRolloutTail(account.codexHome, result.sessionId);
      // Resume by exact ID with no prompt, so opening the TUI never executes
      // the scheduled task a second time. Keep it as a child of the pane shell
      // and pinned to the initial turn's immutable artifact set so an in-flight
      // AIM/Codex upgrade mid-routine cannot skew the resume helper revision.
      const initialArtifactSet = codexInvocation.artifact?.artifactSet ?? codexEnv.AIMGR_CODEX_ARTIFACT_SET;
      await codexInvocation.close();
      const resumeCodexEnv = initialArtifactSet
        ? { ...codexEnv, AIMGR_CODEX_ARTIFACT_SET: initialArtifactSet }
        : codexEnv;
      codexInvocation = await prepareCodexInvocation({ prepared: account.prepared, homeDir: context.homeDir,
        cwd: routine.cwd, env: resumeCodexEnv, args: [...commonArgs, "resume", result.sessionId] });
      try {
        tui = startInteractiveAgent(codexInvocation.command, codexInvocation.args, {
          cwd: codexInvocation.cwd, env: codexInvocation.env,
          stdio: ["inherit", "inherit", "inherit", codexInvocation.environmentFd], spawnImpl: context.spawnImpl,
        });
      } finally { codexInvocation.closeEnvironment(); }
      receipt = writeReceipt(receiptPath, {
        ...receipt,
        interactiveTui: { ...receipt.interactiveTui, status: "live" },
      });
      const followUp = await watchCodexFollowUp({ context, tui, readNewRolloutEvents });
      if (followUp.outcome === "joined") {
        receipt = writeReceipt(receiptPath, { ...receipt, personJoinedAt: followUp.at });
      }
      const tuiExit = await tui.exit;
      const stoppedByAim = followUp.outcome === "stopped";
      receipt = writeReceipt(receiptPath, {
        ...receipt,
        interactiveTui: {
          ...receipt.interactiveTui, status: "exited", exitedAt: new Date().toISOString(),
          exitCode: tuiExit.code, exitSignal: tuiExit.signal, followUp: followUp.outcome,
          ...(stoppedByAim ? { stoppedBy: "aim", stoppedAt: followUp.at } : {}),
          ...(tuiExit.error ? { error: safeError(tuiExit.error) } : {}),
        },
      });
      if (tuiExit.code !== 0 && !stoppedByAim) {
        receipt = writeReceipt(receiptPath, { ...receipt, needsAttention: true, error: "Codex task completed, but interactive resume failed." });
        context.setExitCode(1);
      }
      if (stoppedByAim) receipt = closeRoutineSpace({ routine, receiptPath, receipt, context });
      return receipt;
    }

    const launcher = context.primeLauncher ?? resolvePrimeLauncher({ env: context.env });
    // Print pins use Prime's process-owned frontend so they cannot replace a
    // separate busy interactive daemon. The resumed product process below is a
    // normal inherited-TTY interactive client.
    const primeEnv = {
      ...context.env,
      PRIME_AGENT_INTERNAL_LEGACY_OWNED_WORKER_FRONTEND: "1",
    };
    const sessionDir = resolvePrimeSessionDir({ homeDir: context.homeDir, env: primeEnv });
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const pinInvocation = preparePrimeInvocation({
      command: launcher,
      args: [
        "--provider",
        routine.provider,
        "--model",
        routine.model,
        "--thinking",
        routine.thinking,
        "--cwd",
        routine.cwd,
        "--session-dir",
        sessionDir,
        "--no-tools",
        "--print",
        "--mode",
        "json",
        "--",
        PIN_PROMPT,
      ],
    });
    const pinResult = await runStreaming(pinInvocation.command, pinInvocation.args, {
      cwd: routine.cwd,
      env: primeEnv,
      stdout: context.stdout,
      stderr: context.stderr ?? process.stderr,
      spawnImpl: context.spawnImpl,
      timeoutMs: PIN_TIMEOUT_MS,
    });
    if (pinResult.timedOut) throw new Error(`Prime pin run exceeded ${PIN_TIMEOUT_MS}ms.`);
    if (pinResult.status !== 0) {
      throw new Error(`Prime pin run exited ${pinResult.status}.`);
    }
    const sessionId = parsePrintedSessionId(pinResult.stdout);
    const profile = readPrimeSessionProfile({
      selector: sessionId,
      homeDir: context.homeDir,
      env: primeEnv,
      cwd: routine.cwd,
      requireThinking: true,
      allowKeyBackedProvider: isPrimeKeyBackedProvider(routine.provider),
    });
    verifyPrimeProfile(profile, routine, receipt.selectedAccount);
    bootstrapLease.assertHealthy();
    receipt = writeReceipt(receiptPath, {
      ...receipt,
      observed: {
        provider: profile.provider,
        model: profile.model,
        thinking: profile.thinking,
        cwd: profile.cwd,
        herdrSession: receipt.herdr.session,
        spaceTitle: receipt.herdr.title,
      },
      prime: {
        sessionId: profile.sessionId,
        sessionPath: profile.sessionPath,
        binding: profile.binding,
        identityFingerprint: profile.identityFingerprint,
      },
      outcome: "pin_verified",
    });

    const promptSource = fs.readFileSync(routine.promptFile, "utf8");
    const effectivePrompt = promptSource.trim();
    const sourceSha256 = sha256(promptSource);
    const effectiveSha256 = sha256(effectivePrompt);
    if (
      !effectivePrompt
      || sourceSha256 !== receipt.prompt.sourceSha256
      || effectiveSha256 !== receipt.prompt.effectiveSha256
    ) {
      throw new Error("Routine prompt changed after the occurrence was claimed.");
    }
    const baselinePrompt = readLatestPrimeUserText(profile.sessionPath);
    const baselineSha256 = baselinePrompt === null ? null : sha256(baselinePrompt);

    promptSubmissionStarted = true;
    receipt = writeReceipt(receiptPath, {
      ...receipt,
      prompt: {
        ...receipt.prompt,
        submissionStartedAt: new Date().toISOString(),
      },
      interactiveTui: {
        status: "starting",
        startedAt: new Date().toISOString(),
        readyAt: null,
        sessionPath: profile.sessionPath,
        exitedAt: null,
        exitCode: null,
        exitSignal: null,
      },
      outcome: "starting_interactive_tui",
    });
    const interactiveInvocation = preparePrimeInvocation({
      command: launcher,
      args: [
        "--cwd",
        routine.cwd,
        "--session-dir",
        sessionDir,
        "--resume",
        profile.sessionPath,
        "--",
        effectivePrompt,
      ],
    });
    tui = startInteractiveAgent(interactiveInvocation.command, interactiveInvocation.args, {
      cwd: routine.cwd,
      env: primeEnv,
      spawnImpl: context.spawnImpl,
    });
    const persistedSha256 = await waitForPromptAdmission({
      context,
      sessionPath: profile.sessionPath,
      baselineSha256,
      effectiveSha256,
      tui,
    });
    const liveProfile = readPrimeSessionProfile({
      selector: profile.sessionPath,
      homeDir: context.homeDir,
      env: primeEnv,
      cwd: routine.cwd,
      requireThinking: true,
      allowKeyBackedProvider: isPrimeKeyBackedProvider(routine.provider),
    });
    verifyPrimeProfile(liveProfile, routine, receipt.selectedAccount);
    if (liveProfile.sessionId !== profile.sessionId) {
      throw new Error("Prime interactive TUI wrote the prompt to a different session ID.");
    }
    receipt = writeReceipt(receiptPath, {
      ...receipt,
      prompt: {
        ...receipt.prompt,
        admittedAt: new Date().toISOString(),
        persistedSha256,
      },
      interactiveTui: {
        ...receipt.interactiveTui,
        status: "live",
        readyAt: new Date().toISOString(),
        sessionPath: liveProfile.sessionPath,
      },
      outcome: "prompt_admitted",
    });
    bootstrapLease.assertHealthy();
    await bootstrapLease.release();
    bootstrapLease = null;

    const settlement = await waitForInitialTurnSettlement({
      context,
      routine,
      sessionPath: liveProfile.sessionPath,
      effectiveSha256,
      tui,
    });
    const finalProfile = readPrimeSessionProfile({
      selector: liveProfile.sessionPath,
      homeDir: context.homeDir,
      env: primeEnv,
      cwd: routine.cwd,
      requireThinking: true,
      allowKeyBackedProvider: isPrimeKeyBackedProvider(routine.provider),
    });
    verifyPrimeProfile(finalProfile, routine, receipt.selectedAccount);
    const finalPrompt = readLatestPrimeUserText(finalProfile.sessionPath);
    const finalPersistedSha256 = finalPrompt === null ? null : sha256(finalPrompt);
    if (finalPersistedSha256 !== effectiveSha256) {
      throw new Error("Persisted Prime prompt hash does not match the configured prompt file.");
    }

    receipt = writeReceipt(receiptPath, {
      ...receipt,
      observed: {
        ...receipt.observed,
        provider: finalProfile.provider,
        model: finalProfile.model,
        thinking: finalProfile.thinking,
        cwd: finalProfile.cwd,
      },
      prime: {
        sessionId: finalProfile.sessionId,
        sessionPath: finalProfile.sessionPath,
        binding: finalProfile.binding,
        identityFingerprint: finalProfile.identityFingerprint,
      },
      prompt: {
        ...receipt.prompt,
        persistedSha256: finalPersistedSha256,
      },
      initialTurn: {
        status: settlement.status,
        stopReason: settlement.stopReason,
        settledAt: new Date().toISOString(),
      },
      outcome: "completed",
      completedAt: new Date().toISOString(),
      exitCode: 0,
      needsAttention: false,
    });
    releaseRoutineOwnership();

    const tuiExit = await tui.exit;
    receipt = writeReceipt(receiptPath, {
      ...receipt,
      interactiveTui: {
        ...receipt.interactiveTui,
        status: "exited",
        exitedAt: new Date().toISOString(),
        exitCode: tuiExit.code,
        exitSignal: tuiExit.signal,
      },
    });
    return receipt;
  } catch (error) {
    if (!tui?.isRunning()) stopSurviving ??= surviveTermination();
    if (nativeTurn) {
      nativeTurn.stop(error);
      await nativeTurn.result;
    }
    const needsAttention = promptSubmissionStarted;
    receipt = writeReceipt(receiptPath, {
      ...receipt,
      initialTurn: receipt.initialTurn ?? {
        status: needsAttention ? "uncertain" : "not_started",
        settledAt: new Date().toISOString(),
      },
      outcome: receipt.initialTurn?.status === "idle" ? "completed" : needsAttention ? "needs_attention" : "failed_before_prompt",
      completedAt: receipt.completedAt ?? new Date().toISOString(),
      error: safeError(error),
      exitCode: 1,
      needsAttention,
    });
    context.setExitCode(1);
    if (bootstrapLease) {
      try {
        await bootstrapLease.release();
        bootstrapLease = null;
      } catch {
        // The receipt is authoritative; a compromised lease stays visible.
      }
    }
    releaseRoutineOwnership();
    // Ctrl-C comes from someone at the run's own terminal, who already knows. Any
    // other signal can come from something that never meant to stop this run. A
    // finished job whose follow-up terminal failed did its work.
    if (receipt.outcome !== "completed" && !/interrupted by SIGINT/.test(receipt.error)) {
      ownerTold ??= tellOwner({ stopped: !tui?.isRunning() });
    }
    if (tui) {
      const promptAdmitted = Boolean(receipt.prompt?.admittedAt);
      if (!promptAdmitted) {
        tui.terminate();
      } else {
        context.stderr?.write?.(`AIM routine ${routineId} needs attention; leaving its ${routine.agent} TUI alive.\n`);
      }
      const tuiExit = await tui.exit;
      receipt = writeReceipt(receiptPath, {
        ...receipt,
        interactiveTui: {
          ...receipt.interactiveTui,
          status: "exited",
          exitedAt: new Date().toISOString(),
          exitCode: tuiExit.code,
          exitSignal: tuiExit.signal,
        },
      });
    }
    throw error;
  } finally {
    try { if (codexInvocation) await codexInvocation.close(); }
    finally { if (bootstrapLease) {
      try {
        await bootstrapLease.release();
      } catch {
        // The terminal receipt already records the primary failure. A remaining
        // proper-lockfile lock is intentionally left for manual inspection.
      }
    }
    releaseRoutineOwnership();
    // Last, so a slow notice holds nothing another run needs.
    await ownerTold;
    stopSurviving?.();
    }
  }
}

export async function handleRoutineCommand(context) {
  const command = context.positional[1];
  if (command === "run") return launchRoutineOccurrence(context);
  if (command === "__execute") return executeRoutineWorker(context);
  throw new Error("Usage: aim routine run <id> [--manual] [--json]");
}
