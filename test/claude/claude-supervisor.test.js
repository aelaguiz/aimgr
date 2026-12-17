import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_PROCESS_CONTROL_ACK_TYPE,
  CLAUDE_PROCESS_CONTROL_MESSAGE_TYPE,
  superviseClaudeProcess,
} from "../../src/targets/claude-supervisor.js";

const LAUNCH_EVIDENCE_PATH = fileURLToPath(new URL("../../src/launch-evidence.js", import.meta.url));
const SUPERVISOR_PATH = fileURLToPath(new URL("../../src/targets/claude-supervisor.js", import.meta.url));

class FakeParentProcess extends EventEmitter {
  constructor({ connected = true } = {}) {
    super();
    this.connected = connected;
    this.sent = [];
  }

  send(message) {
    this.sent.push(message);
  }
}

class FakeChildProcess extends EventEmitter {
  constructor() {
    super();
    this.killedWith = [];
  }

  kill(signal) {
    this.killedWith.push(signal);
    return true;
  }
}

test("native privacy entry receives only one private environment handle and clean bootstrap env", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aim-supervisor-transfer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const makeTransfer = () => {
    const file = path.join(root, "environment");
    const fd = fs.openSync(file, "wx+", 0o600); fs.unlinkSync(file);
    fs.writeFileSync(fd, "REQUIRED_MCP_TOKEN=synthetic-secret\0");
    return fd;
  };
  const fd = makeTransfer(), child = new FakeChildProcess();
  const result = superviseClaudeProcess({ command: process.execPath, environmentFd: fd,
    env: { DYLD_INSERT_LIBRARIES: "unrelated-library", REQUIRED_MCP_TOKEN: "synthetic-secret" },
    parentProcess: new FakeParentProcess(),
    spawnImpl(command, args, options) {
      assert.deepEqual(options.stdio, ["inherit", "inherit", "inherit", fd]);
      assert.equal(options.env.REQUIRED_MCP_TOKEN, undefined);
      assert.equal(options.env.DYLD_INSERT_LIBRARIES, undefined);
      assert.equal(fs.fstatSync(fd).nlink, 0);
      return child;
    } });
  assert.throws(() => fs.fstatSync(fd), { code: "EBADF" });
  child.emit("close", 0, null); assert.deepEqual(await result, { status: 0, signal: null });
  for (const connected of [true, false]) {
    const failedFd = makeTransfer();
    const pending = superviseClaudeProcess({ command: process.execPath, environmentFd: failedFd,
      parentProcess: new FakeParentProcess({ connected }), spawnImpl() { throw new Error("synthetic startup failure"); } });
    if (connected) await assert.rejects(pending, /synthetic startup failure/);
    else assert.equal((await pending).signal, "SIGTERM");
    assert.throws(() => fs.fstatSync(failedFd), { code: "EBADF" });
  }
});

test("Claude supervisor spawns the exact executable and propagates a normal nonzero exit", async () => {
  const parentProcess = new FakeParentProcess();
  const child = new FakeChildProcess();
  const calls = [];
  const resultPromise = superviseClaudeProcess({
    command: process.execPath,
    args: ["--first", "argument with spaces"],
    env: { PINNED: "yes" },
    parentProcess,
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      return child;
    },
  });

  assert.deepEqual(calls, [{
    command: process.execPath,
    args: ["--first", "argument with spaces"],
    options: { stdio: "inherit", env: { PINNED: "yes" } },
  }]);
  child.emit("close", 9, null);
  assert.deepEqual(await resultPromise, { status: 9, signal: null });
  assert.equal(parentProcess.listenerCount("disconnect"), 0);
});

test("Claude supervisor kills Claude when AIM disconnects and escalates within five seconds", async () => {
  const parentProcess = new FakeParentProcess();
  const child = new FakeChildProcess();
  let forcedKillTimer = null;
  const resultPromise = superviseClaudeProcess({
    command: process.execPath,
    parentProcess,
    spawnImpl: () => child,
    setTimeoutImpl: (callback, delayMs) => {
      forcedKillTimer = { callback, delayMs, cleared: false };
      return forcedKillTimer;
    },
    clearTimeoutImpl: (timer) => {
      timer.cleared = true;
    },
  });

  parentProcess.connected = false;
  parentProcess.emit("disconnect");
  assert.deepEqual(child.killedWith, ["SIGTERM"]);
  assert.ok(forcedKillTimer);
  assert.ok(forcedKillTimer.delayMs <= 5_000);

  forcedKillTimer.callback();
  assert.deepEqual(child.killedWith, ["SIGTERM", "SIGKILL"]);
  child.emit("close", null, "SIGKILL");
  assert.deepEqual(await resultPromise, { status: 1, signal: "SIGKILL" });
  assert.equal(forcedKillTimer.cleared, true);
});

test("Claude supervisor forwards termination signals to Claude", async () => {
  const parentProcess = new FakeParentProcess();
  const child = new FakeChildProcess();
  const resultPromise = superviseClaudeProcess({
    command: process.execPath,
    parentProcess,
    spawnImpl: () => child,
  });

  parentProcess.emit("SIGHUP");
  assert.deepEqual(child.killedWith, ["SIGHUP"]);
  child.emit("close", null, "SIGHUP");
  assert.deepEqual(await resultPromise, { status: 1, signal: "SIGHUP" });
});

test("Claude supervisor acknowledges pause and resumes a stopped child before termination", async () => {
  const parentProcess = new FakeParentProcess();
  const child = new FakeChildProcess();
  const resultPromise = superviseClaudeProcess({
    command: process.execPath,
    parentProcess,
    spawnImpl: () => child,
  });

  parentProcess.emit("message", {
    type: CLAUDE_PROCESS_CONTROL_MESSAGE_TYPE,
    requestId: 1,
    action: "pause",
  });
  assert.deepEqual(child.killedWith, ["SIGSTOP"]);
  assert.deepEqual(parentProcess.sent, [{
    type: CLAUDE_PROCESS_CONTROL_ACK_TYPE,
    requestId: 1,
    action: "pause",
    ok: true,
  }]);

  parentProcess.emit("SIGTERM");
  assert.deepEqual(child.killedWith, ["SIGSTOP", "SIGCONT", "SIGTERM"]);
  child.emit("close", null, "SIGTERM");
  assert.deepEqual(await resultPromise, { status: 1, signal: "SIGTERM" });
});

test("Claude supervisor refuses to launch after its AIM IPC channel is gone", async () => {
  const parentProcess = new FakeParentProcess({ connected: false });
  let spawned = false;
  const result = await superviseClaudeProcess({
    command: process.execPath,
    parentProcess,
    spawnImpl: () => {
      spawned = true;
      return new FakeChildProcess();
    },
  });

  assert.equal(spawned, false);
  assert.deepEqual(result, { status: 1, signal: "SIGTERM" });
});

test("headless Claude JSON survives a shell launch and binds the short-lived result to its Codex parent", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-supervisor-headless-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".devcluster"));
  fs.writeFileSync(path.join(home, ".devcluster", "machine"), "m5\n");
  const configDir = path.join(home, "config");
  const parentSession = randomUUID();
  const sessionId = randomUUID();
  const oversizeSession = randomUUID();
  const driver = path.join(home, "driver.mjs");
  fs.writeFileSync(driver, `
    import { spawn } from "node:child_process";
    import { CLAUDE_LAUNCH_EVIDENCE, captureLaunch } from ${JSON.stringify(LAUNCH_EVIDENCE_PATH)};
    const [payload, oversize] = process.argv.slice(2);
    const evidence = { configDir: ${JSON.stringify(configDir)}, jsonResult: true,
      context: captureLaunch({ runtime: "claude", mode: "headless", homeDir: ${JSON.stringify(home)} }) };
    const child = spawn(process.execPath, [${JSON.stringify(SUPERVISOR_PATH)}, process.execPath, "-e",
      "if (process.env.AIMGR_CLAUDE_LAUNCH_EVIDENCE) process.exit(9);" +
      "process.stdout.write(process.argv[2] === 'yes' ? ' '.repeat(1024 * 1024) : '');" +
      "process.stdout.write(process.argv[1]);", payload, oversize],
      { env: { [CLAUDE_LAUNCH_EVIDENCE]: JSON.stringify(evidence) }, stdio: ["ignore", "inherit", "inherit", "ipc"] });
    child.on("close", code => { process.exitCode = code; });
  `);
  const run = (id, oversize) => {
    const result = JSON.stringify({ type: "result", session_id: id, result: "bytes preserved" }) + "\n";
    const invocation = spawnSync("/bin/sh", ["-c", '"$@"', "sh", process.execPath, driver, result,
      oversize ? "yes" : "no"], {
      env: { CODEX_THREAD_ID: parentSession },
      encoding: "utf8", maxBuffer: 2 * 1024 * 1024, timeout: 5000,
    });
    assert.equal(invocation.status, 0, invocation.stderr);
    assert.equal(invocation.stdout, (oversize ? " ".repeat(1024 * 1024) : "") + result);
  };
  const receipts = path.join(home, ".aimgr", "session-owners", "claude", "launch-evidence");
  run(sessionId, false);
  const sessionDir = path.join(receipts, sessionId);
  const [name] = fs.readdirSync(sessionDir);
  const receipt = JSON.parse(fs.readFileSync(path.join(sessionDir, name), "utf8"));
  assert.equal(receipt.session_id, sessionId);
  assert.equal(receipt.launch_mode, "headless");
  assert.equal(receipt.terminal, false);
  assert.equal(receipt.binding_evidence, "claude_json_result");
  assert.equal(receipt.parent_session_id, parentSession);
  assert.equal(receipt.parent_runtime, "codex");
  assert.equal(receipt.parent_host, "m5");
  assert.equal(receipt.parent_source, "launcher");

  run(oversizeSession, true);
  assert.equal(fs.existsSync(path.join(receipts, oversizeSession)), false);
});

test("standalone Claude supervisor observes a real Node IPC disconnect", async () => {
  const supervisor = spawn(process.execPath, [
    SUPERVISOR_PATH,
    process.execPath,
    "-e",
    "console.log('READY'); setTimeout(() => process.exit(0), 1000)",
  ], {
    stdio: ["ignore", "pipe", "ignore", "ipc"],
  });
  await new Promise((resolve, reject) => {
    let output = "";
    const cleanup = () => {
      clearTimeout(timer);
      supervisor.removeListener("error", onError);
      supervisor.stdout.removeListener("data", onData);
    };
    const finish = (fn, value) => {
      cleanup();
      fn(value);
    };
    const onError = (error) => finish(reject, error);
    const onData = (chunk) => {
      output += chunk.toString("utf8");
      if (!output.includes("READY")) return;
      finish(resolve);
    };
    const timer = setTimeout(
      () => finish(reject, new Error("Claude supervisor child did not start.")),
      2_000,
    );
    supervisor.once("error", onError);
    supervisor.stdout.on("data", onData);
  });
  supervisor.disconnect();

  const deadline = Date.now() + 2_000;
  while (supervisor.exitCode === null && supervisor.signalCode === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (supervisor.exitCode === null && supervisor.signalCode === null) {
    supervisor.kill("SIGKILL");
  }
  assert.equal(supervisor.signalCode, "SIGTERM");
});

test("real supervisor IPC stops and resumes its Claude child", async () => {
  if (process.platform === "win32") return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aimgr-claude-pause-"));
  const scriptPath = path.join(dir, "counter.cjs");
  const countPath = path.join(dir, "count.txt");
  fs.writeFileSync(scriptPath, `
    const fs = require("node:fs");
    let count = 0;
    setInterval(() => fs.writeFileSync(process.argv[2], String(++count)), 20);
  `);
  const supervisor = spawn(process.execPath, [
    SUPERVISOR_PATH,
    process.execPath,
    scriptPath,
    countPath,
  ], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const count = () => {
    try { return Number(fs.readFileSync(countPath, "utf8")); } catch { return 0; }
  };
  const waitFor = async (predicate) => {
    const deadline = Date.now() + 2_000;
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error("Claude process control did not settle.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const sendControl = (requestId, action) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("Claude control acknowledgement timed out.")), 2_000);
    const finish = (error, ok) => {
      clearTimeout(timer);
      supervisor.removeListener("message", onMessage);
      if (error) reject(error);
      else resolve(ok);
    };
    const onMessage = (message) => {
      if (message?.type === CLAUDE_PROCESS_CONTROL_ACK_TYPE && message.requestId === requestId) {
        finish(null, message.ok);
      }
    };
    supervisor.on("message", onMessage);
    supervisor.send({ type: CLAUDE_PROCESS_CONTROL_MESSAGE_TYPE, requestId, action });
  });
  try {
    await waitFor(() => count() >= 3);
    assert.equal(await sendControl(1, "pause"), true);
    const before = count();
    await new Promise((resolve) => setTimeout(resolve, 120));
    const stoppedAt = count();
    assert.ok(stoppedAt <= before + 1);
    assert.equal(await sendControl(2, "resume"), true);
    await waitFor(() => count() >= stoppedAt + 2);
  } finally {
    supervisor.kill("SIGTERM");
    await new Promise((resolve) => {
      if (supervisor.exitCode !== null || supervisor.signalCode !== null) resolve();
      else supervisor.once("close", resolve);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
