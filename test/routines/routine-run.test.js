import test from "node:test";
import { CODEX_TEST_ENVIRONMENT, readCodexTestEnvironment } from "../helpers/codex-local.js";
import { codexAccountPaths } from "../../src/privacy/codex-account-state.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { executeRoutineWorker } from "../../src/routines/run.js";
import { runCli, runCliWithExitCode } from "../helpers/cli-runner.js";
import { mkTempHome } from "../helpers/files.js";

function routineDefinition(home, overrides = {}) {
  const cwd = path.join(home, "work");
  const promptFile = path.join(home, ".aimgr", "routines", "prompts", "demo.md");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.dirname(promptFile), { recursive: true });
  fs.writeFileSync(promptFile, "Perform the harmless test task exactly once.\n");
  return {
    calendar: [{ hour: 7, minute: 0 }],
    cwd,
    promptFile,
    provider: "anthropic",
    model: "claude-fable-5",
    thinking: "xhigh",
    herdrSession: "growth",
    spaceTitleFormat: "demo · {scheduled_local}",
    ...overrides,
  };
}

function configure(home, routine = routineDefinition(home)) {
  writeAimgrConfig({
    homeDir: home,
    config: {
      redis: { url: "redis://example.test:6379" },
      routines: { demo: routine },
    },
  });
  return routine;
}

function fakeParentSpawn(calls, home) {
  return (command, args) => {
    calls.push({ command, args });
    if (command === "fake-aim") {
      assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-bootstrap.lock")), true);
      const provider = args.includes("codex") ? "openai-codex" : "anthropic";
      const binding = provider === "openai-codex" ? "sol-a" : "fable-a";
      const authPath = path.join(home, ".prime", "agent", "auth.json");
      fs.mkdirSync(path.dirname(authPath), { recursive: true });
      fs.writeFileSync(authPath, JSON.stringify({
        [provider]: {
          type: "external",
          source: "aimgr",
          binding,
          expectedIdentityFingerprint: `fingerprint:${binding}`,
        },
      }));
      return {
        status: 0,
        stdout: JSON.stringify({
          ok: true,
          receipt: { providers: [{ provider, binding }] },
        }),
        stderr: "",
      };
    }
    if (command === "herdr" && args.includes("list")) {
      return {
        status: 0,
        stdout: JSON.stringify({
          result: { type: "workspace_list", workspaces: [{ workspace_id: "w-existing", focused: true }] },
        }),
        stderr: "",
      };
    }
    if (command === "herdr" && args.includes("create")) {
      const title = args[args.indexOf("--label") + 1];
      const cwd = args[args.indexOf("--cwd") + 1];
      return {
        status: 0,
        stdout: JSON.stringify({
          result: {
            type: "workspace_created",
            workspace: { workspace_id: "w-test", label: title, focused: false },
            tab: { tab_id: "t-test", workspace_id: "w-test" },
            root_pane: {
              pane_id: "p-test",
              workspace_id: "w-test",
              tab_id: "t-test",
              cwd,
              focused: false,
            },
          },
        }),
        stderr: "",
      };
    }
    if (command === "herdr" && args.includes("run")) {
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
  };
}
function receiptFiles(home) {
  const directory = path.join(home, ".aimgr", "routine-runs");
  return fs.existsSync(directory)
    ? fs.readdirSync(directory).map((name) => path.join(directory, name))
    : [];
}

async function fakeWorkspaceMove({ workspaceId }) {
  return { requested: "top", verified: true, position: 1, workspaceId };
}

test("manual routine runs use unique fire keys while overlap still creates no second Space", async () => {
  const home = mkTempHome();
  configure(home);
  const calls = [];
  const deps = {
    env: { HOME: home },
    routineNow: new Date(2026, 7, 15, 12, 34, 56),
    routineAimCommand: ["fake-aim"],
    spawnSyncImpl: fakeParentSpawn(calls, home),
    routineWorkspaceMoveImpl: fakeWorkspaceMove,
  };

  const first = JSON.parse(await runCli([
    "routine", "run", "demo", "--manual", "--json", "--home", home,
  ], deps));
  assert.equal(first.outcome, "queued");
  assert.equal(first.herdr.session, "growth");
  assert.equal(first.herdr.workspaceOrder.verified, true);
  assert.equal(first.herdr.workspaceOrder.position, 1);
  assert.match(first.herdr.title, /^demo · 2026-08-15 12:34 /);
  assert.equal(calls.filter((call) => call.command === "herdr").length, 3);
  assert.equal(calls.filter((call) => call.command === "fake-aim").length, 0);
  const paneRun = calls.find((call) => call.command === "herdr" && call.args.includes("run"));
  assert.doesNotMatch(paneRun.args.at(-1), /PRIME_AGENT_LAUNCHER_PATH/);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), true);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-bootstrap.lock")), false);

  const second = JSON.parse(await runCli([
    "routine", "run", "demo", "--manual", "--json", "--home", home,
  ], deps));
  assert.equal(second.outcome, "overlap");
  assert.notEqual(second.fireKey, first.fireKey);
  assert.equal(calls.filter((call) => call.command === "herdr").length, 3);
  assert.equal(receiptFiles(home).length, 2);
});

test("manual Claude and Codex dispatches preserve their verified caller privately before the worker starts", async t => {
  for (const definition of [claudeDefinition, codexDefinition]) {
    const home = mkTempHome();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    configure(home, definition(home));
    fs.mkdirSync(path.join(home, ".devcluster"));
    fs.writeFileSync(path.join(home, ".devcluster", "machine"), "studio\n");
    const parent = randomUUID(), ancestor = 70119;
    const registry = path.join(home, ".aimgr", "session-owners", "local-process");
    fs.mkdirSync(registry, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(registry, `${ancestor}.json`), JSON.stringify({
      host: "studio", started: "native birth", session_id: parent, runtime: "codex",
    }), { mode: 0o600 });
    const spawn = fakeParentSpawn([], home);
    const output = JSON.parse(await runCli(["routine", "run", "demo", "--manual", "--json", "--home", home], {
      env: { HOME: home },
      routineAimCommand: ["fake-aim"],
      routineWorkspaceMoveImpl: fakeWorkspaceMove,
      routineReadProcessesImpl: async () => new Map([
        [process.pid, { pid: process.pid, parentPid: ancestor }],
        [ancestor, { pid: ancestor, parentPid: 1, started: "native birth" }],
      ]),
      spawnSyncImpl(command, args) {
        if (command === "herdr" && args.includes("run")) {
          const [file] = receiptFiles(home);
          const receipt = JSON.parse(fs.readFileSync(file, "utf8"));
          assert.deepEqual(receipt.caller, {
            fireKey: receipt.fireKey, launch_id: receipt.fireKey.split("--manual-").at(-1), host: "studio",
            parent_session_id: parent, parent_runtime: "codex", parent_host: "studio", parent_source: "local_process",
          });
          assert.equal(fs.statSync(file).mode & 0o777, 0o600);
          assert.equal(args.at(-1).includes(parent), false);
        }
        return spawn(command, args);
      },
    }));
    assert.equal(output.outcome, "queued");
    assert.equal(Object.hasOwn(output, "caller"), false);
    assert.equal(JSON.stringify(output).includes(parent), false);
  }
});

test("routine caller observation is optional for manual native dispatches and skipped for scheduled or Prime dispatches", async t => {
  for (const [definition, manual, expectedReads] of [
    [claudeDefinition, true, 1], [codexDefinition, false, 0], [routineDefinition, true, 0],
  ]) {
    const home = mkTempHome();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    configure(home, definition(home));
    let reads = 0;
    const output = JSON.parse(await runCli([
      "routine", "run", "demo", ...(manual ? ["--manual"] : []), "--json", "--home", home,
    ], {
      env: { HOME: home, CODEX_THREAD_ID: randomUUID() },
      routineNow: new Date(2026, 7, 15, 7, 0, 0),
      routineAimCommand: ["fake-aim"],
      routineWorkspaceMoveImpl: fakeWorkspaceMove,
      spawnSyncImpl: fakeParentSpawn([], home),
      async routineReadProcessesImpl() { reads++; throw new Error("process table unavailable"); },
    }));
    assert.equal(output.outcome, "queued");
    assert.equal(reads, expectedReads);
    const disk = JSON.parse(fs.readFileSync(output.receiptPath, "utf8"));
    assert.equal(Object.hasOwn(disk, "caller"), false);
  }
});

test("late scheduled fire writes a missed receipt without selecting an account or creating a Space", async () => {
  const home = mkTempHome();
  configure(home);
  const calls = [];
  const result = JSON.parse(await runCli([
    "routine", "run", "demo", "--json", "--home", home,
  ], {
    env: { HOME: home },
    routineNow: new Date(2026, 7, 15, 7, 11, 0),
    routineAimCommand: ["fake-aim"],
    spawnSyncImpl: fakeParentSpawn(calls, home),
  }));
  assert.equal(result.outcome, "missed_window");
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), false);
});

test("concurrent routine retries recover a pre-reboot lock and launch only once", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home);
  const lockPath = path.join(home, ".aimgr", "routine-locks", "demo");
  const beforeBoot = new Date(Date.now() - (os.uptime() + 60) * 1_000);
  fs.utimesSync(lockPath, beforeBoot, beforeBoot);
  const calls = [];
  const deps = {
    env: { HOME: home },
    routineAimCommand: ["fake-aim"],
    spawnSyncImpl: fakeParentSpawn(calls, home),
    routineWorkspaceMoveImpl: fakeWorkspaceMove,
  };
  const argv = ["routine", "run", "demo", "--manual", "--json", "--home", home];
  const results = await Promise.all([runCli(argv, deps), runCli(argv, deps)]);
  assert.deepEqual(results.map((value) => JSON.parse(value).outcome).sort(), ["overlap", "queued"]);
  assert.equal(calls.filter((call) => call.args.includes("create")).length, 1);
  const interrupted = JSON.parse(fs.readFileSync(receipt.receiptPath, "utf8"));
  assert.equal(interrupted.outcome, "interrupted");
  assert.equal(interrupted.needsAttention, true);
  assert.equal(interrupted.herdr.workspaceId, receipt.herdr.workspaceId);
  assert.equal(fs.existsSync(lockPath), true);
});


test("a truncated pre-reboot owner record does not keep a routine locked", async () => {
  const home = mkTempHome();
  await prepareQueuedWorker(home);
  const lockPath = path.join(home, ".aimgr", "routine-locks", "demo");
  fs.writeFileSync(path.join(lockPath, "owner.json"), '{"token":');
  const beforeBoot = new Date(Date.now() - (os.uptime() + 60) * 1_000);
  fs.utimesSync(lockPath, beforeBoot, beforeBoot);
  const result = JSON.parse(await runCli([
    "routine", "run", "demo", "--manual", "--json", "--home", home,
  ], {
    env: { HOME: home },
    routineAimCommand: ["fake-aim"],
    spawnSyncImpl: fakeParentSpawn([], home),
    routineWorkspaceMoveImpl: fakeWorkspaceMove,
  }));
  assert.equal(result.outcome, "queued");
});

test("duplicate scheduled launch for the same local slot creates no second Space", async () => {
  const home = mkTempHome();
  configure(home);
  const calls = [];
  const deps = {
    env: { HOME: home },
    routineNow: new Date(2026, 7, 15, 7, 5, 0),
    routineAimCommand: ["fake-aim"],
    spawnSyncImpl: fakeParentSpawn(calls, home),
    routineWorkspaceMoveImpl: fakeWorkspaceMove,
  };
  const argv = ["routine", "run", "demo", "--json", "--home", home];
  const first = JSON.parse(await runCli(argv, deps));
  const second = JSON.parse(await runCli(argv, deps));
  assert.equal(first.outcome, "queued");
  assert.equal(second.outcome, "duplicate");
  assert.equal(calls.filter((call) => call.command === "herdr").length, 3);
  assert.equal(receiptFiles(home).length, 1);
});

test("workspace-order failure stays visible but does not block the routine", async () => {
  const home = mkTempHome();
  configure(home);
  const result = JSON.parse(await runCli([
    "routine", "run", "demo", "--manual", "--json", "--home", home,
  ], {
    env: { HOME: home },
    routineNow: new Date(2026, 7, 15, 12, 35, 0),
    routineAimCommand: ["fake-aim"],
    spawnSyncImpl: fakeParentSpawn([], home),
    async routineWorkspaceMoveImpl() {
      throw new Error("synthetic ordering failure");
    },
  }));
  assert.equal(result.outcome, "queued");
  assert.equal(result.herdr.workspaceOrder.requested, "top");
  assert.equal(result.herdr.workspaceOrder.verified, false);
  assert.match(result.herdr.workspaceOrder.error, /synthetic ordering failure/);
});

function writePinSession(sessionPath, {
  sessionId,
  cwd,
  provider = "anthropic",
  model = "claude-fable-5",
  binding = "fable-a",
  thinking = "xhigh",
}) {
  const entries = [
    { type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd },
    { type: "model_change", id: "model", parentId: null, timestamp: new Date().toISOString(), provider, modelId: model },
    { type: "thinking_level_change", id: "thinking", parentId: "model", timestamp: new Date().toISOString(), thinkingLevel: thinking },
    // A key-backed provider records no AIM credential binding at all.
    ...(binding === null ? [] : [{
      type: "custom",
      customType: "aimgr_credential_binding_v1",
      id: "binding",
      parentId: "thinking",
      timestamp: new Date().toISOString(),
      data: {
        source: "aimgr",
        provider,
        binding,
        identityFingerprint: `fingerprint:${binding}`,
      },
    }]),
    { type: "message", id: "pin-user", parentId: binding === null ? "thinking" : "binding", timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "pin" }] } },
    {
      type: "message",
      id: "pin-assistant",
      parentId: "pin-user",
      timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [], provider, model, stopReason: "stop" },
    },
  ];
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  fs.writeFileSync(sessionPath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

function appendTurn(sessionPath, prompt, { provider, model, suffix = "real", stopReason = "stop" }) {
  const entries = [
    { type: "message", id: `${suffix}-user`, parentId: "pin-assistant", timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: prompt }] } },
    {
      type: "message",
      id: `${suffix}-assistant`,
      parentId: `${suffix}-user`,
      timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [], provider, model, stopReason },
    },
  ];
  fs.appendFileSync(sessionPath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

function makeInteractiveRuntime({
  home,
  cwd,
  provider = "anthropic",
  pinModel = "claude-fable-5",
  binding = "fable-a",
  primeThinking = "xhigh",
  appendPrompt = true,
  assistantStopReason = "stop",
} = {}) {
  const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const sessionPath = path.join(home, ".prime", "agent", "sessions", `${sessionId}.jsonl`);
  const primeArgvs = [];
  const primeOptions = [];
  const promptSubmissions = [];
  const events = [];
  let tuiChild = null;
  let tuiRunning = false;
  let pinCalls = 0;
  const spawnSyncImpl = fakeParentSpawn([], home);

  const spawnImpl = (command, args, options = {}) => {
    if (command === "fake-prime" && options.stdio !== "inherit") {
      pinCalls += 1;
      primeArgvs.push(args);
      primeOptions.push(options);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
      assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-bootstrap.lock")), true);
      writePinSession(sessionPath, { sessionId, cwd, provider, model: pinModel, binding, thinking: primeThinking });
      child.stdout.end(`${JSON.stringify({ type: "session", id: sessionId })}\n`);
      child.stderr.end();
      setImmediate(() => child.emit("close", 0));
      return child;
    }
    if (command === "fake-prime" && options.stdio === "inherit") {
      primeArgvs.push(args);
      primeOptions.push(options);
      events.push("tui_started");
      const separator = args.indexOf("--");
      const prompt = separator === -1 ? null : args[separator + 1];
      if (prompt !== null) promptSubmissions.push(prompt);
      if (appendPrompt && prompt !== null) {
        appendTurn(sessionPath, prompt, {
          provider,
          model: pinModel,
          stopReason: assistantStopReason,
        });
        events.push("prompt_persisted");
        events.push("prompt_settled");
      }
      tuiChild = new EventEmitter();
      tuiRunning = true;
      const close = (code = 0, signal = null) => {
        if (!tuiRunning) return;
        tuiRunning = false;
        setImmediate(() => tuiChild.emit("close", code, signal));
      };
      tuiChild.kill = (signal) => close(143, signal);
      tuiChild.closeTui = close;
      return tuiChild;
    }
    throw new Error(`unexpected async command: ${command} ${args.join(" ")}`);
  };

  return {
    spawnImpl,
    spawnSyncImpl,
    primeArgvs,
    primeOptions,
    promptSubmissions,
    events,
    sessionPath,
    pinCalls: () => pinCalls,
    isTuiRunning: () => tuiRunning,
    closeTui(code = 0) {
      assert.ok(tuiChild, "interactive TUI was not started");
      tuiChild.closeTui(code);
    },
    submitFollowUp(text) {
      assert.equal(tuiRunning, true);
      appendTurn(sessionPath, text, { provider, model: pinModel, suffix: "followup" });
    },
  };
}

async function prepareQueuedWorker(home, definition = routineDefinition(home), { manual = true } = {}) {
  const routine = configure(home, definition);
  const calls = [];
  const output = JSON.parse(await runCli([
    "routine", "run", "demo", ...(manual ? ["--manual"] : []), "--json", "--home", home,
  ], {
    env: { HOME: home },
    routineNow: manual ? new Date(2026, 7, 15, 12, 34, 0) : new Date(2026, 7, 15, 7, 0, 0),
    routineAimCommand: ["fake-aim"],
    spawnSyncImpl: fakeParentSpawn(calls, home),
    routineWorkspaceMoveImpl: fakeWorkspaceMove,
  }));
  return { routine, receipt: output };
}

// Herdr as the worker sees it from inside its own Space. Never the real one.
// Like Herdr 0.9.0, closing the Space hangs up the close command running in it
// (`hangup: false` models a close that returns normally).
function fakeWorkerHerdr(receipt, space = {}, { closeError = null, hangup = true } = {}) {
  const calls = [];
  let closed = false;
  const impl = (command, args) => {
    assert.equal(command, "herdr");
    calls.push(args);
    if (args.includes("get")) {
      if (closed) {
        const id = receipt.herdr.workspaceId;
        return { status: 1, stdout: JSON.stringify({ error: { code: "workspace_not_found", message: `workspace ${id} not found` } }) };
      }
      return { status: 0, stdout: JSON.stringify({ result: { type: "workspace_info", workspace: {
        workspace_id: receipt.herdr.workspaceId, label: receipt.herdr.title, tab_count: 1, pane_count: 1, ...space,
      } } }) };
    }
    if (args.includes("close")) {
      if (closeError) return { status: 1, stdout: "", stderr: closeError };
      closed = true;
      return hangup ? { status: null, signal: "SIGHUP", stdout: "", stderr: "" } : { status: 0, stdout: "{}" };
    }
    throw new Error(`unexpected herdr call: ${args.join(" ")}`);
  };
  return { calls, impl, closes: () => calls.filter((args) => args.includes("close")) };
}

function workerContext(home, receipt, runtime) {
  let exitCode = 0;
  const herdr = fakeWorkerHerdr(receipt);
  return {
    herdr,
    routineHerdrSpawnSyncImpl: herdr.impl,
    positional: ["routine", "__execute", "demo", receipt.fireKey, JSON.parse(
      fs.readFileSync(path.join(home, ".aimgr", "routine-locks", "demo", "owner.json"), "utf8"),
    ).token],
    homeDir: home,
    cwd: receipt.configured.cwd,
    env: {
      HOME: home,
      PRIME_AGENT_CODING_AGENT_DIR: path.join(home, ".prime", "agent"),
      HERDR_SESSION: receipt.herdr.session,
      HERDR_WORKSPACE_ID: receipt.herdr.workspaceId,
      HERDR_PANE_ID: receipt.herdr.paneId,
    },
    stdout: { write() {} },
    stderr: { write() {} },
    primeLauncher: "fake-prime",
    routineAimCommand: ["fake-aim"],
    spawnSyncImpl: runtime.spawnSyncImpl,
    spawnImpl: runtime.spawnImpl,
    prepareCodexNativeInvocationImpl: runtime.prepareCodexNativeInvocationImpl,
    readCodexEnvironmentImpl: readCodexTestEnvironment,
    routineTimeouts: {
      promptAdmissionMs: 20,
      initialTurnMs: 100,
      pollMs: 1,
    },
    routineSleepImpl: () => new Promise((resolve) => setImmediate(resolve)),
    setExitCode(code) { exitCode = code; },
    getExitCode() { return exitCode; },
  };
}

async function waitUntil(predicate, message) {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail(message);
}

function latestUserText(sessionPath) {
  const entries = fs.readFileSync(sessionPath, "utf8").trim().split("\n").map(JSON.parse);
  const users = entries.filter((entry) => entry?.type === "message" && entry.message?.role === "user");
  return users.at(-1)?.message?.content?.[0]?.text ?? null;
}

test("worker recovers a pre-reboot bootstrap lock, admits one prompt, and releases occurrence ownership while its TUI stays live", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home);
  const bootstrapPath = path.join(home, ".aimgr", "routine-bootstrap.lock");
  fs.mkdirSync(bootstrapPath);
  const beforeBoot = new Date(Date.now() - (os.uptime() + 60) * 1_000);
  fs.utimesSync(bootstrapPath, beforeBoot, beforeBoot);
  const runtime = makeInteractiveRuntime({ home, cwd: receipt.configured.cwd });
  const context = workerContext(home, receipt, runtime);
  let workerSettled = false;
  const worker = executeRoutineWorker(context).finally(() => { workerSettled = true; });

  await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath, "utf8")).outcome === "completed", "initial turn did not settle");
  const completedWhileLive = JSON.parse(fs.readFileSync(receipt.receiptPath, "utf8"));
  assert.equal(workerSettled, false);
  assert.equal(runtime.isTuiRunning(), true);
  assert.equal(completedWhileLive.initialTurn.status, "idle");
  assert.equal(completedWhileLive.interactiveTui.status, "live");
  assert.equal(completedWhileLive.prompt.persistedSha256, completedWhileLive.prompt.effectiveSha256);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), false);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-bootstrap.lock")), false);

  assert.equal(runtime.primeArgvs.length, 2);
  assert.equal(runtime.primeArgvs.some((args) => args.includes("--dist")), false);
  assert.ok(runtime.primeArgvs[0].includes("--no-tools"));
  assert.ok(runtime.primeArgvs[0].includes("--print"));
  assert.equal(runtime.primeOptions[1].stdio, "inherit");
  assert.equal(runtime.primeOptions[1].detached, false);
  assert.equal(runtime.primeArgvs[1].includes("--print"), false);
  assert.equal(runtime.primeArgvs[1].includes("--mode"), false);
  assert.equal(runtime.primeArgvs[1][runtime.primeArgvs[1].indexOf("--resume") + 1], runtime.sessionPath);
  assert.equal(runtime.promptSubmissions.length, 1);
  assert.equal(runtime.primeArgvs[1].filter((arg) => arg === "--").length, 1);
  assert.equal(runtime.primeArgvs[1][runtime.primeArgvs[1].indexOf("--") + 1], "Perform the harmless test task exactly once.");
  assert.ok(runtime.events.indexOf("tui_started") < runtime.events.indexOf("prompt_persisted"));
  assert.ok(runtime.events.indexOf("prompt_persisted") < runtime.events.indexOf("prompt_settled"));

  runtime.submitFollowUp("AIM_SCHEDULE_FOLLOWUP_OK");
  assert.equal(latestUserText(runtime.sessionPath), "AIM_SCHEDULE_FOLLOWUP_OK");
  runtime.closeTui();
  const afterExit = await worker;
  assert.equal(afterExit.outcome, "completed");
  assert.equal(afterExit.interactiveTui.status, "exited");
  assert.equal(context.getExitCode(), 0);
});

test("worker supports the exact Sol X High pin and interactive same-session resume path", async () => {
  const home = mkTempHome();
  const definition = routineDefinition(home, {
    provider: "openai-codex",
    model: "gpt-5.6-sol",
  });
  const { receipt } = await prepareQueuedWorker(home, definition);
  const runtime = makeInteractiveRuntime({
    home,
    cwd: receipt.configured.cwd,
    provider: "openai-codex",
    pinModel: "gpt-5.6-sol",
    binding: "sol-a",
  });
  const worker = executeRoutineWorker(workerContext(home, receipt, runtime));
  await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath, "utf8")).outcome === "completed", "Sol initial turn did not settle");
  runtime.closeTui();
  const completed = await worker;
  assert.equal(completed.observed.provider, "openai-codex");
  assert.equal(completed.observed.model, "gpt-5.6-sol");
  assert.equal(completed.prime.binding, "sol-a");
  assert.equal(runtime.primeArgvs[1][runtime.primeArgvs[1].indexOf("--resume") + 1], runtime.sessionPath);
});

function keyBackedDefinition(home, overrides = {}) {
  return routineDefinition(home, {
    provider: "openrouter",
    model: "deepseek/deepseek-v4.1-flash",
    thinking: "low",
    ...overrides,
  });
}

function writePrimeModelCatalog(home, { provider = "openrouter", models = ["deepseek/deepseek-v4.1-flash"] } = {}) {
  const catalogPath = path.join(home, ".prime", "agent", "models.json");
  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  fs.writeFileSync(catalogPath, JSON.stringify({
    providers: { [provider]: { apiKey: "test-key-source", models: models.map((id) => ({ id })) } },
  }));
  return catalogPath;
}

function withoutAccountSelection(runtime) {
  const spawnSync = runtime.spawnSyncImpl;
  runtime.spawnSyncImpl = (command, args) => {
    if (command === "fake-aim") {
      throw new Error(`unexpected AIM account selection: ${args.join(" ")}`);
    }
    return spawnSync(command, args);
  };
  return runtime;
}

test("worker runs a key-backed Prime provider without AIM account selection", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, keyBackedDefinition(home));
  writePrimeModelCatalog(home);
  const runtime = withoutAccountSelection(makeInteractiveRuntime({
    home,
    cwd: receipt.configured.cwd,
    provider: "openrouter",
    pinModel: "deepseek/deepseek-v4.1-flash",
    binding: null,
    primeThinking: "low",
  }));
  const worker = executeRoutineWorker(workerContext(home, receipt, runtime));
  await waitUntil(
    () => JSON.parse(fs.readFileSync(receipt.receiptPath, "utf8")).outcome === "completed",
    "key-backed initial turn did not settle",
  );
  runtime.closeTui();
  const completed = await worker;
  assert.equal(completed.selectedAccount.keyBacked, true);
  assert.equal(completed.selectedAccount.binding, null);
  assert.equal(completed.observed.provider, "openrouter");
  assert.equal(completed.observed.model, "deepseek/deepseek-v4.1-flash");
  assert.equal(completed.observed.thinking, "low");
  assert.equal(completed.prime.binding, null);
  assert.equal(completed.prime.identityFingerprint, null);
  assert.equal(completed.interactiveTui.status, "exited");
  assert.equal(runtime.promptSubmissions.length, 1);
  assert.equal(runtime.primeArgvs[0][runtime.primeArgvs[0].indexOf("--provider") + 1], "openrouter");
  assert.equal(runtime.primeArgvs[0][runtime.primeArgvs[0].indexOf("--model") + 1], "deepseek/deepseek-v4.1-flash");
  assert.equal(runtime.primeArgvs[0][runtime.primeArgvs[0].indexOf("--thinking") + 1], "low");
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-bootstrap.lock")), false);
});

test("key-backed Prime routine fails closed when the catalog lacks the pinned model", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, keyBackedDefinition(home));
  writePrimeModelCatalog(home, { models: ["some/other-model"] });
  const runtime = withoutAccountSelection(makeInteractiveRuntime({
    home,
    cwd: receipt.configured.cwd,
    provider: "openrouter",
    pinModel: "deepseek/deepseek-v4.1-flash",
    binding: null,
    primeThinking: "low",
  }));
  await assert.rejects(
    () => executeRoutineWorker(workerContext(home, receipt, runtime)),
    /does not declare model deepseek\/deepseek-v4.1-flash/,
  );
  const failed = JSON.parse(fs.readFileSync(receipt.receiptPath, "utf8"));
  assert.equal(failed.outcome, "failed_before_prompt");
  assert.equal(failed.prompt.admittedAt, null);
  assert.equal(failed.exitCode, 1);
  assert.equal(runtime.pinCalls(), 0);
  assert.equal(runtime.promptSubmissions.length, 0);
});

test("worker fails closed before prompt admission when the pinned model mismatches", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home);
  const runtime = makeInteractiveRuntime({ home, cwd: receipt.configured.cwd, pinModel: "wrong-model" });
  const context = workerContext(home, receipt, runtime);

  await assert.rejects(() => executeRoutineWorker(context), /Prime pin mismatch/);
  const failed = JSON.parse(fs.readFileSync(receipt.receiptPath, "utf8"));
  assert.equal(failed.outcome, "failed_before_prompt");
  assert.equal(failed.prompt.admittedAt, null);
  assert.equal(failed.needsAttention, false);
  assert.equal(runtime.pinCalls(), 1);
  assert.equal(runtime.promptSubmissions.length, 0);
});

test("worker marks an admitted provider error for attention without replaying", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home);
  const runtime = makeInteractiveRuntime({
    home,
    cwd: receipt.configured.cwd,
    assistantStopReason: "error",
  });
  const context = workerContext(home, receipt, runtime);
  const worker = executeRoutineWorker(context);
  worker.catch(() => {});

  await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath, "utf8")).outcome === "needs_attention", "attention receipt was not written");
  const failedWhileLive = JSON.parse(fs.readFileSync(receipt.receiptPath, "utf8"));
  assert.ok(failedWhileLive.prompt.admittedAt);
  assert.equal(failedWhileLive.needsAttention, true);
  assert.equal(runtime.promptSubmissions.length, 1);
  assert.equal(runtime.isTuiRunning(), true);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), false);
  runtime.closeTui();
  await assert.rejects(() => worker, /stopReason=error/);
});

test("worker terminates an unadmitted startup client as ambiguous and never retries", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home);
  const runtime = makeInteractiveRuntime({
    home,
    cwd: receipt.configured.cwd,
    appendPrompt: false,
  });
  const context = workerContext(home, receipt, runtime);

  await assert.rejects(() => executeRoutineWorker(context), /admission was not proven/);
  const ambiguous = JSON.parse(fs.readFileSync(receipt.receiptPath, "utf8"));
  assert.equal(ambiguous.prompt.admittedAt, null);
  assert.equal(ambiguous.needsAttention, true);
  assert.equal(runtime.promptSubmissions.length, 1);
  assert.equal(runtime.isTuiRunning(), false);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-bootstrap.lock")), false);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), false);
});


test("worker in Herdr's default session, which sets no HERDR_SESSION, passes the Herdr check", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, routineDefinition(home, { herdrSession: "default" }));
  const runtime = makeInteractiveRuntime({ home, cwd: receipt.configured.cwd, pinModel: "wrong-model" });
  const context = workerContext(home, receipt, runtime);
  delete context.env.HERDR_SESSION;

  await assert.rejects(() => executeRoutineWorker(context), /Prime pin mismatch/);
});

test("worker for a named Herdr session still rejects a pane with no HERDR_SESSION", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home);
  const runtime = makeInteractiveRuntime({ home, cwd: receipt.configured.cwd });
  const context = workerContext(home, receipt, runtime);
  delete context.env.HERDR_SESSION;

  await assert.rejects(() => executeRoutineWorker(context), /Herdr mismatch: expected=growth\/.* actual=default\//);
  assert.equal(runtime.pinCalls(), 0);
});

test("worker rejects routine config drift before starting Prime", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home);
  configure(home, routineDefinition(home, { model: "changed-model" }));
  const runtime = makeInteractiveRuntime({ home, cwd: receipt.configured.cwd });
  const context = workerContext(home, receipt, runtime);

  await assert.rejects(() => executeRoutineWorker(context), /configuration changed/);
  const failed = JSON.parse(fs.readFileSync(receipt.receiptPath, "utf8"));
  assert.equal(failed.outcome, "failed_before_prompt");
  assert.equal(failed.prompt.admittedAt, null);
  assert.equal(runtime.pinCalls(), 0);
});

test("busy bootstrap contention fails visibly inside the retained Space", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home);
  const runtime = makeInteractiveRuntime({ home, cwd: receipt.configured.cwd });
  const context = workerContext(home, receipt, runtime);
  context.routineLockfileImpl = {
    async lock() {
      throw Object.assign(new Error("busy"), { code: "ELOCKED" });
    },
  };

  await assert.rejects(() => executeRoutineWorker(context), /remained busy/);
  const failed = JSON.parse(fs.readFileSync(receipt.receiptPath, "utf8"));
  assert.equal(failed.outcome, "failed_before_prompt");
  assert.equal(failed.herdr.workspaceId, "w-test");
  assert.equal(failed.prompt.admittedAt, null);
  assert.equal(failed.exitCode, 1);
  assert.equal(runtime.pinCalls(), 0);
});

function codexDefinition(home, overrides = {}) {
  return routineDefinition(home, {
    agent: "codex", provider: "openai-codex", model: "gpt-6-astra", thinking: "xhigh", ...overrides,
  });
}

function makeCodexRuntime(home, options = {}) {
  const sessionId = "12345678-1234-4234-8234-123456789abc";
  const calls = [];
  let submitted = "";
  let tui;
  const kills = [];
  const prepared = codexAccountPaths({ homeDir: home, accountId: "acct-test", environment: CODEX_TEST_ENVIRONMENT });
  const rolloutPath = path.join(prepared.codexHome, "sessions", "2026", "08", "15",
    `rollout-2026-08-15T12-34-00-${sessionId}.jsonl`);
  const initialArtifactSet = "a".repeat(64);
  const runtime = {
    sessionId, calls, kills, prepared,
    async prepareCodexNativeInvocationImpl(request) {
      assert.equal(request.prepared.codexHome, request.env.CODEX_HOME);
      assert.equal(request.command, undefined, "normal routine selects the admitted artifact independently of PATH");
      if (request.args.includes("resume")) {
        assert.equal(request.env.AIMGR_CODEX_ARTIFACT_SET, initialArtifactSet,
          "interactive resume must pin the initial turn's artifact set against mid-routine upgrades");
      }
      let closed = false;
      return { ...request, command: "codex", artifact: { artifactSet: initialArtifactSet }, environmentFd: 3, closeEnvironment() {}, async close() { closed = true; },
        get closed() { return closed; } };
    },
    get submitted() { return submitted; },
    get rolloutPath() { return rolloutPath; },
    closeTui(code = 0) { tui.emit("close", code, null); },
    appendRollout(entry) { fs.appendFileSync(rolloutPath, `${JSON.stringify(entry)}\n`); },
    spawnSyncImpl(command, args) {
      assert.equal(command, "fake-aim");
      assert.deepEqual(args, ["codex", "__routine-use", "--home", home]);
      return { status: 0, stdout: JSON.stringify({ ok: true, activated: {
        receipt: { label: "test", accountId: "acct-test" },
        prepared: { ...prepared, accountId: options.wrongAccount ? "wrong" : prepared.accountId },
      } }) };
    },
    spawnImpl(command, args, spawnOptions) {
      calls.push({ command, args, options: spawnOptions });
      assert.equal(command, "codex");
      const child = new EventEmitter();
      if (args.includes("resume")) {
        assert.deepEqual(spawnOptions.stdio, ["inherit", "inherit", "inherit", 3]);
        assert.equal(args.at(-1), sessionId);
        assert.equal(args.includes("--last"), false);
        tui = child;
        child.kill = (signal) => {
          kills.push(signal);
          if (!options.ignoreTuiTerm || signal === "SIGKILL") setImmediate(() => child.emit("close", null, signal));
        };
        // Codex writes its settings on resume; that is not a person replying.
        if (options.rollout) runtime.appendRollout({ type: "event_msg", payload: { type: "thread_settings_applied" } });
        if (options.resumeError) setImmediate(() => child.emit("error", new Error("resume unavailable")));
        return child;
      }
      if (options.rollout) {
        fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
        fs.writeFileSync(rolloutPath, `${JSON.stringify({ type: "session_meta", payload: { id: sessionId } })}\n`
          + `${JSON.stringify({ type: "event_msg", payload: { type: "task_started" } })}\n`);
      }
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({ write(chunk, _encoding, callback) { submitted += chunk.toString(); callback(); } });
      child.kill = (signal) => {
        kills.push(signal);
        if (!options.ignoreTerm || signal === "SIGKILL") setImmediate(() => child.emit("close", null, signal));
      };
      setImmediate(() => {
        if (options.spawnError) { child.emit("error", Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" })); return; }
        const events = options.events ?? [
          { type: "thread.started", thread_id: sessionId },
          { type: "turn.started" },
          { type: "item.completed", item: { type: "agent_message", text: "Done ✓" } },
          { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 3 } },
        ];
        const bytes = Buffer.from(events.map((event) => typeof event === "string" ? event : JSON.stringify(event)).join("\n") + (options.hang ? "\n" : ""));
        // Split every byte, including Unicode and the final line without LF.
        for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
        if (!options.hang) child.emit("close", options.exitCode ?? 0, null);
      });
      return child;
    },
  };
  return runtime;
}

test("Codex routine executes the prompt once, saves events, and resumes that session while releasing overlap protection", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home, { model: "astra" }));
  const runtime = makeCodexRuntime(home);
  const context = workerContext(home, receipt, runtime);
  context.env.CODEX_API_KEY = "must-not-use-this-key";
  context.env.OPENAI_API_KEY = "synthetic-independent-tool-key";
  const worker = executeRoutineWorker(context);
  await waitUntil(() => runtime.calls.length === 2, "Codex TUI did not open");
  const saved = JSON.parse(fs.readFileSync(receipt.receiptPath));
  assert.equal(saved.outcome, "completed");
  assert.equal(saved.codex.sessionId, runtime.sessionId);
  assert.deepEqual(saved.codex.usage, { input_tokens: 10, output_tokens: 3 });
  assert.equal(saved.prompt.stdinSha256, saved.prompt.effectiveSha256);
  assert.equal(saved.prompt.persistedSha256, null);
  assert.equal(runtime.submitted, fs.readFileSync(receipt.configured.promptFile, "utf8").trim());
  assert.match(fs.readFileSync(saved.codex.eventsPath, "utf8"), /Done ✓/);
  assert.equal(fs.statSync(saved.codex.eventsPath).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), false);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-bootstrap.lock")), false);
  for (const call of runtime.calls) {
    assert.equal(call.options.cwd, receipt.configured.cwd);
    assert.equal(call.options.env.CODEX_HOME, runtime.prepared.codexHome);
    assert.equal(call.options.env.CODEX_API_KEY, undefined);
    assert.equal(call.options.env.OPENAI_API_KEY, "synthetic-independent-tool-key");
    assert.deepEqual(call.args.slice(0, 6), ["--profile", "yolo", "--model", "gpt-6.3-astra", "-c", 'model_reasoning_effort="xhigh"']);
  }
  assert.equal(runtime.calls[0].args.at(-1), "-");
  runtime.closeTui();
  const result = await worker;
  assert.equal(result.interactiveTui.status, "exited");
  assert.equal(context.getExitCode(), 0);
  // Without its thread file AIM cannot tell whether someone replied, so it keeps the Space.
  assert.equal(result.interactiveTui.followUp, "unwatched");
  assert.deepEqual(context.herdr.calls, []);
});

test("finished Codex job nobody replied to is stopped after the grace period and its Space closed", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home));
  const runtime = makeCodexRuntime(home, { rollout: true });
  const context = workerContext(home, receipt, runtime);
  context.routineTimeouts.codexFollowUpMs = 30;
  const result = await executeRoutineWorker(context);
  assert.equal(result.outcome, "completed");
  assert.equal(result.needsAttention, false);
  assert.equal(result.exitCode, 0);
  assert.equal(context.getExitCode(), 0);
  assert.equal(result.interactiveTui.followUp, "stopped");
  assert.equal(result.interactiveTui.stoppedBy, "aim");
  assert.deepEqual(runtime.kills, ["SIGTERM"]);
  assert.deepEqual(context.herdr.closes(), [["--session", "growth", "workspace", "close", "w-test"]]);
  assert.equal(result.herdr.close.status, "closed");
  assert.equal(readReceipt(receipt).herdr.close.status, "closed");
});

test("Codex TUI that ignores the stop is killed before its Space is closed", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home));
  const runtime = makeCodexRuntime(home, { rollout: true, ignoreTuiTerm: true });
  const context = workerContext(home, receipt, runtime);
  Object.assign(context.routineTimeouts, { codexFollowUpMs: 30, codexStopGraceMs: 5 });
  const result = await executeRoutineWorker(context);
  assert.deepEqual(runtime.kills, ["SIGTERM", "SIGKILL"]);
  assert.equal(result.herdr.close.status, "closed");
});

test("finished Codex job someone replied to keeps its Space and Codex", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home));
  const runtime = makeCodexRuntime(home, { rollout: true });
  const context = workerContext(home, receipt, runtime);
  context.routineTimeouts.codexFollowUpMs = 200;
  const worker = executeRoutineWorker(context);
  await waitUntil(() => runtime.calls.length === 2, "Codex TUI did not open");
  runtime.appendRollout({ type: "event_msg", payload: { type: "task_started", turn_attribution: { turn_trigger: "user" } } });
  await waitUntil(() => readReceipt(receipt).personJoinedAt, "reply not noticed");
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.deepEqual(runtime.kills, []);
  runtime.closeTui();
  const result = await worker;
  assert.equal(result.interactiveTui.followUp, "joined");
  assert.equal(result.interactiveTui.stoppedBy, undefined);
  assert.deepEqual(context.herdr.calls, []);
});

test("DeepSeek Codex routine uses the API profile without selecting a ChatGPT account", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home, {
    provider: "deepseek", profile: "dsflash", model: "deepseek-flash", thinking: "high",
  }));
  const runtime = makeCodexRuntime(home);
  runtime.spawnSyncImpl = () => { throw new Error("API profile must not select an AIM account"); };
  const context = workerContext(home, receipt, runtime);
  context.env.DEEPSEEK_API_KEY = "test-provider-key";
  const worker = executeRoutineWorker(context);
  await waitUntil(() => runtime.calls.length === 2, "DeepSeek TUI did not open");
  const saved = JSON.parse(fs.readFileSync(receipt.receiptPath));
  assert.equal(saved.outcome, "completed");
  assert.equal(saved.selectedAccount.binding, null);
  assert.equal(saved.selectedAccount.keyBacked, true);
  for (const call of runtime.calls) {
    assert.deepEqual(call.args.slice(0, 8), [
      "--profile", "dsflash", "--model", "deepseek-flash",
      "-c", 'model_reasoning_effort="high"', "-c", 'model_provider="deepseek"',
    ]);
    assert.equal(call.args.some((arg) => arg.startsWith("forced_login_method=")), false);
    assert.equal(call.options.env.DEEPSEEK_API_KEY, "test-provider-key");
  }
  runtime.closeTui();
  await worker;
});

for (const [name, options, error, outcome] of [
  ["wrong selected account", { wrongAccount: true }, /selected Codex account/, "failed_before_prompt"],
  ["missing executable", { spawnError: true }, /ENOENT/, "failed_before_prompt"],
  ["missing completion", { events: [
    { type: "thread.started", thread_id: "12345678-1234-4234-8234-123456789abc" }, { type: "turn.started" },
  ] }, /without a completed turn/, "needs_attention"],
  ["failed turn", { events: [
    { type: "thread.started", thread_id: "12345678-1234-4234-8234-123456789abc" }, { type: "turn.started" },
    { type: "turn.failed", error: { message: "rate limited" } },
  ] }, /rate limited/, "needs_attention"],
  ["unclean exit", { exitCode: 1 }, /exited 1/, "needs_attention"],
  ["malformed event", { events: ["{broken-json"] }, /JSON/, "failed_before_prompt"],
  ["timeout", { hang: true, ignoreTerm: true, events: [
    { type: "thread.started", thread_id: "12345678-1234-4234-8234-123456789abc" }, { type: "turn.started" },
  ] }, /exceeded/, "needs_attention"],
]) {
  test(`Codex routine handles ${name} without a second prompt or retained ownership`, async () => {
    const home = mkTempHome();
    const { receipt } = await prepareQueuedWorker(home, codexDefinition(home));
    const runtime = makeCodexRuntime(home, options);
    const context = workerContext(home, receipt, runtime);
    context.routineTimeouts.killGraceMs = 5;
    await assert.rejects(executeRoutineWorker(context), error);
    const saved = JSON.parse(fs.readFileSync(receipt.receiptPath));
    assert.equal(saved.outcome, outcome);
    assert.equal(context.getExitCode(), 1);
    assert.equal(runtime.calls.some((call) => call.args.includes("resume")), false);
    assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), false);
    assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-bootstrap.lock")), false);
    if (options.ignoreTerm) assert.deepEqual(runtime.kills, ["SIGTERM", "SIGKILL"]);
  });
}

const CODEX_HANG = { hang: true, events: [
  { type: "thread.started", thread_id: "12345678-1234-4234-8234-123456789abc" }, { type: "turn.started" },
] };

// A real command, so the message, its exit code and its input all cross a process.
function notifyFixture(home, { failures = 0 } = {}) {
  const file = path.join(home, "notice.txt");
  const count = path.join(home, "notice-attempts");
  const script = `n=$(cat "$2" 2>/dev/null || echo 0); echo $((n+1)) > "$2"; [ "$n" -ge ${failures} ] || { echo busy >&2; exit 3; }; cat > "$1"`;
  return { file, count, notifyCommand: ["/bin/sh", "-c", script, "sh", file, count] };
}

test("each routine stops at its own time limit, and one without a limit gets two hours", async () => {
  const originalSetTimeout = globalThis.setTimeout;
  for (const [overrides, minutes] of [[{ timeLimitMinutes: 240 }, 240], [{}, 120]]) {
    const home = mkTempHome();
    const { receipt } = await prepareQueuedWorker(home, codexDefinition(home, overrides));
    assert.equal(receipt.configured.timeLimitMinutes, minutes);
    const context = workerContext(home, receipt, makeCodexRuntime(home, CODEX_HANG));
    delete context.routineTimeouts.initialTurnMs;
    const requested = [];
    globalThis.setTimeout = (callback, delay, ...args) => {
      if (delay >= 60 * 60_000) { requested.push(delay); return originalSetTimeout(callback, 20, ...args); }
      return originalSetTimeout(callback, delay, ...args);
    };
    try {
      await assert.rejects(executeRoutineWorker(context), new RegExp(`exceeded ${minutes * 60_000}ms`));
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
    assert.deepEqual(requested, [minutes * 60_000]);
  }
});

test("a run cut off at its limit tells its owner why, retrying a notice that fails", async () => {
  const home = mkTempHome();
  const notice = notifyFixture(home, { failures: 1 });
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home, { notifyCommand: notice.notifyCommand }));
  await assert.rejects(executeRoutineWorker(workerContext(home, receipt, makeCodexRuntime(home, CODEX_HANG))), /exceeded/);
  const message = fs.readFileSync(notice.file, "utf8");
  assert.match(message, /scheduled agent demo stopped before it finished/);
  assert.match(message, /Reason: Codex initial turn exceeded 100ms/);
  assert.ok(message.includes(receipt.receiptPath));
  const saved = JSON.parse(fs.readFileSync(receipt.receiptPath));
  assert.equal(saved.ownerNotice.status, "sent");
  assert.equal(saved.ownerNotice.attempts, 2);
  assert.equal(saved.outcome, "needs_attention");
});

test("a notice that never gets through is recorded and leaves the run's own result alone", async () => {
  const home = mkTempHome();
  const notice = notifyFixture(home, { failures: 99 });
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home, { notifyCommand: notice.notifyCommand }));
  await assert.rejects(executeRoutineWorker(workerContext(home, receipt, makeCodexRuntime(home, CODEX_HANG))), /exceeded/);
  const saved = JSON.parse(fs.readFileSync(receipt.receiptPath));
  assert.equal(saved.ownerNotice.status, "failed");
  assert.match(saved.ownerNotice.error, /exited 3: busy/);
  assert.equal(fs.readFileSync(notice.count, "utf8").trim(), "3");
  assert.match(saved.error, /exceeded/);
});

test("a finished run and one stopped with Ctrl-C send no notice", async () => {
  for (const interrupt of [false, true]) {
    const home = mkTempHome();
    const notice = notifyFixture(home);
    const { receipt } = await prepareQueuedWorker(home, codexDefinition(home, { notifyCommand: notice.notifyCommand }));
    const runtime = makeCodexRuntime(home, interrupt ? CODEX_HANG : {});
    const context = workerContext(home, receipt, runtime);
    context.routineTimeouts.initialTurnMs = 5_000;
    const worker = executeRoutineWorker(context);
    if (interrupt) {
      const rejected = assert.rejects(worker, /interrupted by SIGINT/);
      await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath)).outcome === "prompt_admitted", "prompt was not admitted");
      process.emit("SIGINT");
      await rejected;
    } else {
      await waitUntil(() => runtime.calls.length === 2, "Codex TUI did not open");
      runtime.closeTui();
      await worker;
    }
    assert.equal(fs.existsSync(notice.count), false);
  }
});

for (const signal of ["SIGTERM", "SIGHUP"]) {
  test(`a run killed by ${signal} tells its owner once, even as its terminal goes away`, async () => {
    for (const agent of ["codex", "claude"]) {
      const home = mkTempHome();
      const notice = notifyFixture(home, { failures: 1 });
      const definition = (agent === "codex" ? codexDefinition : claudeDefinition)(home, { notifyCommand: notice.notifyCommand });
      const { receipt } = await prepareQueuedWorker(home, definition);
      const runtime = agent === "codex" ? makeCodexRuntime(home, CODEX_HANG) : makeClaudeRuntime(home);
      const context = (agent === "codex" ? workerContext : claudeWorkerContext)(home, receipt, runtime);
      context.routineTimeouts.initialTurnMs = 5_000;
      const listenersBefore = ["SIGTERM", "SIGHUP"].map((name) => process.listenerCount(name));
      let guardedDuringNotice = false;
      context.routineSleepImpl = async () => {
        if (fs.existsSync(notice.count)) {
          guardedDuringNotice = process.listenerCount("SIGHUP") > listenersBefore[1];
          process.emit("SIGHUP");
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      };
      const worker = executeRoutineWorker(context);
      const ended = agent === "codex" ? assert.rejects(worker, new RegExp(`interrupted by ${signal}`)) : worker;
      if (agent === "claude") {
        await waitUntil(() => runtime.active, "Claude UI did not start");
        runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256 });
      }
      await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath)).outcome === "prompt_admitted", "prompt was not admitted");
      process.emit(signal);
      await ended;
      assert.match(fs.readFileSync(notice.file, "utf8"), new RegExp(`demo stopped before it finished[^]*interrupted by ${signal}`));
      assert.equal(JSON.parse(fs.readFileSync(receipt.receiptPath)).ownerNotice.attempts, 2);
      assert.equal(guardedDuringNotice, true);
      assert.deepEqual(["SIGTERM", "SIGHUP"].map((name) => process.listenerCount(name)), listenersBefore);
    }
  });
}

test("a killed run sends its notice before the agent has finished stopping", async () => {
  for (const agent of ["codex", "claude"]) {
    const home = mkTempHome();
    const notice = notifyFixture(home);
    const definition = (agent === "codex" ? codexDefinition : claudeDefinition)(home, { notifyCommand: notice.notifyCommand });
    const { receipt } = await prepareQueuedWorker(home, definition);
    const runtime = agent === "codex" ? makeCodexRuntime(home, { ...CODEX_HANG, ignoreTerm: true }) : makeClaudeRuntime(home);
    const context = (agent === "codex" ? workerContext : claudeWorkerContext)(home, receipt, runtime);
    Object.assign(context.routineTimeouts, { initialTurnMs: 5_000, killGraceMs: 600 });
    if (agent === "claude") {
      context.runClaudeCliImpl = ({ signal, ...launch }) => runtime.runClaudeCliImpl({ ...launch, signal: new AbortController().signal });
    }
    const worker = executeRoutineWorker(context);
    const ended = agent === "codex" ? assert.rejects(worker, /interrupted by SIGTERM/) : worker;
    if (agent === "claude") {
      await waitUntil(() => runtime.active, "Claude UI did not start");
      runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256 });
    }
    await waitUntil(() => readReceipt(receipt).outcome === "prompt_admitted", "prompt was not admitted");
    let over = false;
    ended.then(() => { over = true; });
    process.emit("SIGTERM");
    process.emit("SIGHUP");
    assert.match(readReceipt(receipt).error, /interrupted by SIGTERM/);
    await waitUntil(() => fs.existsSync(notice.file) && fs.readFileSync(notice.file, "utf8").includes("Receipt on"), "owner was not told");
    assert.equal(over, false);
    if (agent === "claude") runtime.closeTui(1);
    await ended;
    assert.equal(fs.readFileSync(notice.count, "utf8").trim(), "1");
  }
});

for (const [name, stop, told] of [
  ["with background work still running", { backgroundTasks: 2, sessionCrons: 0 }, true],
  ["without saying it was done", { backgroundTasks: 0, sessionCrons: 0 }, true],
  ["after it said it was done", { backgroundTasks: 0, sessionCrons: 0, jobStatus: { state: "done", detail: null } }, false],
]) {
  test(`a Claude run killed ${name} ${told ? "tells its owner" : "stays quiet"}`, async () => {
    const home = mkTempHome();
    const notice = notifyFixture(home);
    const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home, { notifyCommand: notice.notifyCommand }));
    const runtime = makeClaudeRuntime(home);
    const context = claudeWorkerContext(home, receipt, runtime);
    context.routineTimeouts.initialTurnMs = 5_000;
    const worker = executeRoutineWorker(context);
    await waitUntil(() => runtime.active, "Claude UI did not start");
    runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256 });
    runtime.emit("Stop", stop);
    await waitUntil(() => readReceipt(receipt).outcome === "completed", "turn not settled");
    process.emit("SIGTERM");
    await worker;
    assert.equal(fs.existsSync(notice.count), told);
    assert.equal(readReceipt(receipt).outcome, told ? "needs_attention" : "completed");
  });
}

async function startNotifiedClaude(timeouts = {}) {
  const home = mkTempHome();
  const notice = notifyFixture(home);
  const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home, { notifyCommand: notice.notifyCommand }));
  const runtime = makeClaudeRuntime(home);
  const context = claudeWorkerContext(home, receipt, runtime);
  Object.assign(context.routineTimeouts, { initialTurnMs: 5_000, ...timeouts });
  // The session stays open until the test closes it, as a slow shutdown does.
  context.runClaudeCliImpl = (launch) => runtime.runClaudeCliImpl({ ...launch, signal: new AbortController().signal });
  const worker = executeRoutineWorker(context);
  await waitUntil(() => runtime.active, "Claude UI did not start");
  runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256 });
  await waitUntil(() => readReceipt(receipt).outcome === "prompt_admitted", "prompt was not admitted");
  return { notice, receipt, runtime, worker };
}
const noticeCount = (notice) => (fs.existsSync(notice.count) ? Number(fs.readFileSync(notice.count, "utf8")) : 0);

test("a Claude job that reported done just before the kill stays quiet and completed", async () => {
  const { notice, receipt, runtime, worker } = await startNotifiedClaude();
  runtime.emit("Stop", { jobStatus: { state: "done", detail: null }, backgroundTasks: 0, sessionCrons: 0 });
  process.emit("SIGHUP");
  runtime.closeTui(1);
  await worker;
  assert.equal(noticeCount(notice), 0);
  assert.equal(readReceipt(receipt).outcome, "completed");
  assert.equal(readReceipt(receipt).error ?? null, null);
});

test("a Claude run still shutting down at its deadline sends one notice", async () => {
  const { notice, receipt, runtime, worker } = await startNotifiedClaude({ initialTurnMs: 400 });
  process.emit("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 700));
  runtime.closeTui(1);
  await worker;
  assert.equal(noticeCount(notice), 1);
  assert.match(fs.readFileSync(notice.file, "utf8"), /stopped before it finished[^]*interrupted by SIGTERM/);
  assert.match(readReceipt(receipt).error, /interrupted by SIGTERM/);
});

test("a hangup while AIM is closing a failed Claude session sends the failure at once", async () => {
  const { notice, receipt, runtime, worker } = await startNotifiedClaude({ "claudePark.failed": 5 });
  runtime.emit("StopFailure", { error: "rate_limit" });
  await waitUntil(() => readReceipt(receipt).parked, "AIM did not start closing the session");
  assert.equal(noticeCount(notice), 0);
  process.emit("SIGHUP");
  await waitUntil(() => fs.existsSync(notice.file) && fs.readFileSync(notice.file, "utf8").includes("Receipt on"), "owner was not told");
  assert.equal(runtime.active, true);
  runtime.closeTui(1);
  await worker;
  assert.equal(noticeCount(notice), 1);
  assert.match(fs.readFileSync(notice.file, "utf8"), /rate_limit/);
  assert.match(readReceipt(receipt).error, /rate_limit/);
});

test("a Claude session killed on its own with work outstanding tells its owner", async () => {
  const { notice, receipt, runtime, worker } = await startNotifiedClaude();
  runtime.emit("Stop", { backgroundTasks: 1, sessionCrons: 0 });
  await waitUntil(() => readReceipt(receipt).outcome === "completed", "turn not settled");
  runtime.closeTui(1, "SIGTERM");
  await worker;
  assert.equal(noticeCount(notice), 1);
  assert.equal(readReceipt(receipt).outcome, "needs_attention");
});

test("a kill after Codex has finished stays quiet, completed, and opens no follow-up", async () => {
  const home = mkTempHome();
  const notice = notifyFixture(home);
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home, { notifyCommand: notice.notifyCommand }));
  const runtime = makeCodexRuntime(home);
  const context = workerContext(home, receipt, runtime);
  const lockImpl = context.routineLockfileImpl ?? (await import("proper-lockfile")).default;
  let releasing = false;
  context.routineLockfileImpl = { ...lockImpl, async lock(...args) {
    const release = await lockImpl.lock(...args);
    return async () => {
      releasing = true;
      await new Promise((resolve) => setTimeout(resolve, 150));
      process.emit("SIGTERM");
      return release();
    };
  } };
  await executeRoutineWorker(context);
  assert.equal(releasing, true);
  assert.equal(noticeCount(notice), 0);
  assert.equal(readReceipt(receipt).outcome, "completed");
  assert.equal(readReceipt(receipt).error ?? null, null);
  assert.equal(runtime.calls.length, 1);
});

test("Codex resume failure preserves the completed job and records the TUI error", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home));
  const runtime = makeCodexRuntime(home, { resumeError: true });
  const context = workerContext(home, receipt, runtime);
  const result = await executeRoutineWorker(context);
  assert.equal(result.outcome, "completed");
  assert.equal(result.needsAttention, true);
  assert.equal(result.interactiveTui.exitCode, 1);
  assert.match(result.interactiveTui.error, /resume unavailable/);
  assert.equal(context.getExitCode(), 1);
});

test("Codex prompt drift fails before launching the agent", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home));
  fs.appendFileSync(receipt.configured.promptFile, "Changed after claim");
  const runtime = makeCodexRuntime(home);
  await assert.rejects(executeRoutineWorker(workerContext(home, receipt, runtime)), /prompt changed/);
  assert.equal(runtime.calls.length, 0);
});

test("scheduled Codex occurrences deduplicate and prevent overlap through the shared scheduler", async () => {
  const home = mkTempHome();
  configure(home, codexDefinition(home));
  const calls = [];
  const deps = {
    env: { HOME: home },
    routineNow: new Date(2026, 7, 15, 7, 5, 0),
    routineAimCommand: ["fake-aim"],
    spawnSyncImpl: fakeParentSpawn(calls, home),
    routineWorkspaceMoveImpl: fakeWorkspaceMove,
  };
  const argv = ["routine", "run", "demo", "--json", "--home", home];
  const first = JSON.parse(await runCli(argv, deps));
  assert.equal(first.outcome, "queued");
  assert.equal(first.configured.agent, "codex");
  assert.equal(JSON.parse(await runCli(argv, deps)).outcome, "duplicate");
  assert.equal(JSON.parse(await runCli([...argv, "--manual"], deps)).outcome, "overlap");
  assert.equal(calls.filter((call) => call.args.includes("create")).length, 1);
});

test("interrupting a Codex routine stops its child and releases ownership", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home));
  const runtime = makeCodexRuntime(home, { hang: true, events: [
    { type: "thread.started", thread_id: "12345678-1234-4234-8234-123456789abc" }, { type: "turn.started" },
  ] });
  const context = workerContext(home, receipt, runtime);
  const listenersBefore = process.listenerCount("SIGTERM");
  const worker = executeRoutineWorker(context);
  const rejected = assert.rejects(worker, /interrupted by SIGTERM/);
  await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath)).outcome === "prompt_admitted", "prompt was not admitted");
  process.emit("SIGTERM");
  await rejected;
  assert.deepEqual(runtime.kills, ["SIGTERM"]);
  assert.equal(process.listenerCount("SIGTERM"), listenersBefore);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), false);
});

function claudeDefinition(home, overrides = {}) {
  return routineDefinition(home, { agent: "claude", model: "claude-fable-5-1", ...overrides });
}

function makeClaudeRuntime(home, options = {}) {
  let close;
  let sessionOpen = false;
  let active = false;
  let eventsPath;
  let sessionId;
  const calls = [];
  const abort = new AbortController();
  const configDir = path.join(home, ".aimgr", "claude-homes", "fable-a", ".claude");
  const runtime = {
    calls, configDir, abort,
    get active() { return active; },
    get sessionOpen() { return sessionOpen; },
    get eventsPath() { return eventsPath; },
    get sessionId() { return sessionId; },
    closeTui(status = 0, signal = null) { close({ status, signal }); },
    emit(type, extra = {}) {
      fs.appendFileSync(eventsPath, `${JSON.stringify({ type, sessionId, at: new Date().toISOString(), ...extra })}\n`);
    },
    async routineClaudeSessionImpl(context, { cwd, runSession }) {
      if (options.accountError) throw new Error("No unlocked Claude account with usage left is available.");
      sessionOpen = true;
      try {
        const result = await runSession({
          label: "fable-a", command: "/fake/claude", cwd, configDir, userHomeDir: home,
          env: context.env, signal: abort.signal,
          preparedLaunch: { command: "/fake/claude", userHomeDir: home, homeDir: path.dirname(configDir), configDir,
            adapterDir: path.join(home, "adapter"), userPluginDirs: ["/fake/plugin"] },
        });
        if (result.status !== 0) context.setExitCode(result.status);
      } finally { sessionOpen = false; }
    },
    async runClaudeCliImpl(launch) {
      assert.equal(sessionOpen, true);
      calls.push(launch);
      if (options.spawnError) throw new Error("spawn claude ENOENT");
      sessionId = launch.args[launch.args.indexOf("--session-id") + 1];
      eventsPath = launch.preparedLaunch.userHooksPath.replace(/\.settings\.json$/, ".jsonl");
      active = true;
      runtime.emit("SessionStart", { model: "claude-fable-5-1", transcriptPath: "/fake/transcript.jsonl" });
      return new Promise((resolve) => {
        close = (result) => { active = false; resolve(result); };
        (launch.signal ?? abort.signal).addEventListener("abort", () => close({ status: 1, signal: "SIGTERM" }), { once: true });
      });
    },
  };
  return runtime;
}

function claudeWorkerContext(home, receipt, runtime) {
  return { ...workerContext(home, receipt, runtime),
    routineClaudeSessionImpl: runtime.routineClaudeSessionImpl, runClaudeCliImpl: runtime.runClaudeCliImpl };
}

test("Claude opens one interactive session before the task runs, and keeps it through completion and follow-up", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home), { manual: false });
  const runtime = makeClaudeRuntime(home);
  const context = claudeWorkerContext(home, receipt, runtime);
  const worker = executeRoutineWorker(context);
  await waitUntil(() => runtime.active, "Claude UI did not start");
  let saved = JSON.parse(fs.readFileSync(receipt.receiptPath));
  assert.equal(saved.interactiveTui.status, "live");
  assert.equal(saved.prompt.admittedAt, null);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), true);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-bootstrap.lock")), false);
  const launch = runtime.calls[0];
  assert.equal(launch.launchKind, "scheduled_job");
  assert.deepEqual(launch.args.slice(0, 5), ["--model", "claude-fable-5-1", "--effort", "xhigh", "--dangerously-skip-permissions"]);
  assert.equal(launch.args.includes("--print"), false);
  assert.equal(launch.args.includes("--resume"), false);
  assert.equal(launch.args.at(-1), fs.readFileSync(receipt.configured.promptFile, "utf8").trim());
  assert.equal(launch.args.at(-2), "--");
  assert.equal(fs.statSync(runtime.eventsPath).mode & 0o777, 0o600);
  const settings = JSON.parse(fs.readFileSync(launch.preparedLaunch.userHooksPath));
  assert.deepEqual(Object.keys(settings.hooks), ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure"]);
  runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256, transcriptPath: "/fake/transcript.jsonl" });
  await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath)).outcome === "prompt_admitted", "prompt not admitted");
  // Reproduce the actual failure: a later background message must not reject
  // an already admitted scheduled prompt or terminate the interactive process.
  runtime.emit("UserPromptSubmit", { promptSha256: "background-notification" });
  fs.appendFileSync(runtime.eventsPath, "{malformed-observation}\n");
  runtime.emit("Stop");
  await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath)).outcome === "completed", "turn not settled");
  saved = JSON.parse(fs.readFileSync(receipt.receiptPath));
  assert.equal(saved.claude.sessionId, runtime.sessionId);
  assert.equal(saved.claude.transcriptPath, "/fake/transcript.jsonl");
  assert.equal(saved.prompt.submittedSha256, saved.prompt.effectiveSha256);
  assert.equal(saved.initialTurn.stopReason, "Stop");
  assert.equal(saved.interactiveTui.status, "live");
  assert.equal(runtime.active, true);
  assert.equal(runtime.sessionOpen, true);
  assert.equal(runtime.calls.length, 1);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), false);
  runtime.closeTui();
  assert.equal((await worker).interactiveTui.exitCode, 0);
  assert.equal(runtime.sessionOpen, false);
});

test("Claude API failure leaves the interactive UI and account available for the user", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home));
  const runtime = makeClaudeRuntime(home);
  const context = claudeWorkerContext(home, receipt, runtime);
  const worker = executeRoutineWorker(context);
  await waitUntil(() => runtime.active, "Claude UI did not start");
  assert.equal(runtime.calls[0].launchKind, "manual_routine");
  runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256 });
  runtime.emit("StopFailure", { error: "rate_limit" });
  await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath)).initialTurn?.status === "error", "failure not recorded");
  assert.equal(runtime.active, true);
  assert.equal(runtime.sessionOpen, true);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), false);
  runtime.closeTui();
  const result = await worker;
  assert.equal(result.outcome, "needs_attention");
  assert.match(result.error, /rate_limit/);
});

test("Claude observation timeout records attention without closing the UI or releasing a running job", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home));
  const runtime = makeClaudeRuntime(home);
  const context = claudeWorkerContext(home, receipt, runtime);
  context.routineTimeouts.initialTurnMs = 5;
  const worker = executeRoutineWorker(context);
  await waitUntil(() => runtime.active, "Claude UI did not start");
  runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256 });
  await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath)).needsAttention, "timeout not recorded");
  assert.equal(runtime.active, true);
  assert.equal(runtime.sessionOpen, true);
  assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), true);
  runtime.emit("Stop");
  await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath)).outcome === "completed", "later completion not recorded");
  runtime.closeTui();
  assert.equal((await worker).needsAttention, false);
});

test("a Claude run past its limit tells its owner while the session stays open", async () => {
  const home = mkTempHome();
  const notice = notifyFixture(home);
  const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home, { notifyCommand: notice.notifyCommand }));
  const runtime = makeClaudeRuntime(home);
  const context = claudeWorkerContext(home, receipt, runtime);
  context.routineTimeouts.initialTurnMs = 5;
  const worker = executeRoutineWorker(context);
  await waitUntil(() => fs.existsSync(notice.file) && fs.readFileSync(notice.file, "utf8").includes("Receipt on"), "owner was not told");
  assert.equal(runtime.active, true);
  assert.match(fs.readFileSync(notice.file, "utf8"), /demo needs attention and is still open/);
  runtime.closeTui();
  assert.equal((await worker).ownerNotice.status, "sent");
  assert.equal(fs.readFileSync(notice.count, "utf8").trim(), "1");
});

for (const [name, options, play, reason] of [
  ["an API failure", {}, (runtime, hash) => { runtime.emit("UserPromptSubmit", { promptSha256: hash }); runtime.emit("StopFailure", { error: "rate_limit" }); }, /rate_limit/],
  ["an unanswered question", {}, (runtime, hash) => {
    runtime.emit("UserPromptSubmit", { promptSha256: hash });
    runtime.emit("Stop", { jobStatus: { state: "needs-input", detail: "Which build?" }, backgroundTasks: 0, sessionCrons: 0 });
  }, /Which build\?/],
  ["a launch that never starts", { spawnError: true }, null, /spawn claude ENOENT/],
]) {
  test(`a Claude run that ends on ${name} tells its owner once`, async () => {
    const home = mkTempHome();
    const notice = notifyFixture(home);
    const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home, { notifyCommand: notice.notifyCommand }));
    const runtime = makeClaudeRuntime(home, options);
    const context = claudeWorkerContext(home, receipt, runtime);
    Object.assign(context.routineTimeouts, { initialTurnMs: 5_000, "claudePark.failed": 5, "claudePark.needs-input": 5 });
    const worker = executeRoutineWorker(context);
    if (play) {
      await waitUntil(() => runtime.active, "Claude UI did not start");
      play(runtime, receipt.prompt.effectiveSha256);
    }
    assert.equal((await worker).ownerNotice.status, "sent");
    assert.match(fs.readFileSync(notice.file, "utf8"), reason);
    assert.equal(fs.readFileSync(notice.count, "utf8").trim(), "1");
  });
}

test("a Claude session a person typed into or closed after finishing sends no notice", async () => {
  for (const joined of [true, false]) {
    const home = mkTempHome();
    const notice = notifyFixture(home);
    const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home, { notifyCommand: notice.notifyCommand }));
    const runtime = makeClaudeRuntime(home);
    const context = claudeWorkerContext(home, receipt, runtime);
    context.routineTimeouts.initialTurnMs = 5_000;
    const worker = executeRoutineWorker(context);
    await waitUntil(() => runtime.active, "Claude UI did not start");
    runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256 });
    runtime.emit("Stop");
    await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath)).outcome === "completed", "turn not settled");
    if (joined) {
      runtime.emit("UserPromptSubmit", { promptSource: "user", promptSha256: "reply" });
      runtime.emit("StopFailure", { error: "rate_limit" });
      await waitUntil(() => JSON.parse(fs.readFileSync(receipt.receiptPath)).outcome === "needs_attention", "failure not recorded");
    }
    runtime.closeTui(1);
    await worker;
    assert.equal(fs.existsSync(notice.count), false);
  }
});

test("a notice command that hangs is given up on after the run's own cleanup", async () => {
  const home = mkTempHome();
  // Ignores SIGTERM and leaves a child holding its pipes open.
  const notifyCommand = ["/bin/sh", "-c", "trap '' TERM; sleep 5 & wait"];
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home, { notifyCommand }));
  const runtime = makeCodexRuntime(home, CODEX_HANG);
  const context = workerContext(home, receipt, runtime);
  context.routineTimeouts.notifyMs = 150;
  let invocation;
  const prepare = context.prepareCodexNativeInvocationImpl;
  context.prepareCodexNativeInvocationImpl = async (request) => (invocation = await prepare(request));
  const started = Date.now();
  const rejected = assert.rejects(executeRoutineWorker(context), /exceeded/);
  await waitUntil(() => invocation?.closed, "invocation was not cleaned up");
  assert.equal(JSON.parse(fs.readFileSync(receipt.receiptPath)).ownerNotice, undefined, "cleanup must not wait for the notice");
  await rejected;
  assert.ok(Date.now() - started < 4_000);
  const saved = JSON.parse(fs.readFileSync(receipt.receiptPath));
  assert.equal(saved.ownerNotice.status, "failed");
  assert.match(saved.ownerNotice.error, /took longer than 150ms/);
});

test("Claude observer read errors do not close the interactive process or release its account", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home));
  const runtime = makeClaudeRuntime(home);
  const context = claudeWorkerContext(home, receipt, runtime);
  let warning = "";
  context.stderr = { write(text) { warning += text; } };
  const worker = executeRoutineWorker(context);
  await waitUntil(() => runtime.active, "Claude UI did not start");
  fs.unlinkSync(runtime.eventsPath);
  await waitUntil(() => warning.includes("Claude remains interactive"), "observation error not reported");
  assert.equal(runtime.active, true);
  assert.equal(runtime.sessionOpen, true);
  runtime.closeTui();
  assert.equal((await worker).needsAttention, true);
  assert.equal(runtime.sessionOpen, false);
});

for (const admitted of [false, true]) {
  test(`Claude early exit ${admitted ? "after" : "before"} admission preserves the single launch and releases ownership`, async () => {
    const home = mkTempHome();
    const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home));
    const runtime = makeClaudeRuntime(home);
    const context = claudeWorkerContext(home, receipt, runtime);
    const worker = executeRoutineWorker(context);
    await waitUntil(() => runtime.active, "Claude UI did not start");
    if (admitted) runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256 });
    runtime.closeTui(1);
    const result = await worker;
    assert.equal(result.outcome, admitted ? "needs_attention" : "failed_before_prompt");
    assert.equal(runtime.calls.length, 1);
    assert.equal(runtime.sessionOpen, false);
    assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), false);
  });
}

test("Claude managed runner cancellation stops the interactive session", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home));
  const runtime = makeClaudeRuntime(home);
  const context = claudeWorkerContext(home, receipt, runtime);
  const worker = executeRoutineWorker(context);
  await waitUntil(() => runtime.active, "Claude UI did not start");
  runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256 });
  runtime.abort.abort();
  const result = await worker;
  assert.equal(result.outcome, "needs_attention");
  assert.equal(result.interactiveTui.exitSignal, "SIGTERM");
  assert.equal(runtime.active, false);
  assert.equal(runtime.sessionOpen, false);
});

async function startParkableClaude(home, parkTimeouts) {
  const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home));
  const runtime = makeClaudeRuntime(home);
  const context = claudeWorkerContext(home, receipt, runtime);
  let printed = "";
  context.stdout = { write(text) { printed += text; } };
  for (const [key, value] of Object.entries(parkTimeouts)) context.routineTimeouts[`claudePark.${key}`] = value;
  const worker = executeRoutineWorker(context);
  await waitUntil(() => runtime.active, "Claude UI did not start");
  runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256, promptSource: "user" });
  return { receipt, runtime, context, worker, printed: () => printed };
}

const readReceipt = (receipt) => JSON.parse(fs.readFileSync(receipt.receiptPath));

test("Claude job that reports done is stopped after the grace period and its account released", async () => {
  const { receipt, runtime, context, worker, printed } = await startParkableClaude(mkTempHome(), { done: 30 });
  runtime.emit("Stop", { jobStatus: { state: "done", detail: null }, backgroundTasks: 0, sessionCrons: 0 });
  const result = await worker;
  assert.equal(result.outcome, "completed");
  assert.equal(result.needsAttention, false);
  assert.equal(result.exitCode, 0);
  assert.equal(result.parked.reason, "done");
  assert.equal(result.lastTurn.jobStatus.state, "done");
  assert.equal(result.interactiveTui.stoppedBy, "aim");
  assert.equal(runtime.active, false);
  assert.equal(runtime.sessionOpen, false);
  assert.match(printed(), new RegExp(`demo finished\\. Claude was stopped and account fable-a was released`));
  assert.match(printed(), new RegExp(`aim claude resume ${runtime.sessionId}`));
  assert.deepEqual(context.herdr.closes(), [["--session", "growth", "workspace", "close", "w-test"]]);
  assert.equal(result.herdr.close.status, "closed");
});

for (const [name, space, reason] of [
  ["split into two panes", { pane_count: 2 }, "has another tab or pane"],
  ["added a tab to", { tab_count: 2 }, "has another tab or pane"],
  ["renamed", { label: "keep this one" }, "renamed or replaced"],
]) {
  test(`finished Claude job keeps a Space someone ${name}`, async () => {
    const home = mkTempHome();
    const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home));
    const runtime = makeClaudeRuntime(home);
    const context = claudeWorkerContext(home, receipt, runtime);
    context.herdr = fakeWorkerHerdr(receipt, space);
    context.routineHerdrSpawnSyncImpl = context.herdr.impl;
    context.routineTimeouts["claudePark.done"] = 30;
    const worker = executeRoutineWorker(context);
    await waitUntil(() => runtime.active, "Claude UI did not start");
    runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256 });
    runtime.emit("Stop", { jobStatus: { state: "done", detail: null }, backgroundTasks: 0, sessionCrons: 0 });
    const result = await worker;
    assert.equal(result.parked.reason, "done");
    assert.deepEqual(context.herdr.closes(), []);
    assert.equal(result.herdr.close.status, "kept");
    assert.equal(result.herdr.close.reason, reason);
  });
}

test("a Space close that returns normally is confirmed by Herdr no longer finding the Space", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home));
  const runtime = makeClaudeRuntime(home);
  const context = claudeWorkerContext(home, receipt, runtime);
  context.herdr = fakeWorkerHerdr(receipt, {}, { hangup: false });
  context.routineHerdrSpawnSyncImpl = context.herdr.impl;
  context.routineTimeouts["claudePark.done"] = 30;
  const worker = executeRoutineWorker(context);
  await waitUntil(() => runtime.active, "Claude UI did not start");
  runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256 });
  runtime.emit("Stop", { jobStatus: { state: "done", detail: null }, backgroundTasks: 0, sessionCrons: 0 });
  const result = await worker;
  assert.equal(result.herdr.close.status, "closed");
  assert.equal(context.herdr.calls.filter((args) => args.includes("get")).length, 2);
});

test("a failed Space close is recorded and leaves the finished job's result alone", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home));
  const runtime = makeClaudeRuntime(home);
  const context = claudeWorkerContext(home, receipt, runtime);
  context.herdr = fakeWorkerHerdr(receipt, {}, { closeError: "permission denied" });
  context.routineHerdrSpawnSyncImpl = context.herdr.impl;
  context.routineTimeouts["claudePark.done"] = 30;
  const worker = executeRoutineWorker(context);
  await waitUntil(() => runtime.active, "Claude UI did not start");
  runtime.emit("UserPromptSubmit", { promptSha256: receipt.prompt.effectiveSha256 });
  runtime.emit("Stop", { jobStatus: { state: "done", detail: null }, backgroundTasks: 0, sessionCrons: 0 });
  const result = await worker;
  assert.equal(result.outcome, "completed");
  assert.equal(result.needsAttention, false);
  assert.equal(result.herdr.close.status, "failed");
  assert.match(result.herdr.close.error, /permission denied/);
  assert.ok(result.herdr.close.requestedAt);
});

test("Claude job waiting on its background agents is not stopped at the done grace period", async () => {
  const { receipt, runtime, worker } = await startParkableClaude(mkTempHome(), { done: 5, stuck: 400 });
  runtime.emit("Stop", { jobStatus: null, backgroundTasks: 2, sessionCrons: 0 });
  await waitUntil(() => readReceipt(receipt).outcome === "completed", "first turn end not recorded");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(runtime.active, true);
  assert.equal(readReceipt(receipt).parked, undefined);
  const result = await worker;
  assert.equal(result.parked.reason, "stuck");
  assert.equal(result.outcome, "needs_attention");
  assert.match(result.error, /background work with no activity/);
});

test("Claude job that needs input is held for a reply, then stopped with the question on screen", async () => {
  const { receipt, runtime, context, worker, printed } = await startParkableClaude(mkTempHome(), { "needs-input": 30 });
  runtime.emit("Stop", { jobStatus: { state: "needs-input", detail: "Post drafts 1 and 2?" }, backgroundTasks: 0, sessionCrons: 0 });
  await waitUntil(() => readReceipt(receipt).outcome === "needs_input", "needs-input not recorded");
  const result = await worker;
  assert.equal(result.outcome, "needs_input");
  assert.equal(result.needsAttention, true);
  assert.equal(result.parked.reason, "needs-input");
  assert.match(printed(), /demo needs your reply/);
  assert.match(printed(), /Post drafts 1 and 2\?/);
  assert.deepEqual(context.herdr.calls, []);
});

test("Claude failure after the first turn replaces the completed outcome and stops the session", async () => {
  const { receipt, runtime, worker } = await startParkableClaude(mkTempHome(), { failed: 30 });
  runtime.emit("Stop", { jobStatus: null, backgroundTasks: 1, sessionCrons: 0 });
  await waitUntil(() => readReceipt(receipt).outcome === "completed", "first turn end not recorded");
  runtime.emit("UserPromptSubmit", { promptSha256: "notification", promptSource: "task-notification" });
  runtime.emit("StopFailure", { error: "rate_limit", backgroundTasks: 0, sessionCrons: 0 });
  const result = await worker;
  assert.equal(result.outcome, "needs_attention");
  assert.match(result.error, /rate_limit/);
  assert.equal(result.parked.reason, "failed");
  assert.equal(result.initialTurn.status, "idle");
  assert.equal(result.personJoinedAt, undefined);
});

test("Claude job that goes quiet without a status line is stopped and flagged", async () => {
  const { runtime, context, worker } = await startParkableClaude(mkTempHome(), { quiet: 30 });
  runtime.emit("Stop", { jobStatus: null, backgroundTasks: 0, sessionCrons: 0 });
  const result = await worker;
  assert.equal(result.parked.reason, "quiet");
  assert.equal(result.outcome, "needs_attention");
  assert.match(result.error, /without an AIM-JOB status line/);
  assert.equal(runtime.sessionOpen, false);
  assert.deepEqual(context.herdr.calls, []);
});

test("Claude session a person typed into uses the idle limit, not the done grace period", async () => {
  const { receipt, runtime, context, worker } = await startParkableClaude(mkTempHome(), { done: 5, idle: 300 });
  runtime.emit("Stop", { jobStatus: null, backgroundTasks: 0, sessionCrons: 0 });
  await waitUntil(() => readReceipt(receipt).outcome === "completed", "first turn end not recorded");
  runtime.emit("UserPromptSubmit", { promptSha256: "typed", promptSource: "user" });
  runtime.emit("Stop", { jobStatus: { state: "done", detail: null }, backgroundTasks: 0, sessionCrons: 0 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(runtime.active, true);
  assert.ok(readReceipt(receipt).personJoinedAt);
  const result = await worker;
  assert.equal(result.parked.reason, "done");
  assert.equal(result.outcome, "completed");
  assert.deepEqual(context.herdr.calls, []);
});

test("Claude launch errors are recorded without attempting another launch", async () => {
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home));
  const runtime = makeClaudeRuntime(home, { spawnError: true });
  const result = await executeRoutineWorker(claudeWorkerContext(home, receipt, runtime));
  assert.equal(result.outcome, "failed_before_prompt");
  assert.match(result.error, /ENOENT/);
  assert.equal(runtime.calls.length, 1);
  assert.equal(runtime.sessionOpen, false);
});

test("Claude missing accounts and prompt drift fail before interactive launch", async () => {
  for (const drift of [false, true]) {
    const home = mkTempHome();
    const { receipt } = await prepareQueuedWorker(home, claudeDefinition(home));
    if (drift) fs.appendFileSync(receipt.configured.promptFile, "Changed after claim");
    const runtime = makeClaudeRuntime(home, { accountError: !drift });
    await assert.rejects(executeRoutineWorker(claudeWorkerContext(home, receipt, runtime)), drift ? /prompt changed/ : /No unlocked/);
    assert.equal(runtime.calls.length, 0);
  }
});

test("scheduled Claude occurrences deduplicate and prevent overlap", async () => {
  const home = mkTempHome();
  configure(home, claudeDefinition(home));
  const calls = [];
  const deps = { env: { HOME: home }, routineNow: new Date(2026, 7, 15, 7, 5, 0),
    spawnSyncImpl: fakeParentSpawn(calls, home), routineWorkspaceMoveImpl: fakeWorkspaceMove };
  const argv = ["routine", "run", "demo", "--json", "--home", home];
  const first = JSON.parse(await runCli(argv, deps));
  assert.equal(first.outcome, "queued");
  assert.equal(first.configured.agent, "claude");
  assert.equal(JSON.parse(await runCli(argv, deps)).outcome, "duplicate");
  assert.equal(JSON.parse(await runCli([...argv, "--manual"], deps)).outcome, "overlap");
  assert.equal(calls.filter((call) => call.args.includes("create")).length, 1);
});

test("Codex maintenance refuses a queued routine before account selection and preserves its failed occurrence", {
  skip: process.env.AIMGR_TEST_CODEX_MAINTENANCE !== "1",
}, async () => {
  assert.notEqual(process.getuid(), 0);
  assert.ok(fs.existsSync("/opt/aimgr-state-audit/OFFSITE_AUDIT_HOST"));
  const pending = `/opt/aimgr-codex-runtime/users/${process.getuid()}/maintenance/pending.json`;
  assert.ok(!fs.existsSync(pending));
  const home = mkTempHome();
  const { receipt } = await prepareQueuedWorker(home, codexDefinition(home));
  const runtime = makeCodexRuntime(home);
  const context = workerContext(home, receipt, runtime);
  context.spawnSyncImpl = () => assert.fail("pending routine reached account selection");
  fs.writeFileSync(pending, '{"synthetic":true}\n', { flag: "wx", mode: 0o600 });
  try {
    await assert.rejects(executeRoutineWorker(context), /maintenance is pending/);
    const saved = JSON.parse(fs.readFileSync(receipt.receiptPath));
    assert.equal(saved.outcome, "failed_before_prompt");
    assert.equal(runtime.calls.length, 0);
    assert.equal(fs.existsSync(path.join(home, ".aimgr", "routine-locks", "demo")), false);
  } finally { fs.unlinkSync(pending); }
  // The failed occurrence remains consumed; recovery cannot replay it.
  assert.equal(JSON.parse(fs.readFileSync(receipt.receiptPath)).exitCode, 1);
});

test("a routine whose Space cannot be opened tells its owner", async () => {
  const home = mkTempHome();
  const notice = notifyFixture(home);
  notice.notifyCommand[2] = `echo delivered; ${notice.notifyCommand[2]}`;
  configure(home, codexDefinition(home, { notifyCommand: notice.notifyCommand }));
  const result = await runCliWithExitCode(["routine", "run", "demo", "--manual", "--json", "--home", home], {
    env: { HOME: home },
    spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "herdr is not running" }),
    routineWorkspaceMoveImpl: fakeWorkspaceMove,
  });
  const saved = JSON.parse(result.stdout);
  assert.match(fs.readFileSync(notice.file, "utf8"), /herdr is not running/);
  assert.equal(saved.outcome, "failed_before_prompt");
  assert.equal(saved.ownerNotice.status, "sent");
});
