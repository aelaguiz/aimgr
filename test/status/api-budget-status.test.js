import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { CLAUDE_STATUS_SEPARATOR } from "../../src/cli/commands/cluster.js";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { connectRedisStore, createApiCredential, readApiCredentialRecord, writeGeminiReading } from "../../src/coordination/redis-store.js";
import { ANTHROPIC_API_PROVIDER, OPENAI_API_PROVIDER } from "../../src/core/constants.js";
import { resolveAimgrRedisCachePath } from "../../src/io/paths.js";
import { resolveBudgetMoney } from "../../src/pool/money.js";
import { runCli } from "../helpers/cli-runner.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";
import { mkTempHome } from "../helpers/files.js";

const NOW = Date.parse("2026-12-04T21:15:00.000Z");
const MINUTE_MS = 60_000;
const START_DATE = "2026-12-03";

function spendReading(spent, { age = 0, readOn = "mini-4", spentLast24h } = {}) {
  return {
    spent,
    currency: "USD",
    readAt: new Date(NOW - age).toISOString(),
    readOn,
    spendPerDay: spent / 2,
    ...(spentLast24h === undefined ? {} : { spentLast24h }),
  };
}

test("API budget money reports the provider limit warning and the enforcement state", () => {
  const budget = { dollars: 100, providerLimit: 50, mayGoPast: false, startDate: START_DATE };
  const resolve = (spendReading, overrides = {}, error) =>
    resolveBudgetMoney({ budget: { ...budget, ...overrides } }, { spendReading, error });
  assert.deepEqual(resolve(spendReading(50)), {
    operatorStatus: "ready",
    money: { kind: "api_budget", state: "ready", budget: {
      dollars: 100, spent: 50, left: 50, currency: "USD", spendPerDay: 25, spentLast24h: null, startDate: START_DATE,
      providerLimit: 50, providerLimitWarning: false, mayGoPast: false,
      readAt: new Date(NOW).toISOString(), readOn: "mini-4",
    } },
  });
  const cents = resolve(spendReading(0.10), { dollars: 0.30, providerLimit: 0.20 }).money.budget;
  assert.equal(cents.left, 0.20);
  assert.equal(cents.providerLimitWarning, false);
  assert.equal(resolve(spendReading(50.5)).money.budget.providerLimitWarning, true);
  assert.equal(resolve(spendReading(50.5), { providerLimit: null }).money.budget.providerLimitWarning, false);
  assert.equal(resolve(spendReading(100)).operatorStatus, "budget spent");
  assert.equal(resolve(spendReading(130)).money.budget.left, 0);
  assert.equal(resolve(spendReading(130), { mayGoPast: true }).operatorStatus, "ready");
  assert.equal(resolve(spendReading(0)).money.budget.spent, 0);
  const unbudgeted = resolve(spendReading(130), { dollars: null }).money;
  assert.equal(unbudgeted.state, "ready");
  assert.equal(unbudgeted.budget.spent, 130);
  assert.equal(unbudgeted.budget.left, null);
  assert.equal(resolve(null, { dollars: null }).money.state, "unavailable");
  assert.deepEqual(resolve(spendReading(50), {}, "spend_unavailable"), {
    operatorStatus: "unavailable",
    money: { kind: "api_budget", state: "unavailable", budget: {
      dollars: 100, spent: null, left: null, currency: "USD", spendPerDay: null, spentLast24h: null, startDate: START_DATE,
      providerLimit: 50, providerLimitWarning: false, mayGoPast: false, readAt: null, readOn: null,
    } },
  });
});

test("aim status refreshes Anthropic cost readings, shows the same budget in text and JSON, and caches safe facts", async (t) => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const client = new FakeRedisClient({ nowMs: NOW });
  const keyPrefix = "aimgr:api-budget-status";
  writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake:6379", keyPrefix } } });
  const connectRedisStoreImpl = () => connectRedisStore({ client, keyPrefix });
  const readyKey = "sk-ant-api03-statusPrivateReadyAb12";
  const spentKey = "sk-ant-api03-statusPrivateSpentCd34";
  const openaiKey = "sk-proj-statusPrivateOpenAIEf56";
  const adminKey = "sk-ant-admin01-statusPrivateAdminGh78";
  let requests = 0;
  let failed = false;
  const deps = {
    connectRedisStoreImpl,
    nowImpl: () => client.nowMs,
    fetchImpl: async (url, { headers }) => {
      const pathname = new URL(url).pathname;
      assert.equal(headers["x-api-key"], adminKey);
      requests += 1;
      if (failed) throw new Error(`HTTP request failed for ${adminKey}`);
      if (pathname === "/v1/organizations/usage_report/messages") {
        const results = ["wrkspc_ready", "wrkspc_spent"].map((workspace_id, index) => ({
          workspace_id, model: "claude-fable-5-2", speed: "standard",
          uncached_input_tokens: 781_250 * (index + 1), cache_read_input_tokens: 0, output_tokens: 0,
        }));
        return { ok: true, json: async () => ({ has_more: false, data: [{ starting_at: "2026-12-04T00:00:00Z", results }] }) };
      }
      assert.equal(pathname, "/v1/organizations/cost_report");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          has_more: false,
          data: [{
            starting_at: `${START_DATE}T00:00:00Z`,
            results: [
              { workspace_id: "wrkspc_ready", currency: "USD", amount: "625" },
              { workspace_id: "wrkspc_spent", currency: "USD", amount: "1250" },
              { workspace_id: "wrkspc_unrelated", currency: "USD", amount: "100000" },
            ],
          }],
        }),
      };
    },
  };
  const keys = (args, key) => runCli(["keys", ...args, "--home", homeDir], { ...deps, stdin: Readable.from([key]) });
  await keys(["admin", "anthropic"], adminKey);
  await keys(["add", "anthropic", "ready-budget", "--budget", "100", "--workspace", "wrkspc_ready",
    "--provider-limit", "90", "--start-date", START_DATE], readyKey);
  await keys(["add", "anthropic", "spent-budget", "--budget", "25", "--workspace", "wrkspc_spent",
    "--provider-limit", "25", "--start-date", START_DATE], spentKey);
  await keys(["add", "openai", "future-budget", "--budget", "50", "--workspace", "org_future",
    "--project", "proj_future", "--may-go-past"], openaiKey);

  const status = (args, overrides) => runCli(["status", "--home", homeDir, ...args], { ...deps, ...overrides });
  const json = await status(["--json"]);
  const { accounts, pools, redisCredentials } = JSON.parse(json);
  const { apiKeys } = pools;
  const { accountRows, providers, ...summary } = apiKeys;
  assert.deepEqual(summary, {
    unit: "USD", readings: "this machine", accounts: 3, ready: 1, budgetSpent: 1, unavailable: 1,
    totalBudget: 175, totalSpent: 37.5, totalLeft: 87.5, totalSpendPerDay: 18.75, totalSpentLast24h: 18.75, console: {},
  });
  assert.deepEqual(Object.keys(providers), ["anthropic", "openai"]);
  assert.equal(providers.anthropic.label, "Claude API keys");
  assert.equal(providers.anthropic.totalSpent, 37.5);
  assert.equal(providers.anthropic.accounts, 2);
  assert.equal(providers.openai.label, "Codex API keys");
  assert.equal(providers.openai.accounts, 1);
  assert.equal(providers.openai.totalSpent, null);
  assert.equal(pools.claude.accounts, 0);
  assert.equal(pools.codex.accounts, 0);
  assert.deepEqual(redisCredentials, [], "API budget accounts and admin keys use the safe metadata view");
  const [future, ready, spent] = accountRows;
  assert.equal(future.target, "codex");
  assert.equal(future.mayGoPast, true);
  assert.equal(future.spent, null);
  assert.equal(future.spentLast24h, null);
  assert.equal(future.left, null);
  assert.equal(future.error, "openai_spend_unavailable");
  assert.deepEqual(ready, {
    label: "ready-budget", provider: ANTHROPIC_API_PROVIDER, target: "claude", status: "ready", operatorStatus: "ready",
    budget: 100, spent: 12.5, left: 87.5, currency: "USD", spendPerDay: 6.25, spentLast24h: 6.25, startDate: START_DATE,
    scopeType: "workspace", scopeId: "wrkspc_ready", providerLimit: 90, providerLimitWarning: true,
    mayGoPast: false, keyHint: "***Ab12", readAt: new Date(NOW).toISOString(), readOn: ready.readOn,
    error: null, money: ready.money,
  });
  assert.ok(ready.readOn);
  assert.equal(spent.status, "budget_spent");
  assert.equal(spent.operatorStatus, "budget spent");
  for (const row of accountRows) {
    const account = accounts.find(({ label }) => label === row.label);
    assert.equal(account.provider, row.provider);
    assert.deepEqual(account.operator, { status: row.operatorStatus });
    assert.deepEqual(account.money, row.money);
  }

  client.advanceTime(2 * MINUTE_MS);
  const output = await status([]);
  const [, apiTable] = output.split("CLAUDE API KEYS (2)\n");
  assert.match(apiTable, /^Anthropic credit \(Console\): unread\n/);
  assert.match(apiTable, /spend\/day\s+last 24h/);
  assert.match(apiTable, /ready-budget\s+Anthropic\s+\$100\.00\s+\$12\.50\s+\$87\.50\s+\$6\.25\s+\$6\.25\s+\$90\.00 \(above remaining budget\)\s+ready\s+2m ago/);
  assert.match(apiTable, /spent-budget.*budget spent/);
  assert.doesNotMatch(apiTable, /Pace:|runs out|lasts until/);
  assert.equal(requests, 4, "a second status call uses the shared five-minute spend cache");

  const cached = JSON.parse(await status(["--json"], { connectRedisStoreImpl: async () => { throw new Error("Redis unavailable"); } }));
  assert.equal(cached.redis.status, "cache");
  assert.deepEqual(cached.pools.apiKeys, apiKeys);
  for (const contents of [json, output, fs.readFileSync(resolveAimgrRedisCachePath({ homeDir }), "utf8")]) {
    assert.doesNotMatch(contents, /statusPrivate|sha256:|"apiKey"|"daily"/);
  }

  client.advanceTime(3 * MINUTE_MS);
  failed = true;
  const failedJson = await status(["--json"]);
  assert.doesNotMatch(failedJson, /statusPrivate/);
  const failedPool = JSON.parse(failedJson).pools.apiKeys;
  assert.equal(requests, 6, "a reading exactly five minutes old is refreshed");
  // A failed refresh keeps the last reading, whose readAt says how old it is, instead of blanking the money.
  assert.deepEqual(failedPool, apiKeys);
});

function remoteAccount({ label = "team-budget", provider = ANTHROPIC_API_PROVIDER, reading, mayGoPast = false } = {}) {
  const budget = { dollars: 100, providerLimit: 80, startDate: START_DATE, mayGoPast };
  return {
    label, provider, scopeType: provider === ANTHROPIC_API_PROVIDER ? "workspace" : "project", scopeId: "scope_1234",
    keyHint: "***Ab12", operator: { status: "untrusted" },
    money: resolveBudgetMoney({ budget }, { spendReading: reading }).money,
  };
}

test("OpenAI cost readings are live in local status and shared with cluster status for five minutes", async (t) => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(homeDir, ".devcluster"));
  fs.writeFileSync(path.join(homeDir, ".devcluster", "machine"), "mini-4\n");
  const client = new FakeRedisClient({ nowMs: NOW });
  const keyPrefix = "aimgr:openai-budget-status";
  writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake:6379", keyPrefix } } });
  const adminKey = "sk-admin-statusPrivateOpenAIAdminAb12";
  const apiKey = "sk-proj-statusPrivateOpenAIProjectCd34";
  const label = "codex-project";
  const older = remoteAccount({
    label, provider: OPENAI_API_PROVIDER, reading: spendReading(10, { age: MINUTE_MS, readOn: "mini-3" }),
  });
  let requests = 0;
  let failed = false;
  const deps = {
    connectRedisStoreImpl: () => connectRedisStore({ client, keyPrefix }),
    nowImpl: () => client.nowMs,
    clusterRemoteStatusImpl: async (target) => {
      const accounts = target.includes("mini-3") ? [older] : [];
      return `${JSON.stringify({ accounts })}\n${CLAUDE_STATUS_SEPARATOR}\n{"accounts":[]}\n`;
    },
    async fetchImpl(url, { headers }) {
      assert.equal(new URL(url).origin + new URL(url).pathname, "https://api.openai.com/v1/organization/costs");
      assert.equal(headers.Authorization, `Bearer ${adminKey}`);
      requests += 1;
      if (failed) throw new Error(`Request failed for ${adminKey}`);
      return {
        ok: true,
        json: async () => ({
          has_more: false,
          data: [START_DATE, "2026-12-04"].map((date) => ({
            start_time: Date.parse(`${date}T00:00:00Z`) / 1000,
            results: [
              { project_id: "proj_codex", amount: { currency: "usd", value: 12.5 } },
              { project_id: "proj_other", amount: { currency: "usd", value: 1000 } },
            ],
          })),
        }),
      };
    },
  };
  const keys = (args, key) => runCli(["keys", ...args, "--home", homeDir], { ...deps, stdin: Readable.from([key]) });
  await keys(["admin", "openai"], adminKey);
  await keys(["add", "openai", label, "--budget", "40", "--workspace", "org_codex", "--project", "proj_codex",
    "--start-date", START_DATE], apiKey);
  const readStatus = (...args) => runCli([...args, "--home", homeDir], deps);

  const live = await readStatus("cluster", "status", "--json");
  const cluster = JSON.parse(live).pools.apiKeys;
  assert.equal(cluster.readings, "every machine");
  assert.equal(cluster.accounts, 1);
  assert.equal(cluster.ready, 1);
  assert.equal(cluster.totalSpent, 25);
  assert.equal(cluster.totalLeft, 15);
  assert.equal(cluster.totalSpendPerDay, 12.5);
  assert.equal(cluster.totalSpentLast24h, null);
  const [row] = cluster.accountRows;
  assert.equal(row.label, label);
  assert.equal(row.target, "codex");
  assert.equal(row.scopeId, "proj_codex");
  assert.equal(row.spentLast24h, null);
  assert.equal(row.readAt, new Date(NOW).toISOString());
  assert.ok(row.readOn);
  assert.equal(row.error, null);
  assert.equal(requests, 1, "cluster status reads costs through its real local status collector");

  client.advanceTime(2 * MINUTE_MS);
  const local = await readStatus("status", "--json");
  assert.deepEqual(JSON.parse(local).pools.apiKeys, { ...cluster, readings: "this machine",
    providers: { openai: { ...cluster.providers.openai, readings: "this machine" } } });
  const human = await readStatus("cluster", "status");
  assert.match(human, /codex-project\s+OpenAI\s+\$40\.00\s+\$25\.00\s+\$15\.00\s+\$12\.50\s+--.*ready\s+2m ago/);
  assert.equal(requests, 1);
  for (const contents of [live, local, human, fs.readFileSync(resolveAimgrRedisCachePath({ homeDir }), "utf8")]) {
    assert.doesNotMatch(contents, /statusPrivate|sha256:|"apiKey"|"daily"/);
  }

  client.advanceTime(3 * MINUTE_MS);
  failed = true;
  const expired = await readStatus("status", "--json");
  const expiredPool = JSON.parse(expired).pools.apiKeys;
  assert.equal(requests, 2);
  assert.deepEqual(expiredPool, { ...cluster, readings: "this machine", providers: { openai: { ...cluster.providers.openai, readings: "this machine" } } }, "a failed refresh keeps the last reading");
  assert.doesNotMatch(expired, /statusPrivate/);
});

test("aim cluster status deduplicates API accounts and keeps the newest successful reading", async (t) => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(homeDir, ".devcluster"));
  fs.writeFileSync(path.join(homeDir, ".devcluster", "machine"), "mini-3\n");
  const older = remoteAccount({ reading: spendReading(10, { age: 7 * MINUTE_MS, readOn: "mini-3", spentLast24h: 8 }) });
  const newer = remoteAccount({ reading: spendReading(25, { age: 2 * MINUTE_MS, readOn: "mini-4", spentLast24h: 20 }) });
  newer.money.budget.left = 9876;
  newer.money.budget.secret = "RAW_SECRET";
  newer.error = "RAW_SECRET";
  const openAi = remoteAccount({ label: "future-budget", provider: OPENAI_API_PROVIDER });
  const credit = {
    provider: "anthropic", organizationId: "00000000-0000-4000-8000-000000000001", organizationName: "Fun Country",
    balance: 10144.54, currency: "USD", grants: [], readAt: new Date(NOW - 4 * MINUTE_MS).toISOString(), readOn: "Amir-M5",
  };
  const consolePool = (anthropic) => ({ apiKeys: { console: { anthropic } } });
  const deps = {
    nowImpl: () => NOW,
    clusterLocalStatusImpl: async () => ({
      view: { accounts: [older, openAi], nowMs: NOW,
        pools: consolePool({ ...credit, balance: 10500, readAt: new Date(NOW - 9 * MINUTE_MS).toISOString() }) },
      claude: { accounts: [] },
    }),
    clusterRemoteStatusImpl: async (target) => {
      const accounts = target.includes("mini-4") ? [newer] : [remoteAccount()];
      const pools = target.includes("amir-m5") ? consolePool({ ...credit, rawPage: "RAW_SECRET" }) : {};
      return `${JSON.stringify({ accounts, pools })}\n${CLAUDE_STATUS_SEPARATOR}\n{"accounts":[]}\n`;
    },
  };
  const args = ["cluster", "status", "--home", homeDir];
  const json = await runCli([...args, "--json"], deps);
  assert.doesNotMatch(json, /RAW_SECRET|9876/);
  const { apiKeys } = JSON.parse(json).pools;
  assert.equal(apiKeys.readings, "every machine");
  assert.equal(apiKeys.accounts, 2);
  assert.equal(apiKeys.ready, 1);
  assert.equal(apiKeys.unavailable, 1);
  assert.equal(apiKeys.totalBudget, 200);
  assert.equal(apiKeys.totalSpent, 25);
  assert.equal(apiKeys.totalLeft, 75);
  assert.equal(apiKeys.totalSpendPerDay, 12.5);
  assert.equal(apiKeys.totalSpentLast24h, 20);
  assert.deepEqual(apiKeys.console, { anthropic: credit });
  const { readAt, readOn, providerLimitWarning, operatorStatus, spentLast24h } = apiKeys.accountRows[1];
  assert.equal(readAt, newer.money.budget.readAt);
  assert.equal(readOn, "mini-4");
  assert.equal(providerLimitWarning, true);
  assert.equal(operatorStatus, "ready");
  assert.equal(spentLast24h, 20);
  const text = await runCli(args, deps);
  assert.match(text, /CLAUDE API KEYS \(1\)\nAnthropic credit \(Console\): \$10,144\.54 left, read 4m ago on Amir-M5/);
  assert.match(text, /team-budget.*\$25\.00.*\$75\.00.*\$12\.50\s+\$20\.00.*\$80\.00 \(above remaining budget\).*2m ago/);
  assert.doesNotMatch(text, /RAW_SECRET|9876/);
});

test("local and cluster status give each Gemini key its own billing account's reading", async t => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(homeDir, ".devcluster"));
  fs.writeFileSync(path.join(homeDir, ".devcluster", "machine"), "mini-4\n");
  const client = new FakeRedisClient({ nowMs: NOW });
  const keyPrefix = "aimgr:test:gemini-status";
  writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake:6379", keyPrefix } } });
  const store = await connectRedisStore({ client, keyPrefix });
  const provider = "gemini-api";
  const label = "gemini_fixture";
  await createApiCredential(store, { provider, label, apiKey: "AIza-synthetic-key-1234",
    gemini: { project: "example-project", billingAccount: "example-billing", googleAccount: "owner@example.test", browserProfile: "Owner One" } });
  await createApiCredential(store, { provider, label: "other_gemini", apiKey: "AIza-synthetic-key-5678",
    gemini: { project: "other-project", billingAccount: "other-billing", googleAccount: "other@example.test", browserProfile: "Owner Two" } });
  await createApiCredential(store, { provider, label: "unread_gemini", apiKey: "AIza-synthetic-key-9012",
    gemini: { project: "unread-project", billingAccount: "unread-billing", googleAccount: "unread@example.test" } });
  await createApiCredential(store, { provider: ANTHROPIC_API_PROVIDER, label: "claude_fixture",
    apiKey: "sk-ant-api03-synthetic-claude-key-5678", budget: { dollars: 70, scopeType: "workspace", scopeId: "example-workspace" } });
  const { createdAt } = await readApiCredentialRecord(store, { provider, label });
  const reading = { provider: "gemini", tier: "Paid 1", tierCap: 500, eligibleCredits: 300,
    monthSpent: 35, currency: "USD", readAt: new Date(NOW).toISOString(), readOn: "test-machine" };
  await writeGeminiReading(store, { label, createdAt, reading, projectSpend: { spent: 35, spendPerDay: 12, spendObservedHours: 3, spentLast24h: 8 } });
  const other = { ...reading, tier: "Paid 2", tierCap: 2000, monthSpent: 2000, eligibleCredits: 150 };
  const otherRecord = await readApiCredentialRecord(store, { provider, label: "other_gemini" });
  // A rate stored before rates carried their hours is not shown.
  await writeGeminiReading(store, { ...otherRecord, reading, projectSpend: { spent: 2000, spendPerDay: 453 } });
  const unread = await readApiCredentialRecord(store, { provider, label: "unread_gemini" });
  await writeGeminiReading(store, { ...unread, reading: other, projectSpend: { spent: 2000 } });
  await client.set(store.keys.apiConsoleBalance("gemini"), JSON.stringify(other));
  await client.set(store.keys.geminiConsoleBalance("example-billing"), JSON.stringify(reading));
  await client.set(store.keys.geminiConsoleBalance("other-billing"), JSON.stringify(other));
  const deps = {
    connectRedisStoreImpl: async () => store,
    nowImpl: () => NOW,
    fetchImpl: () => assert.fail("status should not refresh Gemini spend or fetch without an Anthropic admin key"),
    clusterRemoteStatusImpl: async () => '{"accounts":[]}\n' + CLAUDE_STATUS_SEPARATOR + '\n{"accounts":[]}\n',
    readLocalAgyStatusImpl: () => ({ runtime: "supported", runtimeInstalled: true, localState: "available", connections: [] }),
  };
  const run = (...args) => runCli([...args, "--home", homeDir], deps);
  for (const command of [["status"], ["cluster", "status"]]) {
    const out = await run(...command, "--json");
    const { apiKeys, agy } = JSON.parse(out).pools;
    const readings = command[0] === "status" ? "this machine" : "every machine";
    assert.equal(apiKeys.accounts, 4);
    assert.equal(apiKeys.ready, 2);
    assert.equal(apiKeys.totalSpent, 2035);
    assert.deepEqual(apiKeys.providers.gemini, {
      label: "Gemini API keys", unit: "USD", readings, accounts: 3, ready: 2, budgetSpent: 0, unavailable: 1,
      totalBudget: null, totalSpent: 2035, totalLeft: null, totalSpendPerDay: 12, totalSpentLast24h: 8,
      console: { gemini: { "example-billing": reading, "other-billing": other } },
    });
    assert.deepEqual(apiKeys.providers.anthropic, {
      label: "Claude API keys", unit: "USD", readings, accounts: 1, ready: 0, budgetSpent: 0, unavailable: 1,
      totalBudget: 70, totalSpent: null, totalLeft: null, totalSpendPerDay: null, totalSpentLast24h: null, console: {},
    });
    const row = apiKeys.accountRows.find(row => row.label === label);
    assert.equal(row.provider, provider);
    assert.equal(row.target, "agy");
    assert.equal(row.rotation, true);
    assert.equal(row.monthSpent, reading.monthSpent);
    assert.equal(row.tierCap, reading.tierCap);
    assert.equal(row.eligibleCredits, reading.eligibleCredits);
    assert.deepEqual(row.reading, reading);
    assert.equal(row.spendPerDay, 12);
    assert.equal(row.spendObservedHours, 3);
    assert.equal(agy.accounts, 0);
    assert.equal(agy.accountRows[0].kind, "api-key");
    const rowFor = label => apiKeys.accountRows.find(row => row.label === label);
    const agyFor = label => agy.accountRows.find(row => row.label === label);
    assert.deepEqual(rowFor("other_gemini").reading, other);
    assert.equal(rowFor("other_gemini").status, "limited");
    assert.equal(rowFor("other_gemini").spendPerDay, null);
    assert.equal(rowFor("unread_gemini").reading, null);
    assert.equal(rowFor("unread_gemini").status, "ready");
    assert.equal(agyFor(label).room, 93);
    assert.equal(agyFor("other_gemini").room, 0);
    assert.equal(agyFor("unread_gemini").room, null);
    assert.doesNotMatch(out, /synthetic-key|@example\.test|Owner One|Owner Two/);
    const human = await run(...command);
    assert.match(human, /CLAUDE API KEYS \(1\)/);
    assert.match(human, /GEMINI API KEYS \(3\)\nGemini \(AI Studio, example-billing\): \$300\.00 eligible GCP credits, \$35\.00 of \$500\.00/);
    assert.match(human, /Gemini \(AI Studio, other-billing\): \$150\.00 eligible GCP credits, \$2,000\.00 of \$2,000\.00/);
    assert.match(human, /unread_gemini.*spend unread/);
  }
});
