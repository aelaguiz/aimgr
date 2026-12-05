import assert from "node:assert/strict";
import test from "node:test";
import { ANTHROPIC_ADMIN_PROVIDER, OPENAI_ADMIN_PROVIDER, OPENAI_API_PROVIDER } from "../../src/core/constants.js";
import {
  buildRedisKeys,
  createApiCredential,
  readApiCredentialRecord,
  updateApiBudgetCredential,
} from "../../src/coordination/redis-store.js";
import { readOpenAiBudgetSpend } from "../../src/pool/budget-spend.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";

const nowMs = Date.parse("2026-12-04T21:15:00Z");
const options = { nowMs, hostname: "mini-4" };
const adminKey = "sk-admin-synthetic-cost-report-key";
const apiKey = "sk-proj-synthetic-inference-key";
const account = { provider: OPENAI_API_PROVIDER, label: "atlas" };
const budget = { dollars: 500, scopeType: "project", scopeId: "proj_atlas", startDate: "2026-12-01" };

function reply(data, pagination = {}) {
  return { ok: true, async json() { return { data, has_more: false, next_page: null, ...pagination }; } };
}

function bucket(date, ...results) {
  return { start_time: Date.parse(`${date}T00:00:00Z`) / 1000, results };
}

function cost(value, { projectId = budget.scopeId, currency = "usd" } = {}) {
  return { project_id: projectId, amount: { value, currency } };
}

async function fixture({ admin = true } = {}) {
  const store = { client: new FakeRedisClient(), keys: buildRedisKeys("test-openai-budget:") };
  await createApiCredential(store, { ...account, budget, apiKey });
  if (admin) await createApiCredential(store, { provider: OPENAI_ADMIN_PROVIDER, apiKey: adminKey });
  return { store, record: () => readApiCredentialRecord(store, account) };
}

test("OpenAI costs use the default admin key, page through UTC buckets, and sum dollars for the selected project", async () => {
  const { store, record } = await fixture();
  await createApiCredential(store, { provider: ANTHROPIC_ADMIN_PROVIDER, apiKey: "sk-ant-admin01-synthetic-other-key" });
  const before = await record();
  const cursors = [];
  const spend = await readOpenAiBudgetSpend(store, before, {
    ...options,
    async fetchImpl(url, request) {
      const parsed = new URL(url);
      assert.equal(parsed.origin + parsed.pathname, "https://api.openai.com/v1/organization/costs");
      assert.equal(parsed.searchParams.get("start_time"), String(Date.parse("2026-12-01T00:00:00Z") / 1000));
      assert.equal(parsed.searchParams.get("bucket_width"), "1d");
      assert.deepEqual(parsed.searchParams.getAll("group_by"), ["project_id"]);
      assert.deepEqual(request.headers, { Authorization: `Bearer ${adminKey}` });
      assert.equal(request.method ?? "GET", "GET");
      assert.equal(request.redirect, "error");
      cursors.push(parsed.searchParams.get("page"));
      return cursors.length === 1
        ? reply([
          bucket("2026-12-02"),
          bucket("2026-12-01", cost(2.125), cost(0.125, { currency: "uSd" }), cost(300, { projectId: "proj_other" })),
        ], { has_more: true, next_page: "page with + & =" })
        : reply([bucket("2026-12-03", cost(1.5, { currency: "USD" }), cost(500, { projectId: null }),
          { amount: { value: 500, currency: "usd" } })]);
    },
  });
  assert.deepEqual(cursors, [null, "page with + & ="]);
  assert.deepEqual(spend, {
    spent: 3.75, currency: "USD", readAt: "2026-12-04T21:15:00.000Z", readOn: "mini-4",
    daily: [{ date: "2026-12-01", spent: 2.25 }, { date: "2026-12-02", spent: 0 }, { date: "2026-12-03", spent: 1.5 }],
    spendPerDay: 1.25,
  });
  const after = await record();
  assert.deepEqual(after.budget.spend, spend);
  assert.deepEqual(after.credential, before.credential);
});

test("OpenAI spend uses the shared five-minute cache and fresh reads bypass it", async () => {
  const { store, record } = await fixture();
  let calls = 0;
  const fetchImpl = async () => reply([bucket(budget.startDate, cost(++calls))]);
  const read = async (overrides = {}) => readOpenAiBudgetSpend(store, await record(), { ...options, fetchImpl, ...overrides });
  const first = await read();
  assert.equal(first.spent, 1);
  assert.deepEqual(await read({ nowMs: nowMs + 299_999, hostname: "mini-2" }), first);
  assert.equal(calls, 1);
  const expired = await read({ nowMs: nowMs + 300_000, hostname: "mini-2" });
  assert.equal(expired.spent, 2);
  assert.equal(expired.readOn, "mini-2");
  const bypassed = await read({ nowMs: nowMs + 300_001, fresh: true });
  assert.equal(bypassed.spent, 3);
  assert.equal(bypassed.readOn, "mini-4");
  assert.equal(calls, 3);
});

test("a concurrent OpenAI spend refresh preserves a newer Redis reading and an edited budget", async () => {
  const { store, record } = await fixture();
  const before = await record();
  const spend = await readOpenAiBudgetSpend(store, before, {
    ...options,
    async fetchImpl() {
      await readOpenAiBudgetSpend(store, before, {
        ...options, nowMs: nowMs + 1000, fresh: true, fetchImpl: async () => reply([bucket(budget.startDate, cost(23))]),
      });
      await updateApiBudgetCredential(store, { ...account, createdAt: before.createdAt, action: "budget", value: 400 });
      return reply([bucket(budget.startDate, cost(12))]);
    },
  });
  const after = await record();
  assert.equal(spend.spent, 23);
  assert.deepEqual(after.budget.spend, spend);
  assert.equal(after.budget.dollars, 400);
});

test("invalid OpenAI cost reports leave the saved reading intact and omit private error details", async () => {
  const { store, record } = await fixture();
  const empty = await readOpenAiBudgetSpend(store, await record(), { ...options, fetchImpl: async () => reply([]) });
  assert.deepEqual(empty, {
    daily: [], spent: 0, spendPerDay: 0, currency: "USD", readAt: "2026-12-04T21:15:00.000Z", readOn: "mini-4",
  });
  const unchanged = await record();
  const failures = [
    [async () => { throw new Error(adminKey); }, /cost report request failed/],
    [async () => ({ ok: false, status: 403, json() { throw new Error(adminKey); } }), /HTTP 403/],
    [async () => ({ ok: false, status: adminKey }), /invalid response/],
    [async () => ({ ok: true, json() { throw new Error(adminKey); } }), /invalid JSON/],
    [async () => reply(null), /invalid page/],
    [async () => reply([], { has_more: "false" }), /invalid page/],
    [async () => reply([{ start_time: 1e15, results: [] }]), /invalid daily bucket/],
    [async () => reply([{ start_time: "1796083200", results: [] }]), /invalid daily bucket/],
    [async () => reply([{ start_time: 1796083200, results: null }]), /invalid daily bucket/],
    [async () => reply([bucket(budget.startDate, cost("5"))]), /invalid USD amount/],
    [async () => reply([bucket(budget.startDate, cost(-5))]), /invalid USD amount/],
    [async () => reply([bucket(budget.startDate, cost(5, { currency: "eur" }))]), /invalid USD amount/],
    [async () => reply([], { has_more: true }), /invalid pagination cursor/],
    [async () => reply([], { has_more: true, next_page: " \t" }), /invalid pagination cursor/],
  ];
  for (const [fetchImpl, message] of failures) {
    await assert.rejects(readOpenAiBudgetSpend(store, unchanged, { ...options, fresh: true, fetchImpl }), error => {
      assert.match(error.message, message);
      assert.ok(!error.message.includes(adminKey));
      return true;
    });
  }
  const pages = [];
  await assert.rejects(readOpenAiBudgetSpend(store, unchanged, {
    ...options,
    fresh: true,
    async fetchImpl(url) {
      pages.push(new URL(url).searchParams.get("page"));
      return reply([bucket(budget.startDate, cost(23))], { has_more: true, next_page: adminKey });
    },
  }), { message: "OpenAI's cost report returned an invalid pagination cursor." });
  assert.deepEqual(pages, [null, adminKey]);
  assert.deepEqual((await record()).budget.spend, empty);
});

test("OpenAI spend validates the provider, project scope, and admin key before requesting costs", async () => {
  const { store, record } = await fixture({ admin: false });
  const before = await record();
  const fetchImpl = () => assert.fail("should not request costs");
  await assert.rejects(readOpenAiBudgetSpend(store, before, { ...options, fetchImpl }), /aim keys admin openai/);
  await assert.rejects(readOpenAiBudgetSpend(store, {
    ...before, provider: "openai-codex",
  }, { ...options, fetchImpl }), /requires an OpenAI API budget account/);
  await assert.rejects(readOpenAiBudgetSpend(store, {
    ...before, budget: { ...before.budget, scopeType: "workspace" },
  }, { ...options, fetchImpl }), /requires a project scope/);
});
