import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareCodexNativeInvocation } from "../privacy/codex-native-invocation.js";
import { codexArguments } from "../privacy/codex-arguments.js";
import { superviseCodexAppServerStdio } from "../io/codex-app-server-stdio.js";
import { extractCodexResumeId, readProcessCodexSessionIds, writeSessionOwner } from "../session-owner.js";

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

export async function runCodexInteractive({
  homeDir,
  cwd = process.cwd(),
  env = process.env,
  args = [],
  prepared,
  modelOnly = false,
  spawnImpl = spawn,
  prepareInvocation = prepareCodexNativeInvocation,
  stdin = process.stdin,
  stdout = process.stdout,
  ownerFlushIntervalMs = 2000,
  resolveChildSessionIds = readProcessCodexSessionIds,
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
  const effectiveArgs = !modelOnly && isExec && !ignoresUserConfig && !hasBrowserOsOverride && configDefinesBrowserOsNeo(homeDir, prepared)
    ? ["-c", "mcp_servers.browseros-neo.enabled=false", ...args]
    : args;
  const effectiveEnv = isExec
    ? { PLAYWRIGHT_HEADLESS: "1", CHROMIUM_MUTE_AUDIO: "1", ...env }
    : env;
  const onError = error => process.stderr.write(`[aim] Codex settings reload failed: ${error.message}\n`);
  const invocation = await prepareInvocation({ prepared, homeDir, cwd, env: effectiveEnv, args: effectiveArgs, ownedAppServer, modelOnly,
    onWarning: warning => process.stderr.write(`[aim] Codex settings conflict in ${warning.source}; preserved alternative: ${warning.recovery}\n`),
    onError,
    onNotice: message => process.stderr.write(`[aim] ${message}\n`),
  });
  const recordedCodexSessions = new Set();
  const resumedCodexId = extractCodexResumeId(args);
  if (resumedCodexId) {
    recordedCodexSessions.add(resumedCodexId);
    try { writeSessionOwner({ homeDir: homeDir ?? os.homedir(), runtime: "codex", sessionId: resumedCodexId, env: effectiveEnv, cwd: invocation.cwd }); } catch { /* non-fatal */ }
  }
  let child;
  // Bind sidecar ownership strictly to rollout file(s) opened by this launched child PID,
  // never scanning shared CODEX_HOME (which cross-contaminates concurrent launches).
  const flushChildCodexOwners = () => {
    let wrote = 0;
    const pid = child?.pid;
    if (!Number.isInteger(pid) || pid <= 0) return 0;
    try {
      for (const sid of resolveChildSessionIds(pid)) {
        if (!recordedCodexSessions.has(sid)) {
          writeSessionOwner({ homeDir: homeDir ?? os.homedir(), runtime: "codex", sessionId: sid, env: effectiveEnv, cwd: invocation.cwd });
          recordedCodexSessions.add(sid);
          wrote++;
        }
      }
    } catch { /* non-fatal */ }
    return wrote;
  };
  try {
    invocation.beforeSpawn?.();
    child = spawnImpl(invocation.command, invocation.args, {
      cwd: invocation.cwd, env: invocation.env,
      stdio: ownedAppServer ? ["pipe", "pipe", "inherit", invocation.environmentFd] : ["inherit", "inherit", "inherit", invocation.environmentFd], shell: false,
    });
  } catch (error) { await invocation.close(); throw error; }
  finally { invocation.closeEnvironment(); }
  if (child?.error) { await invocation.close(); throw child.error; }
  if (!child || typeof child.once !== "function") {
    await invocation.close();
    throw new Error("Codex launch did not return a process handle.");
  }
  const transport = ownedAppServer ? superviseCodexAppServerStdio({ input: stdin, output: stdout, child,
    entry: invocation.entries.at(-1), flush: invocation.flushSettings, onError }) : null;
  let ownerTimer = null;
  let earlyOwnerTimer = null;
  const clearOwnerTimers = () => {
    if (earlyOwnerTimer) { clearTimeout(earlyOwnerTimer); earlyOwnerTimer = null; }
    if (ownerTimer) { clearInterval(ownerTimer); ownerTimer = null; }
  };
  const pollChildOwners = () => {
    if (flushChildCodexOwners() > 0 && isExec) {
      clearOwnerTimers();
    }
  };
  if (ownerFlushIntervalMs > 0) {
    if (ownerFlushIntervalMs > 250) {
      earlyOwnerTimer = setTimeout(pollChildOwners, 250);
      earlyOwnerTimer.unref?.();
    }
    ownerTimer = setInterval(pollChildOwners, ownerFlushIntervalMs);
    ownerTimer.unref?.();
  }
  try { return await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      clearOwnerTimers();
      invocation.childClosed?.();
      resolve({ code: Number.isInteger(code) ? code : 1, signal: signal ?? null });
    });
  }); } finally {
    clearOwnerTimers();
    try { await transport?.finished; }
    finally { try { await transport?.close(); } finally { await invocation.close(); } }
  }
}
