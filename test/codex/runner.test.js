import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCodexInteractive } from "../../src/targets/codex-runner.js";
import { discoverCodexProcessSessions, readCodexRolloutMeta, writeSessionOwner } from "../../src/session-owner.js";

test("ordinary Codex launch executes its admitted artifact even when PATH has no Codex", async () => {
  let closed = 0, prepared = 0;
  const result = await runCodexInteractive({ homeDir: "/synthetic-home", cwd: "/synthetic-project", env: { PATH: "/empty" },
    prepareInvocation: async request => {
      assert.equal(request.command, undefined);
      prepared++;
      return { command: "/immutable/approved/launcher", args: ["native-arguments"], cwd: request.cwd,
        env: { PATH: "/usr/bin:/bin" }, environmentFd: 3, closeEnvironment() {}, async close() { closed++; } };
    },
    spawnImpl: (command, args) => {
      assert.equal(command, "/immutable/approved/launcher"); assert.deepEqual(args, ["native-arguments"]);
      const child = new EventEmitter(); queueMicrotask(() => child.emit("close", 0, null)); return child;
    },
  });
  assert.equal(result.code, 0); assert.equal(prepared, 1); assert.equal(closed, 1);
});

function withOwnerFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aimgr-codex-owner-"));
  const codexHome = path.join(home, ".codex");
  const day = new Date().toISOString().slice(0, 10).replaceAll("-", "/");
  const folder = path.join(codexHome, "sessions", day);
  const children = new Set();
  fs.mkdirSync(folder, { recursive: true });
  t.after(() => {
    for (const child of children) child.stdin.end();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const ownerRoot = path.join(home, ".aimgr", "session-owners", "codex");
  return {
    home,
    codexHome,
    rollout: id => path.join(folder, `rollout-2026-12-12T00-00-00-${id}.jsonl`),
    launchEvidence: id => path.join(ownerRoot, "launch-evidence", id),
    receipt: id => path.join(ownerRoot, "verified", `${id}.json`),
    legacy: id => path.join(ownerRoot, `${id}.json`),
    start({ seat, member, parent, args = [], resumeFreshThreadId, onSpawn, scope = {}, terminal = false }) {
      return runCodexInteractive({
        homeDir: home,
        cwd: home,
        args,
        prepared: { codexHome: path.join(home, "inactive-build") },
        env: { PATH: process.env.PATH, ...scope, PD_OWNER_SEAT: seat, PD_OWNER_MEMBER: member, PD_PARENT_SESSION_ID: parent },
        ownerFlushIntervalMs: 35,
        stdin: { isTTY: terminal },
        stdout: { isTTY: terminal },
        resumeFreshThreadId,
        prepareInvocation: async request => ({
          command: process.execPath,
          args,
          cwd: request.cwd,
          env: { PATH: process.env.PATH },
          prepared: { codexHome },
          environmentFd: 3,
          closeEnvironment() {},
          async close() {},
        }),
        spawnImpl() {
          const child = spawn(process.execPath, ["-e", String.raw`
            const fs = require("node:fs");
            const readline = require("node:readline");
            const descriptors = new Map();
            const commands = readline.createInterface({ input: process.stdin });
            commands.on("line", line => {
              const { file, payload, mode = "a" } = JSON.parse(line);
              if (!descriptors.has(file)) descriptors.set(file, fs.openSync(file, mode));
              if (payload) {
                const timestamp = payload.timestamp ?? new Date().toISOString();
                fs.writeSync(descriptors.get(file), JSON.stringify({
                  timestamp, type: payload.type ?? "session_meta", payload: { timestamp, ...payload }
                }) + "\n");
              }
              process.stdout.write("ready\n");
            });
          `], { stdio: ["pipe", "pipe", "inherit"] });
          children.add(child);
          child.once("close", () => children.delete(child));
          onSpawn(child);
          return child;
        },
      });
    },
  };
}

async function waitForFile(file) {
  const deadline = Date.now() + 3500;
  while (!fs.existsSync(file) && Date.now() < deadline) await delay(20);
  assert.ok(fs.existsSync(file), `expected ${file}`);
  return fs.readFileSync(file, "utf8");
}

async function openRollout(child, record) {
  const ready = new Promise(resolve => child.stdout.once("data", resolve));
  child.stdin.write(`${JSON.stringify(record)}\n`);
  await ready;
}

function start(fixture, options) {
  let announce;
  const ready = new Promise(resolve => { announce = resolve; });
  const finished = fixture.start({ ...options, onSpawn: announce });
  return { ready, finished };
}

test("concurrent Codex launches sharing a home keep separate proven identities while legacy writers race", async t => {
  const fx = withOwnerFixture(t);
  const threadA = "01a26800-aaaa-7000-8000-000000000001";
  const threadB = "01a26800-bbbb-7000-8000-000000000002";
  const parentA = "11111111-1111-1111-1111-111111111111";
  const parentB = "22222222-2222-2222-2222-222222222222";
  const a = start(fx, { seat: "seat-a", member: "M-10", parent: parentA, args: ["exec", "first"],
    scope: { PD_LAUNCH_KIND: "approvals_cold_read", PD_OWNER_COMPANY: "example" } });
  const b = start(fx, { seat: "seat-b", member: "M-20", parent: parentB, args: ["--disable", "hooks"],
    scope: { PD_LAUNCH_KIND: "pod_seat", PD_OWNER_POD: "area", PD_OWNER_COMPANY: "second" } });
  const [childA, childB] = await Promise.all([a.ready, b.ready]);
  const oldEnv = { PD_OWNER_SEAT: "seat-a", PD_OWNER_MEMBER: "M-10", PD_PARENT_SESSION_ID: parentA };
  // Older write-once scanner creates the wrong first receipt for B.
  writeSessionOwner({ homeDir: fx.home, runtime: "codex", sessionId: threadB, env: oldEnv });
  await Promise.all([
    openRollout(childA, { file: fx.rollout(threadA), payload: { id: threadA, source: "exec", cli_version: "0.169.0" } }),
    openRollout(childB, { file: fx.rollout(threadB), payload: { id: threadB, session_id: threadB, source: "cli", cli_version: "0.177.1" } }),
  ]);

  const receiptA = JSON.parse(await waitForFile(fx.receipt(threadA)));
  const receiptB = await waitForFile(fx.receipt(threadB));
  assert.equal(receiptA.owner_member, "M-10");
  assert.equal(receiptA.owner_company, "example");
  assert.equal(receiptA.owner_pod, null);
  assert.equal(JSON.parse(receiptB).owner_company, "second");
  assert.equal(receiptA.parent_session_id, parentA);
  assert.equal(JSON.parse(receiptB).owner_member, "M-20");
  assert.equal(JSON.parse(receiptB).parent_session_id, parentB);
  assert.equal(JSON.parse(receiptB).binding_evidence, "codex_rollout_fd");
  assert.equal(receiptA.rollout_stem, path.basename(fx.rollout(threadA), ".jsonl"));
  assert.equal(JSON.parse(receiptB).rollout_stem, path.basename(fx.rollout(threadB), ".jsonl"));
  assert.equal(JSON.parse(fs.readFileSync(fx.legacy(threadB), "utf8")).owner_member, "M-10");

  // Pre-write-once parent still running on the host renames over the legacy receipt.
  const tmp = fx.legacy(threadB) + ".tmp";
  fs.writeFileSync(tmp, '{"owner_member":"M-1","parent_session_id":null}\n');
  fs.renameSync(tmp, fx.legacy(threadB));
  assert.equal(fs.readFileSync(fx.receipt(threadB), "utf8"), receiptB);
  childA.stdin.end();
  childB.stdin.end();
  assert.equal((await a.finished).code, 0);
  assert.equal((await b.finished).code, 0);
});

test("late Codex headers are retried after the process already owns a thread", async t => {
  const fx = withOwnerFixture(t);
  const rootId = "01a26810-aaaa-7000-8000-000000000001";
  const nestedId = "01a26810-bbbb-7000-8000-000000000002";
  const before = Date.now();
  const session = start(fx, { seat: "seat-a", member: "M-10", args: ["exec", "launch agents"],
    scope: { PD_OWNER_POD: "example", PD_OWNER_COMPANY: "first", PD_LAUNCH_KIND: "helper_subprocess",
      PD_FOR: "ST-123", PD_PROCESS: "PV-1" } });
  const child = await session.ready;
  const spawned = Date.now();
  await openRollout(child, { file: fx.rollout(rootId), payload: { id: rootId, session_id: rootId, source: "exec" } });
  const receipt = JSON.parse(await waitForFile(fx.receipt(rootId)));
  assert.ok(before <= Date.parse(receipt.launched_at) && Date.parse(receipt.launched_at) <= spawned);
  assert.equal(receipt.work_thing, "ST-123");
  assert.equal(receipt.process_or_timer, "PV-1");
  assert.equal(receipt.launch_kind, "helper_subprocess");
  assert.equal(receipt.owner_company, "first");
  await openRollout(child, { file: fx.rollout(nestedId) });
  await delay(170);
  assert.equal(fs.existsSync(fx.receipt(nestedId)), false);
  await openRollout(child, {
    file: fx.rollout(nestedId),
    payload: { id: nestedId, session_id: rootId, parent_thread_id: rootId, source: { subagent: "review" }, cli_version: "0.177.1" },
  });
  const nested = JSON.parse(await waitForFile(fx.receipt(nestedId)));
  assert.equal(nested.session_id, nestedId);
  assert.equal(nested.parent_session_id, rootId);
  assert.equal(nested.launch_kind, "subagent");
  assert.equal(nested.owner_company, "first");
  assert.equal(nested.launched_at, undefined);
  assert.equal(nested.work_thing, undefined);
  assert.equal(nested.process_or_timer, undefined);
  child.stdin.end();
  assert.equal((await session.finished).code, 0);
});

test("a resume argument, old header, read-only descriptor and mismatched native ID prove no launch", async t => {
  const fx = withOwnerFixture(t);
  const oldId = "01a26820-aaaa-7000-8000-000000000001";
  const readOnlyId = "01a26820-bbbb-7000-8000-000000000002";
  const mismatchedId = "01a26820-cccc-7000-8000-000000000003";
  const actualId = "01a26820-dddd-7000-8000-000000000004";
  const session = start(fx, { seat: "seat-new", member: "M-20", args: ["resume", oldId] });
  const child = await session.ready;
  assert.equal(fs.existsSync(fx.receipt(oldId)), false);
  await openRollout(child, { file: fx.rollout(oldId), payload: { id: oldId, timestamp: "2025-11-22T09:42:01.893Z" } });
  fs.writeFileSync(fx.rollout(readOnlyId), JSON.stringify({
    type: "session_meta", payload: { id: readOnlyId, timestamp: new Date().toISOString() },
  }) + "\n");
  await openRollout(child, { file: fx.rollout(readOnlyId), mode: "r" });
  await openRollout(child, { file: fx.rollout(mismatchedId), payload: { id: readOnlyId } });
  await openRollout(child, { file: fx.rollout(actualId), payload: { id: actualId } });
  await waitForFile(fx.receipt(actualId));
  const { sessions } = discoverCodexProcessSessions(child.pid, fx.codexHome);
  assert.deepEqual(new Set(sessions.map(entry => entry.sessionId)), new Set([oldId, actualId]));
  for (const id of [oldId, readOnlyId, mismatchedId]) assert.equal(fs.existsSync(fx.receipt(id)), false);
  child.stdin.end();
  assert.equal((await session.finished).code, 0);
});

test("an ownerless interactive resume records the actual writable thread without claiming its original owner", async t => {
  const fx = withOwnerFixture(t);
  const threadId = "01a26820-eeee-7000-8000-000000000005";
  const session = start(fx, { args: ["resume", threadId], terminal: true, scope: { HERDR_PANE_ID: "fixture" } });
  const child = await session.ready;
  assert.equal(fs.existsSync(fx.launchEvidence(threadId)), false);
  await openRollout(child, {
    file: fx.rollout(threadId),
    payload: { id: threadId, timestamp: "2025-11-22T09:42:01.893Z", source: "vscode" },
  });
  const dir = fx.launchEvidence(threadId);
  const deadline = Date.now() + 3500;
  let files = [];
  while (files.length === 0 && Date.now() < deadline) {
    await delay(20);
    if (fs.existsSync(dir)) files = fs.readdirSync(dir).filter(name => !name.startsWith("."));
  }
  assert.equal(files.length, 1);
  const launch = JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf8"));
  assert.equal(launch.session_id, threadId);
  assert.equal(launch.operation, "resume");
  assert.equal(launch.owner_declared, false);
  assert.equal(launch.launch_mode, "interactive");
  assert.equal(launch.terminal, true);
  assert.equal(launch.native_created_at, "2025-11-22T09:42:01.893Z");
  assert.equal(fs.existsSync(fx.receipt(threadId)), false);
  child.stdin.end();
  assert.equal((await session.finished).code, 0);
});

test("native rollout parsing uses exact thread and parent IDs across header formats", t => {
  const fx = withOwnerFixture(t);
  const rootId = "01a26830-aaaa-7000-8000-000000000001";
  const childId = "01a26830-bbbb-7000-8000-000000000002";
  const otherId = "01a26830-cccc-7000-8000-000000000003";
  const file = fx.rollout(childId);
  const timestamp = "2026-12-12T09:42:01.893Z";
  const read = payload => {
    fs.writeFileSync(file, JSON.stringify({ timestamp, type: "session_meta", payload: { timestamp, id: childId, ...payload } }) + "\n");
    return readCodexRolloutMeta(file);
  };
  assert.equal(read({ source: { subagent: { thread_spawn: { parent_thread_id: rootId, depth: 1 } } } }).parentThreadId, rootId);
  assert.equal(read({ session_id: rootId, parent_thread_id: rootId, source: { subagent: "review" } }).sessionId, childId);
  assert.equal(read({
    session_id: rootId, parent_thread_id: rootId,
    source: { subagent: { thread_spawn: { parent_thread_id: otherId, depth: 1 } } },
  }), null);
  assert.equal(read({ id: `junk-${childId}` }), null);
  read({});
  const rewritten = file.replace(/\.jsonl$/, `_${otherId}.jsonl`);
  fs.renameSync(file, rewritten);
  assert.equal(readCodexRolloutMeta(rewritten), null);
});

test("a resume-fresh ID minted by AI Manager still needs the exact native writer", async t => {
  const fx = withOwnerFixture(t);
  const newId = "01a26840-aaaa-7000-8000-000000000001";
  const existingId = "01a26840-bbbb-7000-8000-000000000002";
  const session = start(fx, {
    seat: "rotating-seat", member: "M-10", args: ["resume", newId], resumeFreshThreadId: newId,
  });
  const child = await session.ready;
  const timestamp = "2025-11-22T09:42:01.893Z";
  const header = { timestamp, type: "session_meta", payload: { timestamp, id: newId, session_id: newId } };
  fs.writeFileSync(fx.rollout(newId), JSON.stringify(header) + "\n");
  await openRollout(child, { file: fx.rollout(existingId), payload: { id: existingId, timestamp } });
  await delay(170);
  assert.equal(fs.existsSync(fx.receipt(newId)), false);
  assert.equal(fs.existsSync(fx.receipt(existingId)), false);
  await openRollout(child, { file: fx.rollout(newId) });
  const receipt = JSON.parse(await waitForFile(fx.receipt(newId)));
  assert.equal(receipt.session_id, newId);
  assert.equal(receipt.owner_member, "M-10");
  child.stdin.end();
  assert.equal((await session.finished).code, 0);
});
