import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { discoverAgyProcessSessions, sessionOwnersDir, writeSessionOwner } from "../../src/session-owner.js";
import { runAgyNative } from "../../src/privacy/agy-native-invocation.js";

const first = "aaaaaaaa-0000-0000-0000-000000000001";
const second = "bbbbbbbb-0000-0000-0000-000000000002";
const third = "cccccccc-0000-0000-0000-000000000003";

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-agy-owner-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = fs.mkdirSync(path.join(root, "account"), { recursive: true });
  const owners = path.join(sessionOwnersDir(root, "agy"), "verified");
  const request = (seat, operation = "run") => ({
    homeDir: root, accountHome: home, cwd: root, label: "fixture", operation,
    args: [], env: { HOME: root, PD_OWNER_POD: "test", PD_OWNER_SEAT: seat },
  });
  const deps = {
    platform: "linux", arch: "x64", isInteractive: true,
    admitArtifact: () => ({}), prepareRoute: async () => ({ command: "unused", args: [] }),
    resolveWorkingDirectories: () => [], watchOwner: () => () => {},
    verifySharing: async () => ({ exitCode: 0 }),
    ownerPollMs: 1,
    spawnImpl() {
      const child = new EventEmitter();
      setImmediate(() => child.emit("close", 0));
      return child;
    },
  };
  function file(id, account = home) {
    const logs = path.join(account, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
    fs.mkdirSync(logs, { recursive: true });
    const filePath = path.join(logs, "transcript.jsonl");
    fs.writeFileSync(filePath, "");
    const stat = fs.statSync(filePath, { bigint: true });
    return { filePath, inode: stat.ino, device: stat.dev };
  }
  const receipt = id => JSON.parse(fs.readFileSync(path.join(owners, id + ".json"), "utf8"));
  return { root, home, owners, request, deps, file, receipt };
}

test("overlapping native print and terminal launches bind only the conversation each child writes", async t => {
  const { file, request, deps, receipt, owners } = fixture(t);
  const children = new Map();
  const launched = (seat, pid, args) => {
    const input = request(seat);
    Object.assign(input.env, { PD_FOR: "ST-" + pid, PD_PROCESS: "TM-" + pid, PD_LAUNCH_KIND: "script" });
    return runAgyNative({ ...input, args }, {
      ...deps,
      spawnImpl() {
        const child = Object.assign(new EventEmitter(), { pid });
        children.set(pid, child);
        input.env.PD_FOR = "ST-999";
        return child;
      },
      discoverSessions(observedPid) {
        const child = children.get(pid);
        setImmediate(() => child.emit("close", 0));
        return observedPid === pid ? [pid === 21 ? first : second] : [];
      },
    });
  };
  const runs = [launched("engineer", 21, ["--print", "hello"]), launched("designer", 22, [])];
  // Independent creation in the same account must never become this launch's receipt.
  file(first);
  file(second);
  file(third);
  const deadline = setTimeout(() => { for (const child of children.values()) child.emit("close", 2); }, 2000);
  try {
    assert.deepEqual(await Promise.all(runs), [{ exitCode: 0 }, { exitCode: 0 }]);
  } finally { clearTimeout(deadline); }
  for (const [id, seat] of [[first, "engineer"], [second, "designer"]]) {
    const saved = receipt(id);
    assert.equal(saved.runtime, "agy");
    assert.equal(saved.binding_evidence, "agy_transcript_fd");
    assert.equal(saved.rollout_stem, undefined);
    assert.equal(saved.session_id, id);
    assert.equal(saved.owner_seat, seat);
    assert.equal(saved.launch_kind, "script");
    assert.equal(saved.work_thing, id === first ? "ST-21" : "ST-22");
    assert.equal(saved.process_or_timer, id === first ? "TM-21" : "TM-22");
    assert.ok(Date.parse(saved.launched_at) <= Date.parse(saved.recorded_at));
  }
  assert.equal(fs.existsSync(path.join(owners, third + ".json")), false);
});

test("unconfirmed launches, resume and management operations cannot claim a conversation", async t => {
  const { owners, deps, request, file } = fixture(t);
  const runAcp = async (_child, options) => {
    options.onCreated(second);
    return { exitCode: 0 };
  };
  for (const operation of ["run", "lookup", "export", "resume", "logout"]) {
    await runAgyNative({ ...request("reader", operation), sessionId: first, args: operation === "resume" ? ["--print", "hello"] : [] },
      { ...deps, runAcp, spawnImpl() { file(third); return deps.spawnImpl(); } });
  }
  assert.equal(fs.existsSync(path.dirname(owners)), false);
});

test("a child with two candidate conversations cannot claim the last one left open", async t => {
  const { request, deps, owners } = fixture(t);
  const child = Object.assign(new EventEmitter(), { pid: 21 });
  let polls = 0;
  const deadline = setTimeout(() => child.emit("close", 2), 2000);
  try {
    const result = await runAgyNative(request("builder"), {
      ...deps,
      spawnImpl: () => child,
      discoverSessions() {
        if (++polls > 1) return [first];
        setTimeout(() => child.emit("close", 0), 20);
        return [first, second];
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(polls, 1);
    assert.equal(fs.existsSync(path.dirname(owners)), false);
  } finally { clearTimeout(deadline); }
});

test("ACP import binds only the returned new ID before the handoff, once", async t => {
  const { request, deps, file, receipt, owners } = fixture(t);
  const runAcp = async (_child, options) => {
    file(third);
    options.onCreated(second);
    return { exitCode: 0 };
  };
  for (const seat of ["original", "competing"]) {
    await runAgyNative({ ...request(seat, "import"), sessionId: first,
      onCreated: id => assert.equal(receipt(id).owner_seat, "original") }, { ...deps, runAcp });
  }
  assert.deepEqual(fs.readdirSync(owners).filter(n => n.endsWith(".json")), [second + ".json"]);
  assert.equal(receipt(second).runtime, "agy");
  assert.equal(receipt(second).binding_evidence, "agy_acp_create");
  assert.equal(receipt(second).session_id, second);
});

test("legacy directory observers can write before or after verification without racing it", t => {
  const { root, owners, request, receipt } = fixture(t);
  for (const [sessionId, evidence, legacyFirst] of [[first, "agy_transcript_fd", true], [second, "agy_acp_create", false]]) {
    const save = (seat, bindingEvidence) => writeSessionOwner({
      homeDir: root, runtime: "agy", sessionId, env: request(seat).env, bindingEvidence,
    });
    const legacy = path.join(sessionOwnersDir(root, "agy"), sessionId + ".json");
    const verified = path.join(owners, sessionId + ".json");
    if (legacyFirst) assert.equal(save("legacy"), legacy);
    assert.equal(save("actual", evidence), verified);
    if (!legacyFirst) assert.equal(save("legacy"), legacy);
    assert.equal(JSON.parse(fs.readFileSync(legacy)).owner_seat, "legacy");
    // An older implementation could even rename over the legacy path.
    const temp = legacy + ".tmp";
    fs.writeFileSync(temp, JSON.stringify({ owner_seat: "other" }));
    fs.renameSync(temp, legacy);
    assert.equal(receipt(sessionId).owner_seat, "actual");
    assert.equal(receipt(sessionId).binding_evidence, evidence);
  }
});

test("a verified owner cannot be replaced or reported as a match by a conflicting launch", t => {
  const { root, request, owners } = fixture(t);
  const nowMs = Date.now();
  const save = (changes = {}) => writeSessionOwner({
    homeDir: root, runtime: "agy", sessionId: first, env: request("actual").env,
    bindingEvidence: "agy_transcript_fd", nowMs, ...changes,
  });
  const actual = save();
  const original = fs.readFileSync(actual, "utf8");
  assert.equal(save({ nowMs: nowMs + 500 }), actual);
  assert.equal(save({ nowMs: nowMs + 32 * 86400000 }), actual);
  assert.equal(save({ env: request("other").env }), null);
  assert.equal(save({ bindingEvidence: "agy_acp_create" }), null);
  assert.equal(save({ bindingEvidence: "codex_rollout_fd" }), null);
  assert.equal(save({ bindingEvidence: "other" }), null);
  assert.equal(save({ runtime: "claude" }), null);
  assert.equal(save({ sessionId: "invalid" }), null);
  assert.equal(save({ sessionId: " " + first }), null);
  assert.equal(fs.readFileSync(actual, "utf8"), original);
  fs.writeFileSync(path.join(owners, second + ".json"), "{}");
  assert.equal(save({ sessionId: second }), null);
  fs.symlinkSync(actual, path.join(owners, third + ".json"));
  assert.equal(save({ sessionId: third }), null);
});

test("a competing verified receipt ends observation without taking the next conversation", async t => {
  const { root, request, deps, owners, receipt } = fixture(t);
  writeSessionOwner({ homeDir: root, runtime: "agy", sessionId: first, env: request("original").env,
    bindingEvidence: "agy_acp_create" });
  const child = Object.assign(new EventEmitter(), { pid: 22 });
  let polls = 0;
  const deadline = setTimeout(() => child.emit("close", 2), 2000);
  try {
    const result = await runAgyNative(request("other"), {
      ...deps, spawnImpl: () => child,
      discoverSessions() {
        if (++polls > 1) return [second];
        setTimeout(() => child.emit("close", 0), 20);
        return [first];
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(polls, 1);
    assert.equal(receipt(first).owner_seat, "original");
    assert.equal(fs.existsSync(path.join(owners, second + ".json")), false);
  } finally { clearTimeout(deadline); }
});

test("descriptor proof requires the exact account, inode, device, path and a fresh directory", t => {
  const { file, root, home } = fixture(t);
  const actual = file(first);
  const unrelated = file(second, path.join(root, "different"));
  const check = (descriptors, since = 1) => discoverAgyProcessSessions(17, home, since, () => descriptors);
  assert.deepEqual(check([actual]), [first]);
  assert.deepEqual(check([actual], Date.now() + 1000), []);
  assert.deepEqual(check([unrelated, file("invalid-id"), { ...actual, device: actual.device + 1n },
    { ...actual, inode: actual.inode + 1n }, { ...actual, filePath: actual.filePath + ".tmp" }]), []);
});

test("fresh synthetic child holding its own file cannot claim a sibling or read-only file",
  { skip: !["darwin", "linux"].includes(process.platform) }, async t => {
    const { file, home } = fixture(t);
    const writer = file(first);
    const reader = file(second);
    file(third);
    const child = spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      fs.openSync(process.argv[1], "a");
      fs.openSync(process.argv[2], "r");
      process.stdout.write("ready");
      process.stdin.resume();
    `, writer.filePath, reader.filePath], { env: {}, stdio: ["pipe", "pipe", "ignore"] });
    const closed = once(child, "close");
    try {
      await once(child.stdout, "data");
      assert.deepEqual(discoverAgyProcessSessions(child.pid, home, 1), [first]);
    } finally {
      child.stdin.end();
      await closed;
    }
  });

// ST-21323: current agy holds its new conversation's brain directory open and
// never its transcript, so the launch wrote no owner for any Work seat.
function conversation(home, id) {
  const dir = path.join(home, ".gemini", "antigravity-cli", "brain", id);
  fs.mkdirSync(dir, { recursive: true });
  const stat = fs.statSync(dir, { bigint: true });
  return { filePath: dir, inode: stat.ino, device: stat.dev, directory: true };
}

test("a fresh conversation directory held by the child binds only that conversation", t => {
  const { home, root } = fixture(t);
  const own = conversation(home, first);
  const check = (descriptors, since = 1) => discoverAgyProcessSessions(17, home, since, () => descriptors);
  assert.deepEqual(check([own]), [first]);
  // An older conversation a terminal reopens cannot take its owner.
  assert.deepEqual(check([own], Date.now() + 1000), []);
  // The brain folder itself, a nested folder, another account and a changed inode prove nothing.
  const brain = path.dirname(own.filePath);
  const nested = path.join(own.filePath, ".system_generated");
  fs.mkdirSync(nested);
  assert.deepEqual(check([
    { ...own, filePath: brain }, { ...own, filePath: nested }, conversation(path.join(root, "other"), second),
    { ...own, inode: own.inode + 1n }, { ...own, directory: false },
  ]), []);
  // Two fresh conversations are both reported, so the launcher binds neither.
  assert.deepEqual(check([own, conversation(home, third)]).sort(), [first, third]);
});

test("a live child holding only its conversation directory is discovered",
  { skip: !["darwin", "linux"].includes(process.platform) }, async t => {
    const { home } = fixture(t);
    const held = conversation(home, first);
    conversation(home, second);
    const child = spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      globalThis.held = fs.opendirSync(process.argv[1]);
      process.stdout.write("ready");
      process.stdin.resume();
    `, held.filePath], { env: {}, stdio: ["pipe", "pipe", "ignore"] });
    const closed = once(child, "close");
    try {
      await once(child.stdout, "data");
      assert.deepEqual(discoverAgyProcessSessions(child.pid, home, 1), [first]);
    } finally {
      child.stdin.end();
      await closed;
    }
  });

test("a verified Antigravity seat receipt carries the company its launch was started with", t => {
  const { root, receipt } = fixture(t);
  const env = { HOME: root, PD_OWNER_POD: "POD-1562", PD_OWNER_SEAT: "pod-1562-job-eng", PD_OWNER_MEMBER: "M-4271",
    PD_OWNER_COMPANY: "pokerskill", PD_LAUNCH_KIND: "pod_seat" };
  writeSessionOwner({ homeDir: root, runtime: "agy", sessionId: first, env, bindingEvidence: "agy_transcript_fd" });
  assert.equal(receipt(first).owner_company, "pokerskill");
  assert.equal(receipt(first).owner_member, "M-4271");
  // Without a verified binding there is no company claim.
  writeSessionOwner({ homeDir: root, runtime: "agy", sessionId: second, env });
  assert.equal(JSON.parse(fs.readFileSync(path.join(sessionOwnersDir(root, "agy"), second + ".json"))).owner_company, undefined);
});
