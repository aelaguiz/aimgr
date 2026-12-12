import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCodexInteractive } from "../../src/targets/codex-runner.js";
import { writeSessionOwner } from "../../src/session-owner.js";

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

function spawnRolloutHolder(filePath, line1) {
  const script = `
    const fs = require("node:fs");
    const fd = fs.openSync(${JSON.stringify(filePath)}, "w");
    fs.writeSync(fd, ${JSON.stringify(line1 + "\n")});
    process.stdout.write("READY\\n");
    process.stdin.resume();
    process.stdin.on("end", () => { try { fs.closeSync(fd); } catch {} process.exit(0); });
  `;
  return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "inherit"] });
}

test("flushes Codex session-owner sidecar from child PID open rollout fd while running", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aimgr-codex-owner-"));
  const codexHome = path.join(tmpHome, ".codex");
  const sessionDir = path.join(codexHome, "sessions", "2026", "12", "11");
  fs.mkdirSync(sessionDir, { recursive: true });
  const newUuid = "01a2673b-00fd-7df2-9276-12a60f34a7de";
  const rolloutPath = path.join(sessionDir, `rollout-2026-12-11T17-00-00-${newUuid}.jsonl`);
  const sidecarPath = path.join(tmpHome, ".aimgr", "session-owners", "codex", `${newUuid}.json`);
  let sidecarSeenBeforeClose = false;

  try {
    const result = await runCodexInteractive({
      homeDir: tmpHome,
      cwd: tmpHome,
      args: ["exec", "hello"],
      env: {
        PATH: process.env.PATH,
        PD_OWNER_MEMBER: "M-70",
        PD_OWNER_SEAT: "cj-ceo",
        PD_OWNER_POD: "POD-1",
        ANTIGRAVITY_CONVERSATION_ID: "68ce4f19-1111-2222-3333-444444444444",
      },
      ownerFlushIntervalMs: 50,
      prepareInvocation: async request => ({
        command: process.execPath,
        args: ["exec", "hello"],
        cwd: request.cwd,
        env: { PATH: process.env.PATH, CODEX_HOME: codexHome },
        environmentFd: 3,
        closeEnvironment() {},
        async close() {},
      }),
      spawnImpl: () => {
        const child = spawnRolloutHolder(rolloutPath, JSON.stringify({
          type: "session_meta",
          payload: { id: newUuid, cwd: tmpHome, source: "exec" },
        }));
        const deadline = Date.now() + 4000;
        const poll = setInterval(() => {
          if (fs.existsSync(sidecarPath)) {
            sidecarSeenBeforeClose = true;
            clearInterval(poll);
            child.stdin.end();
          } else if (Date.now() > deadline) {
            clearInterval(poll);
            child.stdin.end();
          }
        }, 25);
        return child;
      },
    });
    assert.equal(result.code, 0);
    assert.equal(sidecarSeenBeforeClose, true, "expected sidecar to be written before child closed");
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
    assert.equal(sidecar.session_id, newUuid);
    assert.equal(sidecar.owner_member, "M-70");
    assert.equal(sidecar.parent_session_id, "68ce4f19-1111-2222-3333-444444444444");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("concurrent A/B Codex launches in the same CODEX_HOME bind only their own PID thread IDs (no cross-owner poisoning)", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aimgr-codex-ab-"));
  const codexHome = path.join(tmpHome, ".codex");
  const sessionDir = path.join(codexHome, "sessions", "2026", "12", "12");
  fs.mkdirSync(sessionDir, { recursive: true });
  const uuidA = "01a26800-aaaa-7000-8000-000000000001";
  const uuidB = "01a26800-bbbb-7000-8000-000000000002";
  const rolloutA = path.join(sessionDir, `rollout-2026-12-12T03-00-00-${uuidA}.jsonl`);
  const rolloutB = path.join(sessionDir, `rollout-2026-12-12T03-00-00-${uuidB}.jsonl`);
  const sidecarA = path.join(tmpHome, ".aimgr", "session-owners", "codex", `${uuidA}.json`);
  const sidecarB = path.join(tmpHome, ".aimgr", "session-owners", "codex", `${uuidB}.json`);

  try {
    const launch = (uuid, rolloutPath, member, seat, parentId, delayMs) =>
      runCodexInteractive({
        homeDir: tmpHome,
        cwd: tmpHome,
        args: ["exec", seat],
        env: {
          PATH: process.env.PATH,
          PD_OWNER_MEMBER: member,
          PD_OWNER_SEAT: seat,
          PD_OWNER_POD: "POD-14",
          PD_PARENT_SESSION_ID: parentId,
        },
        ownerFlushIntervalMs: 40,
        prepareInvocation: async request => ({
          command: process.execPath,
          args: ["exec", seat],
          cwd: request.cwd,
          env: { PATH: process.env.PATH, CODEX_HOME: codexHome },
          environmentFd: 3,
          closeEnvironment() {},
          async close() {},
        }),
        spawnImpl: () => {
          const child = spawnRolloutHolder(rolloutPath, JSON.stringify({
            type: "session_meta",
            payload: { id: uuid, cwd: tmpHome, source: "exec" },
          }));
          const deadline = Date.now() + 5000;
          const poll = setInterval(() => {
            if ((fs.existsSync(sidecarA) && fs.existsSync(sidecarB)) || Date.now() > deadline) {
              clearInterval(poll);
              setTimeout(() => child.stdin.end(), delayMs);
            }
          }, 25);
          return child;
        },
      });

    // Launch A and B concurrently in the same CODEX_HOME; A exits before B.
    const [resA, resB] = await Promise.all([
      launch(uuidA, rolloutA, "M-10", "seat-a", "11111111-1111-1111-1111-111111111111", 0),
      launch(uuidB, rolloutB, "M-20", "seat-b", "22222222-2222-2222-2222-222222222222", 60),
    ]);
    assert.equal(resA.code, 0);
    assert.equal(resB.code, 0);
    const ownerA = JSON.parse(fs.readFileSync(sidecarA, "utf8"));
    const ownerB = JSON.parse(fs.readFileSync(sidecarB, "utf8"));
    assert.equal(ownerA.owner_member, "M-10");
    assert.equal(ownerA.owner_seat, "seat-a");
    assert.equal(ownerA.parent_session_id, "11111111-1111-1111-1111-111111111111");
    assert.equal(ownerB.owner_member, "M-20");
    assert.equal(ownerB.owner_seat, "seat-b");
    assert.equal(ownerB.parent_session_id, "22222222-2222-2222-2222-222222222222");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("old-vs-new parent exit cannot overwrite an existing child sidecar, and in-process subagents inherit parent_thread_id", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aimgr-codex-subagent-"));
  const codexHome = path.join(tmpHome, ".codex");
  const rootUuid = "01a266f6-5d12-72c1-8396-7ae1b61f2bbe";
  const subUuid = "01a26810-cb35-74e0-a1a3-fe8511211c1a";
  const childUuid = "01a26810-9999-74e0-a1a3-fe8511211c1b";
  const sidecarDir = path.join(tmpHome, ".aimgr", "session-owners", "codex");

  try {
    // Pre-existing child sidecar written by a new child process (simulating Mini 1 1081525).
    writeSessionOwner({
      homeDir: tmpHome,
      runtime: "codex",
      sessionId: childUuid,
      cwd: tmpHome,
      env: { PD_OWNER_MEMBER: "M-70", PD_OWNER_SEAT: "child-seat", PD_PARENT_SESSION_ID: rootUuid },
    });

    const result = await runCodexInteractive({
      homeDir: tmpHome,
      cwd: tmpHome,
      args: [],
      env: { PATH: "/usr/bin:/bin", PD_OWNER_MEMBER: "M-1", PD_OWNER_SEAT: "system-lead", PD_OWNER_POD: "POD-14" },
      ownerFlushIntervalMs: 15,
      discoverProcessSessions: (pid) => {
        assert.equal(pid, 42424);
        return [
          { sessionId: rootUuid, parentThreadId: null },
          { sessionId: subUuid, parentThreadId: rootUuid },
        ];
      },
      prepareInvocation: async request => ({
        command: "/immutable/approved/launcher",
        args: [],
        cwd: request.cwd,
        env: { PATH: "/usr/bin:/bin", CODEX_HOME: codexHome },
        environmentFd: 3,
        closeEnvironment() {},
        async close() {},
      }),
      spawnImpl: () => {
        const child = new EventEmitter();
        child.pid = 42424;
        setTimeout(() => child.emit("close", 0, null), 60);
        return child;
      },
    });
    assert.equal(result.code, 0);

    // Simulate an older parent process trying to overwrite childUuid on exit: write-once must keep original.
    writeSessionOwner({
      homeDir: tmpHome,
      runtime: "codex",
      sessionId: childUuid,
      cwd: tmpHome,
      env: { PD_OWNER_MEMBER: "M-1", PD_OWNER_SEAT: "system-lead" },
    });

    const rootOwner = JSON.parse(fs.readFileSync(path.join(sidecarDir, `${rootUuid}.json`), "utf8"));
    const subOwner = JSON.parse(fs.readFileSync(path.join(sidecarDir, `${subUuid}.json`), "utf8"));
    const childOwner = JSON.parse(fs.readFileSync(path.join(sidecarDir, `${childUuid}.json`), "utf8"));

    assert.equal(rootOwner.owner_member, "M-1");
    assert.equal(rootOwner.parent_session_id, null);
    assert.equal(subOwner.owner_member, "M-1");
    assert.equal(subOwner.parent_session_id, rootUuid);
    assert.equal(subOwner.launch_kind, "subagent");
    assert.equal(childOwner.owner_member, "M-70");
    assert.equal(childOwner.parent_session_id, rootUuid);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("skips lsof/process-fd poll once bound until $CODEX_HOME/sessions mtime changes", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aimgr-codex-gate-"));
  const codexHome = path.join(tmpHome, ".codex");
  const now = new Date();
  const todayDir = path.join(
    codexHome,
    "sessions",
    String(now.getUTCFullYear()),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
  );
  fs.mkdirSync(todayDir, { recursive: true });
  const rootUuid = "01a26820-0001-7000-8000-000000000001";
  const subUuid = "01a26820-0002-7000-8000-000000000002";
  fs.writeFileSync(path.join(todayDir, `rollout-root-${rootUuid}.jsonl`), "{}\n");

  let discoverCalls = 0;
  let subCreated = false;
  try {
    const result = await runCodexInteractive({
      homeDir: tmpHome,
      cwd: tmpHome,
      args: [],
      env: { PATH: "/usr/bin:/bin", PD_OWNER_MEMBER: "M-1", PD_OWNER_SEAT: "system-lead", PD_OWNER_POD: "POD-14" },
      ownerFlushIntervalMs: 15,
      discoverProcessSessions: () => {
        discoverCalls += 1;
        return subCreated
          ? [{ sessionId: rootUuid, parentThreadId: null }, { sessionId: subUuid, parentThreadId: rootUuid }]
          : [{ sessionId: rootUuid, parentThreadId: null }];
      },
      prepareInvocation: async request => ({
        command: "/immutable/approved/launcher",
        args: [],
        cwd: request.cwd,
        env: { PATH: "/usr/bin:/bin", CODEX_HOME: codexHome },
        environmentFd: 3,
        closeEnvironment() {},
        async close() {},
      }),
      spawnImpl: () => {
        const child = new EventEmitter();
        child.pid = 51515;
        // Let several 15ms polls elapse with no filesystem change -> should NOT re-call discoverProcessSessions.
        setTimeout(() => {
          assert.equal(discoverCalls, 1, "expected zero steady-state lsof calls when sessions dir is unchanged");
          subCreated = true;
          fs.writeFileSync(path.join(todayDir, `rollout-sub-${subUuid}.jsonl`), "{}\n");
          // Bump mtime explicitly in case filesystem has coarse mtime granularity within 100ms.
          const future = new Date(Date.now() + 2000);
          fs.utimesSync(todayDir, future, future);
        }, 90);
        setTimeout(() => child.emit("close", 0, null), 160);
        return child;
      },
    });
    assert.equal(result.code, 0);
    assert.equal(discoverCalls, 2, "expected exactly 1 initial bind + 1 poll after new rollout appeared");
    const subOwner = JSON.parse(
      fs.readFileSync(path.join(tmpHome, ".aimgr", "session-owners", "codex", `${subUuid}.json`), "utf8"),
    );
    assert.equal(subOwner.parent_session_id, rootUuid);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
