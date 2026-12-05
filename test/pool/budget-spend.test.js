import assert from "node:assert/strict";
import test from "node:test";
import { ANTHROPIC_ADMIN_PROVIDER, ANTHROPIC_API_PROVIDER } from "../../src/core/constants.js";
import { buildRedisKeys, createApiCredential, readApiCredentialRecord,
  updateApiBudgetCredential } from "../../src/coordination/redis-store.js";
import { readAnthropicBudgetSpend } from "../../src/pool/budget-spend.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";

const now = Date.parse("2026-12-04T21:15:00Z");
const adminKey = "sk-ant-admin01-synthetic-cost-report-key";
const account = { provider: ANTHROPIC_API_PROVIDER, label: "atlas" };
const budget = { dollars: 500, scopeType: "workspace", scopeId: "wrkspc_atlas", startDate: "2026-12-01" };
const fresh = { nowMs: now, hostname: "mini-4" };
const reply = (data, extra = {}) => ({ ok: true, async json() { return { data, has_more: false, ...extra }; } });
const bucket = (day, ...results) => ({ starting_at: `2026-12-0${day}T00:00:00Z`, ending_at: `2026-12-0${day + 1}T00:00:00Z`, results });
const cost = (amount, workspace_id = budget.scopeId) => ({ amount, workspace_id, currency: "USD" });

async function fixture({ admin = true, accountBudget = budget } = {}) {
  const store = { client: new FakeRedisClient(), keys: buildRedisKeys("test-budget:") };
  await createApiCredential(store, { ...account, budget: accountBudget, apiKey: "sk-ant-api03-synthetic-inference-key" });
  if (admin) await createApiCredential(store, { provider: ANTHROPIC_ADMIN_PROVIDER, apiKey: adminKey });
  return { store, record: () => readApiCredentialRecord(store, account) };
}

test("cost report pages are read with admin auth and matching workspace costs converted from decimal cents", async () => {
  const { store, record } = await fixture();
  const before = await record();
  const urls = [];
  const spend = await readAnthropicBudgetSpend(store, before, {
    ...fresh,
    async fetchImpl(url, request) {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/usage_report/messages")) return reply([]);
      urls.push(parsed);
      assert.equal(parsed.origin + parsed.pathname, "https://api.anthropic.com/v1/organizations/cost_report");
      assert.equal(parsed.searchParams.get("starting_at"), "2026-12-01T00:00:00Z");
      assert.equal(parsed.searchParams.get("ending_at"), "2026-12-04T00:00:00.000Z");
      assert.equal(parsed.searchParams.get("bucket_width"), "1d");
      assert.deepEqual(parsed.searchParams.getAll("group_by[]"), ["workspace_id"]);
      assert.deepEqual(request.headers, { "x-api-key": adminKey, "anthropic-version": "2023-06-01" });
      assert.equal(request.redirect, "error");
      return urls.length === 1
        ? reply([bucket(1, cost("50.125"), cost(50), cost(10000, "wrkspc_other")), bucket(2)], { has_more: true, next_page: "page =1" })
        : reply([bucket(3, cost(149.875), cost(5000, null))]);
    },
  });
  assert.deepEqual(urls.map(url => url.searchParams.get("page")), [null, "page =1"]);
  assert.deepEqual(spend, { spent: 2.5, currency: "USD", readAt: "2026-12-04T21:15:00.000Z", readOn: "mini-4",
    daily: [{ date: "2026-12-01", spent: 1.00125 }, { date: "2026-12-02", spent: 0 }, { date: "2026-12-03", spent: 1.49875 }],
    spendPerDay: 2.5 / 3 });
  assert.deepEqual((await record()).budget.spend, spend);
  assert.deepEqual((await record()).credential, before.credential);
});

test("Redis spend is shared for five minutes and fresh reads always call Anthropic", async () => {
  const { store, record } = await fixture();
  let reads = 0;
  const fetchImpl = async url => new URL(url).pathname.endsWith("/cost_report")
    ? reply([bucket(1, cost(++reads * 100))]) : reply([]);
  const first = await readAnthropicBudgetSpend(store, await record(), { ...fresh, fetchImpl });
  const cached = await readAnthropicBudgetSpend(store, await record(), { ...fresh, nowMs: now + 299_999, fetchImpl, hostname: "mini-2" });
  assert.deepEqual(cached, first);
  assert.equal(reads, 1);
  const expired = await readAnthropicBudgetSpend(store, await record(), { ...fresh, nowMs: now + 300_000, fetchImpl, hostname: "mini-2" });
  assert.equal(expired.spent, 2);
  assert.equal(expired.readOn, "mini-2");
  const bypassed = await readAnthropicBudgetSpend(store, await record(), { ...fresh, nowMs: now + 300_001, fresh: true, fetchImpl });
  assert.equal(bypassed.spent, 3);
  assert.equal(reads, 3);
});

test("stale fetch completion preserves the newest reading and concurrent budget changes", async () => {
  const { store, record } = await fixture();
  const before = await record();
  const first = await readAnthropicBudgetSpend(store, before, {
    ...fresh,
    async fetchImpl(url) {
      if (new URL(url).pathname.endsWith("/usage_report/messages")) return reply([]);
      await readAnthropicBudgetSpend(store, before, { ...fresh, nowMs: now + 1_000,
        fetchImpl: async nestedUrl => new URL(nestedUrl).pathname.endsWith("/cost_report") ? reply([bucket(1, cost(700))]) : reply([]) });
      await updateApiBudgetCredential(store, { ...account, createdAt: before.createdAt, action: "budget", value: 400 });
      return reply([bucket(1, cost(500))]);
    },
  });
  const after = await record();
  assert.equal(first.spent, 7);
  assert.deepEqual(after.budget.spend, first);
  assert.equal(after.budget.dollars, 400);
});

test("settled costs and paginated hourly usage combine without overlapping and use elapsed days", async () => {
  const { store, record } = await fixture({ accountBudget: { ...budget, startDate: "2026-12-04" } });
  const urls = [];
  const nowMs = Date.parse("2026-12-05T12:00:00Z");
  const spend = await readAnthropicBudgetSpend(store, await record(), {
    ...fresh, nowMs,
    async fetchImpl(url, request) {
      const parsed = new URL(url);
      urls.push(parsed);
      assert.deepEqual(request.headers, { "x-api-key": adminKey, "anthropic-version": "2023-06-01" });
      if (parsed.pathname.endsWith("/cost_report")) {
        assert.equal(parsed.searchParams.get("ending_at"), "2026-12-05T00:00:00.000Z");
        return reply([bucket(4, cost("77.5404"))]);
      }
      assert.equal(parsed.pathname, "/v1/organizations/usage_report/messages");
      assert.equal(parsed.searchParams.get("starting_at"), "2026-12-05T00:00:00.000Z");
      assert.equal(parsed.searchParams.get("ending_at"), "2026-12-05T12:00:00.000Z");
      assert.equal(parsed.searchParams.get("bucket_width"), "1h");
      assert.deepEqual(parsed.searchParams.getAll("group_by[]"), ["workspace_id", "model"]);
      if (!parsed.searchParams.has("page")) return reply([{ starting_at: "2026-12-05T01:00:00Z", results: [
        { workspace_id: budget.scopeId, model: "claude-opus-5-5-20261101", uncached_input_tokens: 1_000_000,
          output_tokens: 100_000, cache_creation: { ephemeral_5m_input_tokens: 200_000, ephemeral_1h_input_tokens: 100_000 }, cache_read_input_tokens: 500_000 },
        { workspace_id: "other", model: "unknown", uncached_input_tokens: 99_000_000 },
      ] }], { has_more: true, next_page: "next" });
      return reply([{ starting_at: "2026-12-05T02:00:00Z", results: [
        { workspace_id: budget.scopeId, model: "claude-haiku-5-5", uncached_input_tokens: 1_000_000 },
      ] }]);
    },
  });
  assert.equal(urls.length, 3);
  assert.equal(urls[2].searchParams.get("page"), "next");
  assert.equal(spend.daily[0].date, "2026-12-04");
  assert.equal(spend.daily[0].spent.toFixed(6), "0.775404");
  assert.deepEqual(spend.daily[1], { date: "2026-12-05", spent: 8 });
  assert.equal(spend.spent, 8.775404);
  assert.equal(spend.spendPerDay, 8.775404 / 1.5);
});

test("a budget starting today requests only hourly usage", async () => {
  const { store, record } = await fixture({ accountBudget: { ...budget, startDate: "2026-12-04" } });
  const spend = await readAnthropicBudgetSpend(store, await record(), {
    ...fresh,
    async fetchImpl(url) {
      const parsed = new URL(url);
      assert.equal(parsed.pathname, "/v1/organizations/usage_report/messages");
      assert.equal(parsed.searchParams.get("starting_at"), "2026-12-04T00:00:00.000Z");
      assert.equal(parsed.searchParams.get("ending_at"), "2026-12-04T22:00:00.000Z");
      return reply([{ starting_at: "2026-12-04T01:00:00Z", results: [
        { workspace_id: budget.scopeId, model: "claude-sonnet-5", output_tokens: 100_000 },
        { workspace_id: "other", model: "claude-sonnet-5", output_tokens: 10_000_000 },
      ] }]);
    },
  });
  assert.equal(spend.spent, 1);
  assert.equal(spend.spendPerDay, 1 / (21.25 / 24));
});

test("cost-report failures are specific, redacted, and leave previously saved spend intact", async () => {
  const { store, record } = await fixture();
  const before = await readAnthropicBudgetSpend(store, await record(), { ...fresh, fetchImpl: async () => reply([]) });
  assert.equal(before.spent, 0);
  assert.equal(before.spendPerDay, 0);
  for (const [fetchImpl, message] of [
    [async () => { throw new Error(adminKey); }, /cost report request failed/],
    [async () => ({ ok: false, status: 403, json() { throw new Error(adminKey); } }), /HTTP 403/],
    [async () => ({ ok: true, json() { throw new Error(adminKey); } }), /invalid JSON/],
    [async () => reply(null), /invalid page/],
    [async () => reply([{}]), /invalid daily bucket/],
    [async () => reply([bucket(1, cost(""))]), /invalid USD amount/],
    [async () => reply([], { has_more: true, next_page: "repeated" }), /invalid pagination cursor/],
  ]) {
    await assert.rejects(readAnthropicBudgetSpend(store, await record(), { ...fresh, fresh: true, fetchImpl }), error => {
      assert.match(error.message, message);
      assert.ok(!error.message.includes(adminKey));
      return true;
    });
  }
  assert.deepEqual((await record()).budget.spend, before);
});

test("missing admin key and unsupported scope fail before any HTTP request", async () => {
  const { store, record } = await fixture({ admin: false });
  const before = await record();
  const fetchImpl = () => assert.fail("should not read spend");
  await assert.rejects(readAnthropicBudgetSpend(store, before, { ...fresh, fetchImpl }), /aim keys admin anthropic/);
  await assert.rejects(readAnthropicBudgetSpend(store, {
    ...before, budget: { ...before.budget, scopeType: "project" },
  }, { ...fresh, fetchImpl }), /requires a workspace scope/);
});
