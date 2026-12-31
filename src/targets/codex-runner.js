import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareCodexNativeInvocation } from "../privacy/codex-native-invocation.js";
import { codexArguments } from "../privacy/codex-arguments.js";
import { superviseCodexAppServerStdio } from "../io/codex-app-server-stdio.js";
import { captureHelperLaunch, codexSessionsDirSignature, discoverCodexProcessSessions, resolveSessionOwner, writeSessionOwner } from "../session-owner.js";
import { captureLaunch, createLaunchObserver, PROBE_ATTEMPT_ID, REMOTE_LAUNCH_CONTEXT } from "../launch-evidence.js";
import { isCodexSessionId } from "./codex-rollout.js";
import { sessionSkills, withSkillNames } from "../cli/commands/pod-skills.js";

// The skill list Pod Base gives a session outside an agent's folder. A new session is told once which other skills
// there are, because Codex can't list one by name only.
function withSessionSkills(args, parsed, { homeDir, env, modelOnly }) {
  const action = parsed.execSubcommand ?? parsed.command;
  const continuing = ["resume", "fork"].includes(action);
  if (modelOnly || parsed.inspection || !(continuing || [null, "exec", "e", "review"].includes(action))) return { args, env };
  const skills = sessionSkills({ runtime: "codex", homeDir, cwd: parsed.cwd, env });
  const sets = key => parsed.config.some(value => value.split("=", 1)[0].trim() === key);
  const chosen = skills?.args && !sets("skills.config") ? skills.args : [];
  const note = chosen.length && skills.note && !continuing && !sets("developer_instructions")
    ? ["-c", `developer_instructions=${JSON.stringify(skills.note)}`] : [];
  return { args: [...chosen, ...note, ...args], env: withSkillNames(env, skills?.names) };
}

function configDefinesBrowserOsNeo(homeDir, prepared) {
  const candidates = [
    prepared?.codexHome ? path.join(prepared.codexHome, "config.toml") : null,
    path.join(homeDir ?? os.homedir(), ".codex", "config.toml"),
  ].filter(Boolean);
  for (const file of new Set(candidates)) {
    try {
      const text = fs.readFileSync(file, "utf8");
      if (/^\s*\[mcp_servers\.(?:browseros-neo|"browseros-neo"|'browseros-neo')\]/m.test(text)) {
        return true;
      }
    } catch {
      // Missing or unreadable config.toml means browseros-neo is not configured there.
    }
  }
  return false;
}

function relatedToWork(parent, observed, attached) {
  const visited = new Set();
  while (!attached.has(parent)) {
    if (visited.has(parent) || !observed.has(parent)) return false;
    visited.add(parent);
    parent = observed.get(parent).parentThreadId;
  }
  return true;
}

export async function runCodexInteractive({
  homeDir,
  cwd = process.cwd(),
  env = process.env,
  parentLaunchEnv = env,
  args = [],
  prepared,
  modelOnly = false,
  spawnImpl = spawn,
  prepareInvocation = prepareCodexNativeInvocation,
  stdin = process.stdin,
  stdout = process.stdout,
  resumeFreshThreadId = null,
  ownerFlushIntervalMs = 2000,
  growthCheckIntervalMs = 30_000,
  discoverProcessSessions = discoverCodexProcessSessions,
  beforeNativeSpawn,
  nativeSpawnDeadlineMs,
  onNativeUnsubmitted,
  onNativeSession,
} = {}) {
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
    throw new Error("Codex launch arguments must be strings.");
  }
  const parsed = codexArguments(args, { cwd, ownedAppServer: true });
  const ownedAppServer = parsed.command === "app-server";
  // Non-interactive builder runs (`codex exec`) never inherit BrowserOS neo MCP tools (which drive Amir's
  // interactive Work browser profile) and default to headless/muted unless explicitly overridden (B-443, B-445).
  // Only inject `-c mcp_servers.browseros-neo.enabled=false` when user config is loaded and actually defines
  // `browseros-neo`; otherwise Codex rejects an enabled-only table with no command/url.
  const isExec = parsed.command === "exec" || parsed.command === "e";
  const ignoresUserConfig = parsed.ignoreUserConfig === true;
  const hasBrowserOsOverride = args.some((arg) => arg.includes("mcp_servers.browseros-neo"));
  const listed = withSessionSkills(args, parsed, { homeDir: homeDir ?? os.homedir(), env, modelOnly });
  const effectiveArgs = !modelOnly && isExec && !ignoresUserConfig && !hasBrowserOsOverride && configDefinesBrowserOsNeo(homeDir, prepared)
    ? ["-c", "mcp_servers.browseros-neo.enabled=false", ...listed.args]
    : listed.args;
  const effectiveEnv = isExec
    ? { PLAYWRIGHT_HEADLESS: "1", CHROMIUM_MUTE_AUDIO: "1", ...listed.env }
    : { ...listed.env };
  const vendorEnv = { ...effectiveEnv };
  delete vendorEnv[REMOTE_LAUNCH_CONTEXT];
  delete vendorEnv[PROBE_ATTEMPT_ID];
  const onError = error => process.stderr.write(`[aim] Codex settings reload failed: ${error.message}\n`);
  const invocation = await prepareInvocation({ prepared, homeDir, cwd, env: vendorEnv, args: effectiveArgs, ownedAppServer, modelOnly,
    onWarning: warning => process.stderr.write(`[aim] Codex settings conflict in ${warning.source}; preserved alternative: ${warning.recovery}\n`),
    onError,
    onNotice: message => process.stderr.write(`[aim] ${message}\n`),
  });
  const codexHomeForOwner = invocation.prepared?.codexHome ?? invocation.environment?.CODEX_HOME
    ?? invocation.env?.CODEX_HOME ?? prepared?.codexHome ?? path.join(homeDir ?? os.homedir(), ".codex");
  const collectOwner = ownerFlushIntervalMs > 0 && !parsed.inspection && resolveSessionOwner(effectiveEnv);
  const seenCodexSessions = new Set();
  const resumeSelector = parsed.command === "resume" ? parsed.positionals[0]
    : isExec && parsed.execSubcommand === "resume" ? parsed.positionals[1]
    : null;
  const requestedResumeId = isCodexSessionId(resumeSelector) ? resumeSelector.toLowerCase() : null;
  const resuming = parsed.command === "resume" || parsed.execSubcommand === "resume";
  const forking = parsed.command === "fork" || parsed.execSubcommand === "fork";
  const terminal = Boolean(!isExec && parsed.command !== "review" && !ownedAppServer && stdin?.isTTY && stdout?.isTTY);
  const trackLaunch = ownerFlushIntervalMs > 0 && !parsed.inspection &&
    [null, "exec", "e", "review", "resume", "fork", "app-server"].includes(parsed.command);
  let child;
  let launchedAtMs, helperLaunch, workAssignment, workRoot;
  let observeLaunch;
  const workThreads = new Map();
  let lastSessionsSig = null;
  let nativeSessionRecorded = false;
  const managedLaunchId = nativeSpawnDeadlineMs === undefined ? null : randomUUID();
  let accountRollout;
  let lastFullCheckMs = 0;
  const lastSeen = new Map();
  // lsof can't read a process that has ended. Its last check reads the size of each file it was seen holding.
  const lastSeenSessions = () => ({ pending: false, sessions: [...lastSeen.values()].map(session => {
    const stat = session.nativeFile && fs.statSync(session.nativeFile.path, { throwIfNoEntry: false });
    return stat && `${stat.dev}:${stat.ino}` === session.nativeFile.fileId
      ? { ...session, nativeFile: { ...session.nativeFile, bytes: stat.size } } : session;
  }) });
  const flushOwnedCodexSessions = ({ ended = false } = {}) => {
    if (ended ? !nativeSessionRecorded
      : !Number.isInteger(child.pid) || child.pid <= 0 || child.exitCode != null || child.signalCode != null) return;
    try {
      const currentSig = codexSessionsDirSignature(codexHomeForOwner);
      const awaitingFreshCopy = resumeFreshThreadId && !seenCodexSessions.has(resumeFreshThreadId);
      const observedSize = accountRollout && fs.statSync(accountRollout.path, { throwIfNoEntry: false })?.size;
      const grown = observedSize > accountRollout?.bytes || [...workThreads].some(([id, file]) =>
        id !== workRoot?.sessionId && fs.statSync(file.path, { throwIfNoEntry: false })?.size > file.bytes);
      // Each full check runs lsof, so files that only grew wait for the next one due.
      if (!ended && seenCodexSessions.size > 0 && !awaitingFreshCopy && (!onNativeSession || nativeSessionRecorded) &&
          currentSig === lastSessionsSig && (!grown || Date.now() - lastFullCheckMs < growthCheckIntervalMs)) return;
      const { sessions, pending } = ended ? lastSeenSessions()
        : discoverProcessSessions(child.pid, codexHomeForOwner, { resuming });
      lastFullCheckMs = Date.now();
      for (const session of sessions) lastSeen.set(session.sessionId, session);
      for (const { sessionId, parentThreadId, createdAtMs, rolloutStem, cwd: nativeCwd, nativeFile } of sessions) {
        const requestedResume = sessionId === requestedResumeId;
        const mintedHere = requestedResume && sessionId === resumeFreshThreadId;
        const ordinaryResume = !mintedHere && resuming && (requestedResume || (!requestedResumeId && !parentThreadId));
        if (mintedHere || ordinaryResume || createdAtMs > launchedAtMs) {
          observeLaunch?.({ sessionId, bindingEvidence: "codex_rollout_fd",
            parentThreadId: ordinaryResume || mintedHere || forking ? null : parentThreadId,
            fileId: nativeFile?.fileId, rolloutStem, createdAtMs,
            pid: !ownedAppServer && (ordinaryResume || mintedHere || forking || !parentThreadId) ? child.pid : undefined,
            operation: mintedHere ? "resume_fresh" : ordinaryResume ? "resume" : forking ? "fork" : "start",
          });
        }
        if (!collectOwner) {
          seenCodexSessions.add(sessionId);
          continue;
        }
        if (workAssignment && parentThreadId) continue;
        const extendsAccount = accountRollout?.sessionId === sessionId &&
          nativeFile?.fileId === accountRollout.fileId && nativeFile.bytes > accountRollout.bytes;
        if (seenCodexSessions.has(sessionId) && !extendsAccount) continue;
        // Ordinary resumes do not establish the original launch. The launcher
        // can prove creation of the exact new ID it minted for resume-fresh.
        if (!mintedHere && (createdAtMs <= launchedAtMs || requestedResume)) {
          seenCodexSessions.add(sessionId);
          continue;
        }
        const ownerEnv = parentThreadId
          ? { ...effectiveEnv, PD_PARENT_SESSION_ID: parentThreadId, PD_PARENT_RUNTIME: "codex", PD_LAUNCH_KIND: "subagent" }
          : effectiveEnv;
        const managedWorkRoot = managedLaunchId && nativeFile && !parentThreadId && !requestedResume &&
          nativeCwd === invocation.cwd && (!nativeSessionRecorded || extendsAccount);
        const receipt = writeSessionOwner({
          homeDir: homeDir ?? os.homedir(),
          runtime: "codex",
          sessionId,
          env: ownerEnv,
          helperLaunch: parentThreadId ? null : helperLaunch,
          cwd: nativeCwd ?? invocation.cwd,
          bindingEvidence: "codex_rollout_fd",
          rolloutStem,
          ...(managedWorkRoot ? { workAccount: { label: prepared.label, launchId: managedLaunchId,
            createdAtMs, fileId: nativeFile.fileId, bytes: nativeFile.bytes } } : {}),
        });
        if (managedWorkRoot && receipt) accountRollout = { ...nativeFile, sessionId };
        if (onNativeSession && !nativeSessionRecorded && !parentThreadId && !requestedResume) {
          nativeSessionRecorded = onNativeSession({ sessionId, cwd: nativeCwd, createdAtMs }) === true;
          if (!nativeSessionRecorded) continue;
          if (workAssignment && managedWorkRoot && receipt) {
            workRoot = { sessionId, createdAtMs, fileId: nativeFile.fileId };
            workThreads.set(sessionId, nativeFile);
          }
        }
        if (receipt) seenCodexSessions.add(sessionId);
      }
      // A numeric PID never establishes a helper's assignment. The scan uses
      // writable descriptors of our held direct child, and each attachment
      // still requires the exact confirmed root on that same child.
      if (workRoot && sessions.some(session => session.sessionId === workRoot.sessionId &&
          session.createdAtMs === workRoot.createdAtMs && session.nativeFile?.fileId === workRoot.fileId)) {
        const observed = new Map(sessions.filter(session => session.parentThreadId && session.nativeFile &&
          session.createdAtMs >= workRoot.createdAtMs).map(session => [session.sessionId, session]));
        for (const session of observed.values()) {
          const saved = workThreads.get(session.sessionId);
          if ((saved && (saved.fileId !== session.nativeFile.fileId || saved.bytes >= session.nativeFile.bytes)) ||
              !relatedToWork(session.parentThreadId, observed, workThreads)) continue;
          const receipt = writeSessionOwner({
            homeDir: homeDir ?? os.homedir(), runtime: "codex", sessionId: session.sessionId,
            env: { ...effectiveEnv, PD_PARENT_SESSION_ID: session.parentThreadId, PD_PARENT_RUNTIME: "codex",
              PD_LAUNCH_KIND: "subagent" },
            cwd: session.cwd ?? invocation.cwd, bindingEvidence: "codex_rollout_fd", rolloutStem: session.rolloutStem,
            workAssignment: { ...workAssignment, root_session_id: workRoot.sessionId,
              process_launch_id: managedLaunchId, root_file_id: workRoot.fileId, file_id: session.nativeFile.fileId },
            workAccount: { label: prepared.label, launchId: managedLaunchId, createdAtMs: session.createdAtMs,
              fileId: session.nativeFile.fileId, bytes: session.nativeFile.bytes },
          });
          if (receipt) workThreads.set(session.sessionId, session.nativeFile);
        }
      }
      // Opening the file can precede its native header by an arbitrary amount.
      // Recheck the descriptors while any header is missing.
      lastSessionsSig = pending ? null : currentSig;
    } catch { /* Ownership collection must not interrupt Codex. */ }
  };
  let spawnAttempted = false;
  try {
    invocation.beforeSpawn?.();
    if (beforeNativeSpawn) workAssignment = await beforeNativeSpawn();
    launchedAtMs = Date.now();
    helperLaunch = captureHelperLaunch(effectiveEnv, launchedAtMs);
    if (nativeSpawnDeadlineMs !== undefined && Date.now() >= nativeSpawnDeadlineMs) {
      throw Object.assign(new Error("The Work reservation expired before native launch."), { code: "WORK_RESERVATION_EXPIRED" });
    }
    spawnAttempted = true;
    child = spawnImpl(invocation.command, invocation.args, {
      cwd: invocation.cwd, env: invocation.env,
      stdio: ownedAppServer ? ["pipe", "pipe", "inherit", invocation.environmentFd] : ["inherit", "inherit", "inherit", invocation.environmentFd], shell: false,
    });
  } catch (error) {
    try {
      if (!spawnAttempted) await onNativeUnsubmitted?.();
    } finally { await invocation.close(); }
    throw error;
  } finally { invocation.closeEnvironment(); }
  if (child?.error) { await invocation.close(); throw child.error; }
  if (!child || typeof child.once !== "function") {
    await invocation.close();
    throw new Error("Codex launch did not return a process handle.");
  }
  if (trackLaunch && !ownedAppServer) {
    // A shared app server can run requests for different callers. Its
    // initiating shell and work do not describe its individual threads.
    observeLaunch = createLaunchObserver(captureLaunch({
      runtime: "codex", homeDir, launchedAtMs, terminal,
      mode: terminal ? "interactive" : "headless",
      env: { ...effectiveEnv, ...(workAssignment?.work ? { PD_FOR: workAssignment.work } : {}) },
      parentEnv: parentLaunchEnv,
    }));
  }
  const transport = ownedAppServer ? superviseCodexAppServerStdio({ input: stdin, output: stdout, child,
    entry: invocation.entries.at(-1), flush: invocation.flushSettings, onError,
    defaultApprovalPolicy: invocation.defaultApprovalPolicy,
    settingsDir: invocation.entries.at(-1)?.origin
      ? path.dirname(invocation.entries.at(-1).origin)
      : (invocation.prepared?.sharedHome ?? codexHomeForOwner),
    onThread({ sessionId, operation, requestedAtMs }) {
      // One server can accept requests from several callers. Its native
      // response names the executing thread, while its shell proves no caller.
      createLaunchObserver(captureLaunch({ runtime: "codex", homeDir, env: {}, mode: "service",
        serviceName: "codex_app_server", operation, launchedAtMs: requestedAtMs
      }))({ sessionId, bindingEvidence: "codex_app_server_response" });
    },
  }) : null;
  let ownerTimer = null;
  let fastPollsRemaining = 8;
  const scheduleOwnerPoll = () => {
    if (!collectOwner && !observeLaunch) return;
    const delay = fastPollsRemaining > 0 && seenCodexSessions.size === 0
      ? Math.min(250, ownerFlushIntervalMs)
      : ownerFlushIntervalMs;
    ownerTimer = setTimeout(() => {
      ownerTimer = null;
      if (fastPollsRemaining > 0) fastPollsRemaining -= 1;
      flushOwnedCodexSessions();
      scheduleOwnerPoll();
    }, delay);
    ownerTimer.unref?.();
  };
  scheduleOwnerPoll();
  let unsubmitted = false;
  try { return await new Promise((resolve, reject) => {
    let spawned = false;
    if (onNativeUnsubmitted) child.once("spawn", () => { spawned = true; });
    child.once("error", error => {
      // Node reports a failed spawn before its `spawn` event and without a
      // PID. A provider failure or an uncertain child handle retains the claim.
      unsubmitted = !!onNativeUnsubmitted && !spawned && child.pid === undefined;
      reject(error);
    });
    child.once("close", (code, signal) => {
      if (ownerTimer) { clearTimeout(ownerTimer); ownerTimer = null; }
      flushOwnedCodexSessions({ ended: true });
      invocation.childClosed?.();
      resolve({ code: Number.isInteger(code) ? code : 1, signal: signal ?? null });
    });
  }); } catch (error) {
    if (unsubmitted) await onNativeUnsubmitted();
    throw error;
  } finally {
    if (ownerTimer) { clearTimeout(ownerTimer); ownerTimer = null; }
    try { await transport?.finished; }
    finally { try { await transport?.close(); } finally { await invocation.close(); } }
  }
}
