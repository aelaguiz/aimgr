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

test("flushes Codex session-owner sidecar while child is still running as soon as child PID opens rollout file", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aimgr-codex-owner-"));
  const codexHome = path.join(tmpHome, ".codex");
  const sessionDir = path.join(codexHome, "sessions", "2026", "12", "11");
  fs.mkdirSync(sessionDir, { recursive: true });
  const newUuid = "01a2673b-00fd-7df2-9276-12a60f34a7de";
  const sidecarPath = path.join(tmpHome, ".aimgr", "session-owners", "codex", `${newUuid}.json`);
  let sidecarSeenBeforeClose = false;
  let openedByChild = false;

  try {
    const result = await runCodexInteractive({
      homeDir: tmpHome,
      cwd: tmpHome,
      args: ["exec", "hello"],
      env: {
        PATH: "/usr/bin:/bin",
        PD_OWNER_MEMBER: "M-70",
        PD_OWNER_SEAT: "cj-ceo",
        PD_OWNER_POD: "POD-1",
        ANTIGRAVITY_CONVERSATION_ID: "68ce4f19-1111-2222-3333-444444444444",
      },
      ownerFlushIntervalMs: 15,
      resolveChildSessionIds: pid => (pid === 424242 && openedByChild ? new Set([newUuid]) : new Set()),
      prepareInvocation: async request => ({
        command: "/immutable/approved/launcher",
        args: ["exec", "hello"],
        cwd: request.cwd,
        env: { PATH: "/usr/bin:/bin", CODEX_HOME: codexHome },
        environmentFd: 3,
        closeEnvironment() {},
        async close() {},
      }),
      spawnImpl: () => {
        const child = Object.assign(new EventEmitter(), { pid: 424242 });
        setTimeout(() => {
          fs.writeFileSync(path.join(sessionDir, `rollout-2026-12-11T17-00-00-${newUuid}.jsonl`), "{}\n");
          openedByChild = true;
        }, 5);
        const deadline = Date.now() + 1000;
        const poll = setInterval(() => {
          if (fs.existsSync(sidecarPath)) {
            sidecarSeenBeforeClose = true;
            clearInterval(poll);
            child.emit("close", 0, null);
          } else if (Date.now() > deadline) {
            clearInterval(poll);
            child.emit("close", 0, null);
          }
        }, 10);
        return child;
      },
    });
    assert.equal(result.code, 0);
    assert.equal(sidecarSeenBeforeClose, true, "expected sidecar to be written before child closed");
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
    assert.equal(sidecar.session_id, newUuid);
    assert.equal(sidecar.parent_session_id, "68ce4f19-1111-2222-3333-444444444444");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("overlapping Codex launches sharing CODEX_HOME bind sidecars strictly to their own child PID", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aimgr-codex-concurrent-"));
  const codexHome = path.join(tmpHome, ".codex");
  const sessionDir = path.join(codexHome, "sessions", "2026", "12", "12");
  fs.mkdirSync(sessionDir, { recursive: true });

  const uuidA = "01a26800-aaaa-7aaa-8aaa-aaaaaaaaaaaa";
  const uuidB = "01a26800-bbbb-7bbb-8bbb-bbbbbbbbbbbb";
  const parentA = "aaaaaaaa-1111-2222-3333-444444444444";
  const parentB = "bbbbbbbb-1111-2222-3333-444444444444";
  const fileA = path.join(sessionDir, `rollout-2026-12-12T03-00-00-${uuidA}.jsonl`);
  const fileB = path.join(sessionDir, `rollout-2026-12-12T03-00-00-${uuidB}.jsonl`);
  const sidecarA = path.join(tmpHome, ".aimgr", "session-owners", "codex", `${uuidA}.json`);
  const sidecarB = path.join(tmpHome, ".aimgr", "session-owners", "codex", `${uuidB}.json`);

  const spawnHolder = (rolloutPath) => () => spawn(
    process.execPath,
    ["-e", `const fs=require('fs'); const fd=fs.openSync(${JSON.stringify(rolloutPath)},'w'); fs.writeSync(fd,'{}\\n'); setTimeout(()=>{ fs.closeSync(fd); process.exit(0); }, 900);`],
    { stdio: "ignore" },
  );

  const makePrepare = () => async request => ({
    command: process.execPath,
    args: [],
    cwd: request.cwd,
    env: { PATH: process.env.PATH, CODEX_HOME: codexHome },
    environmentFd: 3,
    closeEnvironment() {},
    async close() {},
  });

  try {
    const [resA, resB] = await Promise.all([
      runCodexInteractive({
        homeDir: tmpHome,
        cwd: tmpHome,
        args: ["exec", "task-a"],
        env: { PATH: process.env.PATH, PD_OWNER_SEAT: "seat-a", PD_OWNER_POD: "POD-A", PD_PARENT_SESSION_ID: parentA },
        ownerFlushIntervalMs: 100,
        prepareInvocation: makePrepare(),
        spawnImpl: spawnHolder(fileA),
      }),
      runCodexInteractive({
        homeDir: tmpHome,
        cwd: tmpHome,
        args: ["exec", "task-b"],
        env: { PATH: process.env.PATH, PD_OWNER_SEAT: "seat-b", PD_OWNER_POD: "POD-B", PD_PARENT_SESSION_ID: parentB },
        ownerFlushIntervalMs: 100,
        prepareInvocation: makePrepare(),
        spawnImpl: spawnHolder(fileB),
      }),
    ]);

    assert.equal(resA.code, 0);
    assert.equal(resB.code, 0);
    assert.equal(fs.existsSync(sidecarA), true, "expected sidecar A to be written");
    assert.equal(fs.existsSync(sidecarB), true, "expected sidecar B to be written");
    const dataA = JSON.parse(fs.readFileSync(sidecarA, "utf8"));
    const dataB = JSON.parse(fs.readFileSync(sidecarB, "utf8"));
    assert.equal(dataA.owner_seat, "seat-a");
    assert.equal(dataA.parent_session_id, parentA);
    assert.equal(dataB.owner_seat, "seat-b");
    assert.equal(dataB.parent_session_id, parentB);

    // Subsequent write attempt (e.g. another runner resuming or touching the same UUID) preserves original owner.
    writeSessionOwner({
      homeDir: tmpHome,
      runtime: "codex",
      sessionId: uuidA,
      env: { PD_OWNER_SEAT: "other-seat", PD_OWNER_POD: "POD-X" },
      cwd: "/tmp/other",
    });
    const afterOverwriteAttempt = JSON.parse(fs.readFileSync(sidecarA, "utf8"));
    assert.equal(afterOverwriteAttempt.owner_seat, "seat-a");
    assert.equal(afterOverwriteAttempt.parent_session_id, parentA);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
