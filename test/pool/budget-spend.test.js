import assert from "node:assert/strict";
import test from "node:test";
import { ANTHROPIC_ADMIN_PROVIDER, ANTHROPIC_API_PROVIDER } from "../../src/core/constants.js";
import { buildRedisKeys, createApiCredential, readApiCredentialRecord,
  updateApiBudgetCredential } from "../../src/coordination/redis-store.js";
import { readAnthropicBudgetSpend, readGeminiSpend } from "../../src/pool/budget-spend.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";

const now = Date.parse("2026-12-04T21:15:00Z");
const adminKey = "sk-ant-admin01-synthetic-cost-report-key";
const account = { provider: ANTHROPIC_API_PROVIDER, label: "atlas" };
const budget = { dollars: 500, scopeType: "workspace", scopeId: "wrkspc_atlas", startDate: "2026-12-01" };
const fresh = { nowMs: now, hostname: "mini-4" };
const reply = (data, extra = {}) => ({ ok: true, async json() { return { data, has_more: false, ...extra }; } });
const bucket = (day, ...results) => ({ starting_at: `2026-12-0${day}T00:00:00Z`, results });
const cost = (amount, workspace_id = budget.scopeId) => ({ amount, workspace_id, currency: "USD" });
const usage = (overrides = {}) => ({
  workspace_id: budget.scopeId, model: "claude-fable-5-2", speed: "standard",
  uncached_input_tokens: 6152, cache_read_input_tokens: 49609428, output_tokens: 121743,
  cache_creation: { ephemeral_5m_input_tokens: 2163600, ephemeral_1h_input_tokens: 1500 },
  server_tool_use: { web_search_requests: 3 },
  ...overrides,
});
const isUsageReport = (url) => new URL(url).pathname.endsWith("/usage_report/messages");

async function fixture({ admin = true, startDate = budget.startDate } = {}) {
  const store = { client: new FakeRedisClient(), keys: buildRedisKeys("test-budget:") };
  await createApiCredential(store, { ...account, budget: { ...budget, startDate }, apiKey: "sk-ant-api03-synthetic-inference-key" });
  if (admin) await createApiCredential(store, { provider: ANTHROPIC_ADMIN_PROVIDER, apiKey: adminKey });
  return { store, record: () => readApiCredentialRecord(store, account) };
}

test("finished UTC days use the daily cost report and today uses priced hourly usage", async () => {
  const { store, record } = await fixture();
  const before = await record();
  const urls = [];
  const spend = await readAnthropicBudgetSpend(store, before, {
    ...fresh,
    async fetchImpl(url, request) {
      const parsed = new URL(url);
      urls.push(parsed);
      assert.deepEqual(request.headers, { "x-api-key": adminKey, "anthropic-version": "2023-06-01" });
      assert.equal(request.redirect, "error");
      if (isUsageReport(url)) {
        assert.equal(parsed.origin, "https://api.anthropic.com");
        assert.equal(parsed.searchParams.get("starting_at"), "2026-12-03T21:00:00Z");
        assert.equal(parsed.searchParams.get("bucket_width"), "1h");
        assert.deepEqual(parsed.searchParams.getAll("group_by[]"), ["workspace_id", "model", "speed"]);
        assert.equal(parsed.searchParams.get("limit"), "168");
        return parsed.searchParams.has("page")
          ? reply([bucket(4, usage({ workspace_id: "wrkspc_other", model: "unknown", speed: "fast" }))])
          : reply([bucket(4, usage())], { has_more: true, next_page: "hourly 2" });
      }
      assert.equal(parsed.origin + parsed.pathname, "https://api.anthropic.com/v1/organizations/cost_report");
      assert.equal(parsed.searchParams.get("starting_at"), "2026-12-01T00:00:00Z");
      assert.equal(parsed.searchParams.get("bucket_width"), "1d");
      assert.deepEqual(parsed.searchParams.getAll("group_by[]"), ["workspace_id"]);
      return urls.length === 1
        ? reply([bucket(1, cost("50.125"), cost(50), cost(10000, "wrkspc_other")), bucket(2)], { has_more: true, next_page: "page =1" })
        : reply([bucket(3, cost(149.875), cost(5000, null))]);
    },
  });
  assert.deepEqual(urls.map(url => url.searchParams.get("page")), [null, "page =1", null, "hourly 2"]);
  assert.deepEqual(spend.daily.slice(0, 3),
    [{ date: "2026-12-01", spent: 1.00125 }, { date: "2026-12-02", spent: 0 }, { date: "2026-12-03", spent: 1.49875 }]);
  // Input $0.049216, cache read $9.9218856, 5m write $21.636, 1h write $0.024,
  // output $4.86972, and three web searches $0.03, for $36.5308216 today.
  assert.equal(spend.daily[3].date, "2026-12-04");
  assert.ok(Math.abs(spend.daily[3].spent - 36.5308216) < 1e-10);
  assert.ok(Math.abs(spend.spent - 39.0308216) < 1e-10);
  assert.equal(spend.spendPerDay, spend.spent / 4);
  assert.ok(Math.abs(spend.spentLast24h - 36.5308216) < 1e-10);
  assert.equal(spend.currency, "USD");
  assert.equal(spend.readAt, "2026-12-04T21:15:00.000Z");
  assert.equal(spend.readOn, "mini-4");
  assert.deepEqual((await record()).budget.spend, spend);
  assert.deepEqual((await record()).credential, before.credential);
});

test("yesterday's hours count toward the last 24 hours even after the daily report includes it", async () => {
  const { store, record } = await fixture();
  const hour = usage({
    model: "claude-opus-5", speed: null, uncached_input_tokens: 1_000_000,
    cache_read_input_tokens: 0, output_tokens: 0, cache_creation: {}, server_tool_use: {},
  });
  let finalized = false;
  const fetchImpl = async (url) => {
    if (isUsageReport(url)) {
      assert.equal(new URL(url).searchParams.get("starting_at"), finalized ? "2026-12-03T02:00:00Z" : "2026-12-03T00:00:00Z");
      return reply([
        ...(finalized ? [] : [bucket(3, hour)]),
        { starting_at: "2026-12-03T02:00:00Z", results: [hour] },
        bucket(4, hour),
      ]);
    }
    return reply([bucket(1, cost(100)), bucket(2), ...(finalized ? [bucket(3, cost(350))] : [])]);
  };
  const read = async (minute) => readAnthropicBudgetSpend(store, await record(), {
    ...fresh, fresh: true, nowMs: Date.parse(`2026-12-04T02:${minute}:00Z`), fetchImpl,
  });
  const provisional = await read("05");
  assert.deepEqual(provisional.daily.map(({ spent }) => spent), [1, 0, 10, 5]);
  assert.equal(provisional.spentLast24h, 10);
  finalized = true;
  const final = await read("15");
  assert.deepEqual(final.daily.map(({ spent }) => spent), [1, 0, 3.5, 5]);
  assert.equal(final.spentLast24h, 10);
});

test("an account starting today uses only the hourly usage report", async () => {
  const { store, record } = await fixture({ startDate: "2026-12-04" });
  const urls = [];
  const spend = await readAnthropicBudgetSpend(store, await record(), {
    ...fresh,
    fetchImpl: async (url) => {
      urls.push(url);
      return isUsageReport(url) ? reply([bucket(4, usage())]) : { ok: false, status: 400 };
    },
  });
  assert.equal(urls.length, 1);
  assert.ok(isUsageReport(urls[0]));
  assert.equal(new URL(urls[0]).searchParams.get("starting_at"), "2026-12-03T21:00:00Z");
  assert.deepEqual(spend.daily, [{ date: "2026-12-04", spent: spend.spent }]);
  assert.ok(Math.abs(spend.spent - 36.5308216) < 1e-10);
  assert.ok(Math.abs(spend.spentLast24h - 36.5308216) < 1e-10);
});

test("unknown models and fast-mode usage fail without recording a partial spend reading", async () => {
  const { store, record } = await fixture();
  for (const [overrides, unpriced, nowMs] of [
    [{ model: "claude-unknown" }, "claude-unknown (standard)", now],
    [{ speed: "fast" }, "claude-fable-5-2 (fast)", now + 300_000],
  ]) {
    await assert.rejects(readAnthropicBudgetSpend(store, await record(), {
      ...fresh, nowMs,
      fetchImpl: async (url) => isUsageReport(url) ? reply([bucket(4, usage(overrides))]) : reply([bucket(1, cost(100))]),
    }), { message: `Anthropic's usage report has usage on ${unpriced}, which AI Manager has no price for.` });
    assert.equal((await record()).budget.spend, null);
  }
});

test("Opus and Sonnet 5.6 hourly spend use their confirmed standard rates", async () => {
  for (const [model, expected] of [
    ["claude-opus-5-5", 37.2], ["claude-opus-5-6", 37.2],
    ["claude-sonnet-5-5", 18.6], ["claude-sonnet-5-6", 18.6],
  ]) {
    const { store, record } = await fixture({ startDate: "2026-12-04" });
    const spend = await readAnthropicBudgetSpend(store, await record(), {
      ...fresh,
      fetchImpl: async () => reply([bucket(4, usage({
        model, uncached_input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000,
        cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 },
        server_tool_use: {},
      }))]),
    });
    assert.equal(spend.spent, expected, model);
    assert.equal(spend.spentLast24h, expected, model);
  }
});

test("Redis spend is shared for five minutes and fresh reads always call Anthropic", async () => {
  const { store, record } = await fixture();
  let reads = 0;
  const fetchImpl = async (url) => isUsageReport(url) ? reply([]) : reply([bucket(1, cost(++reads * 100))]);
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

test("one machine reads a key's spend per five minutes and the others keep the last reading", async () => {
  const { store, record } = await fixture();
  let reads = 0;
  const fetchImpl = async (url) => isUsageReport(url) ? reply([]) : reply([bucket(1, cost(++reads * 100))]);
  const first = await readAnthropicBudgetSpend(store, await record(), { ...fresh, fetchImpl });
  const stale = await record();
  const [a, b] = await Promise.all([
    readAnthropicBudgetSpend(store, stale, { ...fresh, nowMs: now + 300_000, fetchImpl, hostname: "mini-2" }),
    readAnthropicBudgetSpend(store, stale, { ...fresh, nowMs: now + 300_000, fetchImpl, hostname: "mini-3" }),
  ]);
  assert.equal(reads, 2, "only one of the two machines asked Anthropic");
  assert.deepEqual([a.spent, b.spent].sort(), [first.spent, 2].sort());
});

test("a rate limit holds every machine off until Anthropic's retry time and keeps the last reading", async () => {
  const { store, record } = await fixture();
  const first = await readAnthropicBudgetSpend(store, await record(), {
    ...fresh, fetchImpl: async (url) => isUsageReport(url) ? reply([]) : reply([bucket(1, cost(100))]),
  });
  let calls = 0;
  const limited = async () => {
    calls++;
    return { ok: false, status: 429, headers: new Headers({ "retry-after": "1475" }) };
  };
  const kept = await readAnthropicBudgetSpend(store, await record(), { ...fresh, nowMs: now + 300_000, fetchImpl: limited });
  assert.deepEqual(kept, first);
  assert.equal(calls, 1);
  for (const nowMs of [now + 600_000, now + 300_000 + 1_474_000]) {
    assert.deepEqual(await readAnthropicBudgetSpend(store, await record(), { ...fresh, nowMs, fetchImpl: limited }), first);
  }
  assert.equal(calls, 1, "nobody asked again before the retry time");
  const after = await readAnthropicBudgetSpend(store, await record(), {
    ...fresh, nowMs: now + 300_000 + 1_500_000,
    fetchImpl: async (url) => isUsageReport(url) ? reply([]) : reply([bucket(1, cost(400))]),
  });
  assert.equal(after.spent, 4);
});

test("stale fetch completion preserves the newest reading and concurrent budget changes", async () => {
  const { store, record } = await fixture();
  const before = await record();
  const first = await readAnthropicBudgetSpend(store, before, {
    ...fresh,
    async fetchImpl(url) {
      if (isUsageReport(url)) return reply([]);
      await readAnthropicBudgetSpend(store, before, { ...fresh, nowMs: now + 1_000, fresh: true,
        fetchImpl: async (nextUrl) => isUsageReport(nextUrl) ? reply([]) : reply([bucket(1, cost(700))]) });
      await updateApiBudgetCredential(store, { ...account, createdAt: before.createdAt, action: "budget", value: 400 });
      return reply([bucket(1, cost(500))]);
    },
  });
  const after = await record();
  assert.equal(first.spent, 7);
  assert.deepEqual(after.budget.spend, first);
  assert.equal(after.budget.dollars, 400);
});

test("cost-report failures are specific, redacted, and leave previously saved spend intact", async () => {
  const { store, record } = await fixture();
  const before = await readAnthropicBudgetSpend(store, await record(), { ...fresh, fetchImpl: async () => reply([]) });
  assert.equal(before.spent, 0);
  assert.equal(before.spendPerDay, 0);
  assert.equal(before.spentLast24h, 0);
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

test("Gemini spend gets a rate only once its readings span an hour, measured over the trailing day", () => {
  const at = ms => new Date(Date.parse("2026-12-11T16:00:00Z") + ms).toISOString();
  const first = readGeminiSpend({ spent: 0 }, null, at(0));
  assert.equal(first.spendPerDay, null);
  // Two readings 80 seconds apart, with spend rising 42 cents, give no rate.
  const close = readGeminiSpend({ spent: 0.42 }, first, at(80_000));
  assert.equal(close.spendPerDay, null);
  assert.equal(close.spendObservedHours, null);
  const hour = readGeminiSpend({ spent: 1 }, close, at(3_600_000));
  assert.equal(hour.spendPerDay, 24);
  assert.equal(hour.spendObservedHours, 1);
  // A day later the rate runs from the reading at the start of the trailing day.
  const day = readGeminiSpend({ spent: 7 }, hour, at(25 * 3_600_000));
  assert.equal(day.spendPerDay, 6);
  assert.equal(day.spendObservedHours, 24);
  assert.equal(day.spentLast24h, 6);
});
