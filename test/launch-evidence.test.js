import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";
import { captureLaunch, captureRoutineCaller, createLaunchObserver, keeperRegistration, observeRunningClaudeKeeper, REMOTE_LAUNCH_CONTEXT, sshLaunchContext } from "../src/launch-evidence.js";
import { readClaudeProcessSession } from "../src/session-owner.js";

const exec = promisify(execFile);

async function temporaryHome(t, host = "studio") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aim-launch-evidence-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, ".devcluster"));
  await fs.writeFile(path.join(dir, ".devcluster", "machine"), host + "\n");
  return dir;
}

async function readWhenWritten(file) {
  for (let tries = 0; tries < 200; tries++) {
    try { return JSON.parse(await fs.readFile(file, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    await delay(10);
  }
  assert.fail(`no launch evidence written to ${file}`);
}

function evidenceFile(context, sessionId) {
  return path.join(context.homeDir, ".aimgr", "session-owners", context.runtime,
    "launch-evidence", sessionId, `${context.launchId}.json`);
}

async function recordClaudeLaunch(t, launchKind, env = {}) {
  const homeDir = await temporaryHome(t, "m5");
  const config = path.join(homeDir, ".claude");
  await fs.mkdir(path.join(config, "sessions"), { recursive: true });
  const sessionId = randomUUID(), pid = process.pid;
  const context = captureLaunch({ runtime: "claude", homeDir, env, mode: "interactive", terminal: true, launchKind });
  const registration = path.join(config, "sessions", `${pid}.json`);
  await fs.writeFile(registration, JSON.stringify({ sessionId, pid, startedAt: context.launchedAtMs - 1 }));
  assert.equal(readClaudeProcessSession(pid, config, context.launchedAtMs), null);
  await fs.writeFile(registration, JSON.stringify({ sessionId, pid, startedAt: context.launchedAtMs }));
  createLaunchObserver(context)(readClaudeProcessSession(pid, config, context.launchedAtMs));
  const file = evidenceFile(context, sessionId);
  const evidence = await readWhenWritten(file);
  assert.equal(evidence.binding_evidence, "claude_process_session");
  assert.equal(evidence.host, "m5");
  assert.equal(evidence.fleet_host, true);
  assert.equal(evidence.owner_declared, false);
  assert.equal(evidence.launch_mode, "interactive");
  assert.equal(evidence.terminal, true);
  assert.equal(evidence.parent_session_id, undefined);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await readWhenWritten(path.join(homeDir, ".aimgr", "session-owners", "local-process", `${pid}.json`));
  return evidence;
}

test("an account transfer preserves its original session on the materialized Claude fork", async t => {
  const homeDir = await temporaryHome(t, "m5");
  const sessionId = randomUUID(), donor = randomUUID();
  const context = captureLaunch({ runtime: "claude", env: {}, homeDir, mode: "interactive",
    operation: "fork", continuationOf: donor, terminal: true });
  createLaunchObserver(context)({ sessionId, bindingEvidence: "claude_materialized_fork", fileId: "10:20" });
  const evidence = await readWhenWritten(evidenceFile(context, sessionId));
  assert.equal(evidence.continuation_of, donor);
  assert.equal(evidence.file_id, "10:20");
});

test("only a staged Claude resume to a different session records the transfer", async t => {
  const homeDir = await temporaryHome(t);
  const source = randomUUID(), target = randomUUID();
  for (const [continuationOf, sessionId, transfer] of [
    [source, target, true], [source, source, false], [undefined, target, false],
  ]) {
    const context = captureLaunch({ runtime: "claude", env: {}, homeDir, mode: "headless",
      operation: "resume", continuationOf });
    createLaunchObserver(context)({ sessionId, bindingEvidence: "claude_process_session" });
    const record = await readWhenWritten(evidenceFile(context, sessionId));
    assert.equal(record.operation, transfer ? "fork" : "resume");
    assert.equal(record.continuation_of, transfer ? source : undefined);
  }
});

test("a delivery terminal records its route without claiming an owner or saving the URL", async t => {
  const evidence = await recordClaudeLaunch(t, undefined, {
    POD_RUNTIME_DELIVERY: "claude", POD_DASHBOARD_URL: "https://fixture.invalid"
  });
  assert.equal(evidence.runtime_delivery, true);
  assert.equal(evidence.owner_declared, false);
  assert.equal(JSON.stringify(evidence).includes("fixture.invalid"), false);
});

test("an anonymous interactive Claude launch uses the child's native PID registration", async t => {
  const evidence = await recordClaudeLaunch(t);
  assert.equal(evidence.runtime_delivery, false);
  assert.equal(evidence.launch_kind, undefined);
});

test("a scheduled interactive Claude launch records its role without hooks or an owner", async t => {
  const evidence = await recordClaudeLaunch(t, "scheduled_job");
  assert.equal(evidence.launch_kind, "scheduled_job");
});

test("a stripped shell finds its native caller but app-server responses do not inherit the server's host process", async t => {
  const homeDir = await temporaryHome(t);
  const parent = randomUUID(), sessionId = randomUUID(), serverThread = randomUUID();
  const context = captureLaunch({ homeDir, env: {}, runtime: "claude", mode: "headless" });
  createLaunchObserver(context)({ sessionId: parent, pid: process.pid, bindingEvidence: "claude_process_session" });
  await readWhenWritten(path.join(homeDir, ".aimgr", "session-owners", "local-process", `${process.pid}.json`));

  const moduleUrl = new URL("../src/launch-evidence.js", import.meta.url).href;
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", `
    import { captureLaunch, createLaunchObserver } from ${JSON.stringify(moduleUrl)};
    const context = captureLaunch({ runtime: "agy", homeDir: process.argv[1], env: {}, mode: "headless" });
    createLaunchObserver(context)({ sessionId: process.argv[2], bindingEvidence: "agy_transcript_fd" });
    const server = captureLaunch({ runtime: "codex", homeDir: process.argv[1], env: {}, mode: "service",
      serviceName: "codex_app_server", launchedAtMs: Date.now() });
    createLaunchObserver(server)({ sessionId: process.argv[3], bindingEvidence: "codex_app_server_response" });
    console.log(JSON.stringify([context.launchId, server.launchId]));
  `, homeDir, sessionId, serverThread], { env: { PATH: "/usr/bin:/bin" } });
  const [launchId, serverLaunchId] = JSON.parse(stdout);
  const evidence = await readWhenWritten(evidenceFile({ runtime: "agy", homeDir, launchId }, sessionId));
  assert.equal(evidence.parent_session_id, parent);
  assert.equal(evidence.parent_runtime, "claude");
  assert.equal(evidence.parent_host, "studio");
  assert.equal(evidence.parent_source, "local_process");
  const service = await readWhenWritten(evidenceFile({ runtime: "codex", homeDir, launchId: serverLaunchId }, serverThread));
  assert.equal(service.binding_evidence, "codex_app_server_response");
  assert.equal(service.service_name, "codex_app_server");
  assert.equal(service.parent_session_id, undefined);
  assert.equal(service.parent_conflict, undefined);
});

test("remote context binds only one launch and leaves the resumed receipt and previous scope intact", async t => {
  const homeDir = await temporaryHome(t);
  const parent = randomUUID(), sessionId = randomUUID();
  const request = { launch_id: randomUUID(), request_id: randomUUID(), host: "studio", parent_host: "m5",
    parent_runtime: "agy", parent_session_id: parent, owner_company: "poker-skill",
    sent_at: new Date().toISOString(), credentials: "synthetic-field-to-drop" };
  const env = { [REMOTE_LAUNCH_CONTEXT]: JSON.stringify(request), PD_FOR: "ST-12" };
  const start = captureLaunch({ homeDir, env, runtime: "codex", mode: "headless" });
  assert.equal(JSON.parse(start.remote).credentials, undefined);
  const binding = { sessionId, bindingEvidence: "codex_rollout_fd", fileId: "10:20" };
  createLaunchObserver(start)(binding);
  const original = await readWhenWritten(evidenceFile(start, sessionId));
  assert.equal(original.parent_session_id, parent);
  assert.equal(original.parent_runtime, "agy");
  assert.equal(original.parent_host, "m5");
  assert.equal(original.remote_request_id, request.request_id);
  assert.equal(original.work_thing, "ST-12");
  assert.equal(original.host, "studio");

  const resume = captureLaunch({ homeDir, env: { ...env, PD_FOR: "ST-13" }, runtime: "codex",
    mode: "headless", operation: "resume" });
  createLaunchObserver(resume)(binding);
  const later = await readWhenWritten(evidenceFile(resume, sessionId));
  assert.equal(later.operation, "resume");
  assert.equal(later.parent_session_id, undefined);
  assert.equal(later.remote_shell, true);
  assert.equal(later.work_thing, "ST-13");
  assert.deepEqual(await readWhenWritten(evidenceFile(start, sessionId)), original);
});

test("one SSH command can bind independent siblings without rebinding another command", async t => {
  const homeDir = await temporaryHome(t);
  const senderHome = await temporaryHome(t, "m5");
  const parent = randomUUID(), requestId = randomUUID();
  const forwarded = await sshLaunchContext({ targetHost: "studio", requestId, homeDir: senderHome,
    env: { ANTIGRAVITY_CONVERSATION_ID: parent, SYNTHETIC_CREDENTIAL: "fixture", PD_FOR: "ST-2" } });
  assert.deepEqual(Object.keys(forwarded).sort(), ["host", "launch_id", "parent_host", "parent_runtime",
    "parent_session_id", "request_id", "sent_at", "transport"]);
  const env = { SSH_CONNECTION: "192.0.2.1 10 192.0.2.2 22", [REMOTE_LAUNCH_CONTEXT]: JSON.stringify(forwarded) };
  const shell = 70001, sshd = 70002;
  const rows = commandStart => async () => new Map([
    [process.pid, { pid: process.pid, parentPid: shell, started: "invocation", executable: "node" }],
    [shell, { pid: shell, parentPid: sshd, started: commandStart, executable: "-zsh" }],
    [sshd, { pid: sshd, parentPid: 1, started: "connection", executable: "/usr/libexec/sshd-session: test@pts/2" }],
  ]);
  async function launch(commandStart, launchEnv = env) {
    const context = captureLaunch({ homeDir, env: launchEnv, runtime: "codex", mode: "headless" });
    const sessionId = randomUUID();
    createLaunchObserver(context, { readProcesses: rows(commandStart) })({ sessionId, bindingEvidence: "codex_rollout_fd" });
    return readWhenWritten(evidenceFile(context, sessionId));
  }
  const [one, two] = await Promise.all([launch("first shell"), launch("first shell")]);
  for (const sibling of [one, two]) {
    assert.equal(sibling.parent_session_id, parent);
    assert.equal(sibling.remote_request_id, requestId);
    assert.equal(sibling.remote_launch_id, sibling.launch_id);
  }
  assert.notEqual(one.remote_launch_id, two.remote_launch_id);
  const replay = await launch("different shell");
  assert.equal(replay.parent_session_id, undefined);
  assert.equal(replay.remote_shell, true);
  const otherParent = randomUUID(), otherRequest = randomUUID();
  const otherEnv = { ...env, [REMOTE_LAUNCH_CONTEXT]: JSON.stringify({
    launch_id: otherRequest, parent_host: "home", parent_runtime: "claude", parent_session_id: otherParent,
    transport: "ssh", sent_at: new Date().toISOString(),
  }) };
  const other = await launch("different shell", otherEnv);
  assert.equal(other.parent_session_id, otherParent);
  assert.equal(other.parent_host, "home");
  assert.equal(other.parent_runtime, "claude");
  assert.equal(other.remote_request_id, otherRequest);
  const stripped = await launch("first shell", {});
  assert.equal(stripped.remote_shell, true);
  assert.equal(stripped.parent_session_id, undefined);
});

test("manual routine caller requires a verified live ancestor, not inherited or detached IDs", async t => {
  const homeDir = await temporaryHome(t);
  const parent = randomUUID(), launchId = randomUUID(), ancestor = 70116;
  const fireKey = `demo--2026-12-18T01-00+0000--manual-${launchId}`;
  const dir = path.join(homeDir, ".aimgr", "session-owners", "local-process");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, `${ancestor}.json`), JSON.stringify({
    host: "studio", started: "native birth", runtime: "claude", session_id: parent,
  }), { mode: 0o600 });
  const rows = (parentPid, started = "native birth") => async () => new Map([
    [process.pid, { pid: process.pid, parentPid, executable: "node" }],
    [ancestor, { pid: ancestor, parentPid: 1, started, executable: "claude" }],
  ]);
  const env = { PD_OWNER_COMPANY: "fixture-company", CLAUDE_CODE_SESSION_ID: parent, CLAUDE_PID: String(ancestor) };
  const options = { homeDir, fireKey, env };
  assert.deepEqual(await captureRoutineCaller({ ...options, readProcesses: rows(ancestor) }), {
    host: "studio", launch_id: launchId, fireKey, owner_company: "fixture-company", parent_host: "studio",
    parent_session_id: parent, parent_runtime: "claude", parent_source: "local_process",
  });
  assert.equal(await captureRoutineCaller({ ...options, readProcesses: rows(1) }), null);
  assert.equal(await captureRoutineCaller({ ...options, readProcesses: rows(ancestor, "reused pid") }), null);
  assert.equal(await captureRoutineCaller({ ...options, fireKey: "demo--2026-12-18T01-00+0000", readProcesses: rows(ancestor) }), null);
  assert.equal(await captureRoutineCaller({ ...options, async readProcesses() { throw new Error("unavailable"); } }), null);
});

test("manual routine SSH caller shares the native launch nonce binding and cannot be replayed in another command", async t => {
  const homeDir = await temporaryHome(t);
  const parent = randomUUID(), requestId = randomUUID(), launchId = randomUUID();
  const fireKey = `demo--2026-12-18T01-00+0000--manual-${launchId}`;
  const request = { transport: "ssh", launch_id: requestId, request_id: requestId,
    host: "studio", parent_host: "m5", parent_runtime: "codex", parent_session_id: parent,
    sent_at: new Date().toISOString(), owner_company: "fixture-company" };
  const env = { SSH_CONNECTION: "192.0.2.1 10 192.0.2.2 22", [REMOTE_LAUNCH_CONTEXT]: JSON.stringify(request) };
  const shell = 70117, sshd = 70118;
  const rows = started => async () => new Map([
    [process.pid, { pid: process.pid, parentPid: shell, started: "invocation", executable: "node" }],
    [shell, { pid: shell, parentPid: sshd, started, executable: "-zsh" }],
    [sshd, { pid: sshd, parentPid: 1, started: "connection", executable: "/usr/libexec/sshd-session: test@pts/2" }],
  ]);
  const options = { homeDir, fireKey, env, readProcesses: rows("first shell") };
  assert.equal(await captureRoutineCaller({ ...options, env: { SSH_CONNECTION: env.SSH_CONNECTION } }), null);
  assert.equal(await captureRoutineCaller({ ...options, env: { [REMOTE_LAUNCH_CONTEXT]: env[REMOTE_LAUNCH_CONTEXT] } }), null);
  assert.equal(await captureRoutineCaller({ ...options, env: { ...env, CODEX_THREAD_ID: randomUUID() } }), null);
  assert.equal(await captureRoutineCaller({ ...options, env: { ...env, PD_OWNER_COMPANY: "other-company" } }), null);
  assert.equal(await captureRoutineCaller({ ...options, env: { ...env,
    [REMOTE_LAUNCH_CONTEXT]: JSON.stringify({ ...request, transport: undefined }) } }), null);
  const captured = await captureRoutineCaller(options);
  assert.deepEqual(captured, { host: "studio", launch_id: launchId, fireKey, parent_session_id: parent,
    parent_runtime: "codex", parent_host: "m5", parent_source: "remote", remote_transport: "ssh",
    remote_launch_id: launchId, remote_request_id: requestId, parent_requested_at: request.sent_at,
    parent_company: "fixture-company" });
  const context = captureLaunch({ homeDir, env, runtime: "codex", mode: "headless" });
  const sessionId = randomUUID();
  createLaunchObserver(context, { readProcesses: options.readProcesses })({ sessionId, bindingEvidence: "codex_rollout_fd" });
  const native = await readWhenWritten(evidenceFile(context, sessionId));
  assert.equal(native.parent_session_id, parent);
  assert.equal(native.remote_request_id, requestId);
  assert.equal(await captureRoutineCaller({ ...options, readProcesses: rows("different shell") }), null);
});

test("SSH producer leaves a destination or caller unresolved without matching evidence", async t => {
  const homeDir = await temporaryHome(t, "m5");
  const claude = randomUUID(), codex = randomUUID(), pid = 70102, born = "native birth time";
  const env = { CLAUDE_CODE_SESSION_ID: claude, CODEX_THREAD_ID: codex, CLAUDE_PID: String(pid),
    PD_OWNER_COMPANY: "poker-skill" };
  const readProcesses = async () => new Map([[pid, { pid, started: born }]]);
  const opts = { targetHost: "studio", homeDir, env, readProcesses };
  assert.equal(await sshLaunchContext(opts), null);
  const dir = path.join(homeDir, ".aimgr", "session-owners", "local-process");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const receipt = { host: "m5", started: born, session_id: claude, runtime: "claude", codex_parent: codex };
  await fs.writeFile(path.join(dir, `${pid}.json`), JSON.stringify(receipt), { mode: 0o600 });
  const forwarded = await sshLaunchContext(opts);
  assert.equal(forwarded.parent_session_id, claude);
  assert.equal(forwarded.parent_runtime, "claude");
  assert.equal(forwarded.owner_company, "poker-skill");
  assert.equal(await sshLaunchContext({ ...opts, targetHost: "m5" }), null);
  assert.equal(await sshLaunchContext({ ...opts, env: { ...env, CODEX_THREAD_ID: randomUUID() } }), null);
  assert.equal(await sshLaunchContext({ ...opts, env: { PD_PARENT_SESSION_ID: codex, PD_PARENT_RUNTIME: "codex" } }), null);
});

test("ambiguous launcher variables stay disputed while Codex's native parent is retained", async t => {
  const homeDir = await temporaryHome(t);
  const parent = randomUUID();
  const context = captureLaunch({ homeDir, runtime: "codex", mode: "headless",
    env: { PD_PARENT_SESSION_ID: parent, PD_PARENT_RUNTIME: "codex", PD_FOR: "ST-1" },
    parentEnv: { CODEX_THREAD_ID: parent, CLAUDE_CODE_SESSION_ID: randomUUID() } });
  const observe = createLaunchObserver(context);
  const first = randomUUID(), second = randomUUID();
  observe({ sessionId: first, bindingEvidence: "codex_rollout_fd" });
  observe({ sessionId: second, parentThreadId: parent, bindingEvidence: "codex_rollout_fd" });
  const disputed = await readWhenWritten(evidenceFile(context, first));
  assert.equal(disputed.parent_conflict, true);
  assert.equal(disputed.parent_session_id, undefined);
  const native = await readWhenWritten(evidenceFile(context, second));
  assert.equal(native.parent_source, "native");
  assert.equal(native.parent_session_id, parent);
  assert.equal(native.launch_mode, "native_subagent");
  assert.equal(native.work_thing, undefined);
});

test("successive detached Claude shells keep the immediate caller and verify the inherited Codex ID", async t => {
  const homeDir = await temporaryHome(t);
  const pid = 90001, childPid = 90002, codex = randomUUID(), claude = randomUUID();
  const table = (started = "original") => async () => new Map([
    [process.pid, { pid: process.pid, parentPid: 1, started: "child", executable: "node" }],
    [pid, { pid, parentPid: 1, started, executable: "claude" }],
    [childPid, { pid: childPid, parentPid: 1, started: "original", executable: "claude" }],
  ]);
  const registration = pid => path.join(homeDir, ".aimgr", "session-owners", "local-process", `${pid}.json`);
  const parent = captureLaunch({ runtime: "claude", mode: "headless", homeDir, env: { CODEX_THREAD_ID: codex } });
  createLaunchObserver(parent, { readProcesses: table() })({
    pid, sessionId: claude, bindingEvidence: "claude_process_session",
  });
  assert.equal((await readWhenWritten(evidenceFile(parent, claude))).parent_session_id, codex);
  await readWhenWritten(registration(pid));
  async function detached(fields = {}, { started, nativePid } = {}) {
    const env = { CLAUDE_PID: String(pid), CLAUDE_CODE_SESSION_ID: claude, CODEX_THREAD_ID: codex, ...fields };
    const context = captureLaunch({ runtime: "claude", homeDir, mode: "headless", env });
    const sessionId = randomUUID();
    createLaunchObserver(context, { readProcesses: table(started) })({ sessionId, pid: nativePid,
      bindingEvidence: nativePid ? "claude_process_session" : "claude_json_result" });
    return readWhenWritten(evidenceFile(context, sessionId));
  }
  const child = await detached({}, { nativePid: childPid });
  assert.equal(child.parent_session_id, claude);
  assert.equal(child.parent_runtime, "claude");
  assert.equal(child.parent_source, "local_process");
  assert.equal(child.parent_conflict, undefined);
  await readWhenWritten(registration(childPid));

  const fromChild = { CLAUDE_PID: String(childPid), CLAUDE_CODE_SESSION_ID: child.session_id };
  const grandchild = await detached(fromChild);
  assert.equal(grandchild.parent_session_id, child.session_id);
  assert.equal(grandchild.parent_runtime, "claude");
  assert.equal(grandchild.parent_source, "local_process");
  assert.equal(grandchild.parent_conflict, undefined);
  for (const disputed of [
    await detached({}, { started: "reused" }),
    await detached({ CLAUDE_CODE_SESSION_ID: randomUUID() }),
    await detached({ CODEX_THREAD_ID: randomUUID() }),
    await detached({ CLAUDE_PID: "" }),
    await detached({ ANTIGRAVITY_CONVERSATION_ID: randomUUID() }),
    await detached({ ...fromChild, CODEX_THREAD_ID: randomUUID() }),
  ]) {
    assert.equal(disputed.parent_conflict, true);
    assert.equal(disputed.parent_session_id, undefined);
  }
});

async function keeperFixture(t) {
  const homeDir = await temporaryHome(t);
  const sessionId = randomUUID(), keeperPid = 71001, supervisorPid = 71002, nativePid = 71003;
  const start = Math.floor(Date.now() / 1000) * 1000 - 10_000;
  const started = offset => {
    const [weekday, month, day, year, time] = new Date(start + offset).toString().split(" ");
    return `${weekday} ${month} ${day} ${time} ${year}`;
  };
  const utcStarted = offset => {
    const [weekday, day, month, year, time] = new Date(start + offset).toUTCString().split(" ");
    return `${weekday.slice(0, -1)} ${month} ${Number(day)} ${time} ${year}`;
  };
  const uid = process.getuid();
  const rows = new Map([
    [keeperPid, { pid: keeperPid, parentPid: 1, uid, started: started(0), executable: "node" }],
    [supervisorPid, { pid: supervisorPid, parentPid: keeperPid, uid, started: started(1000), executable: "node" }],
    [nativePid, { pid: nativePid, parentPid: supervisorPid, uid, started: started(2000),
      executable: `/opt/aimgr-claude-runtime/artifacts/${"a".repeat(64)}/claude` }],
  ]);
  const config = path.join(homeDir, ".aimgr", "claude-homes", "fixture", ".claude");
  const project = path.join(config, "projects", "keeper");
  const cwd = path.join(homeDir, "service-workspace");
  const pidFile = path.join(homeDir, ".cache", "aim-logins", "keeper.pid");
  const leaseDir = path.join(homeDir, ".aimgr", "runtime", "claude-leases");
  const registrationFile = path.join(config, "sessions", `${nativePid}.json`);
  const transcriptFile = path.join(project, `${sessionId}.jsonl`);
  for (const dir of [project, cwd, path.dirname(pidFile), leaseDir, path.dirname(registrationFile)]) {
    await fs.mkdir(dir, { recursive: true });
  }
  await fs.writeFile(pidFile, `${keeperPid}\n`, { mode: 0o644 });
  await fs.utimes(pidFile, start / 1000, start / 1000);
  const lease = { token: "environment-local", members: [keeperPid] };
  await fs.writeFile(path.join(leaseDir, "local-fixture.json"), JSON.stringify(lease), { mode: 0o600 });
  const registration = { pid: nativePid, sessionId, startedAt: start + 2500, prev: "ignored",
    procStart: utcStarted(2000), pidDomain: "darwin", kind: "interactive", entrypoint: "cli", cwd };
  await fs.writeFile(registrationFile, JSON.stringify(registration), { mode: 0o644 });
  const root = { type: "user", sessionId, timestamp: new Date(start + 3000).toISOString(),
    parentUuid: null, isSidechain: false, entrypoint: "cli", userType: "external", cwd };
  await fs.writeFile(transcriptFile, JSON.stringify(root) + "\n");
  return { homeDir, sessionId, rows, pidFile, leaseDir, lease, registration, registrationFile, transcriptFile, root, start,
    readProcesses: async () => rows };
}

test("Linux keeper registration proves the live PID namespace and raw start ticks",
  { skip: process.platform !== "linux" }, async t => {
    const native = spawn(process.execPath, ["-e",
      'process.title = "claude)keeper"; process.stdout.write("ready\\n"); process.stdin.resume();']);
    const exited = once(native, "exit");
    t.after(async () => { native.kill(); await exited; });
    await once(native.stdout, "data");
    const { pid } = native;
    const config = await temporaryHome(t);
    const proc = `/proc/${pid}`;
    const namespace = await fs.readlink(`${proc}/ns/pid`);
    const stat = await fs.readFile(`${proc}/stat`, "utf8");
    const statPrefix = `${pid} (claude)keeper) `;
    assert.ok(stat.startsWith(statPrefix));
    const procStart = stat.slice(statPrefix.length).split(" ")[19];
    assert.match(procStart, /^\d+$/);
    const { stdout } = await exec("/bin/ps", ["-p", String(pid), "-o", "lstart="], { env: { LC_ALL: "C" } });
    const child = { pid, started: stdout.trim() };
    const file = path.join(config, "sessions", `${pid}.json`);
    await fs.mkdir(path.dirname(file));
    const registration = { pid, sessionId: randomUUID(), startedAt: Date.now(), procStart,
      pidDomain: `linux::${namespace}`, kind: "interactive", entrypoint: "cli", cwd: config };
    await fs.writeFile(file, JSON.stringify(registration), { mode: 0o644 });
    assert.deepEqual(await keeperRegistration(config, child), registration);

    const controls = [
      ["bare platform", { pidDomain: "linux" }],
      ["different namespace", { pidDomain: "linux::pid:[0]" }],
      ["stale native start", { procStart: String(BigInt(procStart) + 1n) }],
      ["non-native start representation", { procStart: Number(procStart) }],
    ];
    for (const [name, replacement] of controls) await t.test(name, async () => {
      await fs.writeFile(file, JSON.stringify({ ...registration, ...replacement }));
      assert.equal(await keeperRegistration(config, child), null);
    });
    await fs.writeFile(file, JSON.stringify(registration));
    await fs.chmod(file, 0o664);
    assert.equal(await keeperRegistration(config, child), null);
  });

test("a live keeper observation uses its actual original launch time and never reclaims an existing receipt",
  { skip: process.platform !== "darwin" }, async t => {
    const f = await keeperFixture(t);
    const before = Date.now();
    const folder = path.join(f.homeDir, ".aimgr", "session-owners", "claude", "launch-evidence", f.sessionId);
    // A failed first write can leave the private directory behind.
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const outcomes = await Promise.all([observeRunningClaudeKeeper(f), observeRunningClaudeKeeper(f)]);
    assert.equal(outcomes.filter(Boolean).length, 1);
    const files = await fs.readdir(folder);
    assert.equal(files.length, 1);
    const file = path.join(folder, files[0]);
    const record = JSON.parse(await fs.readFile(file, "utf8"));
    assert.equal(record.binding_evidence, "claude_observed_service");
    assert.equal(record.operation, "observe");
    assert.equal(record.session_id, f.sessionId);
    assert.equal(record.service_name, "aim-login-keeper");
    assert.equal(record.host, "studio");
    assert.equal(record.fleet_host, true);
    assert.equal(Date.parse(record.launched_at), f.start);
    assert.ok(Date.parse(record.recorded_at) >= before);
    assert.equal(files[0], record.launch_id + ".json");
    assert.equal(record.launch_kind, undefined);
    assert.equal(record.terminal, undefined);
    assert.equal(record.parent_session_id, undefined);
    const stat = await fs.stat(f.transcriptFile, { bigint: true });
    assert.equal(record.file_id, `${stat.dev}:${stat.ino}`);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    assert.equal(await observeRunningClaudeKeeper(f), false);
    assert.deepEqual(await fs.readdir(folder), files);
  });

test("observing a running keeper rejects ambiguous, stale, inherited and already claimed sessions",
  { skip: process.platform !== "darwin" }, async t => {
    const controls = [
      ["stale PID file", async f => fs.utimes(f.pidFile, (f.start - 1000) / 1000, (f.start - 1000) / 1000)],
      ["writable PID file", async f => fs.chmod(f.pidFile, 0o666)],
      ["keeper marker written after vendor startup", async f => fs.utimes(f.pidFile, (f.start + 3000) / 1000, (f.start + 3000) / 1000)],
      ["missing lease", async f => fs.unlink(path.join(f.leaseDir, "local-fixture.json"))],
      ["competing lease", async f => fs.writeFile(path.join(f.leaseDir, "local-other.json"), JSON.stringify(f.lease), { mode: 0o600 })],
      ["stale native PID", async f => fs.writeFile(f.registrationFile, JSON.stringify({ ...f.registration, procStart: "stale" }))],
      ["resumed root", async f => fs.writeFile(f.transcriptFile, JSON.stringify({ ...f.root, timestamp: new Date(f.start - 1000).toISOString() }) + "\n")],
      ["forked root", async f => fs.writeFile(f.transcriptFile, JSON.stringify({ ...f.root, forkedFrom: { sessionId: randomUUID() } }) + "\n")],
      ["different native root cwd", async f => fs.writeFile(f.transcriptFile, JSON.stringify({ ...f.root, cwd: "/other" }) + "\n")],
      ["copy origin", async f => fs.writeFile(f.transcriptFile + ".usage-origin.json", "{}")],
      ["claimed owner", async f => {
        const dir = path.join(f.homeDir, ".aimgr", "session-owners", "claude");
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, f.sessionId + ".json"), "{}");
      }],
      ["earlier launch receipt", async f => {
        const dir = path.join(f.homeDir, ".aimgr", "session-owners", "claude", "launch-evidence", f.sessionId);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, randomUUID() + ".json"), "{}");
      }],
      ["verified caller ancestor", async f => {
        const keeper = f.rows.get(f.lease.members[0]);
        const parentPid = 71998;
        keeper.parentPid = parentPid;
        f.rows.set(parentPid, { ...keeper, pid: parentPid, parentPid: 1 });
        const dir = path.join(f.homeDir, ".aimgr", "session-owners", "local-process");
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, `${parentPid}.json`), JSON.stringify({
          started: keeper.started, runtime: "codex", host: "studio", session_id: randomUUID(),
        }), { mode: 0o600 });
      }],
      ["ambiguous vendor", async f => {
        const vendor = f.rows.get(f.registration.pid);
        f.rows.set(71999, { ...vendor, pid: 71999 });
      }],
      ["process changed during observation", async f => {
        const original = f.readProcesses;
        let calls = 0;
        f.readProcesses = async () => {
          if (++calls === 1) return original();
          const copy = new Map(await original());
          copy.delete(f.registration.pid);
          return copy;
        };
      }],
    ];
    for (const [name, change] of controls) await t.test(name, async st => {
      const f = await keeperFixture(st);
      await change(f);
      let writes = 0;
      assert.equal(await observeRunningClaudeKeeper({ ...f, writeReceipt: async () => { writes++; return true; } }), false);
      assert.equal(writes, 0);
    });
  });
