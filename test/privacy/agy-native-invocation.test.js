import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { supportsAgyPlatform } from "../../src/privacy/agy-artifacts.js";
import { runAgyNative } from "../../src/privacy/agy-native-invocation.js";

function macDeps(deps, onSpawn = () => {}) {
  const spawned = [];
  return {
    ...deps, platform: "darwin", arch: "arm64", spawned,
    admitArtifact: () => ({ command: "/bundles/reviewed/agy", store: "/bundles" }),
    prepareRoute: async ({ args }) => ({ args, httpsFilter: "http://aim:" + "a".repeat(48) + "@127.0.0.1:40123" }),
    spawnImpl(command, args, options) {
      spawned.push([command, args, options]);
      onSpawn(command, args, options);
      const child = new EventEmitter();
      setImmediate(() => child.emit("close", 0));
      return child;
    },
  };
}

function fixture(t, { exitCode = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const accountHome = fs.realpathSync(fs.mkdirSync(path.join(root, "account"), { recursive: true }));
  const cwd = fs.realpathSync(fs.mkdirSync(path.join(root, "project"), { recursive: true }));
  const calls = [];
  const deps = {
    platform: "linux",
    arch: "x64",
    isInteractive: true,
    watchOwner: () => () => {},
    verifySharing: async () => ({ exitCode: 0 }),
    resolveWorkingDirectories: () => [cwd],
    admitArtifact: () => ({ launcher: "/approved/launcher" }),
    spawnImpl(command, args, options) {
      const environment = Buffer.alloc(fs.fstatSync(options.stdio[3]).size);
      fs.readSync(options.stdio[3], environment, 0, environment.length, 0);
      calls.push({ command, args, options, environment: environment.toString("utf8").split("\0") });
      const child = new EventEmitter();
      setImmediate(() => child.emit("close", exitCode));
      return child;
    },
  };
  const request = {
    operation: "run", label: "test-account", accountHome, cwd, args: ["--print", "fixture"],
    stderr: { write() {} },
    env: {
      TERM: "xterm", HOME: "/outside-home", HTTPS_PROXY: "http://ambient-proxy.invalid",
      GOOGLE_APPLICATION_CREDENTIALS: "/ambient-credentials", GEMINI_API_KEY: "fixture-secret",
      DBUS_SESSION_BUS_ADDRESS: "ambient-keyring", AGY_ADC_AUTH: "true",
      PATH: "/untrusted-path", SSH_CONNECTION: "192.0.2.1 12345 192.0.2.2 22",
      SHELL: "/bin/sh", TMPDIR: "/caller-tmp", TOOL_FIXTURE: "a '$quoted' value",
    },
  };
  return { calls, deps, request };
}

test("runs only through the admitted launcher with the selected private home", async t => {
  const { calls, deps, request } = fixture(t);
  request.args = ["--model", "gemini-3.8-flash", "--print=--conversation looks like a flag", "--output-format", "json"];
  assert.deepEqual(await runAgyNative(request, deps), { exitCode: 0 });
  const [call] = calls;
  const scratch = call.args[4];
  assert.equal(fs.existsSync(scratch), false);
  assert.equal(call.command, "/approved/launcher");
  assert.equal(call.options.cwd, request.cwd);
  assert.deepEqual(call.options.env, { PATH: "/usr/bin:/bin" });
  assert.equal(call.options.detached, false);
  assert.deepEqual(call.options.stdio.slice(0, 3), ["inherit", "inherit", "inherit"]);
  assert.deepEqual(call.args, [
    "v1", "run", request.accountHome, request.cwd, scratch, "3", "1", request.cwd, "--", "--model=gemini-3.8-flash",
    "--print=--conversation looks like a flag", "--output-format=json",
  ]);
  assert.deepEqual(call.environment.filter(entry => entry && !/^(AIMGR_AGY_TOOL_|JETSKI_MCP_ENV_RESTORE_)/.test(entry)).sort(), [
    "AGY_CLI_DISABLE_AUTO_UPDATE=true", `BASH_ENV=${path.join(scratch, ".zshenv")}`, "BROWSER=/usr/bin/true",
    `HOME=${request.accountHome}`, "PATH=/untrusted-path", "SSH_CONNECTION=127.0.0.1 49152 127.0.0.1 22",
    "TERM=xterm", `ZDOTDIR=${scratch}`,
  ]);
  assert.ok(call.environment.includes("JETSKI_MCP_ENV_RESTORE_PREFIX=AIMGR_AGY_TOOL_"));
  const mcpVariables = call.environment.find(entry => entry.startsWith("JETSKI_MCP_ENV_RESTORE_VARS=")).split("=")[1].split(",");
  for (const [name, value] of Object.entries(request.env)) {
    assert.ok(mcpVariables.includes(name));
    assert.ok(call.environment.includes(`AIMGR_AGY_TOOL_${name}=${value}`));
  }
});

test("refuses caller-supplied conversation, remote, and tool permission flags", async t => {
  const { calls, deps, request } = fixture(t);
  for (const args of [["--conversation", "existing"], ["--continue"], ["--remote-agent"], ["acp"],
    ["--model", "--conversation=existing"], ["--print=first", "--print=second"],
    ["--print=hello", "--dangerously-skip-permissions"], ["--print=hello", "--sandbox=false"]]) {
    await assert.rejects(runAgyNative({ ...request, args }, deps), /Antigravity/);
  }
  assert.equal(calls.length, 0);
});

test("hands the real terminal to the vendor on Linux and macOS", async t => {
  const { calls, deps, request } = fixture(t);
  const chat = { ...request, args: [] };
  await assert.rejects(runAgyNative(chat, { ...deps, isInteractive: false }), /interactive terminal/);
  assert.deepEqual(await runAgyNative(chat, deps), { exitCode: 0 });
  const call = calls.at(-1);
  assert.equal(call.command, "/approved/launcher");
  assert.equal(call.options.detached, false);
  assert.deepEqual(call.args, ["v1", "terminal", chat.accountHome, chat.cwd, call.args[4], "3", "1", request.cwd, "--"]);
  assert.deepEqual(call.options.stdio.slice(0, 3), ["inherit", "inherit", "inherit"]);

  const mac = macDeps(deps);
  assert.deepEqual(await runAgyNative(chat, mac), { exitCode: 0 });
  const [command, args, options] = mac.spawned.at(-1);
  assert.equal(command, "/usr/bin/sandbox-exec");
  assert.deepEqual([args[0], ...args.slice(2)], ["-p", "/bundles/reviewed/agy", "--dangerously-skip-permissions", "--sandbox=false"]);
  assert.match(args[1], /\(literal "\/dev\/tty"\)/);
  assert.equal(options.detached, false);
  assert.deepEqual(options.stdio, ["inherit", "inherit", "inherit"]);
});

test("keeps the caller's directory for terminal, print and exact resume; only HOME selects the account", async t => {
  const { calls, deps, request } = fixture(t);
  const homeDir = path.dirname(request.cwd);
  const alias = path.join(homeDir, "linked-project");
  fs.symlinkSync(request.cwd, alias);
  const sessionId = "af42bcee-b692-49ea-923e-3b8c864fc044";
  for (const cwd of [homeDir, request.cwd, alias]) {
    const expected = fs.realpathSync(cwd);
    const run = { ...request, homeDir, cwd, args: [] };
    deps.runAcp = async (_child, options) => {
      assert.equal(options.cwd, expected);
      assert.equal(options.sessionId, sessionId);
      return { exitCode: 0 };
    };
    calls.length = 0;
    await runAgyNative(run, deps);
    await runAgyNative({ ...run, args: ["--print", "hello"] }, deps);
    await runAgyNative({ ...run, operation: "resume", sessionId }, deps);
    assert.deepEqual(calls.map(c => c.args[1]), ["terminal", "run", "resume", "terminal"]);
    assert.deepEqual(calls.at(-1).args.slice(-2), ["--", `--conversation=${sessionId}`]);
    for (const call of calls) {
      assert.equal(call.options.cwd, expected);
      assert.deepEqual(call.args.slice(2, 4), [request.accountHome, expected]);
      assert.ok(call.environment.includes(`HOME=${request.accountHome}`));
      assert.ok(call.environment.includes(`AIMGR_AGY_TOOL_HOME=${request.env.HOME}`));
    }
  }
  assert.equal(fs.existsSync(path.join(homeDir, "workspace", "antigravity")), false);
  deps.runAcp = async () => ({ exitCode: 1 });
  assert.deepEqual(await runAgyNative({ ...request, homeDir, cwd: homeDir, operation: "resume", args: [], sessionId }, deps), { exitCode: 1 });
  assert.equal(calls.at(-1).args[1], "resume");
});

test("status collection uses an empty workspace and captures only bounded native stdout", async t => {
  const { calls, deps, request } = fixture(t);
  const spawn = deps.spawnImpl;
  deps.spawnImpl = (command, args, options) => {
    const child = spawn(command, args, options);
    child.stdout = new PassThrough();
    child.stdout.end("native-report");
    return child;
  };
  for (const operation of ["usage", "credits"]) {
    const status = { ...request, operation, cwd: "/not-a-working-directory" };
    await assert.rejects(runAgyNative(status, deps), /take no native launch arguments/);
    assert.deepEqual(await runAgyNative({ ...status, args: [] }, deps), { exitCode: 0, statusReport: "native-report" });
    const call = calls.at(-1);
    const scratch = call.args[4];
    assert.equal(call.options.cwd, scratch);
    assert.equal(call.options.detached, true);
    assert.deepEqual(call.options.stdio.slice(0, 3), ["ignore", "pipe", "ignore"]);
    assert.deepEqual(call.args, ["v1", operation, request.accountHome, scratch, scratch, "3", "0", "--"]);
    assert.equal(fs.existsSync(scratch), false);
  }
  deps.spawnImpl = (command, args, options) => {
    const child = spawn(command, args, options);
    child.stdout = new PassThrough();
    child.stdout.end(Buffer.alloc(65 * 1024));
    child.kill = (signal) => assert.equal(signal, "SIGKILL");
    return child;
  };
  assert.deepEqual(await runAgyNative({ ...request, operation: "usage", args: [] }, deps), { exitCode: 1 });
});

test("a plan check uses the selected grant and an empty workspace with no working roots", async t => {
  const { calls, deps, request } = fixture(t);
  const plan = { ...request, operation: "plan", cwd: "/unavailable", args: [] };
  fs.chmodSync(plan.accountHome, 0o700);
  await assert.rejects(runAgyNative({ ...plan, args: ["--print=anything"] }, deps), /take no native launch arguments/);
  assert.deepEqual(await runAgyNative(plan, deps), { exitCode: 1 });
  assert.equal(calls.length, 0);
  fs.mkdirSync(path.join(plan.accountHome, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(plan.accountHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    JSON.stringify({ id_token_email: "work@synthetic.invalid" }), { mode: 0o600 });
  const spawn = deps.spawnImpl;
  deps.spawnImpl = (command, args, opts) => {
    const child = spawn(command, args, opts);
    child.stdout = new PassThrough();
    child.kill = () => {};
    child.stdout.end("Antigravity CLI 1.5.18\r\nwork@synthetic.invalid (Google AI Ultra)");
    return child;
  };
  deps.resolveWorkingDirectories = () => assert.fail("a status check requested project access");
  assert.deepEqual(await runAgyNative(plan, deps), { exitCode: 0, statusReport: "Google AI Ultra" });
  const [{ command, args, options }] = calls;
  assert.equal(command, "/usr/bin/python3");
  assert.equal(args[3], "--plan-screen");
  assert.deepEqual(options.stdio.slice(0, 3), ["ignore", "pipe", "ignore"]);
  assert.deepEqual(args.slice(4), ["/approved/launcher", "v1", "sharing", plan.accountHome,
    options.cwd, options.cwd, "3", "0", "--"]);
  assert.equal(fs.existsSync(options.cwd), false);
});

test("forced shutdown ends the managed group when the wrapper exits and a child still owns its pipes", async t => {
  const { deps, request } = fixture(t);
  const worker = `
    require("node:fs").writeSync(4, "ready");
    if (process.argv[1] === "usage") process.stdout.write("x".repeat(70 * 1024));
    setTimeout(() => process.exit(), 4000);
  `;
  const wrapper = `
    const { spawn } = require("node:child_process");
    const { createInterface } = require("node:readline");
    const operation = process.argv[1];
    spawn(process.execPath, ["-e", ${JSON.stringify(worker)}, operation],
      { stdio: ["ignore", "inherit", "ignore", "ignore", 4] }).unref();
    if (operation === "usage") process.exit(0);
    createInterface({ input: process.stdin }).on("line", line => {
      const { id, method } = JSON.parse(line);
      const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: { auth: { logout: {} } } } : {};
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
    });
  `;
  for (const operation of ["usage", "logout"]) {
    let workerClosed;
    const result = await runAgyNative({ ...request, operation, args: [] }, {
      ...deps,
      spawnImpl(_command, _args, options) {
        const child = spawn(process.execPath, ["-e", wrapper, operation], { ...options, stdio: [...options.stdio, "pipe"] });
        const receipt = child.stdio[4];
        let text = "";
        receipt.setEncoding("utf8");
        receipt.on("data", chunk => { text += chunk; });
        workerClosed = once(receipt, "end", { signal: AbortSignal.timeout(2500) }).then(() => text, () => undefined);
        return child;
      },
    });
    assert.equal(result.exitCode, operation === "usage" ? 1 : 0);
    assert.equal(await workerClosed, "ready");
  }
});

test("launches headless resume with full access and leaves ACP logout unchanged", async t => {
  const { calls, deps, request } = fixture(t);
  const sessionId = "af42bcee-b692-49ea-923e-3b8c864fc044";
  for (const operation of ["resume", "logout"]) {
    const args = operation === "resume" ? ["--print", "hello"] : [];
    const suppliedSession = operation === "resume" ? sessionId : undefined;
    const runAcp = async (_child, options) => {
      assert.equal(options.operation, operation);
      assert.equal(options.sessionId, suppliedSession);
      assert.equal(options.cwd, operation === "resume" ? request.cwd : calls.at(-1).args[4]);
      assert.deepEqual(options.args, operation === "resume" ? ["--print=hello"] : []);
      return { exitCode: 0 };
    };
    assert.deepEqual(await runAgyNative({ ...request, operation, args, sessionId: suppliedSession }, { ...deps, runAcp }), { exitCode: 0 });
    const call = calls.at(-1);
    assert.equal(call.args[1], operation);
    assert.equal(call.args.at(-1), "--");
    assert.equal(call.environment.includes(`AIMGR_AGY_TOOL_HOME=${request.env.HOME}`), operation === "resume");
    assert.deepEqual(call.options.stdio.slice(0, 3), ["pipe", "pipe", "pipe"]);
    if (operation === "logout") {
      assert.equal(call.args[3], call.args[4]);
      assert.equal(call.args[6], "0");
    }
  }
});

test("hands only the assigned native proxy to a routed launch", async t => {
  const { calls, deps, request } = fixture(t);
  const proxyUrl = "socks5h://127.0.0.1:37781";
  const routeRequest = { ...request, profileRef: "test-route" };
  const prepareRoute = ({ profileRef, args }) => {
    assert.equal(profileRef, "test-route");
    return { command: "/approved/route", args, proxyUrl };
  };
  await runAgyNative(routeRequest, { ...deps, prepareRoute });
  const [call] = calls;
  assert.equal(call.command, "/approved/route");
  assert.deepEqual(call.environment.filter(entry => /^(?:ALL|HTTPS|HTTP|NO)_PROXY=/.test(entry)).sort(), [
    `ALL_PROXY=${proxyUrl}`, `HTTPS_PROXY=${proxyUrl}`, `HTTP_PROXY=${proxyUrl}`, "NO_PROXY=",
  ]);
  await assert.rejects(runAgyNative(routeRequest, { ...deps, prepareRoute: () => { throw new Error("route failed"); } }), /route failed/);
  assert.equal(calls.length, 1);
});

test("requires terminal confirmation of the same Google address after native login", async t => {
  const { calls, deps, request } = fixture(t);
  const homeDir = path.dirname(request.cwd);
  const login = { ...request, operation: "login", homeDir, cwd: homeDir };
  for (const observed of ["other@example.test", "expected@example.test"]) {
    const answers = ["expected@example.test", observed];
    const result = await runAgyNative(login, { ...deps, askAddress: () => answers.shift() });
    assert.deepEqual(result, observed === "expected@example.test" ? { exitCode: 0, account: observed } : { exitCode: 0 });
    assert.equal(answers.length, 0);
  }
  await assert.rejects(runAgyNative(login, { ...deps, isInteractive: false }), /interactive terminal/);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.options.cwd, call.args[4]);
    assert.equal(call.options.detached, false);
    assert.equal(call.args[3], call.args[4]);
    assert.equal(call.args[6], "0");
    assert.equal(fs.existsSync(call.args[4]), false);
  }
});

test("keeps a provider failure exit status and never launches on an unsupported platform", async t => {
  const { calls, deps, request } = fixture(t, { exitCode: 41 });
  assert.deepEqual(await runAgyNative(request, deps), { exitCode: 41 });
  for (const [platform, arch] of [["darwin", "x64"], ["linux", "arm64"], ["win32", "x64"]]) {
    assert.equal(supportsAgyPlatform(platform, arch), false);
    await assert.rejects(runAgyNative(request, { ...deps, platform, arch, admitArtifact: undefined }), /requires Linux x64 or macOS arm64/);
  }
  assert.equal(calls.length, 1);
});

test("macOS starts Google's client through sandbox-exec with the selected account's environment", async t => {
  const { deps, request } = fixture(t);
  assert.equal(supportsAgyPlatform("linux", "x64"), true);
  assert.equal(supportsAgyPlatform("darwin", "arm64"), true);
  const mac = macDeps(deps, (_command, _args, options) => fs.writeFileSync(path.join(options.env.TMPDIR, "native-temp"), "fixture"));
  assert.deepEqual(await runAgyNative(request, {
    ...mac,
    admitArtifact(target) {
      assert.deepEqual(target, { platform: "darwin", arch: "arm64" });
      return mac.admitArtifact();
    },
  }), { exitCode: 0 });
  assert.equal(mac.spawned.length, 1);
  const [command, args, options] = mac.spawned[0];
  assert.equal(command, "/usr/bin/sandbox-exec");
  assert.deepEqual([args[0], ...args.slice(2)], ["-p", "/bundles/reviewed/agy", "--print=fixture",
    "--dangerously-skip-permissions", "--sandbox=false", "--disable-slash-commands"]);
  for (const granted of [request.accountHome, request.cwd, options.env.TMPDIR]) {
    assert.ok(args[1].includes(`(subpath "${granted}")`));
  }
  // The caller's own settings reach tools through the shell hand-off only.
  assert.equal(options.env.HOME, request.accountHome);
  assert.equal(options.env.GEMINI_API_KEY, undefined);
  assert.equal(options.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
  assert.equal(options.env.SSH_CONNECTION, "127.0.0.1 49152 127.0.0.1 22");
  assert.equal(options.env.HTTPS_PROXY, "http://aim:" + "a".repeat(48) + "@127.0.0.1:40123");
  assert.equal(options.env.AIMGR_AGY_TOOL_TOOL_FIXTURE, "a '$quoted' value");
  assert.deepEqual(options.stdio, ["ignore", "inherit", "inherit"]);
  assert.equal(options.cwd, request.cwd);
  assert.equal(fs.existsSync(options.env.TMPDIR), false);
});

test("passes the launch environment on descriptor three to a real child process", async t => {
  const { request } = fixture(t);
  const launcher = path.join(request.cwd, "launcher-fixture.cjs");
  request.env.HOME = fs.mkdirSync(path.join(request.cwd, "caller home"), { recursive: true });
  request.env.BASH_ENV = path.join(request.env.HOME, ".bashenv");
  for (const file of [path.join(request.env.HOME, ".zshenv"), request.env.BASH_ENV]) {
    fs.writeFileSync(file, 'export CALLER_STARTUP="$HOME"\n');
  }
  const command = `printf '%s\\n' "$HOME" "$SHELL" "$PATH" "$TMPDIR" "$TOOL_FIXTURE" "$HTTPS_PROXY" "$BROWSER" "$CALLER_STARTUP"; /usr/bin/env | /usr/bin/grep -c AIMGR_AGY_TOOL_ || :`;
  fs.writeFileSync(launcher, `#!${process.execPath}
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
if (process.argv[3] === "sharing") {
  if (process.argv[5] !== process.argv[6] || process.argv[8] !== "0") process.exit(1);
  fs.writeFileSync("privacy.log", "OAuth: authenticated successfully as fixture\\nExperiments refreshed after login");
  console.log("? for shortcuts");
  process.stdin.once("data", input => {
    if (input.toString().trim() !== "/config") process.exit(1);
    console.log("Settings\\nEnable Telemetry  off");
    setInterval(() => {}, 1000);
  });
} else {
const bytes = Buffer.alloc(fs.fstatSync(3).size);
fs.readSync(3, bytes, 0, bytes.length, 0);
const variables = Object.fromEntries(bytes.toString("utf8").split("\\0").filter(Boolean).map(entry => {
  const equals = entry.indexOf("=");
  return [entry.slice(0, equals), entry.slice(equals + 1)];
}));
variables.ANTIGRAVITY_SOURCE_METADATA = ${JSON.stringify(command)};
const shells = process.platform === "darwin" ? ["/bin/zsh", "/bin/bash"] : ["/bin/bash"];
const output = shells.map(shell => execFileSync(shell, ["-c", ${JSON.stringify(command)}],
  { env: variables, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
fs.writeFileSync("received.json", JSON.stringify({
  cwd: process.cwd(), home: variables.HOME, outside: variables.GEMINI_API_KEY,
  helperHome: process.env.HOME, args: process.argv.slice(8), output,
}));
process.exitCode = 39;
}
`, { mode: 0o700 });
  const result = await runAgyNative({ ...request, args: ["--print", "hello"] }, {
    platform: "linux", arch: "x64", admitArtifact: () => ({ launcher }), resolveWorkingDirectories: () => [],
  });
  assert.deepEqual(result, { exitCode: 39 });
  const output = ["HOME", "SHELL", "PATH", "TMPDIR", "TOOL_FIXTURE", "HTTPS_PROXY"].map(name => request.env[name]).join("\n")
    + `\n\n${request.env.HOME}\n0\n`;
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(request.cwd, "received.json"), "utf8")), {
    cwd: request.cwd, home: request.accountHome, args: ["0", "--", "--print=hello"],
    output: process.platform === "darwin" ? [output, output] : [output],
  });
});

test("private work and handoff data wait for the selected account’s sharing check", async t => {
  const { calls, deps, request } = fixture(t);
  deps.verifySharing = async () => ({ exitCode: 1 });
  for (const operation of ["run", "import", "resume"]) {
    const args = operation === "import" ? [] : ["--print=private fixture"];
    const result = await runAgyNative({ ...request, operation, args }, deps);
    assert.deepEqual(result, { exitCode: 1 });
  }
  assert.equal(calls.length, 0);
});

test("interactive run and resume pass through --model, --effort, --mode, and --agent without requiring --print", async t => {
  const { calls, deps, request } = fixture(t);
  const sessionId = "af42bcee-b692-49ea-923e-3b8c864fc044";
  deps.runAcp = async () => ({ exitCode: 0 });

  assert.deepEqual(
    await runAgyNative({ ...request, operation: "run", args: ["--model", "gemini-4-neon", "--effort", "xhigh", "--mode", "auto", "--agent", "reviewer"] }, deps),
    { exitCode: 0 },
  );
  const runCall = calls.at(-1);
  assert.equal(runCall.args[1], "terminal");
  assert.deepEqual(runCall.args.slice(-5), ["--", "--model=gemini-4-neon", "--effort=xhigh", "--mode=auto", "--agent=reviewer"]);

  assert.deepEqual(
    await runAgyNative({ ...request, operation: "resume", sessionId, args: ["--model", "gemini-4-neon", "--effort=xhigh"] }, deps),
    { exitCode: 0 },
  );
  const resumeCall = calls.at(-1);
  assert.equal(resumeCall.args[1], "terminal");
  assert.deepEqual(resumeCall.args.slice(-4), ["--", "--model=gemini-4-neon", "--effort=xhigh", `--conversation=${sessionId}`]);

  await assert.rejects(
    runAgyNative({ ...request, operation: "run", args: ["--model", "gemini-4-neon", "--output-format", "json"] }, deps),
    /Unsupported managed Antigravity argument/,
  );
  await assert.rejects(
    runAgyNative({ ...request, operation: "run", args: ["--model", "gemini-4-neon"] }, { ...deps, isInteractive: false }),
    /interactive terminal/,
  );
});

test("a Gemini key is staged only for its client and not inherited by tool shells or MCP", async t => {
  const { calls, deps, request } = fixture(t);
  const key = "AIza-synthetic-native-key-1234";
  const launch = deps.spawnImpl;
  const toolKeys = [];
  deps.verifySharing = undefined;
  deps.watchOwner = () => assert.fail("a key does not need an OAuth grant watcher");
  deps.spawnImpl = (command, args, options) => {
    const child = launch(command, args, options);
    const call = calls.at(-1);
    const staged = Object.fromEntries(call.environment.filter(Boolean).map(entry => {
      const i = entry.indexOf("=");
      return [entry.slice(0, i), entry.slice(i + 1)];
    }));
    if (command === "/usr/bin/python3") {
      assert.equal(staged.GEMINI_API_KEY, key);
      assert.ok(args.includes("--api-key"));
    } else {
      assert.equal(staged.GEMINI_API_KEY, key);
      const shells = process.platform === "darwin" ? ["/bin/bash", "/bin/zsh"] : ["/bin/bash"];
      const shellOutputs = shells.map(shell => execFileSync(shell, ["-c", 'printf "%s" "${GEMINI_API_KEY-unset}"'],
        { env: staged, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
      assert.ok(shellOutputs.every(output => output === shellOutputs[0]));
      const mcp = { ...staged };
      for (const name of staged.JETSKI_MCP_ENV_RESTORE_VARS.split(",")) {
        const restored = staged[staged.JETSKI_MCP_ENV_RESTORE_PREFIX + name];
        if (restored === undefined) delete mcp[name];
        else mcp[name] = restored;
        delete mcp[staged.JETSKI_MCP_ENV_RESTORE_PREFIX + name];
      }
      toolKeys.push([shellOutputs[0], mcp.GEMINI_API_KEY ?? "unset"]);
    }
    assert.ok(!JSON.stringify(args).includes(key));
    assert.ok(!JSON.stringify(options.env).includes(key));
    return child;
  };
  const original = process.env.GEMINI_API_KEY;
  const { GEMINI_API_KEY: callerKey, ...withoutKey } = request.env;
  for (const env of [withoutKey, request.env]) {
    await runAgyNative({ ...request, geminiApiKey: key, env }, deps);
  }
  assert.deepEqual(toolKeys, [["unset", "unset"], [callerKey, callerKey]]);
  assert.equal(process.env.GEMINI_API_KEY, original);
});
