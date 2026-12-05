import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseArgs } from "../../src/cli/args.js";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { ANTHROPIC_ADMIN_PROVIDER, ANTHROPIC_API_PROVIDER, ANTHROPIC_PROVIDER } from "../../src/core/constants.js";
import { buildRedisKeys, createApiCredential, updateApiBudgetCredential, writeApiBudgetSpend } from "../../src/coordination/redis-store.js";
import { runCli, runCliWithExitCode } from "../helpers/cli-runner.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";
import { mkTempHome } from "../helpers/files.js";

const account = { provider: ANTHROPIC_API_PROVIDER, label: "atlas" };
const budget = { dollars: 12.5, scopeType: "workspace", scopeId: "wrkspc_atlas", startDate: "2026-12-04" };
const apiKey = "sk-ant-api03-synthetic-workspace-key";
const adminKey = "sk-ant-admin01-synthetic-report-key";
const now = "2026-12-04T21:15:00.000Z";
const thread = "00b2b432-33a2-499b-8335-ee3e66575d90";
const memberArgs = ["--member", "architect/builder"];
const runArgs = ["claude", "run", account.label];

async function fixture(t, { admin = true } = {}) {
  const home = fs.realpathSync(mkTempHome());
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writeAimgrConfig({ homeDir: home, config: { redis: { url: "redis://127.0.0.1:1" } } });
  const store = { client: new FakeRedisClient(), keys: buildRedisKeys("claude-budget-test:"), keyPrefix: "claude-budget-test:" };
  await createApiCredential(store, { ...account, budget, apiKey, observedAt: now });
  if (admin) await createApiCredential(store, { provider: ANTHROPIC_ADMIN_PROVIDER, apiKey: adminKey });
  const claims = { fetches: 0, launches: [], cents: 700 };
  const resolveExecutableOnPathImpl = () => "/synthetic/claude";
  resolveExecutableOnPathImpl.prepareClaudeCliLaunchImpl = async options => options;
  const deps = {
    connectRedisStoreImpl: async () => store,
    readClaudeEnvironmentImpl: () => ({ binding: "a".repeat(64) }),
    nowImpl: () => Date.parse(now),
    resolveExecutableOnPathImpl,
    runClaudeCliImpl: async options => {
      options.assignmentLock.assertOwned();
      claims.launches.push(options);
      return { status: 0 };
    },
    keepHerdrPaneNameImpl: () => ({ stop() {} }),
    fetchImpl: async (url) => {
      assert.equal(new URL(url).pathname, "/v1/organizations/usage_report/messages");
      claims.fetches++;
      return { ok: true, async json() { return { has_more: false, data: [
        { starting_at: "2026-12-04T00:00:00Z", results: [{
          workspace_id: budget.scopeId, model: "claude-opus-5", speed: "standard",
          uncached_input_tokens: claims.cents * 2_000, cache_read_input_tokens: 0, output_tokens: 0,
        }] },
      ] }; } };
    },
  };
  const labelHome = path.join(home, ".aimgr", "claude-homes", account.label);
  const log = path.join(home, ".aimgr", "logs", "budget-refusals.jsonl");
  return { home, store, claims, deps, labelHome, log, argv: args => ["--home", home, ...args] };
}

test("--member is an AIM flag for Claude run and resume, including explicit presets", () => {
  for (const command of [
    ["run", account.label, ...memberArgs],
    ["run", account.label, "sonnet", ...memberArgs],
    ["run", account.label, ...memberArgs, "sonnet"],
    ["run", ...memberArgs, account.label, "sonnet"],
    ["resume", thread, ...memberArgs, "--account", account.label],
  ]) {
    const { opts } = parseArgs(["claude", ...command]);
    assert.equal(opts.claudeMember, memberArgs[1]);
    assert.ok(!opts.afterDoubleDash.includes("--member"));
  }
  assert.throws(() => parseArgs([...runArgs, "--member", "architect"]), /--member requires <pod>\/<member>/);
  assert.throws(() => parseArgs([...runArgs, ...memberArgs, ...memberArgs]), /Pass --member only once/);
  assert.deepEqual(parseArgs(["claude", "run", "opus", ...memberArgs]).positional, ["claude", "run", "opus"]);
  const literal = parseArgs([...runArgs, "--", ...memberArgs]);
  assert.equal(literal.opts.claudeMember, undefined);
  assert.deepEqual(literal.opts.afterDoubleDash, memberArgs);
});

test("unbound budget run refuses before spend reads or local home writes", async t => {
  const f = await fixture(t);
  await assert.rejects(runCli(f.argv(runArgs), f.deps),
    { message: 'Budget account "atlas" starts only through its pod (pass --member <pod>/<member>).' });
  assert.equal(f.claims.fetches, 0);
  assert.equal(f.claims.launches.length, 0);
  assert.ok(!fs.existsSync(f.labelHome));
  assert.ok(!fs.existsSync(f.log));
});

test("missing spend refuses bound launch with the reason", async t => {
  const f = await fixture(t, { admin: false });
  await assert.rejects(runCli(f.argv([...runArgs, ...memberArgs]), f.deps), /Budget account "atlas" could not read spend.*aim keys admin anthropic/);
  assert.equal(f.claims.fetches, 0);
  assert.equal(f.claims.launches.length, 0);
});

test("a key with no budget starts through its pod without reading spend", async t => {
  const f = await fixture(t, { admin: false });
  await updateApiBudgetCredential(f.store, { ...account, createdAt: now, action: "budget", value: null });
  await assert.rejects(runCli(f.argv(runArgs), f.deps), /starts only through its pod/);
  assert.equal((await runCliWithExitCode(f.argv([...runArgs, ...memberArgs]), f.deps)).exitCode, 0);
  assert.equal(f.claims.fetches, 0);
  assert.equal(f.claims.launches.length, 1);
  assert.equal(f.claims.launches[0].budgetApiKey, apiKey);
  assert.ok(!fs.existsSync(f.log));
});

test("fresh spend overrides cached headroom and logs only the refusal figures", async t => {
  const f = await fixture(t);
  await writeApiBudgetSpend(f.store, {
    ...account, createdAt: now, budget,
    spend: { spent: 1, currency: "USD", readAt: "2026-12-04T21:14:59.000Z", readOn: "mini-3", daily: [], spendPerDay: 1 },
  });
  f.claims.cents = 1250;
  await assert.rejects(runCli(f.argv([...runArgs, ...memberArgs]), f.deps),
    { message: 'Budget account "atlas" is spent ($12.50 of $12.50 budget).' });
  assert.equal(f.claims.fetches, 1);
  assert.equal(f.claims.launches.length, 0);
  const log = fs.readFileSync(f.log, "utf8");
  assert.deepEqual(JSON.parse(log), { timestamp: now, label: account.label, member: memberArgs[1],
    spent: 12.5, budget: 12.5, currency: "USD" });
  assert.ok(!log.includes(apiKey) && !log.includes(adminKey));
  assert.equal(fs.statSync(f.log).mode & 0o777, 0o600);
});

test("bound launch may exceed budget when allowed, and resume reads spend again", async t => {
  const f = await fixture(t);
  f.claims.cents = 1300;
  await updateApiBudgetCredential(f.store, { ...account, createdAt: now, action: "may-go-past", value: true });
  assert.equal((await runCliWithExitCode(f.argv([...runArgs, ...memberArgs]), f.deps)).exitCode, 0);
  const project = path.join(f.labelHome, ".claude", "projects", "synthetic");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, `${thread}.jsonl`), JSON.stringify({
    type: "assistant", message: { model: "claude-opus-4-8", content: [] }, effort: "xhigh", cwd: f.home, timestamp: now,
  }) + "\n");
  await assert.rejects(runCli(f.argv(["claude", "resume", thread]), f.deps), /starts only through its pod/);
  assert.equal(f.claims.fetches, 1);
  await runCli(f.argv(["claude", "resume", thread, ...memberArgs]), f.deps);
  assert.equal(f.claims.fetches, 2);
  assert.equal(f.claims.launches.length, 2);
  for (const launch of f.claims.launches) {
    assert.equal(launch.budgetApiKey, apiKey);
    assert.equal(launch.homeDir, f.labelHome);
    assert.equal(launch.configDir, path.join(f.labelHome, ".claude"));
    assert.notEqual(launch.env.ANTHROPIC_API_KEY, apiKey);
  }
  assert.deepEqual(f.claims.launches[1].args.slice(-2), ["--resume", thread]);
  assert.ok(!fs.existsSync(f.log));
});

test("subscription label still requires its local OAuth login even with --member", async t => {
  const f = await fixture(t);
  const label = "subscription";
  const key = f.store.keys.credential({ provider: ANTHROPIC_PROVIDER, label });
  await f.store.client.set(key, JSON.stringify({ provider: ANTHROPIC_PROVIDER, label, version: 1,
    identity: { accountUuid: "account", organizationUuid: "org", emailAddress: "fixture@example.test" }, policy: {} }));
  await f.store.client.sAdd(f.store.keys.credentialsByProvider(ANTHROPIC_PROVIDER), key);
  await assert.rejects(runCli(f.argv(["claude", "run", label, ...memberArgs]), f.deps), /Claude subscription needs local sign-in/);
  assert.equal(f.claims.fetches, 0);
  assert.equal(f.claims.launches.length, 0);
});
