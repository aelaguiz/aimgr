import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCodexInteractive } from "../../src/targets/codex-runner.js";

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

test("flushes Codex session-owner sidecar while child is still running as soon as rollout file appears", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aimgr-codex-owner-"));
  const codexHome = path.join(tmpHome, ".codex");
  const sessionDir = path.join(codexHome, "sessions", "2026", "12", "11");
  fs.mkdirSync(sessionDir, { recursive: true });
  const newUuid = "01a2673b-00fd-7df2-9276-12a60f34a7de";
  const sidecarPath = path.join(tmpHome, ".aimgr", "session-owners", "codex", `${newUuid}.json`);
  let sidecarSeenBeforeClose = false;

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
        const child = new EventEmitter();
        setTimeout(() => {
          fs.writeFileSync(path.join(sessionDir, `rollout-2026-12-11T17-00-00-${newUuid}.jsonl`), "{}\n");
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
