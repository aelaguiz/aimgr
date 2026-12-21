import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseArgs } from "../../src/cli/args.js";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { OPENAI_API_PROVIDER } from "../../src/core/constants.js";
import { ensureCodexAccountMetadata } from "../../src/coordination/codex-metadata.js";
import { claimWorkLaunch, releaseUnsubmittedWorkLaunch } from "../../src/coordination/work-launch.js";
import { buildRedisKeys, createApiCredential } from "../../src/coordination/redis-store.js";
import { requireSubscriptionAllowance, runCodexWork, workSubscription, workTaskArguments } from "../../src/cli/commands/codex-work.js";
import { codexMemberDigest } from "../../src/credentials/jwt.js";
import { logoutLocalCodexCredential, maintainLocalCodexCredential, readLocalCodexCredential, saveLocalCodexLogin } from "../../src/credentials/codex-local.js";
import { codexAccountPaths } from "../../src/privacy/codex-account-state.js";
import { prepareCodexNativeInvocation } from "../../src/privacy/codex-native-invocation.js";
import { runCodexInteractive } from "../../src/targets/codex-runner.js";
import { fetchCodexUsageSnapshot } from "../../src/pool/usage.js";
import { runCli } from "../helpers/cli-runner.js";
import { localCodexFixture, readCodexTestEnvironment } from "../helpers/codex-local.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";
import { makeFakeJwt } from "../helpers/files.js";

function reservationEnv(receipt, { work, actor, label, model, effort, ...overrides }) {
  const taskFile = receipt.replace(/\.json$/, ".task.json");
  const revision = overrides.revision ?? 2;
  const task = JSON.stringify({ task: { assignment: { work, seat: actor, step: "PL-19:1:1", revision },
    request: { words: "Check the first two clips" } }, document_budget: 150_000 });
  fs.writeFileSync(taskFile, task, { mode: 0o600 });
  return {
    POD_WORK_TASK_FILE: taskFile,
    POD_WORK_OWNER_BINDING: JSON.stringify({
      schema: 1, company: "fixture", host: "local", launch_key: "work:" + path.basename(receipt),
      revision, effect: 44, snapshot_id: 16, variant: "sol", definition_revision: 4,
      model_approval: "D-1", account: label, runtime: "codex", model, effort, until_ms: Date.now() + 60_000,
      core_sha256: "f".repeat(64), task_sha256: createHash("sha256").update(task).digest("hex"),
      ...overrides,
    }),
  };
}

function claimFixture(root, nowMs) {
  writeAimgrConfig({ homeDir: root, config: { redis: { url: "redis://127.0.0.1:1" } } });
  const client = new FakeRedisClient({ nowMs });
  return { client, keys: buildRedisKeys("work-fixture:") };
}

test("a registered Work start uses its assignment without overriding native helpers", async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-helper-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, randomUUID() + ".json");
  const selected = { work: "W-19", actor: "M-9", label: "alpha", model: "gpt-6.3", effort: "high" };
  const binding = reservationEnv(file, selected);
  const provider = randomUUID();
  const grantFile = path.join(home, "grant");
  const grant = "fixture-host-grant".repeat(2);
  fs.writeFileSync(grantFile, grant, { mode: 0o600 });
  const store = claimFixture(home);
  let checks = 0;
  await runCodexWork({
    positional: ["codex", "__work-run", selected.label, file, selected.model, selected.effort],
    opts: {}, homeDir: home, setExitCode: assert.fail,
    env: { PD_FOR: selected.work, PD_OWNER_POD: "POD-7", PD_OWNER_SEAT: "lead",
      PD_OWNER_MEMBER: selected.actor, PD_LAUNCH_KIND: "pod_seat", ...binding,
      POD_WORK_HOST_START_CHECK: JSON.stringify({ origin: "https://fixture.invalid",
        grant_file: grantFile, duty: "lead" }) },
    connectRedisStoreImpl: async () => store,
    fetchWorkAuthorityImpl: async (url, request) => {
      assert.equal(request.headers.Authorization, `Bearer ${grant}`);
      const sent = JSON.parse(request.body);
      assert.equal(sent.binding.work, selected.work);
      assert.equal(sent.binding.actor, selected.actor);
      assert.equal(sent.binding.launch_key, JSON.parse(binding.POD_WORK_OWNER_BINDING).launch_key);
      checks += 1;
      assert.equal(url.pathname, "/api/pod/fleet/dispatch/jobs/start-current");
      return { ok: true, json: async () => ({ allowed: true, company: "fixture", host: "local" }) };
    },
    async runCodexInteractiveImpl({ beforeNativeSpawn, onNativeSession, cwd, args, env }) {
      assert(!args.some(arg => /^(hooks[.]|agents[.])/.test(arg)));
      assert(args.includes("plugins.i-have-adhd@i-have-adhd.enabled=false"));
      assert.equal(env.POD_WORK_HOST_START_CHECK, undefined);
      const assignment = await beforeNativeSpawn();
      assert.equal(assignment.actor, selected.actor);
      assert.equal(onNativeSession({ cwd, sessionId: provider }), true);
      return { code: 0 };
    },
  }, { prepare: async () => ({ label: selected.label, accountId: "fixture-account" }) });
  assert.equal(checks, 1);
});

test("a Work task carries the seat's own Codex options once, inside its verified contents", t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-seat-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const receipt = path.join(home, randomUUID() + ".json");
  const taskFile = receipt.replace(/\.json$/, ".task.json");
  const read = codex_options => {
    fs.rmSync(taskFile, { force: true });
    const body = JSON.stringify({ task: { assignment: { work: "W-19", seat: "M-9", step: "PL-19:1:1", revision: 2 },
      request: { words: "Check the first two clips" } }, document_budget: 150_000,
      ...(codex_options ? { codex_options } : {}) });
    fs.writeFileSync(taskFile, body, { mode: 0o600 });
    return workTaskArguments(taskFile, receipt, { work: "W-19", actor: "M-9", cwd: home, revision: 2 },
      createHash("sha256").update(body).digest("hex"));
  };
  const seat = ["-p", "yolo", "--disable", "hooks", "--add-dir", "/pod-work"];
  const args = read(seat);
  assert.deepEqual(args.slice(0, seat.length), seat);
  assert.deepEqual(args.slice(-2), ["--", "Check the first two clips"]);
  assert.equal(args.filter(arg => arg.startsWith("project_doc_max_bytes=")).length, 1);
  assert(!args.includes("-m"));
  assert.deepEqual(read(undefined).slice(0, 2), ["-c", "plugins.i-have-adhd@i-have-adhd.enabled=false"]);
  for (const bad of [["-m", "gpt-other"], ["-c", "model_provider=\"x\""], ["-p", "--", "x"], ["-p"], ["--add-dir", "-c"], "yolo"]) {
    assert.throws(() => read(bad), /Invalid Work seat options/);
  }
});

test("first maker pickup persists exact non-submission after failed account preparation", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-maker-first-pickup-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const nonce = randomUUID();
  const file = path.join(root, nonce + ".json");
  const selected = { work: "ST-19", actor: "M-9", label: "alpha", model: "gpt-6.3", effort: "high" };
  const reservation = reservationEnv(file, selected);
  await assert.rejects(runCodexWork({
    positional: ["codex", "__work-run", selected.label, file, selected.model, selected.effort],
    opts: {}, homeDir: root, setExitCode: assert.fail,
    env: { PD_FOR: selected.work, PD_OWNER_POD: "POD-7", PD_OWNER_SEAT: "maker",
      PD_OWNER_MEMBER: selected.actor, PD_LAUNCH_KIND: "pod_seat", ...reservation,
      POD_WORK_HOST_START_CHECK: JSON.stringify({ origin: "https://fixture.invalid",
        grant_file: path.join(root, "grant"), duty: "maker" }) },
    connectRedisStoreImpl: assert.fail, runCodexInteractiveImpl: assert.fail,
  }, { prepare: async () => { throw new Error("The assigned subscription has no allowance."); } }), /no allowance/);
  const failure = path.join(root, nonce + ".unsubmitted.json");
  assert.equal(fs.statSync(failure).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(failure)), {
    nonce, owner_binding: JSON.parse(reservation.POD_WORK_OWNER_BINDING),
  });
  assert.equal(fs.existsSync(file), false);
});

test("managed work uses the current project override in its own seat", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-role-override-")));
  const previous = process.cwd();
  t.after(() => {
    process.chdir(previous);
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);
  const file = path.join(root, randomUUID() + ".json");
  const selected = { work: "ST-19", actor: "M-9", label: "alpha", model: "gpt-6.2-sol", effort: "xhigh" };
  const store = claimFixture(root);
  const core = "The reviewed project instructions.\n";
  fs.writeFileSync(path.join(root, "AGENTS.md"), core);
  await runCodexWork({
    positional: ["codex", "__work-run", selected.label, file, selected.model, selected.effort],
    opts: {}, homeDir: root, setExitCode: assert.fail,
    env: { PD_FOR: selected.work, PD_OWNER_POD: "POD-7", PD_OWNER_SEAT: "reviewer",
      PD_OWNER_MEMBER: selected.actor, PD_LAUNCH_KIND: "pod_seat",
      ...reservationEnv(file, { ...selected, core_sha256: createHash("sha256").update(core).digest("hex") }) },
    connectRedisStoreImpl: async () => store,
    async runCodexInteractiveImpl({ cwd, beforeNativeSpawn, onNativeSession }) {
      assert.equal(cwd, root);
      fs.writeFileSync(path.join(root, "AGENTS.override.md"), "Local instructions.\n");
      await beforeNativeSpawn();
      assert.equal(onNativeSession({ cwd, sessionId: randomUUID() }), true);
      return { code: 0 };
    },
  }, { prepare: async (_, label) => ({ label, accountId: "opaque-account" }) });
  assert.equal(fs.readFileSync(path.join(root, "AGENTS.md"), "utf8"), core);
  assert.equal(fs.readFileSync(path.join(root, "AGENTS.override.md"), "utf8"), "Local instructions.\n");
  assert.equal(JSON.parse(fs.readFileSync(file)).actor, selected.actor);
});

test("managed work shows the seat its Pod Base skills", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-skills-")));
  const previous = process.cwd();
  t.after(() => {
    process.chdir(previous);
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);
  fs.writeFileSync(path.join(root, ".pod-skills.json"), '{"names":[]}');
  const fleet = path.join(root, ".devcluster", "pod-dashboard", "fleet");
  fs.mkdirSync(fleet, { recursive: true });
  fs.writeFileSync(path.join(fleet, "pod_codex_skills.py"),
    "def launch_args(home):\n    return ['-c', 'skills.config=[]']\n");
  const file = path.join(root, randomUUID() + ".json");
  const selected = { work: "ST-19", actor: "M-9", label: "alpha", model: "gpt-6.2-sol", effort: "xhigh" };
  let launched;
  await runCodexWork({
    positional: ["codex", "__work-run", selected.label, file, selected.model, selected.effort],
    opts: {}, homeDir: root, setExitCode: assert.fail,
    env: { PD_FOR: selected.work, PD_OWNER_POD: "POD-7", PD_OWNER_SEAT: "reviewer",
      PD_OWNER_MEMBER: selected.actor, PD_LAUNCH_KIND: "pod_seat", POD_RETIRED_SKILLS: '["old"]',
      ...reservationEnv(file, selected) },
    connectRedisStoreImpl: async () => claimFixture(root),
    async runCodexInteractiveImpl({ args, env }) { launched = { args, env }; return { code: 0 }; },
  }, { prepare: async (_, label) => ({ label, accountId: "opaque-account" }) });
  assert.deepEqual(launched.args.slice(0, 4), ["-c", "skills.config=[]", "-m", selected.model]);
  assert.equal("POD_RETIRED_SKILLS" in launched.env, false);
});

test("managed launch rejects a missing allowance or unverified credits", () => {
  const ready = { ok: true, plan: "promax", allowed: true, creditsExplicitlyOff: true,
    managedWindowUsage: { short: 97, week: 39 } };
  requireSubscriptionAllowance(ready);
  for (const invalid of [{ creditsExplicitlyOff: undefined }, { creditsExplicitlyOff: false },
    { plan: "free" }, { allowed: false }, { limitReached: true },
    { managedWindowUsage: { short: 2 } }, { managedWindowUsage: { short: 100, week: 2 } }]) {
    assert.throws(() => requireSubscriptionAllowance({ ...ready, ...invalid }), /subscription allowance/);
  }
});

test("provider readback requires explicit credit flags from the exact account", async () => {
  const reply = {
    plan_type: "pro",
    rate_limit: {
      allowed: true, limit_reached: false,
      primary_window: { limit_window_seconds: 18_000, used_percent: 5 },
      secondary_window: { limit_window_seconds: 604_800, used_percent: 11 },
    },
  };
  const probe = credits => fetchCodexUsageSnapshot({ accessToken: "synthetic", accountId: "fake-account", managedSubscription: true,
    fetchJsonWithTimeoutImpl: async (url, options) => {
      assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
      assert.equal(options.headers["ChatGPT-Account-Id"], "fake-account");
      return { ok: true, json: async () => ({ ...reply, credits }) };
    } });
  requireSubscriptionAllowance(await probe({ has_credits: false, unlimited: false }));
  for (const credits of [null, {}, { has_credits: false }, { has_credits: false, unlimited: true },
    { has_credits: true, unlimited: false }]) {
    const result = await probe(credits);
    assert.throws(() => requireSubscriptionAllowance(result), /subscription allowance/);
  }
  const result = await fetchCodexUsageSnapshot({ accessToken: "synthetic", accountId: "fake-account", managedSubscription: true,
    fetchJsonWithTimeoutImpl: async () => ({ ok: true, json: async () => ({
      ...reply, credits: { has_credits: false, unlimited: false },
      rate_limit: { ...reply.rate_limit, primary_window: { limit_window_seconds: 18_000 } },
    }) }) });
  assert.throws(() => requireSubscriptionAllowance(result), /subscription allowance/);
});

test("managed launch pins OAuth, Work and exact fresh PID-bound native session", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-fake-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const nonce = "1cc7c73f-a89d-4ca3-9065-cbf26c21c335";
  const file = path.join(root, nonce + ".json");
  const nativeId = "568b5100-2252-4d5f-b7c7-fc676dfd03a7";
  let createdAtMs;
  const nativeRollout = path.join(root, "fake-native-rollout.jsonl");
  fs.writeFileSync(nativeRollout, "header\n");
  const model = "gpt-6.2-sol";
  const { positional, opts } = parseArgs(["codex", "__work-run", "alpha", file, model, "xhigh", "--home", root]);
  assert.equal(opts.home, root);
  const env = { PD_FOR: "ST-19", PD_OWNER_POD: "system", PD_OWNER_SEAT: "engineer",
    PD_OWNER_MEMBER: "M-9", PD_LAUNCH_KIND: "pod_seat", OPENAI_API_KEY: "dummy", CODEX_HOME: "/wrong",
    CODEX_API_KEY: "dummy", CODEX_THREAD_ID: nativeId, PD_PARENT_SESSION_ID: nativeId,
    ...reservationEnv(file, { work: "ST-19", actor: "M-9", label: "alpha", model, effort: "xhigh" }) };
  const connectRedisStoreImpl = async () => store;
  const store = claimFixture(root);
  let nativeCalls = 0;
  let appended = false;
  let closeAfterGrowth;
  let closeFallback;
  const initialRolloutSize = fs.statSync(nativeRollout).size;
  try {
    await runCodexWork({ positional, opts, env, homeDir: root, setExitCode: assert.fail, connectRedisStoreImpl,
      runCodexInteractiveImpl: async options => {
        assert.equal(options.env.PD_FOR, "ST-19");
        for (const key of ["CODEX_THREAD_ID", "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME", "PD_PARENT_SESSION_ID"]) {
          assert.equal(options.env[key], undefined);
        }
        assert.ok(options.args.includes('forced_login_method="chatgpt"'));
        assert.ok(options.args.includes('service_tier="default"'));
        assert.ok(options.args.includes(model));
        return runCodexInteractive({ ...options, ownerFlushIntervalMs: 1,
          prepareInvocation: async () => ({ command: "never-executed", args: [], entries: [],
            cwd: options.cwd, closeEnvironment() {}, close() {} }),
          spawnImpl() {
            nativeCalls++;
            const child = new EventEmitter();
            child.pid = 728;
            closeFallback = setTimeout(() => child.emit("error", new Error("Timed out waiting for rollout growth")), 2_000);
            closeAfterGrowth = () => {
              closeAfterGrowth = null;
              queueMicrotask(() => child.emit("close", 0));
            };
            return child;
          },
          discoverProcessSessions(pid) {
            assert.equal(pid, 728);
            createdAtMs ??= Date.now();
            const stat = fs.statSync(nativeRollout);
            if (!appended) {
              appended = true;
              queueMicrotask(() => fs.appendFileSync(nativeRollout, "usage\n"));
            } else if (stat.size > initialRolloutSize) {
              closeAfterGrowth?.();
            }
            return { sessions: [{ sessionId: nativeId, parentThreadId: null, createdAtMs,
              rolloutStem: "rollout-2026-12-13T00-00-00-" + nativeId, cwd: options.cwd,
              nativeFile: { path: nativeRollout, fileId: `${stat.dev}:${stat.ino}`, bytes: stat.size } }] };
          },
        });
      },
    }, { prepare: async (context, label) => ({ label, accountId: "opaque-account" }) });
  } finally { clearTimeout(closeFallback); }
  assert.equal(nativeCalls, 1);
  const scope = path.join(root, ".aimgr", "session-scopes", "codex", nativeId + ".jsonl");
  assert.equal(fs.statSync(scope).mode & 0o077, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(scope)), {
    at: new Date(createdAtMs).toISOString(), work_thing: "ST-19", process_or_timer: null,
    source: "pod_launch", kind: "launch_receipt",
  });
  const owner = JSON.parse(fs.readFileSync(path.join(root, ".aimgr", "session-owners", "codex", "verified", nativeId + ".json")));
  assert.equal(owner.work_account.label, "alpha");
  assert.equal(owner.work_account.native_created_at, new Date(createdAtMs).toISOString());
  assert.equal(owner.work_account.observed_bytes, fs.statSync(nativeRollout).size);
  assert.equal(owner.accountId, undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
    nonce, session_id: nativeId, evidence: "codex_rollout_fd", model, account: "alpha", effort: "xhigh",
    cwd: fs.realpathSync(process.cwd()), work: "ST-19", actor: "M-9", pod: "system", seat: "engineer",
    owner_binding: JSON.parse(env.POD_WORK_OWNER_BINDING),
  });
  await assert.rejects(() => runCodexWork({ positional, opts, env }, { prepare: assert.fail }), /unused/);
});

test("Work accounting preserves later transitions and cannot interrupt a confirmed launch", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-accounting-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, ".aimgr", "session-scopes", "codex");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const createdAtMs = Date.parse("2026-12-13T05:31:00.000Z");
  const transition = '{"at":"2026-12-13T05:32:00.000Z","work_thing":"W-100","source":"pd_take","kind":"take"}\n';
  for (const [index, mode] of ["existing", "symlink", "missing-time"].entries()) {
    const sessionId = "568b5100-2252-4d5f-b7c7-fc676dfd03a" + index;
    const receipt = path.join(root, sessionId + ".json");
    const scope = path.join(dir, sessionId + ".jsonl");
    const untouched = path.join(root, "sentinel");
    if (mode === "existing") fs.writeFileSync(scope, transition);
    if (mode === "symlink") {
      fs.writeFileSync(untouched, "unchanged");
      fs.symlinkSync(untouched, scope);
    }
    await runCodexWork({
      positional: ["codex", "__work-run", "alpha", receipt, "model", "high"],
      opts: {}, homeDir: root, setExitCode: assert.fail,
      env: { PD_FOR: "W-9", PD_OWNER_POD: "POD-7", PD_OWNER_SEAT: "job-lead",
        PD_OWNER_MEMBER: "M-9", PD_LAUNCH_KIND: "pod_seat", PD_PROCESS: "PV-99",
        ...reservationEnv(receipt, { work: "W-9", actor: "M-9", label: "alpha", model: "model", effort: "high" }) },
      runCodexInteractiveImpl: async ({ cwd, onNativeSession }) => {
        assert.equal(onNativeSession({ sessionId, cwd: "/another", createdAtMs }), false);
        assert.equal(onNativeSession({ sessionId, cwd, createdAtMs: mode === "missing-time" ? undefined : createdAtMs }), true);
        return { code: 0 };
      },
    }, { prepare: async (_, label) => ({ label, accountId: "opaque-account" }) });
    assert.equal(JSON.parse(fs.readFileSync(receipt)).session_id, sessionId);
    if (mode === "existing") {
      const lines = fs.readFileSync(scope, "utf8");
      assert.ok(lines.startsWith(transition));
      assert.deepEqual(JSON.parse(lines.slice(transition.length)), { at: new Date(createdAtMs).toISOString(),
        work_thing: "W-9", process_or_timer: null, source: "pod_launch", kind: "launch_receipt" });
    }
    if (mode === "symlink") assert.equal(fs.readFileSync(untouched, "utf8"), "unchanged");
    if (mode === "missing-time") assert.equal(fs.existsSync(scope), false);
  }
});

test("the managed CLI never falls back to a usable paid label or another healthy subscription", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-pool-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeAimgrConfig({ homeDir: root, config: { redis: { url: "redis://127.0.0.1:1" } } });
  const store = { client: new FakeRedisClient(), keys: buildRedisKeys("work-fixture:"), keyPrefix: "work-fixture:" };
  const account = "reserved";
  const accountId = "synthetic_reserved";
  const otherAccountId = "synthetic_alternate";
  const file = path.join(root, "1cc7c73f-a89d-4ca3-9065-cbf26c21c335.json");
  const argv = ["codex", "__work-run", account, file, "gpt-6.3", "low", "--home", root];
  const read = [];
  let launchCount = 0;
  let shortUsage = 4;
  const deps = {
    connectRedisStoreImpl: async () => store,
    readCodexEnvironmentImpl: readCodexTestEnvironment,
    env: { HOME: root, PD_FOR: "ST-10", PD_OWNER_MEMBER: "M-3", PD_OWNER_POD: "POD-3",
      PD_OWNER_SEAT: "fixture", PD_LAUNCH_KIND: "pod_seat", OPENAI_API_KEY: "sdk-fixture",
      ...reservationEnv(file, { work: "ST-10", actor: "M-3", label: account, model: "gpt-6.3", effort: "low" }) },
    fetchJsonWithTimeoutImpl: async (_, { headers }) => {
      read.push(headers["ChatGPT-Account-Id"]);
      return { ok: true, json: async () => ({
        plan_type: "pro", credits: { has_credits: false, unlimited: false },
        rate_limit: { allowed: true, limit_reached: false,
          primary_window: { limit_window_seconds: 18_000, used_percent: shortUsage },
          secondary_window: { limit_window_seconds: 604_800, used_percent: 3 } },
      }) };
    },
    runCodexInteractiveImpl: async ({ args, env, prepared }) => {
      launchCount++;
      assert.equal(prepared.accountId, accountId);
      assert.equal(env.OPENAI_API_KEY, undefined);
      assert.ok(args.includes('model_reasoning_effort="low"'));
      return { code: 0 };
    },
  };
  function installGrant(id) {
    const expiresAtMs = Date.now() + 60_000;
    const token = makeFakeJwt({ exp: Math.floor(expiresAtMs / 1000),
      "https://api.openai.com/auth": { chatgpt_account_id: id, chatgpt_plan_type: "pro" } });
    localCodexFixture(root, id, { accountId: id, access: token, idToken: token, refresh: "fixture",
      expiresAt: new Date(expiresAtMs).toISOString() });
  }
  await createApiCredential(store, { provider: OPENAI_API_PROVIDER, label: account,
    apiKey: "sk-proj-paid-only-fixture", budget: { dollars: 10, scopeType: "project",
      scopeId: "proj_fixture", startDate: new Date().toISOString().slice(0, 10) } });
  await ensureCodexAccountMetadata(store, { label: "alternate", accountId: otherAccountId });
  installGrant(otherAccountId);
  await assert.rejects(() => runCli(argv, deps), /No explicit subscription account/);
  await ensureCodexAccountMetadata(store, { label: account, accountId });
  await assert.rejects(() => runCli(argv, deps), /no healthy local OAuth grant/);
  assert.deepEqual(read, []);
  installGrant(accountId);
  shortUsage = 100;
  await assert.rejects(() => runCli(argv, deps), /subscription allowance/);
  assert.equal(launchCount, 0);
  shortUsage = 4;
  await runCli(argv, deps);
  assert.equal(launchCount, 1);
  assert.deepEqual(read, [accountId, accountId]);
});

test("assigned Work keeps the verified workspace home through native login preflight and respects logout", async t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-member-")));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const environment = readCodexTestEnvironment();
  const accountId = "workspace", memberBinding = codexMemberDigest(accountId, "reserved");
  const member = { homeDir, environment, accountId, memberBinding };
  const token = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_user_id: "reserved" } });
  const grant = { accountId, access: token, idToken: token, refresh: "fixture" };
  const original = localCodexFixture(homeDir, accountId, grant);
  const selected = { work: "ST-19", actor: "M-9", label: "reserved", model: "gpt-6.3", effort: "high" };
  const store = claimFixture(homeDir);
  let identity = codexMemberDigest(accountId, "other");
  store.client.eval = async script => {
    assert.match(script, /AIMGR_CODEX_METADATA_READ_V1/);
    return JSON.stringify([{ label: selected.label, accountId, memberBinding: identity }]);
  };
  let starts = 0;
  const launch = () => {
    const file = path.join(homeDir, randomUUID() + ".json");
    return runCodexWork({
      positional: ["codex", "__work-run", selected.label, file, selected.model, selected.effort],
      opts: {}, homeDir, setExitCode: assert.fail,
      env: { HOME: homeDir, PD_FOR: selected.work, PD_OWNER_MEMBER: selected.actor, PD_OWNER_POD: "POD-7",
        PD_OWNER_SEAT: "maker", PD_LAUNCH_KIND: "pod_seat", ...reservationEnv(file, selected) },
      connectRedisStoreImpl: async () => store, readCodexEnvironmentImpl: readCodexTestEnvironment,
      fetchJsonWithTimeoutImpl: async () => ({ ok: true, json: async () => ({
        plan_type: "team", credits: { has_credits: false, unlimited: false },
        rate_limit: { allowed: true, limit_reached: false,
          primary_window: { limit_window_seconds: 18_000, used_percent: 2 },
          secondary_window: { limit_window_seconds: 604_800, used_percent: 3 } },
      }) }),
      async runCodexInteractiveImpl(invocation) {
        const reachedArtifact = new Error("native login checked");
        await assert.rejects(prepareCodexNativeInvocation({ ...invocation, environment,
          admitArtifact: () => { throw reachedArtifact; } }), error => error === reachedArtifact);
        assert.equal(invocation.prepared.accountRoot, original.paths.accountRoot);
        assert.equal(invocation.prepared.memberBinding, memberBinding);
        starts++;
        return { code: 0 };
      },
    });
  };
  await assert.rejects(launch, /no healthy local OAuth grant/);
  identity = memberBinding;
  await launch();
  assert.equal(fs.existsSync(codexAccountPaths(member).accountRoot), false);
  // A member-specific logout takes precedence even when a matching older grant also exists.
  assert.equal(logoutLocalCodexCredential(member).committed, true);
  await assert.rejects(launch, /no healthy local OAuth grant/);
  assert.equal(saveLocalCodexLogin(member, grant).paths.accountRoot, codexAccountPaths(member).accountRoot);
  assert.equal(logoutLocalCodexCredential(member).committed, true);
  localCodexFixture(homeDir, accountId, grant);
  await assert.rejects(launch, /no healthy local OAuth grant/);
  assert.equal(starts, 1);
});

test("Work respects the member identity and availability in the same AIM pool snapshot", () => {
  const member = { label: "member", accountId: "workspace", memberBinding: "f".repeat(64) };
  const other = { ...member, label: "someone-else", memberBinding: "e".repeat(64) };
  assert.deepEqual(workSubscription([other, member], member.label),
    { accountId: "workspace", memberBinding: member.memberBinding });
  const personal = { label: "personal", accountId: "single" };
  assert.deepEqual(workSubscription([personal], "personal"), { accountId: "single", memberBinding: undefined });
  for (const rows of [[], [other], [member, member], [{ ...member, unbound: true }],
    [{ ...member, policy: { pool: { enabled: false } } }]]) {
    assert.throws(() => workSubscription(rows, "member"), /explicit subscription/);
  }
});

test("two host preparations for one Work launch reach one native spawn", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-claim-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeAimgrConfig({ homeDir: root, config: { redis: { url: "redis://127.0.0.1:1" } } });
  const now = Date.now();
  const expiry = now + 60_000;
  const server = new FakeRedisClient({ nowMs: now });
  const keys = buildRedisKeys("work-fixture:");
  const launch = "job:fixture:32:PL-19:1:1:1";
  const children = [];
  const exits = [];

  async function start(host, { launchKey = launch, preparationFailure, redisFailure } = {}) {
    const home = fs.mkdtempSync(path.join(root, host + "-"));
    const receipt = path.join(home, randomUUID() + ".json");
    const env = { PD_FOR: "W-19", PD_OWNER_POD: "POD-7", PD_OWNER_SEAT: "engineer",
      PD_OWNER_MEMBER: "M-9", PD_LAUNCH_KIND: "pod_seat",
      ...reservationEnv(receipt, { work: "W-19", actor: "M-9", label: "alpha", model: "gpt-6.3", effort: "high",
        host, launch_key: launchKey, until_ms: expiry }) };
    return runCodexWork({
      positional: ["codex", "__work-run", "alpha", receipt, "gpt-6.3", "high"],
      opts: {}, env, homeDir: root, setExitCode: code => exits.push(code),
      connectRedisStoreImpl: async () => {
        if (redisFailure) throw new Error("Redis unavailable");
        // Each host connects separately to the same fixture Redis server.
        return { client: { eval: (...args) => server.eval(...args) }, keys };
      },
      runCodexInteractiveImpl: options => runCodexInteractive({
        ...options, ownerFlushIntervalMs: 0,
        prepareInvocation: async () => {
          if (preparationFailure) throw new Error("Local workspace is unavailable");
          return { command: "never-executed", args: [], entries: [],
            cwd: options.cwd, closeEnvironment() {}, close() {} };
        },
        spawnImpl() {
          children.push(host);
          const process = new EventEmitter();
          queueMicrotask(() => process.emit("close", 1));
          return process;
        },
      }),
    }, { prepare: async (_, label) => ({ label, accountId: "opaque-account" }) });
  }

  await assert.rejects(start("a", { preparationFailure: true }), /Local workspace/);
  await assert.rejects(start("b", { redisFailure: true }), /Redis unavailable/);
  assert.deepEqual(children, []);
  assert.equal(server.values.size, 0);

  const results = await Promise.allSettled([start("a"), start("b")]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.match(results.find(result => result.status === "rejected").reason.message, /already has an AI Manager claim/);
  assert.equal(children.length, 1);
  assert.deepEqual(exits, [1]);

  // The only process returned without a confirmed session. Its same launch
  // remains consumed, while a new assignment revision has its own claim.
  await assert.rejects(start("b"), /already has an AI Manager claim/);
  await start("b", { launchKey: "job:fixture:32:PL-19:1:1:3" });
  assert.equal(children.length, 2);
  server.advanceTime(expiry - now);
  await assert.rejects(start("a"), /reservation expired/);
  assert.equal(children.length, 2);
});

test("the managed Work entry requires a current owner reservation and task revision", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-revision-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const receipt = path.join(root, randomUUID() + ".json");
  const seat = { PD_FOR: "W-19", PD_OWNER_POD: "POD-7", PD_OWNER_SEAT: "engineer",
    PD_OWNER_MEMBER: "M-9", PD_LAUNCH_KIND: "pod_seat" };
  const context = { positional: ["codex", "__work-run", "alpha", receipt, "gpt-6.3", "high"],
    opts: {}, homeDir: root, env: seat, runCodexInteractiveImpl: assert.fail };
  const options = { prepare: assert.fail };
  await assert.rejects(runCodexWork(context, options), /active model approval and Work reservation/);
  const reserved = reservationEnv(receipt, { work: "W-19", actor: "M-9", label: "alpha", model: "gpt-6.3", effort: "high" });
  const binding = JSON.parse(reserved.POD_WORK_OWNER_BINDING);
  await assert.rejects(runCodexWork({ ...context, env: { ...seat, ...reserved,
    POD_WORK_OWNER_BINDING: JSON.stringify({ ...binding, revision: binding.revision + 1 }) } }, options), /task revision/);
});

test("only a proved unsubmitted native start releases its owned Work claim", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-release-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = claimFixture(root);
  const until = Date.now() + 60_000;
  const contextFor = (launchKey, disposition) => {
    const receipt = path.join(root, randomUUID() + ".json");
    return {
      positional: ["codex", "__work-run", "alpha", receipt, "gpt-6.3", "high"], opts: {}, homeDir: root,
      env: { PD_FOR: "W-19", PD_OWNER_POD: "POD-7", PD_OWNER_SEAT: "engineer",
        PD_OWNER_MEMBER: "M-9", PD_LAUNCH_KIND: "pod_seat",
        ...reservationEnv(receipt, { work: "W-19", actor: "M-9", label: "alpha", model: "gpt-6.3", effort: "high",
          launch_key: launchKey, until_ms: until }) },
      connectRedisStoreImpl: async () => store,
      setExitCode: assert.fail,
      runCodexInteractiveImpl: options => runCodexInteractive({
        ...options, ownerFlushIntervalMs: 0,
        prepareInvocation: async () => ({ command: "never-executed", args: [], entries: [],
          cwd: options.cwd, closeEnvironment() {}, close() {} }),
        spawnImpl() {
          if (disposition === "unknown") throw new Error("Native submission status is unknown");
          const child = new EventEmitter();
          if (disposition !== "unsubmitted") child.pid = 299;
          queueMicrotask(() => {
            if (disposition === "submitted") child.emit("spawn");
            child.emit("error", new Error(disposition));
            child.emit("close", 1);
          });
          return child;
        },
      }),
    };
  };
  const options = { prepare: async (_, label) => ({ label, accountId: "opaque-account" }) };
  await assert.rejects(runCodexWork(contextFor("first", "unsubmitted"), options), /unsubmitted/);
  assert.equal(store.client.values.size, 0);
  await assert.rejects(runCodexWork(contextFor("first", "submitted"), options), /submitted/);
  await assert.rejects(runCodexWork(contextFor("first", "unsubmitted"), options), /already has an AI Manager claim/);
  await assert.rejects(runCodexWork(contextFor("second", "unknown"), options), /submission status is unknown/);
  await assert.rejects(runCodexWork(contextFor("second", "unsubmitted"), options), /already has an AI Manager claim/);

  const binding = { company: "fixture", launch_key: "replacement", until_ms: until };
  const old = await claimWorkLaunch(store, binding);
  store.client.advanceTime(until - store.client.nowMs);
  const current = await claimWorkLaunch(store, { ...binding, until_ms: until + 60_000 });
  assert.equal(await releaseUnsubmittedWorkLaunch(store, old), false);
  assert.equal(await releaseUnsubmittedWorkLaunch(store, current), true);
});

test("Work expiry after Redis admission stops native spawn and releases the unused claim", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-expiry-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const store = claimFixture(root, now);
  const until = now + 60_000;
  const receipt = path.join(root, randomUUID() + ".json");
  await assert.rejects(runCodexWork({
    positional: ["codex", "__work-run", "alpha", receipt, "gpt-6.3", "high"], opts: {}, homeDir: root,
    env: { PD_FOR: "W-19", PD_OWNER_POD: "POD-7", PD_OWNER_SEAT: "engineer",
      PD_OWNER_MEMBER: "M-9", PD_LAUNCH_KIND: "pod_seat",
      ...reservationEnv(receipt, { work: "W-19", actor: "M-9", label: "alpha", model: "gpt-6.3", effort: "high",
        until_ms: until }) },
    connectRedisStoreImpl: async () => store,
    setExitCode: assert.fail,
    runCodexInteractiveImpl: options => runCodexInteractive({
      ...options,
      async beforeNativeSpawn() {
        await options.beforeNativeSpawn();
        assert.equal(store.client.values.size, 1);
        now = until;
      },
      prepareInvocation: async () => ({ command: "never-executed", args: [], entries: [],
        cwd: options.cwd, closeEnvironment() {}, close() {} }),
      spawnImpl: assert.fail,
    }),
  }, { prepare: async (_, label) => ({ label, accountId: "opaque-account" }) }), /expired before native launch/);
  assert.equal(store.client.values.size, 0);
});

test("host rechecks the owner after account preparation and stops a revoked Work start", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-owner-recheck-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = claimFixture(root);
  const grant = "fixture-host-grant-0".repeat(2);
  const grantFile = path.join(root, "host-grant");
  fs.writeFileSync(grantFile, grant, { mode: 0o600 });
  const receipt = path.join(root, randomUUID() + ".json");
  const env = {
    PD_FOR: "W-19", PD_OWNER_POD: "POD-7", PD_OWNER_SEAT: "engineer",
    PD_OWNER_MEMBER: "M-9", PD_LAUNCH_KIND: "pod_seat",
    ...reservationEnv(receipt, { work: "W-19", actor: "M-9", label: "alpha", model: "gpt-6.3", effort: "high" }),
    POD_WORK_HOST_START_CHECK: JSON.stringify({ origin: "https://fixture.invalid", grant_file: grantFile, duty: "maker" }),
  };
  let prepared = false, calls = 0;
  await assert.rejects(runCodexWork({
    positional: ["codex", "__work-run", "alpha", receipt, "gpt-6.3", "high"], opts: {}, homeDir: root, env,
    connectRedisStoreImpl: async () => store,
    setExitCode: assert.fail,
    fetchWorkAuthorityImpl: async (url, request) => {
      calls++;
      assert.equal(prepared, true);
      assert.equal(store.client.values.size, 1);
      assert.equal(url.href, "https://fixture.invalid/api/pod/fleet/dispatch/jobs/start-current");
      assert.equal(request.headers.Authorization, "Bearer " + grant);
      const binding = JSON.parse(env.POD_WORK_OWNER_BINDING);
      assert.deepEqual(JSON.parse(request.body), { company: "fixture", binding: { launch_key: binding.launch_key,
        account: "alpha", revision: binding.revision, effect: binding.effect, snapshot_id: binding.snapshot_id,
        until_ms: binding.until_ms, actor: "M-9", work: "W-19", duty: "maker" } });
      return { ok: true, json: async () => ({ allowed: false, company: "fixture", host: "local" }) };
    },
    runCodexInteractiveImpl: options => runCodexInteractive({
      ...options,
      prepareInvocation: async ({ env, cwd }) => {
        assert.equal(env.POD_WORK_HOST_START_CHECK, undefined);
        return { command: "never-executed", args: [], entries: [], cwd, closeEnvironment() {}, close() {} };
      },
      spawnImpl: assert.fail,
    }),
  }, { prepare: async (_, label) => {
    prepared = true;
    return { label, accountId: "opaque-account" };
  } }), /did not confirm this reservation is current/);
  assert.equal(calls, 1);
  assert.equal(store.client.values.size, 0);
});

test("native helpers retain their Work assignment and account only on the held Codex process", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-helpers-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const registered of [true, false]) {
    const home = path.join(root, registered ? "registered" : "ordinary");
    fs.mkdirSync(home, { mode: 0o700 });
    const store = claimFixture(home);
    const receipt = path.join(home, randomUUID() + ".json");
    const env = { PD_FOR: "W-19", PD_OWNER_POD: "POD-7", PD_OWNER_SEAT: "engineer",
      PD_OWNER_MEMBER: "M-9", PD_LAUNCH_KIND: "pod_seat", PD_PARENT_SESSION_ID: randomUUID(),
      ...reservationEnv(receipt, { work: "W-19", actor: "M-9", label: "alpha", model: "gpt-6.3", effort: "high" }) };
    const grant = "fixture-host-grant".repeat(2);
    if (registered) {
      const grantFile = path.join(home, "host-grant");
      fs.writeFileSync(grantFile, grant, { mode: 0o600 });
      env.POD_WORK_HOST_START_CHECK = JSON.stringify({ origin: "https://fixture.invalid", grant_file: grantFile, duty: "maker" });
    }
    const binding = JSON.parse(env.POD_WORK_OWNER_BINDING);
    const nativeIds = Array.from({ length: 7 }, () => randomUUID());
    const [rootId, helperId, nestedId, otherId, staleId, reusedId, unknownParent] = nativeIds;
    const nativeRollout = path.join(home, "root.jsonl");
    const helperRollout = path.join(home, "helper.jsonl");
    fs.writeFileSync(nativeRollout, "header\n");
    fs.writeFileSync(helperRollout, "header\n");
    const readOwner = id => {
      const file = path.join(home, ".aimgr", "session-owners", "codex", "verified", id + ".json");
      if (!fs.existsSync(file)) return null;
      assert.equal(fs.statSync(file).mode & 0o077, 0);
      return JSON.parse(fs.readFileSync(file));
    };
    let born, child, scans = 0, authorizations = 0, timeout;
    try {
      await runCodexWork({
        positional: ["codex", "__work-run", "alpha", receipt, "gpt-6.3", "high"],
        opts: {}, homeDir: home, env, setExitCode: assert.fail, connectRedisStoreImpl: async () => store,
        fetchWorkAuthorityImpl: async (url, request) => {
          authorizations++;
          assert.equal(url.origin, "https://fixture.invalid");
          assert.equal(request.headers.Authorization, `Bearer ${grant}`);
          assert.equal(JSON.parse(request.body).binding.launch_key, binding.launch_key);
          return { ok: true, json: async () => ({ allowed: true, company: binding.company, host: binding.host }) };
        },
        runCodexInteractiveImpl: options => runCodexInteractive({
          ...options, ownerFlushIntervalMs: 5,
          prepareInvocation: async ({ cwd, env: nativeEnv }) => {
            assert.equal(nativeEnv.PD_PARENT_SESSION_ID, undefined);
            assert.equal(nativeEnv.POD_WORK_HOST_START_CHECK, undefined);
            return { command: "never-executed", args: [], entries: [], cwd, closeEnvironment() {}, close() {} };
          },
          spawnImpl() {
            child = new EventEmitter();
            child.pid = 728;
            timeout = setTimeout(() => child.emit("error", new Error("Timed out waiting for descriptor scans")), 1_000);
            return child;
          },
          discoverProcessSessions(pid) {
            assert.equal(pid, child.pid);
            born ??= Date.now();
            const thread = (sessionId, parentThreadId, fileId, createdAtMs = born) => ({
              sessionId, parentThreadId, createdAtMs, cwd: options.cwd,
              nativeFile: { path: sessionId === helperId ? helperRollout : nativeRollout, fileId,
                bytes: sessionId === helperId ? fs.statSync(helperRollout).size : 7 },
              rolloutStem: "rollout-2026-12-13T00-00-00-" + sessionId,
            });
            if (++scans === 1) {
              queueMicrotask(() => fs.appendFileSync(helperRollout, "usage\n"));
              return { pending: !registered, sessions: [
                thread(nestedId, helperId, "8:82"), thread(helperId, rootId, "8:81"),
                thread(otherId, unknownParent, "8:83"), thread(staleId, rootId, "8:84", born - 60_000),
                thread(rootId, null, "8:80"),
              ] };
            }
            if (scans === 2) return { pending: true, sessions: [
              thread(rootId, null, "8:80"), thread(helperId, rootId, "8:81"),
            ] };
            queueMicrotask(() => child.emit("close", 0));
            return { pending: false, sessions: [
              thread(rootId, null, "8:90"), thread(reusedId, rootId, "8:91"), thread(helperId, rootId, "8:92"),
            ] };
          },
        }),
      }, { prepare: async (_, label) => ({ label, accountId: "opaque-account" }) });
    } finally { clearTimeout(timeout); }
    assert.equal(authorizations, registered ? 1 : 0);
    assert.equal(scans, 3);
    const owner = readOwner(rootId);
    const assignment = { company: binding.company, host: binding.host, work: "W-19", actor: "M-9", duty: "maker",
      launch_key: binding.launch_key, revision: binding.revision, effect: binding.effect, snapshot_id: binding.snapshot_id,
      root_session_id: rootId, process_launch_id: owner.work_account.launch_id, root_file_id: "8:80" };
    for (const [id, parent, fileId] of [[helperId, rootId, "8:81"], [nestedId, helperId, "8:82"]]) {
      const helper = readOwner(id);
      assert.equal(helper.parent_session_id, parent);
      assert.equal(helper.launch_kind, "subagent");
      assert.equal(helper.work_thing, registered ? "W-19" : undefined);
      assert.deepEqual(helper.work_assignment, registered ? { ...assignment, file_id: fileId } : undefined);
      assert.deepEqual(helper.work_account, registered ? {
        label: "alpha", native_created_at: owner.work_account.native_created_at,
        file_id: fileId, launch_id: owner.work_account.launch_id, observed_bytes: id === helperId ? 13 : 7,
      } : undefined);
      assert.equal(JSON.stringify(helper).includes(grant), false);
    }
    if (registered) {
      assert.equal(readOwner(otherId), null);
      assert.equal(readOwner(reusedId), null);
    }
    assert.equal(readOwner(staleId), null);
  }
});

// A start that stops before Codex runs leaves <nonce>.start-stage.json naming
// its stage and a fixed reason, with no account, task, host or credential.
async function stagedStart(t, { duty = "maker", prepare, setupAccount, fetchUsage, fetchWork, spawn, before, claimed, until } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-stage-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = claimFixture(root);
  await setupAccount?.(root, store);
  const grantFile = path.join(root, "host-grant");
  fs.writeFileSync(grantFile, "fixture-host-grant-0".repeat(2), { mode: 0o600 });
  const nonce = randomUUID();
  const receipt = path.join(root, nonce + ".json");
  const reservation = reservationEnv(receipt, { work: "W-19", actor: "M-9", label: "alpha", model: "gpt-6.3",
    effort: "high", ...(until ? { until_ms: until } : {}) });
  const binding = JSON.parse(reservation.POD_WORK_OWNER_BINDING);
  if (claimed) await claimWorkLaunch(store, binding);
  let error = null;
  try {
    await runCodexWork({
      positional: ["codex", "__work-run", "alpha", receipt, "gpt-6.3", "high"], opts: {}, homeDir: root,
      env: { PD_FOR: "W-19", PD_OWNER_POD: "POD-7", PD_OWNER_SEAT: "engineer", PD_OWNER_MEMBER: "M-9",
        PD_LAUNCH_KIND: "pod_seat", ...reservation,
        POD_WORK_HOST_START_CHECK: JSON.stringify({ origin: "https://fixture.invalid", grant_file: grantFile, duty }) },
      connectRedisStoreImpl: async () => store,
      readCodexEnvironmentImpl: readCodexTestEnvironment,
      fetchJsonWithTimeoutImpl: fetchUsage,
      setExitCode: assert.fail,
      fetchWorkAuthorityImpl: fetchWork ?? (async () => ({ ok: true, status: 200,
        json: async () => ({ allowed: true, company: "fixture", host: "local" }) })),
      runCodexInteractiveImpl: options => runCodexInteractive({
        ...options, ownerFlushIntervalMs: 0,
        async beforeNativeSpawn() {
          const assignment = await options.beforeNativeSpawn();
          before?.();
          return assignment;
        },
        prepareInvocation: async () => ({ command: "never-executed", args: [], entries: [],
          cwd: options.cwd, closeEnvironment() {}, close() {} }),
        spawnImpl: spawn ?? (() => {
          const child = new EventEmitter();
          child.pid = 301;
          queueMicrotask(() => {
            child.emit("spawn");
            assert.equal(options.onNativeSession({ cwd: options.cwd, sessionId: randomUUID(), createdAtMs: Date.now() }), true);
            child.emit("close", 0);
          });
          return child;
        }),
      }),
    }, { prepare: prepare ?? (setupAccount ? undefined : async (_, label) => ({ label, accountId: "opaque-account" })) });
  } catch (caught) { error = caught; }
  const stageFile = path.join(root, nonce + ".start-stage.json");
  const text = fs.readFileSync(stageFile, "utf8");
  assert.equal(fs.statSync(stageFile).mode & 0o777, 0o600);
  for (const secret of ["alpha", "W-19", "M-9", "fixture", "opaque-account", "grant", "Check the first", "gpt-6.3", "PRIVATE_REFRESH_RESPONSE"]) {
    assert(!text.includes(secret), `stage record leaked ${secret}`);
  }
  const record = JSON.parse(text);
  assert.equal(record.nonce, nonce);
  assert(!Number.isNaN(Date.parse(record.at)));
  const unsubmittedFile = path.join(root, nonce + ".unsubmitted.json");
  const unsubmitted = fs.existsSync(unsubmittedFile) ? JSON.parse(fs.readFileSync(unsubmittedFile)) : null;
  if (unsubmitted) {
    assert.equal(fs.statSync(unsubmittedFile).mode & 0o777, 0o600);
    assert.deepEqual(unsubmitted, { nonce, owner_binding: binding });
  }
  const { nonce: _, at: __, ...stage } = record;
  return { error, stage, unsubmitted, store };
}

test("a start stopped while preparing its account records the account stage and reason", async t => {
  const noAllowance = await stagedStart(t, { prepare: async () => requireSubscriptionAllowance({ ok: true, plan: "pro",
    allowed: false, managedWindowUsage: { short: 10, week: 10 }, creditsExplicitlyOff: true }) });
  assert.match(noAllowance.error.message, /lacks verified subscription allowance/);
  assert.deepEqual(noAllowance.stage, { stage: "account", reason: "no_allowance" });
  assert.notEqual(noAllowance.unsubmitted, null);
  const unknown = await stagedStart(t, { prepare: async () => { throw new Error("redis://user:secret@host refused"); } });
  assert.deepEqual(unknown.stage, { stage: "account", reason: "account_failed" });
  const wrong = await stagedStart(t, { prepare: async () => ({ label: "alpha", accountId: "api-provider:openai" }) });
  assert.deepEqual(wrong.stage, { stage: "account", reason: "wrong_account" });
});

test("managed starts record confirmed local reauthorization without repeating usage or launching", async t => {
  const accountId = "opaque-account";
  const token = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600, chatgpt_account_id: accountId });
  const permanent = async () => ({ ok: false, status: 401,
    json: async () => ({ error: { code: "refresh_token_invalidated", message: "PRIVATE_REFRESH_RESPONSE" } }) });
  const cases = [
    ...["maker", "lead", "checker"].map(duty => ({ name: `${duty} confirmed`, duty, usageStatus: 401,
      refresh: permanent, expected: "reauth_required" })),
    { name: "already confirmed", duty: "checker", usageStatus: null, expected: "reauth_required" },
    { name: "usage 403", duty: "maker", usageStatus: 403, expected: "usage_unread" },
    { name: "refresh timed out", duty: "lead", usageStatus: 401,
      refresh: async () => { throw new DOMException("Fixture timeout", "TimeoutError"); }, expected: "usage_unread" },
    { name: "refresh succeeded", duty: "checker", usageStatus: 401,
      refresh: async () => ({ ok: true, json: async () => ({ access_token: token, refresh_token: "rotated" }) }), expected: "usage_unread" },
  ];
  for (const { name, duty, usageStatus, refresh, expected } of cases) await t.test(name, async t => {
    let binding;
    const requests = [];
    const { error, stage, unsubmitted } = await stagedStart(t, {
      duty,
      async setupAccount(homeDir, store) {
        await ensureCodexAccountMetadata(store, { label: "alpha", accountId });
        binding = { homeDir, accountId, environment: readCodexTestEnvironment() };
        const observedGrant = saveLocalCodexLogin(binding, { accountId, access: token, idToken: token, refresh: "fixture-refresh" });
        if (usageStatus === null) {
          await maintainLocalCodexCredential(binding, { observedGrant, fetchJsonWithTimeoutImpl: permanent });
        }
      },
      async fetchUsage(url, init) {
        requests.push(init.method);
        if (url === "https://chatgpt.com/backend-api/wham/usage") {
          assert.equal(init.headers["ChatGPT-Account-Id"], accountId);
          assert.equal(init.headers.Authorization, `Bearer ${token}`);
          assert.notEqual(usageStatus, null);
          return { ok: false, status: usageStatus, json: async () => ({}) };
        }
        assert.equal(url, "https://auth.openai.com/oauth/token");
        assert.equal(init.body.get("refresh_token"), "fixture-refresh");
        return refresh();
      },
      fetchWork: assert.fail, spawn: assert.fail,
    });
    assert.equal(error.workStage.reason, expected);
    assert.deepEqual(stage, { stage: "account", reason: expected });
    assert.equal(unsubmitted !== null, duty === "maker" || expected === "reauth_required");
    assert.deepEqual(requests, usageStatus === null ? [] : refresh ? ["GET", "POST"] : ["GET"]);
    const current = readLocalCodexCredential(binding);
    assert.equal(current.status, expected === "reauth_required" ? "reauth_required" : "ready");
    if (name === "refresh succeeded") assert.equal(current.credential.refresh, "rotated");
  });
});

test("a start whose reservation expires after its claim records the reservation stage", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const until = now + 60_000;
  const { error, stage, store } = await stagedStart(t, { until, before: () => { now = until; }, spawn: assert.fail });
  assert.match(error.message, /expired before native launch/);
  assert.equal(stage.stage, "reservation");
  assert.equal(stage.reason, "expired");
  assert.equal(stage.start_current.outcome, "confirmed");
  assert.equal(store.client.values.size, 0);
});

test("a start whose launch is already claimed records the claim stage", async t => {
  const { error, stage, unsubmitted } = await stagedStart(t, { claimed: true, fetchWork: assert.fail, spawn: assert.fail });
  assert.match(error.message, /already has an AI Manager claim/);
  assert.deepEqual(stage, { stage: "claim", reason: "already_claimed" });
  assert.equal(unsubmitted, null);
});

test("the start-current check records refused, unreachable and timed-out outcomes with their time", async t => {
  const refused = await stagedStart(t, { duty: "lead", spawn: assert.fail,
    fetchWork: async () => ({ ok: true, status: 200, json: async () => ({ allowed: false, company: "fixture", host: "local" }) }) });
  assert.match(refused.error.message, /did not confirm this reservation is current/);
  assert.equal(refused.unsubmitted, null);
  assert.deepEqual({ ...refused.stage, start_current: { ...refused.stage.start_current, elapsed_ms: 0 } },
    { stage: "start_current", reason: "refused",
      start_current: { outcome: "refused", elapsed_ms: 0, limit_ms: 3000, http_status: 200 } });
  const busy = await stagedStart(t, { spawn: assert.fail, fetchWork: async () => ({ ok: false, status: 503 }) });
  assert.equal(busy.stage.reason, "http_error");
  assert.equal(busy.stage.start_current.http_status, 503);
  assert.notEqual(busy.unsubmitted, null);
  // A reply that names another host, or gives no decision, is unverified and never a refusal.
  for (const answer of [{ allowed: true, company: "fixture", host: "elsewhere" }, { company: "fixture", host: "local" }]) {
    const unverified = await stagedStart(t, { spawn: assert.fail,
      fetchWork: async () => ({ ok: true, status: 200, json: async () => answer }) });
    assert.match(unverified.error.message, /did not confirm this reservation is current/);
    assert.equal(unverified.stage.reason, "invalid_response");
  }
  const unreachable = await stagedStart(t, { spawn: assert.fail,
    fetchWork: async () => { throw new TypeError("fetch failed: getaddrinfo fixture.invalid"); } });
  assert.match(unreachable.error.message, /could not confirm the current reservation/);
  assert.equal(unreachable.stage.reason, "unreachable");
  assert.equal(unreachable.stage.start_current.outcome, "unreachable");
  assert.equal("http_status" in unreachable.stage.start_current, false);
  // The real three-second signal, as a database stall under load would meet it.
  const slow = await stagedStart(t, { spawn: assert.fail, fetchWork: (_, request) => new Promise((_, reject) =>
    request.signal.addEventListener("abort", () => reject(request.signal.reason))) });
  assert.equal(slow.stage.reason, "timed_out");
  assert.equal(slow.stage.start_current.outcome, "timed_out");
  assert(slow.stage.start_current.elapsed_ms >= 2_900 && slow.stage.start_current.elapsed_ms < 4_000);
});

test("a native spawn that never started records the native spawn stage", async t => {
  const { error, stage, unsubmitted, store } = await stagedStart(t, { spawn: () => {
    const child = new EventEmitter();
    queueMicrotask(() => { child.emit("error", new Error("spawn codex ENOENT")); child.emit("close", 1); });
    return child;
  } });
  assert.match(error.message, /ENOENT/);
  assert.equal(stage.stage, "native_spawn");
  assert.equal(stage.reason, "spawn_failed");
  assert.equal(stage.start_current.outcome, "confirmed");
  assert.notEqual(unsubmitted, null);
  assert.equal(store.client.values.size, 0);
});

test("a start that reaches Codex records its confirmed start-current time once", async t => {
  const { error, stage, unsubmitted } = await stagedStart(t);
  assert.equal(error, null);
  assert.equal(unsubmitted, null);
  assert.equal(stage.stage, "submitted");
  assert.equal(stage.reason, "agent_started");
  assert.equal(stage.start_current.outcome, "confirmed");
  assert(Number.isInteger(stage.start_current.elapsed_ms));
});
