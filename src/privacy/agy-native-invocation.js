import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { readAgyPlanScreen } from "./agy-plan-screen.js";
import { runAgyAcp } from "./agy-acp.js";
import { captureHelperLaunch, discoverAgyProcessSessions, resolveSessionOwner, writeSessionOwner } from "../session-owner.js";
import { registerAgySessionStart } from "../learning-names.js";
import { captureLaunch, createLaunchObserver, PROBE_ATTEMPT_ID, REMOTE_LAUNCH_CONTEXT } from "../launch-evidence.js";
import { admitAgyArtifact } from "./agy-artifacts.js";
import { agyMacosLaunch } from "./agy-macos-sandbox.js";
import { stageLaunchEnvironment } from "./launch-environment.js";
import { canonicalWorkingPath, workingDirectories } from "./working-directories.js";
import { prepareAgyNativeRoute } from "../network/agy-native-route.js";
import { agyGrantOwner, watchAgyTerminalOwner } from "../credentials/agy-local.js";

const valueFlags = new Set([
  "--print", "--model", "--effort", "--mode", "--output-format", "--print-timeout",
]);
const interactiveFlags = new Set(["--model", "--effort", "--mode", "--agent"]);
const resumeFlags = new Set(["--print", "--model", "--effort", "--mode"]);
const terminalVariables = ["TERM", "COLORTERM", "LANG", "LC_ALL", "LC_CTYPE", "NO_COLOR"];
const emailAddress = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function hasPrintArgument(args) {
  return (args || []).some(arg => arg === "--print" || arg.startsWith("--print="));
}

export function parseAgyLaunchArguments(args, operation, { interactive = false } = {}) {
  if (!args?.length) return [];
  const resume = operation === "resume";
  const allowed = interactive ? interactiveFlags : (resume ? resumeFlags : valueFlags);
  const nativeArgs = [];
  const seen = new Set();
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    const equals = argument.indexOf("=");
    const flag = equals === -1 ? argument : argument.slice(0, equals);
    // In particular, conversation selection, remote agents, and native login
    // switches need their own ownership checks before AIM can pass them through.
    if (!allowed.has(flag) || seen.has(flag)) throw new Error("Unsupported managed Antigravity argument.");
    const value = equals === -1 ? args[++index] : argument.slice(equals + 1);
    if (!value || (equals === -1 && flag !== "--print" && value.startsWith("-"))) {
      throw new Error(`Antigravity ${flag} requires a value.`);
    }
    nativeArgs.push(`${flag}=${value}`);
    seen.add(flag);
  }
  if (!interactive && !seen.has("--print")) throw new Error("Antigravity requires a prompt through --print.");
  return nativeArgs;
}

function nativeEnvironment(env, home, proxyUrl, httpsFilter) {
  const result = Object.fromEntries(terminalVariables.flatMap(key => env[key] === undefined ? [] : [[key, env[key]]]));
  return {
    PATH: "/usr/bin:/bin",
    ...result,
    HOME: home,
    BROWSER: "/usr/bin/true",
    // The native CLI's documented SSH flow prints the URL and reads the code.
    SSH_CONNECTION: "127.0.0.1 49152 127.0.0.1 22",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    ...(httpsFilter ? { AGY_HTTPS_FILTER: httpsFilter } : {}),
    ...(proxyUrl ? { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, ALL_PROXY: proxyUrl, NO_PROXY: "" } : {}),
  };
}

function toolEnvironment(env, vendor, scratch) {
  const caller = { ...env, HOME: env.HOME ?? os.homedir(), SHELL: env.SHELL ?? "/bin/sh" };
  const startup = path.join(scratch, ".zshenv");
  const prefix = "AIMGR_AGY_TOOL_";
  const restorePrefix = "JETSKI_MCP_ENV_RESTORE_PREFIX";
  const restoreVars = "JETSKI_MCP_ENV_RESTORE_VARS";
  vendor.PATH = caller.PATH ?? vendor.PATH;
  vendor.ZDOTDIR = scratch;
  vendor.BASH_ENV = startup;
  const names = new Set([
    ...Object.keys(vendor), "TMPDIR", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY",
    "DBUS_SESSION_BUS_ADDRESS", "DBUS_SYSTEM_BUS_ADDRESS", "ANTIGRAVITY_SOURCE_METADATA", restorePrefix, restoreVars,
    ...Object.keys(caller).filter(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)),
  ]);
  const script = [];
  // Antigravity starts zsh -c directly on macOS. Use shell startup to restore
  // the caller's environment, and leave stdio MCP restoration to Antigravity.
  for (const name of names) {
    if (caller[name] === undefined) {
      script.push(`unset ${name}`);
    } else {
      vendor[prefix + name] = caller[name];
      script.push(`export ${name}="$${prefix}${name}"`, `unset ${prefix}${name}`);
    }
  }
  script.push(
    'if [ -n "${ZSH_VERSION:-}" ]; then',
    '  if [ -f "${ZDOTDIR-$HOME}/.zshenv" ]; then . "${ZDOTDIR-$HOME}/.zshenv"; fi',
    'elif [ -n "${BASH_ENV:-}" ]; then',
    '  . "$BASH_ENV"',
    'fi',
  );
  fs.writeFileSync(startup, `${script.join("\n")}\n`, { mode: 0o600 });
  vendor[restorePrefix] = prefix;
  vendor[restoreVars] = [...names].join(",");
  return vendor;
}

async function askAccountAddress(question) {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  terminal.on("SIGINT", () => terminal.close());
  try {
    process.stderr.write(question);
    for await (const line of terminal) return line.trim().toLowerCase();
    return "";
  } finally {
    terminal.close();
  }
}

function childExitCode(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode, signal) => resolve(exitCode ?? (128 + (os.constants.signals[signal] ?? 0))));
  });
}

function signalManagedProcess(child, signal) {
  const pid = child.pid;
  if (Number.isInteger(pid) && pid > 1) {
    try {
      process.kill(-pid, signal);
      return;
    } catch (error) {
      if (error.code === "ESRCH" || child.exitCode !== null || child.signalCode !== null) return;
    }
  }
  child.kill(signal);
}

async function readStatusReport(child, signalChild) {
  const chunks = [];
  let length = 0;
  let interrupted = false;
  function stop() {
    if (interrupted) return;
    interrupted = true;
    signalChild("SIGKILL");
  }
  child.stdout.on("data", (chunk) => {
    if (interrupted) return;
    length += chunk.length;
    if (length > 64 * 1024) stop();
    else chunks.push(chunk);
  });
  child.stdout.on("error", stop);
  const timer = setTimeout(stop, 20_000);
  try {
    const exitCode = await childExitCode(child);
    return interrupted ? { exitCode: 1 } : { exitCode, statusReport: Buffer.concat(chunks).toString("utf8") };
  } finally {
    clearTimeout(timer);
  }
}

/** How one launch starts Google's client inside its privacy policy. On macOS
 * that is sandbox-exec with the policy AIM generates. On Linux it is the
 * administrator-installed launcher, which reads the environment from fd 3. */
function nativeLaunch({ platform, route, artifact, operation, home, workspace, scratch, roots, vendorEnv, nativeArgs }) {
  if (platform === "darwin") {
    return agyMacosLaunch({ operation, artifact, account: home, workspace, scratch, roots, env: vendorEnv,
      proxyUrl: route.proxyUrl, httpsFilter: route.httpsFilter, nativeArgs });
  }
  return { command: route.command, args: route.args, env: { PATH: "/usr/bin:/bin" }, envFd: stageLaunchEnvironment(vendorEnv, scratch) };
}

/** Sign-in inherits the terminal. ACP keeps its protocol on separate pipes. */
async function checkAgyAccount({ planOwner, artifact, config, label, profileRef, platform, home, env, geminiApiKey, isInteractive, prepareRoute, spawnImpl }) {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "aim-agy-"));
  let fd, route;
  try {
    const args = ["v1", "sharing", home, scratch, scratch, "3", "0", "--"];
    route = await prepareRoute({ config, label, profileRef, artifact, args, platform });
    const vendorEnv = nativeEnvironment({ ...env, TERM: "xterm-256color" }, home, route.proxyUrl, route.httpsFilter);
    if (geminiApiKey) vendorEnv.GEMINI_API_KEY = geminiApiKey;
    const launch = nativeLaunch({ platform, route, artifact, operation: "sharing", home, workspace: scratch, scratch, roots: [], vendorEnv, nativeArgs: [] });
    // The checker is a Python process with variables of its own (macOS adds
    // SDKROOT and others), so it gives the client this environment from fd 3.
    fd = launch.envFd ?? stageLaunchEnvironment(launch.env, scratch);
    const checker = fileURLToPath(new URL("../../scripts/agy-account-sharing.py", import.meta.url));
    const checkArgs = planOwner ? ["--plan-screen"] : geminiApiKey ? ["--api-key"] : [];
    const stdio = planOwner ? ["ignore", "pipe", "ignore"] : [isInteractive ? "inherit" : "ignore", "ignore", "inherit"];
    const child = spawnImpl("/usr/bin/python3", ["-I", checker, scratch, ...checkArgs, launch.command, ...launch.args], {
      cwd: scratch, env: { PATH: "/usr/bin:/bin" }, stdio: [...stdio, fd],
    });
    fs.closeSync(fd);
    fd = undefined;
    if (planOwner) {
      const reading = readAgyPlanScreen(child.stdout, planOwner).catch(() => null).finally(() => {
        child.kill("SIGTERM"); // The checker closes the PTY and reaps the native client.
      });
      const [plan] = await Promise.all([reading, childExitCode(child)]);
      return plan ? { exitCode: 0, statusReport: plan } : { exitCode: 1 };
    }
    return { exitCode: await childExitCode(child) };
  } finally {
    route?.close?.();
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export async function runAgyNative({ operation, label, accountHome, cwd, homeDir, config, profileRef, env, geminiApiKey, args, sessionId, history, onCreated, stdout, stderr, modelOnly = false }, {
  platform = process.platform,
  arch = process.arch,
  isInteractive = process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY,
  admitArtifact = admitAgyArtifact,
  spawnImpl = spawn,
  askAddress = askAccountAddress,
  resolveWorkingDirectories = workingDirectories,
  prepareRoute = prepareAgyNativeRoute,
  runAcp = runAgyAcp,
  watchOwner = watchAgyTerminalOwner,
  discoverSessions = discoverAgyProcessSessions,
  ownerPollMs = 2000,
  verifySharing = checkAgyAccount,
} = {}) {
  const login = operation === "login";
  const logout = operation === "logout";
  const interactive = (operation === "run" || operation === "resume") && !hasPrintArgument(args);
  const managementSession = ["lookup", "export", "import"].includes(operation);
  const acp = managementSession || (operation === "resume" && !interactive) || logout;
  const status = ["usage", "credits", "plan"].includes(operation);
  const managed = acp || status;
  const privateWorkspace = status || login || logout;
  if (!login && !interactive && !acp && !status && operation !== "run") throw new Error("Unsupported Antigravity operation.");
  if (geminiApiKey && (login || logout || status)) throw new Error("Gemini API keys do not use Google sign-in or quota checks.");
  if (status && args?.length) throw new Error("Antigravity quota checks take no native launch arguments.");
  if (interactive && !isInteractive) throw new Error("Antigravity chat requires an interactive terminal. Use `-- --print <prompt>` for headless runs.");
  const launchArgs = (operation === "run" || operation === "resume")
    ? parseAgyLaunchArguments(args, operation, { interactive })
    : [];
  const nativeArgs = operation === "run"
    ? (modelOnly && !launchArgs.includes("--disable-slash-commands") ? ["--disable-slash-commands", ...launchArgs] : [...launchArgs])
    : (interactive && operation === "resume" ? [...launchArgs] : []);
  if (interactive && operation === "resume") {
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionId)) throw new Error("Invalid Antigravity conversation ID.");
    // Confirm the conversation belongs to this account before handing over to Google's TUI.
    const lookup = await runAgyNative({ operation: "lookup", label, accountHome, cwd, homeDir, config,
      profileRef, env, geminiApiKey, args: [], sessionId, stdout, stderr },
      { platform, arch, isInteractive, admitArtifact, spawnImpl, askAddress, resolveWorkingDirectories, prepareRoute, runAcp, watchOwner, verifySharing });
    if (lookup.exitCode !== 0) return lookup;
    nativeArgs.push(`--conversation=${sessionId}`);
  }
  const artifact = admitArtifact({ platform, arch });
  if (login && !isInteractive) throw new Error("Antigravity manual sign-in requires an interactive terminal.");
  const account = login
    ? await askAddress(`Google address for connection ${label}: `)
    : undefined;
  if (login && !emailAddress.test(account)) throw new Error("Antigravity requires a Google account address.");

  const home = fs.realpathSync(accountHome);
  if (operation === "plan") {
    const planOwner = agyGrantOwner(home);
    if (!planOwner) return { exitCode: 1 };
    return checkAgyAccount({ planOwner, artifact, config, label, profileRef, platform, home, env, prepareRoute, spawnImpl });
  }
  if (geminiApiKey || ["run", "import", "resume"].includes(operation)) {
    const sharing = await verifySharing({ artifact, config, label, profileRef, platform, home, env, geminiApiKey, isInteractive, prepareRoute, spawnImpl });
    if (sharing.exitCode !== 0) return sharing;
  }
  const project = (privateWorkspace || modelOnly) ? null : fs.realpathSync(cwd);
  const roots = (privateWorkspace || modelOnly) ? [] : [...new Set(resolveWorkingDirectories({ homeDir, env, platform, accountRoot: home, config,
    configKey: "agyWorkingDirectories" }).map(canonicalWorkingPath))];
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "aim-agy-"));
  if (["run", "resume", "import"].includes(operation) && !modelOnly) registerAgySessionStart(home);
  if (modelOnly) {
    const agentsDir = path.join(scratch, ".agents");
    fs.mkdirSync(agentsDir, { mode: 0o700 });
    fs.writeFileSync(path.join(agentsDir, "hooks.json"), `${JSON.stringify({
      "aimgr-model-only-deny-all": {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: "/usr/bin/printf '{\"decision\":\"deny\",\"reason\":\"model-only mode: all tools are disabled\"}'",
                timeout: 5,
              },
            ],
          },
        ],
      },
    }, null, 2)}\n`, { mode: 0o600 });
  }
  const workspace = project ?? scratch;
  const launcherOperation = modelOnly ? "model-only" : interactive ? "terminal" : managementSession ? "resume" : operation;
  const tools = !modelOnly && ["terminal", "run", "resume"].includes(launcherOperation);
  const ownerCwd = project ?? cwd;
  let helperLaunch, observeLaunch;
  const recordAgyOwner = (sessionId, bindingEvidence) => {
    try {
      writeSessionOwner({ homeDir, runtime: "agy", sessionId, env, cwd: ownerCwd, helperLaunch, bindingEvidence });
    } catch { /* Attribution cannot interrupt a native session. */ }
  };
  let envFd, closeWatcher, child, route, ownerTimer;
  let signedOut = false;
  try {
    const launcherArgs = ["v1", launcherOperation, home, workspace, scratch, "3", String(roots.length), ...roots, "--", ...nativeArgs];
    route = await prepareRoute({ config, label, profileRef, artifact, args: launcherArgs, platform });
    const vendorEnv = nativeEnvironment(env, home, route.proxyUrl, route.httpsFilter);
    if (geminiApiKey) vendorEnv.GEMINI_API_KEY = geminiApiKey;
    const toolsEnv = { ...env };
    delete toolsEnv[REMOTE_LAUNCH_CONTEXT];
    delete toolsEnv[PROBE_ATTEMPT_ID];
    const launch = nativeLaunch({ platform, route, artifact, operation: launcherOperation, home, workspace, scratch, roots,
      vendorEnv: tools ? toolEnvironment(toolsEnv, vendorEnv, scratch) : vendorEnv, nativeArgs });
    envFd = launch.envFd;
    if (login) {
      const finish = platform === "darwin"
        ? "Wait for agy to finish signing in."
        : "Decline optional data collection if prompted and exit after you see your signed-in account.";
      stderr.write(`Open the URL from agy in the existing BrowserOS profile for ${label}. Paste Google's code into agy. ${finish}\n`);
    }
    if (interactive && !geminiApiKey) {
      closeWatcher = watchOwner(home, () => {
        signedOut = true;
        child?.kill("SIGKILL");
      });
      if (signedOut) throw new Error(`Antigravity account changed. Run \`aim agy login ${label}\` to enroll again.`);
    }
    const launchedAtMs = Date.now();
    helperLaunch = captureHelperLaunch(env, launchedAtMs);
    if (["run", "resume", "import"].includes(operation)) {
      const terminal = Boolean(interactive && isInteractive);
      observeLaunch = createLaunchObserver(captureLaunch({
        runtime: "agy", homeDir, env, terminal, launchedAtMs, mode: terminal ? "interactive" : "headless",
        operation: operation === "import" ? "resume_fresh" : operation === "resume" ? "resume" : "start",
      }));
    }
    child = spawnImpl(launch.command, launch.args, {
      cwd: workspace,
      env: launch.env,
      // Only stdio protocols own a group. Real terminal launches receive
      // foreground signals with AIM, including Ctrl+C during login.
      detached: managed,
      stdio: [...(status ? ["ignore", "pipe", "ignore"] : acp ? ["pipe", "pipe", "pipe"]
        : [launch.stdinClosed ? "ignore" : "inherit", "inherit", "inherit"]), ...(envFd === undefined ? [] : [envFd])],
    });
    if (envFd !== undefined) fs.closeSync(envFd);
    envFd = undefined;
    if (managed) {
      const signalChild = signal => signalManagedProcess(child, signal);
      if (!acp) return await readStatusReport(child, signalChild);
      const wrappedOnCreated = (createdId, ...rest) => {
        if (operation === "import" && createdId !== sessionId) {
          observeLaunch?.({ sessionId: createdId, bindingEvidence: "agy_acp_create", pid: child.pid });
          recordAgyOwner(createdId, "agy_acp_create");
        }
        return onCreated?.(createdId, ...rest);
      };
      const onResumed = resumedId => observeLaunch?.({ sessionId: resumedId, bindingEvidence: "agy_acp_resume", pid: child.pid });
      return await runAcp(child, { operation, sessionId, accountHome: home, history, onCreated: wrappedOnCreated,
        onResumed, cwd: workspace, args: launchArgs, stdout, stderr, signalChild });
    }
    // Native print and terminal runs inherit stdio. Account directories
    // also contain unrelated concurrent launches and cannot identify ours.
    if (["run", "resume"].includes(operation) && ownerPollMs > 0 && Number.isInteger(child.pid) && child.pid > 0) {
      let tries = 0;
      const poll = () => {
        if (child.exitCode != null || child.signalCode != null) return;
        try {
          const ids = discoverSessions(child.pid, home, launchedAtMs, undefined, operation === "resume" ? sessionId : null);
          // Never switch to a different ID after a conflict or wait for one
          // of two ambiguous writers to close and then claim the survivor.
          if (ids.length === 1) {
            observeLaunch?.({ sessionId: ids[0], bindingEvidence: "agy_transcript_fd", pid: child.pid });
            if (operation === "run" && resolveSessionOwner(env)) recordAgyOwner(ids[0], "agy_transcript_fd");
          }
          if (ids.length) return;
        } catch { /* A missed observation cannot interrupt the native client. */ }
        ownerTimer = setTimeout(poll, ++tries < 8 ? Math.min(250, ownerPollMs) : ownerPollMs);
        ownerTimer.unref();
      };
      ownerTimer = setTimeout(poll, Math.min(250, ownerPollMs));
      ownerTimer.unref();
    }
    const exitCode = await childExitCode(child);
    if (signedOut) {
      stderr.write(`Antigravity signed out or changed accounts. Run \`aim agy login ${label}\` to enroll again.\n`);
      return { exitCode: 1 };
    }
    if (!login || exitCode !== 0) return { exitCode };
    const observed = await askAddress("Google address shown by Antigravity: ");
    return observed === account ? { exitCode, account } : { exitCode };
  } finally {
    clearTimeout(ownerTimer);
    route?.close?.();
    closeWatcher?.();
    if (envFd !== undefined) fs.closeSync(envFd);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
