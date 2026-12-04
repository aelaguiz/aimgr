import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseArgs } from "../../src/cli/args.js";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { OPENAI_ADMIN_PROVIDER, OPENAI_API_PROVIDER, OPENAI_CODEX_PROVIDER } from "../../src/core/constants.js";
import { ensureCodexAccountMetadata } from "../../src/coordination/codex-metadata.js";
import { buildRedisKeys, createApiCredential, updateApiBudgetCredential, writeApiBudgetSpend } from "../../src/coordination/redis-store.js";
import { prepareCodexNativeInvocation } from "../../src/privacy/codex-native-invocation.js";
import { resolveCodexLaunchInputs } from "../../src/privacy/codex-launch-inputs.js";
import { runCli } from "../helpers/cli-runner.js";
import { CODEX_TEST_ENVIRONMENT, localCodexFixture, readCodexTestEnvironment } from "../helpers/codex-local.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";
import { makeFakeJwt, mkTempHome } from "../helpers/files.js";

const enrollment = "2026-12-04T20:15:00.000Z";
const now = "2026-12-04T21:15:00.000Z";
const account = { provider: OPENAI_API_PROVIDER, label: "scribe" };
const budget = { dollars: 12.5, scopeType: "project", scopeId: "proj_scribe", startDate: "2026-12-04" };
const apiKey = "sk-proj-synthetic-project-key";
const adminKey = "sk-admin-synthetic-cost-report-key";
const budgetThread = "00b2b432-33a2-499b-8335-ee3e66575d90";
const subscriptionThread = "11111111-2222-3333-4444-555555555555";
const member = ["--member", "architect/builder"];
const run = ["codex", "run", account.label];
const boundary = /Codex threads never move between a budget account and a ChatGPT account/;

function writeRollout(home, id, { archived = false } = {}) {
  const dir = path.join(home, archived ? "archived_sessions" : "sessions/2026/12/04");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, `rollout-2026-12-04T20-15-00-${id}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id, timestamp: enrollment } }) + "\n");
}

async function fixture(t, { admin = true } = {}) {
  const home = fs.realpathSync(mkTempHome());
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writeAimgrConfig({ homeDir: home, config: { redis: { url: "redis://127.0.0.1:1" } } });
  const store = { client: new FakeRedisClient(), keys: buildRedisKeys("codex-budget-test:"), keyPrefix: "codex-budget-test:" };
  await createApiCredential(store, { ...account, budget, apiKey, observedAt: enrollment });
  if (admin) await createApiCredential(store, { provider: OPENAI_ADMIN_PROVIDER, apiKey: adminKey });
  const claims = { spent: 7, fetches: 0, launches: [], nowMs: Date.parse(now) };
  const deps = {
    connectRedisStoreImpl: async () => store,
    readCodexEnvironmentImpl: readCodexTestEnvironment,
    nowImpl: () => claims.nowMs,
    keepHerdrPaneNameImpl: () => ({ stop() {} }),
    fetchImpl: async (_url, { headers }) => {
      assert.equal(headers.Authorization, `Bearer ${adminKey}`);
      claims.fetches++;
      return { ok: true, async json() { return { has_more: false, data: [
        { start_time: Date.parse(`${budget.startDate}T00:00:00Z`) / 1000, results: [
          { project_id: budget.scopeId, amount: { currency: "usd", value: claims.spent } },
        ] },
      ] }; } };
    },
    env: { HOME: home, OPENAI_API_KEY: "sk-parent-sdk-key", CODEX_API_KEY: "parent-native-key",
      CODEX_ACCESS_TOKEN: "parent-native-token", CODEX_SQLITE_HOME: path.join(home, ".codex"),
      OPENAI_BASE_URL: "https://fixture.invalid", SDK_SETTING: "preserve", CODEX_THREAD_ID: subscriptionThread },
    runCodexInteractiveImpl: async options => { claims.launches.push(options); return { code: 0 }; },
  };
  const budgetHome = path.join(home, ".aimgr", "codex-homes", account.label);
  const sharedHome = path.join(home, ".codex");
  const log = path.join(home, ".aimgr", "logs", "budget-refusals.jsonl");
  const argv = args => {
    const end = args.includes("--") ? args.indexOf("--") : args.length;
    return [...args.slice(0, end), "--home", home, ...args.slice(end)];
  };
  return { home, store, claims, deps, budgetHome, sharedHome, log, argv };
}

test("--member is an AIM flag on Codex run and resume and stays literal after --", () => {
  for (const args of [run, ["codex", "resume", budgetThread], ["codex", "run", "resume", budgetThread]]) {
    const parsed = parseArgs([...args, ...member, "--", "prompt"]);
    assert.equal(parsed.opts.codexMember, member[1]);
    assert.deepEqual(parsed.opts.afterDoubleDash, ["prompt"]);
  }
  assert.throws(() => parseArgs([...run, "--member", "architect"]), /--member requires <pod>\/<member>/);
  assert.throws(() => parseArgs([...run, ...member, ...member]), /Pass --member only once/);
  const literal = parseArgs([...run, "--", ...member]);
  assert.equal(literal.opts.codexMember, undefined);
  assert.deepEqual(literal.opts.afterDoubleDash, member);
});

test("an unbound Codex budget launch refuses before reading spend or preparing a home", async t => {
  const f = await fixture(t);
  await assert.rejects(runCli(f.argv(run), f.deps),
    { message: 'Budget account "scribe" starts only through its pod (pass --member <pod>/<member>).' });
  assert.equal(f.claims.fetches, 0);
  assert.deepEqual(f.claims.launches, []);
  assert.ok(!fs.existsSync(f.budgetHome) && !fs.existsSync(f.log));
});

test("Codex refuses to launch if project spend is unavailable", async t => {
  const f = await fixture(t, { admin: false });
  await assert.rejects(runCli(f.argv([...run, ...member]), f.deps),
    /Budget account "scribe" could not read spend.*aim keys admin openai/);
  assert.equal(f.claims.fetches, 0);
  assert.deepEqual(f.claims.launches, []);
});

test("Codex refreshes apparently available spend and logs exact refusal figures without credentials", async t => {
  const f = await fixture(t);
  await writeApiBudgetSpend(f.store, { ...account, createdAt: enrollment, budget,
    spend: { spent: 1, currency: "USD", readAt: "2026-12-04T21:14:59.000Z", readOn: "mini-3", daily: [], spendPerDay: 1 } });
  f.claims.spent = 12.5;
  await assert.rejects(runCli(f.argv([...run, ...member]), f.deps),
    { message: 'Budget account "scribe" is spent ($12.50 of $12.50 budget).' });
  assert.equal(f.claims.fetches, 1);
  assert.deepEqual(f.claims.launches, []);
  const log = fs.readFileSync(f.log, "utf8");
  assert.deepEqual(JSON.parse(log), { timestamp: now, label: account.label, member: member[1],
    spent: 12.5, budget: 12.5, currency: "USD" });
  assert.ok(![apiKey, adminKey, f.deps.env.OPENAI_API_KEY].some(key => log.includes(key)));
  assert.equal(fs.statSync(f.log).mode & 0o777, 0o600);
});

test("may-go-past launches through native admission with private API-key auth and isolated state", async t => {
  const f = await fixture(t);
  f.claims.spent = 20;
  await updateApiBudgetCredential(f.store, { ...account, createdAt: enrollment, action: "may-go-past", value: true });
  fs.mkdirSync(f.sharedHome);
  const originalAuth = `{"tokens":{"account_id":"fixture-subscription","access_token":"synthetic-oauth"}}\n`;
  fs.writeFileSync(path.join(f.sharedHome, "auth.json"), originalAuth);
  fs.writeFileSync(path.join(f.sharedHome, "config.toml"), 'model_provider = "parent-provider"\n');
  const policy = path.join(f.home, "policy.json");
  fs.writeFileSync(policy, JSON.stringify({ schema: 1, version: "test", platform: process.platform, arch: process.arch,
    settingsManifest: 1, sourceCommit: "b".repeat(40) }));
  const artifact = { command: "/synthetic/codex", launcher: "/synthetic/launcher", artifactSet: "c".repeat(64),
    version: "test", policy, readPaths: [] };
  let launched = 0;
  const out = await runCli(f.argv([...run, ...member, "--", "exec", "hello"]), {
    ...f.deps, env: { ...f.deps.env, CODEX_HOME: f.sharedHome }, stdout: { isTTY: true },
    runCodexInteractiveImpl: async options => {
      assert.equal(options.env.OPENAI_API_KEY, apiKey);
      assert.equal(options.env.CODEX_HOME, f.budgetHome);
      assert.equal(options.env.CODEX_SQLITE_HOME, f.budgetHome);
      const invocation = await prepareCodexNativeInvocation({ ...options, environment: CODEX_TEST_ENVIRONMENT,
        admitArtifact: () => artifact, inspectManagedPolicy: ({ credential }) => {
          assert.equal(credential, null);
          return { files: [] };
        },
        nativeInputs: async ({ env }) => ({ cwd: options.cwd, reads: [], writes: [],
          database_roots: [env.CODEX_SQLITE_HOME], mcp_store: "file" }),
        resolveInputs: inputs => resolveCodexLaunchInputs({ ...inputs, workingDirectories: [] }),
      });
      try {
        assert.equal(invocation.environment.OPENAI_API_KEY, apiKey);
        assert.equal(invocation.environment.SDK_SETTING, f.deps.env.SDK_SETTING);
        for (const key of ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "CODEX_THREAD_ID", "OPENAI_BASE_URL"]) {
          assert.equal(invocation.environment[key], undefined);
        }
        assert.ok(!JSON.stringify(invocation.args).includes(apiKey));
        assert.ok(!JSON.stringify(invocation.env).includes(apiKey));
        assert.ok(invocation.parsedArgs.config.includes('forced_login_method="api"'));
        assert.ok(invocation.parsedArgs.config.includes('model_provider="openai"'));
        assert.equal(invocation.entries.length, 0);
        launched++;
      } finally { await invocation.close(); }
      return { code: 0 };
    },
  });
  assert.equal(launched, 1);
  assert.equal(f.claims.fetches, 1);
  assert.ok(!out.includes(apiKey) && !out.includes(adminKey));
  assert.ok(!fs.existsSync(f.log));
  const auth = path.join(f.budgetHome, "auth.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(auth)), { auth_mode: "apikey", OPENAI_API_KEY: apiKey });
  assert.equal(fs.statSync(auth).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(f.sharedHome, "auth.json"), "utf8"), originalAuth);
  for (const file of ["sessions", "config.toml", ".credentials.json"]) assert.ok(!fs.existsSync(path.join(f.budgetHome, file)));
});

test("bound Codex resumes the original budget thread after a fresh spend check", async t => {
  const f = await fixture(t);
  writeRollout(f.budgetHome, budgetThread);
  const requests = [
    ["codex", "resume", budgetThread, ...member],
    ["codex", "run", "resume", budgetThread, ...member],
    [...run, ...member, "--", "exec", "resume", budgetThread],
  ];
  for (const args of requests) {
    f.claims.nowMs++;
    const out = await runCli(f.argv(args), f.deps);
    assert.doesNotMatch(out, /WARNING:.*thread/);
  }
  assert.equal(f.claims.fetches, requests.length);
  for (const launch of f.claims.launches) {
    assert.equal(launch.prepared.codexHome, f.budgetHome);
    assert.equal(launch.env.OPENAI_API_KEY, apiKey);
    assert.deepEqual(launch.args.slice(-2), ["resume", budgetThread]);
  }
  f.claims.spent = 13;
  f.claims.nowMs++;
  await assert.rejects(runCli(f.argv(requests[0]), f.deps), /is spent \(\$13\.00 of \$12\.50 budget\)/);
  assert.equal(f.claims.launches.length, requests.length);
});

test("Codex refuses to move threads across the budget and ChatGPT boundary", async t => {
  const f = await fixture(t);
  writeRollout(f.budgetHome, budgetThread, { archived: true });
  writeRollout(f.sharedHome, subscriptionThread);
  for (const args of [
    ["codex", "resume", budgetThread],
    ["codex", "run", "resume", budgetThread],
    ["codex", "run", "--", "exec", "resume", budgetThread],
    ["codex", "run", "subscription", ...member, "--", "resume", budgetThread],
    ["codex", "resume-fresh", budgetThread],
    ["codex", "resume-fresh", budgetThread, "--dry-run"],
    [...run, ...member, "--", "resume", subscriptionThread],
    [...run, ...member, "--", "exec", "resume", subscriptionThread],
  ]) await assert.rejects(runCli(f.argv(args), f.deps), boundary);
  await assert.rejects(runCli(f.argv(["codex", "resume-fresh", "--last"]), {
    ...f.deps, env: { ...f.deps.env, CODEX_HOME: f.budgetHome },
  }), boundary);
  assert.deepEqual(f.claims.launches, []);
  assert.equal(f.claims.fetches, 0);
});

test("explicit and automatic subscription Codex launches retain the parent SDK key", async t => {
  const f = await fixture(t);
  const label = "subscription", accountId = "acct_synthetic_subscription";
  const expiresAtMs = Date.now() + 4 * 60 * 60_000;
  const token = makeFakeJwt({ exp: Math.floor(expiresAtMs / 1000),
    "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: "pro" } });
  await ensureCodexAccountMetadata(f.store, { label, accountId });
  localCodexFixture(f.home, accountId, { accountId, access: token, idToken: token, refresh: "fixture", expiresAt: new Date(expiresAtMs).toISOString() });
  const deps = { ...f.deps, probeUsageSnapshotsByProviderImpl: async () => ({
    [OPENAI_CODEX_PROVIDER]: {
      [label]: { ok: true, windows: [{ label: "Week", usedPercent: 10, resetAt: expiresAtMs }] },
      [account.label]: { ok: true, windows: [{ label: "Week", usedPercent: 0, resetAt: expiresAtMs }] },
    },
  }) };
  await runCli(f.argv(["codex", "run", label, ...member]), deps);
  await runCli(f.argv(["codex", "run"]), deps);
  assert.equal(f.claims.launches.length, 2);
  for (const launch of f.claims.launches) {
    assert.equal(launch.prepared.accountId, accountId);
    assert.notEqual(launch.env.CODEX_HOME, f.budgetHome);
    assert.equal(launch.env.OPENAI_API_KEY, deps.env.OPENAI_API_KEY);
    assert.deepEqual(launch.args, ["-c", 'service_tier="default"', "-p", "yolo"]);
  }
  assert.equal(f.claims.fetches, 0);
});
