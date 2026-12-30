import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerAgySessionStart, startHooks } from "../src/learning-names.js";
import { spawnSync } from "node:child_process";
import {
  captureHelperLaunch,
  buildSessionStartHookCommand,
  mergeSessionStartHook,
  pruneOldSessionOwners,
  resolveParentSessionId,
  resolveSessionOwner,
  sessionOwnersDir,
  snapshotAgyConversationIds,
  writeSessionOwner,
} from "../src/session-owner.js";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "aimgr-session-owner-"));
}

test("resolveSessionOwner reads PD_OWNER_* env, falls back to agent token file, and returns null for interactive Amir", () => {
  assert.equal(resolveSessionOwner({}), null);
  assert.deepEqual(
    resolveSessionOwner({
      PD_OWNER_POD: "system",
      PD_OWNER_SEAT: "system-architect",
      PD_OWNER_MEMBER: "M-278",
      PD_LAUNCH_KIND: "pod_seat",
      PD_PARENT_SESSION_ID: "parent-123",
    }),
    {
      owner_pod: "system",
      owner_seat: "system-architect",
      owner_member: "M-278",
      launch_kind: "pod_seat",
      parent_session_id: "parent-123",
    },
  );
  assert.deepEqual(
    resolveSessionOwner({
      POD_DASHBOARD_AGENT_TOKEN_FILE: "/tmp/tokens/social-studio.token",
    }),
    {
      owner_pod: "social",
      owner_seat: "social-studio",
      owner_member: null,
      launch_kind: "agent_token_fallback",
      parent_session_id: null,
    },
  );
});

test("writeSessionOwner writes exact atomic JSON across claude, codex, and agy and prunes >30d files", () => {
  const home = tmpDir();
  const now = Date.parse("2026-12-09T11:00:00Z");
  const env = {
    PD_OWNER_POD: "system",
    PD_OWNER_SEAT: "system-architect",
    PD_OWNER_MEMBER: "M-278",
    PD_LAUNCH_KIND: "pod_seat",
  };
  for (const rt of ["claude", "codex", "agy"]) {
    const sid = `11111111-2222-3333-4444-${rt.padEnd(12, "0")}`;
    const target = writeSessionOwner({ homeDir: home, runtime: rt, sessionId: sid, env, cwd: "/tmp/work", nowMs: now });
    assert.ok(target && fs.existsSync(target));
    const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
    assert.deepEqual(parsed, {
      session_id: sid,
      runtime: rt,
      owner_pod: "system",
      owner_seat: "system-architect",
      owner_member: "M-278",
      launch_kind: "pod_seat",
      parent_session_id: null,
      cwd: "/tmp/work",
      recorded_at: "2026-12-09T11:00:00.000Z",
    });
  }

  // Interactive Amir (no PD_OWNER_* and no agent token) writes nothing.
  assert.equal(writeSessionOwner({ homeDir: home, runtime: "claude", sessionId: "amir-session-1", env: {} }), null);

  // >30d pruning removes expired sidecar files only.
  const claudeDir = sessionOwnersDir(home, "claude");
  const oldFile = path.join(claudeDir, "old-session-1.json");
  fs.writeFileSync(oldFile, "{}\n");
  const oldTime = new Date(now - 35 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldFile, oldTime, oldTime);
  const removed = pruneOldSessionOwners(claudeDir, { nowMs: now, force: true });
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(oldFile), false);
});

test("session-owner.js CLI hook records stdin SessionStart payload without blocking", () => {
  const home = tmpDir();
  const script = path.resolve("src/session-owner.js");
  const sid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const res = spawnSync(process.execPath, [script, "claude"], {
    input: JSON.stringify({ session_id: sid, cwd: "/Users/test/pod-work" }),
    env: {
      HOME: home,
      PD_OWNER_POD: "feature",
      PD_OWNER_SEAT: "feature-engineer-2",
      PD_OWNER_MEMBER: "M-999",
      PD_LAUNCH_KIND: "subagent",
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0);
  const written = path.join(home, ".aimgr", "session-owners", "claude", `${sid}.json`);
  const parsed = JSON.parse(fs.readFileSync(written, "utf8"));
  assert.equal(parsed.owner_pod, "feature");
  assert.equal(parsed.owner_seat, "feature-engineer-2");
  assert.equal(parsed.cwd, "/Users/test/pod-work");
});

test("helper scope uses only explicit launch IDs with the dashboard record grammar", () => {
  const base = { PD_OWNER_COMPANY: "example", PD_OWNER_POD: "example", PD_OWNER_SEAT: "example-writer", PD_LAUNCH_KIND: "helper" };
  const capture = overrides => captureHelperLaunch({ ...base, ...overrides }, 123);
  for (const kind of ["script", "helper", "helper_subprocess", "scheduled_job", "approvals_cold_read"]) {
    const scoped = capture({ PD_LAUNCH_KIND: kind, PD_FOR: "ST-123", PD_PROCESS: "PV-1" });
    assert.equal(scoped.launch_kind, kind);
    assert.equal(scoped.work_thing, "ST-123");
    assert.equal(scoped.process_or_timer, "PV-1");
  }
  for (const kind of ["pod_seat", "subagent", "daemon", "script ", "", "unknown"])
    assert.equal(capture({ PD_LAUNCH_KIND: kind }), null);
  assert.equal(capture({ PD_OWNER_SEAT: "", POD_DASHBOARD_AGENT_TOKEN_FILE: "/tmp/other.token" }), null);
  assert.equal(capture({ PD_OWNER_POD: "" }), null);
  for (const proc of ["PV-1", "P-2", "T-3", "TM-4"]) {
    const scoped = capture({ PD_PROCESS: proc, PD_FOR: proc, POD_DASHBOARD_APPROVAL_PREFIX: "PV" });
    assert.equal(scoped.process_or_timer, proc);
    assert.equal(scoped.work_thing, undefined);
  }
  for (const work of ["ST-123", "PROC-1", "AP-2", "J-1", "RQ-100", "IDEA-12345678901234567890", "EXTRA-3"]) {
    const scoped = capture({ PD_FOR: work, PD_PROCESS: work, POD_DASHBOARD_APPROVAL_PREFIX: "extra" });
    assert.equal(scoped.work_thing, work);
    assert.equal(scoped.process_or_timer, undefined);
  }
  for (const junk of ["one ST-123", " X-1", "PV-1 ", "tm-20", "UNKNOWN-3", "ST-123456789012345678901",
                      "ST-2\\n", "ST-1 PV-1", "/tmp/ST-1", 3, ["ST-1"]]) {
    const scoped = capture({ PD_FOR: junk, PD_PROCESS: junk });
    assert.equal(scoped.work_thing, undefined);
    assert.equal(scoped.process_or_timer, undefined);
  }
});

test("a helper cannot borrow a stale workspace, changed owner or later receipt timestamp", t => {
  const home = tmpDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, "PD_FOR"), "ST-999");
  const env = { PD_OWNER_POD: "example", PD_OWNER_SEAT: "example-builder", PD_OWNER_MEMBER: "M-4",
    PD_LAUNCH_KIND: "scheduled_job", PD_PROCESS: "PV-12" };
  const nowMs = Date.parse("2026-12-12T12:30:00Z");
  const captured = captureHelperLaunch(env, nowMs - 90000);
  let next = 1;
  function save(helperLaunch, changes = {}) {
    const file = writeSessionOwner({ homeDir: home, cwd: home, runtime: "agy", sessionId: "fresh-" + next++,
      env: { ...env, ...changes }, nowMs, helperLaunch });
    return JSON.parse(fs.readFileSync(file));
  }
  const accepted = save(captured, { PD_FOR: "ST-100" });
  assert.equal(accepted.work_thing, undefined);
  assert.equal(accepted.process_or_timer, "PV-12");
  assert.equal(accepted.launched_at, "2026-12-12T12:28:30.000Z");
  assert.equal(accepted.recorded_at, "2026-12-12T12:30:00.000Z");
  for (const receipt of [save(undefined), save({ ...captured, launchedAtMs: null }),
    save({ ...captured, launchedAtMs: nowMs + 1 }), save(captured, { PD_OWNER_POD: "other" }),
    save(captured, { PD_OWNER_SEAT: "other" }), save(captured, { PD_OWNER_MEMBER: "M-90" }),
    save(captured, { PD_LAUNCH_KIND: "script" })]) {
    assert.equal(receipt.launched_at, undefined);
    assert.equal(receipt.process_or_timer, undefined);
  }
});

test("a cold read binds its selected company and standalone member at dispatch", () => {
  const home = tmpDir();
  const env = { PD_OWNER_COMPANY: "example", PD_OWNER_SEAT: "area-editor", PD_OWNER_MEMBER: "M-4",
    PD_LAUNCH_KIND: "approvals_cold_read", PD_PARENT_SESSION_ID: "parent-123", PD_FOR: "ST-123", PD_PROCESS: "PV-4" };
  const nowMs = Date.parse("2026-12-12T12:30:00Z");
  const helperLaunch = captureHelperLaunch(env, nowMs - 1000);
  const sid = "abcdef12-3456-7890-abcd-ef1234567890";
  const written = writeSessionOwner({ homeDir: home, runtime: "codex", env, sessionId: sid, helperLaunch,
    nowMs, bindingEvidence: "codex_rollout_fd", rolloutStem: "rollout-2026-12-12T12-30-00-" + sid });
  const receipt = JSON.parse(fs.readFileSync(written));
  assert.equal(receipt.owner_company, "example");
  assert.equal(receipt.owner_pod, null);
  assert.equal(receipt.owner_seat, "area-editor");
  assert.equal(receipt.owner_member, "M-4");
  assert.equal(receipt.parent_session_id, "parent-123");
  assert.equal(receipt.work_thing, "ST-123");
  assert.equal(receipt.process_or_timer, "PV-4");
  assert.equal(receipt.launched_at, "2026-12-12T12:29:59.000Z");
  for (const changes of [{ PD_OWNER_COMPANY: "" }, { PD_LAUNCH_KIND: "pod_seat" }])
    assert.equal(captureHelperLaunch({ ...env, ...changes }, nowMs), null);
  assert.equal(captureHelperLaunch({ ...env, PD_OWNER_MEMBER: "" }, nowMs).owner_seat, null);
  const pod = { ...env, PD_OWNER_POD: "area" };
  assert.equal(captureHelperLaunch(pod, nowMs).owner_company, "example");
  assert.equal(captureHelperLaunch({ ...pod, PD_OWNER_COMPANY: "" }, nowMs), null);
  assert.equal(captureHelperLaunch({ ...pod, PD_LAUNCH_KIND: "helper" }, nowMs).owner_company, "example");
  const mismatch = writeSessionOwner({ homeDir: home, runtime: "claude", sessionId: sid, helperLaunch, claudeStartup: true,
    nowMs, env: { ...env, PD_OWNER_COMPANY: "different" } });
  const conflict = JSON.parse(fs.readFileSync(mismatch));
  assert.equal(conflict.owner_company, undefined);
  assert.equal(conflict.work_thing, undefined);
  assert.equal(conflict.process_or_timer, undefined);
});

test("an unknown approval workspace records only the native parent link", t => {
  const homeDir = tmpDir();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const sessionId = "abcdef12-3456-7890-abcd-ef1234567890";
  const nowMs = Date.parse("2026-12-12T12:30:00Z");
  const env = {
    PD_LAUNCH_KIND: "approvals_cold_read", PD_PARENT_SESSION_ID: "parent-123", PD_PARENT_RUNTIME: "claude",
    PD_OWNER_MEMBER: "M-195", PD_OWNER_POD: "area", PD_OWNER_SEAT: "area-tech-lead",
    PD_FOR: "ST-716", PD_PROCESS: "TM-6", POD_DASHBOARD_AGENT_TOKEN_FILE: "/cache/area-tech-lead.txt",
    AGENT_ID: "area-tech-lead",
  };
  assert.equal(captureHelperLaunch(env, nowMs - 1000), null);
  const written = writeSessionOwner({ homeDir, runtime: "codex", sessionId, env, nowMs,
    bindingEvidence: "codex_rollout_fd", rolloutStem: "rollout-2026-12-12T12-30-00-" + sessionId });
  const receipt = JSON.parse(fs.readFileSync(written));
  assert.equal(receipt.parent_session_id, "parent-123");
  assert.equal(receipt.parent_runtime, "claude");
  for (const key of ["owner_pod", "owner_seat", "owner_member"]) assert.equal(receipt[key], null);
  for (const key of ["owner_company", "work_thing", "process_or_timer"]) assert.equal(receipt[key], undefined);
});

test("a company-only cold read never claims the caller's seat or work", () => {
  const env = {
    PD_OWNER_COMPANY: "example", PD_LAUNCH_KIND: "approvals_cold_read",
    PD_FOR: "ST-4", PD_PROCESS: "PV-3", POD_DASHBOARD_AGENT_TOKEN_FILE: "/cache/other-seat.txt",
  };
  const sid = "abcdef12-3456-7890-abcd-ef1234567890";
  const nowMs = Date.parse("2026-12-12T12:30:00Z");
  const helperLaunch = captureHelperLaunch(env, nowMs - 1000);
  for (const runtime of ["claude", "codex"]) {
    const options = runtime === "claude" ? { claudeStartup: true } : {
      bindingEvidence: "codex_rollout_fd", rolloutStem: "rollout-2026-12-12T12-30-00-" + sid,
    };
    const file = writeSessionOwner({
      homeDir: tmpDir(), runtime, env, sessionId: sid, nowMs, helperLaunch, ...options,
    });
    const receipt = JSON.parse(fs.readFileSync(file));
    assert.equal(receipt.owner_company, "example");
    assert.equal(receipt.owner_pod, null);
    assert.equal(receipt.owner_member, null);
    assert.equal(receipt.owner_seat, null);
    assert.equal(receipt.work_thing, undefined);
    assert.equal(receipt.process_or_timer, undefined);
  }
});

test("a subsequent account observation cannot relabel a verified seat or extend a different company's receipt", () => {
  const homeDir = tmpDir(), sessionId = "abcdef12-3456-7890-abcd-ef1234567890";
  const env = { PD_OWNER_COMPANY: "first", PD_OWNER_SEAT: "area-editor", PD_OWNER_MEMBER: "M-4",
    PD_LAUNCH_KIND: "pod_seat" };
  const workAccount = { label: "fixture", createdAtMs: Date.now(), fileId: "3:4", bytes: 10, launchId: sessionId };
  const options = { homeDir, runtime: "codex", sessionId, env, workAccount,
    bindingEvidence: "codex_rollout_fd", rolloutStem: "rollout-2026-12-12T12-30-00-" + sessionId };
  const file = writeSessionOwner(options);
  const before = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(before).owner_company, "first");
  workAccount.bytes = 20;
  writeSessionOwner({ ...options, env: { ...env, PD_OWNER_COMPANY: "second" } });
  assert.equal(fs.readFileSync(file, "utf8"), before);
  writeSessionOwner(options);
  assert.equal(JSON.parse(fs.readFileSync(file)).work_account.observed_bytes, 20);
});

test("a nested Codex assignment can supply Work only for the launching company", () => {
  const sessionId = "abcdef12-3456-7890-abcd-ef1234567890";
  const env = { PD_OWNER_COMPANY: "first", PD_OWNER_SEAT: "area-editor", PD_OWNER_MEMBER: "M-4",
    PD_LAUNCH_KIND: "subagent", PD_PARENT_SESSION_ID: "parent-123" };
  for (const company of ["first", "second"]) {
    const workAssignment = { company, actor: "M-4", work: "ST-123" };
    const file = writeSessionOwner({ homeDir: tmpDir(), runtime: "codex", sessionId, env, workAssignment,
      bindingEvidence: "codex_rollout_fd", rolloutStem: "rollout-2026-12-12T12-30-00-" + sessionId });
    const receipt = JSON.parse(fs.readFileSync(file));
    assert.equal(receipt.owner_company, "first");
    assert.equal(receipt.work_thing, company === "first" ? "ST-123" : undefined);
    assert.deepEqual(receipt.work_assignment, company === "first" ? workAssignment : undefined);
  }
});

test("mergeSessionStartHook is idempotent and snapshots detect AGY brains", () => {
  const once = mergeSessionStartHook(null, "claude");
  const twice = mergeSessionStartHook(once, "claude");
  assert.equal(once.SessionStart.length, 1 + startHooks("claude").length);
  assert.deepEqual(twice, once);

  const root = tmpDir();
  const agyId = "abcdef12-3456-7890-abcd-ef1234567890";
  fs.mkdirSync(path.join(root, ".gemini", "antigravity-cli", "brain", agyId), { recursive: true });
  assert.deepEqual([...snapshotAgyConversationIds(root)], [agyId]);
});

test("mergeSessionStartHook replaces a session-owner command copied from another machine and keeps other hooks", () => {
  const command = buildSessionStartHookCommand("claude");
  const stale = `"/no/such/node" ${JSON.stringify(path.join("/elsewhere", "src", "session-owner.js"))} claude`;
  const other = { type: "command", command: "python3 /tmp/identity.py claude-session-start", timeout: 20 };
  const codex = { type: "command", command: `"/no/such/node" "/x/session-owner.js" codex` };
  const merged = mergeSessionStartHook({
    SessionStart: [
      { hooks: [other] },
      { matcher: "*", hooks: [{ type: "command", command: stale, timeout: 5 }] },
      { matcher: "*", hooks: [codex, { type: "command", command: stale }] },
      { matcher: "*", hooks: [{ type: "command", command: '"/no/such/node" "/old/src/learning-names.js" claude', timeout: 10 }] },
      { matcher: "*", hooks: [{ type: "command", command: '"/no/such/node" "/old/src/learning-names.js" claude role page', timeout: 10 }] },
    ],
    Stop: [{ hooks: [other] }],
  }, "claude");
  const commands = merged.SessionStart.flatMap((entry) => entry.hooks.map((h) => h.command));
  assert.deepEqual(commands, [other.command, codex.command, command, ...startHooks("claude").map((h) => h.command)]);
  assert.equal(commands.filter((c) => c === stale).length, 0);
  assert.deepEqual(merged.Stop, [{ hooks: [other] }]);

  const again = mergeSessionStartHook(merged, "claude");
  assert.deepEqual(again, merged);
  const doubled = mergeSessionStartHook({
    SessionStart: [{ hooks: [{ type: "command", command }] }, { hooks: [{ type: "command", command }] }],
  }, "claude");
  assert.equal(doubled.SessionStart.flatMap((entry) => entry.hooks).length, 1 + startHooks("claude").length);
});

test("Antigravity's account hooks get every session-start entry once and keep the others", () => {
  const home = tmpDir();
  const file = path.join(home, ".gemini", "config", "hooks.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const other = { Stop: [{ type: "command", command: "/usr/bin/true" }] };
  const stale = { SessionStart: [{ type: "command", command: "/old/learning-names.js agy" }] };
  fs.writeFileSync(file, JSON.stringify({ other, "learning-names": stale }));
  registerAgySessionStart(home);
  registerAgySessionStart(home);
  const entry = (command) => ({ SessionStart: [{ type: "command", command, timeout: 10 }] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    other, ...Object.fromEntries(startHooks("agy").map(({ name, command }) => [name, entry(command)])),
  });
});

test("learning-names.js hands pd's text to the runtime and stays silent when pd fails", () => {
  const home = tmpDir();
  const pd = path.join(home, "pd");
  const run = (...args) => spawnSync(process.execPath, [path.resolve("src/learning-names.js"), ...args], {
    input: JSON.stringify({ cwd: home }), env: { HOME: home, PATH: `${home}:/usr/bin:/bin` }, encoding: "utf8",
  });
  fs.writeFileSync(pd, "#!/bin/sh\necho '- LN-1 A sample.'\n", { mode: 0o755 });
  assert.deepEqual(JSON.parse(run("codex").stdout).hookSpecificOutput,
    { hookEventName: "SessionStart", additionalContext: "- LN-1 A sample." });
  assert.equal(JSON.parse(run("agy").stdout).injectSteps[0].systemMessage.systemMessage, "- LN-1 A sample.");
  fs.writeFileSync(pd, "#!/bin/sh\necho \"$*\"\n", { mode: 0o755 });
  assert.equal(JSON.parse(run("claude").stdout).hookSpecificOutput.additionalContext, "learning names");
  assert.deepEqual(startHooks("claude").map((hook) => {
    const args = hook.args.split(" ");
    return JSON.parse(run(...args).stdout).hookSpecificOutput.additionalContext;
  }), ["learning names", "learning names 2", "learning names 3", "role page", "memory", "memory --block 2", "memory --block 3",
    "learning mine", "learning mine 2", "learning mine 3"]);
  fs.writeFileSync(pd, "#!/bin/sh\n", { mode: 0o755 });
  assert.equal(run("claude", "memory").stdout, "");
  fs.writeFileSync(pd, "#!/bin/sh\necho 'not in a company folder'\nexit 1\n", { mode: 0o755 });
  for (const args of [["claude"], ["claude", "role", "page"]]) {
    const failed = run(...args);
    assert.deepEqual([failed.status, failed.stdout, failed.stderr], [0, "", ""]);
  }
});

test("resolveParentSessionId falls back across Claude/Codex/AGY env vars and excludes self-match", () => {
  assert.equal(resolveParentSessionId({}), null);
  assert.equal(
    resolveParentSessionId({
      PD_PARENT_SESSION_ID: "explicit-parent",
      CLAUDE_CODE_SESSION_ID: "claude-1",
      CODEX_THREAD_ID: "codex-1",
    }),
    "explicit-parent",
  );
  assert.equal(resolveParentSessionId({ CLAUDE_CODE_SESSION_ID: "claude-1" }), "claude-1");
  assert.equal(resolveParentSessionId({ CLAUDE_SESSION_ID: "claude-legacy-1" }), "claude-legacy-1");
  assert.equal(resolveParentSessionId({ CODEX_THREAD_ID: "codex-thread-1" }), "codex-thread-1");
  assert.equal(resolveParentSessionId({ ANTIGRAVITY_CONVERSATION_ID: "agy-conv-1" }), "agy-conv-1");

  // Standing seat whose own session ID matches the env var must not self-parent.
  assert.equal(
    resolveParentSessionId({ CLAUDE_CODE_SESSION_ID: "self-sid-1" }, { excludeSessionId: "self-sid-1" }),
    null,
  );
  // If self-match is skipped, next distinct parent env var still resolves.
  assert.equal(
    resolveParentSessionId(
      { CLAUDE_CODE_SESSION_ID: "child-sid-1", ANTIGRAVITY_CONVERSATION_ID: "parent-agy-1" },
      { excludeSessionId: "child-sid-1" },
    ),
    "parent-agy-1",
  );

  const home = tmpDir();
  const childSid = "22222222-3333-4444-5555-666666666666";
  const target = writeSessionOwner({
    homeDir: home,
    runtime: "codex",
    sessionId: childSid,
    env: {
      PD_OWNER_POD: "system",
      PD_OWNER_SEAT: "system-architect",
      ANTIGRAVITY_CONVERSATION_ID: "parent-agy-uuid",
    },
  });
  const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  assert.equal(parsed.parent_session_id, "parent-agy-uuid");

  const selfTarget = writeSessionOwner({
    homeDir: home,
    runtime: "claude",
    sessionId: childSid,
    env: {
      PD_OWNER_POD: "system",
      PD_OWNER_SEAT: "system-architect",
      CLAUDE_CODE_SESSION_ID: childSid,
    },
  });
  const selfParsed = JSON.parse(fs.readFileSync(selfTarget, "utf8"));
  assert.equal(selfParsed.parent_session_id, null);
});

test("writeSessionOwner is write-once and preserves original parent_session_id and recorded_at", () => {
  const home = tmpDir();
  const childSid = "33333333-4444-5555-6666-777777777777";
  const firstMs = Date.parse("2026-12-11T22:30:49.000Z");
  const laterMs = Date.parse("2026-12-12T00:49:45.000Z");

  const target = writeSessionOwner({
    homeDir: home,
    runtime: "codex",
    sessionId: childSid,
    nowMs: firstMs,
    env: {
      PD_OWNER_POD: "system",
      PD_OWNER_SEAT: "system-architect",
      CODEX_THREAD_ID: "parent-codex-uuid",
    },
  });

  // Simulate parent exit or codex resume re-recording the same sessionId without parent_session_id.
  writeSessionOwner({
    homeDir: home,
    runtime: "codex",
    sessionId: childSid,
    nowMs: laterMs,
    env: {
      PD_OWNER_POD: "system",
      PD_OWNER_SEAT: "system-architect",
    },
  });

  const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
  assert.equal(parsed.parent_session_id, "parent-codex-uuid");
  assert.equal(parsed.recorded_at, "2026-12-11T22:30:49.000Z");
});
