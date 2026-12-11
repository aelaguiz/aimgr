import os from "node:os";
import {
  ANTHROPIC_ADMIN_PROVIDER,
  ANTHROPIC_API_PROVIDER,
  OPENAI_ADMIN_PROVIDER,
  OPENAI_API_PROVIDER,
} from "../core/constants.js";
import { readApiCredentialRecord, writeApiBudgetSpend } from "../coordination/redis-store.js";
import { API_ADMIN_LABEL, normalizeApiBudget, normalizeApiKey } from "../providers/api-budget.js";
import { ANTHROPIC_PRICES } from "./anthropic-prices.js";

const SPEND_CACHE_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const ANTHROPIC_COST_REPORT_URL = "https://api.anthropic.com/v1/organizations/cost_report";
const ANTHROPIC_USAGE_REPORT_URL = "https://api.anthropic.com/v1/organizations/usage_report/messages";
const OPENAI_COST_REPORT_URL = "https://api.openai.com/v1/organization/costs";

async function readCostPage(url, headers, report, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error(`${report} request failed.`);
  }
  // Request errors and response bodies may echo credentials or opaque cursors.
  if (!response?.ok) {
    const status = response?.status;
    if (Number.isInteger(status) && status >= 100 && status <= 599) {
      const error = new Error(`${report} returned HTTP ${status}.`);
      const retryAfter = Number(response.headers?.get?.("retry-after"));
      if (status === 429 && Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = retryAfter * 1000;
      throw error;
    }
    throw new Error(`${report} returned an invalid response.`);
  }
  let page;
  try { page = await response.json(); }
  catch { throw new Error(`${report} returned invalid JSON.`); }
  if (!Array.isArray(page?.data) || typeof page.has_more !== "boolean") {
    throw new Error(`${report} returned an invalid page.`);
  }
  return page;
}

async function* readCostBuckets(url, headers, report, fetchImpl) {
  const cursors = new Set();
  while (true) {
    const page = await readCostPage(url.toString(), headers, report, fetchImpl);
    yield* page.data;
    if (!page.has_more) return;
    if (typeof page.next_page !== "string" || !page.next_page.trim() || cursors.has(page.next_page)) {
      throw new Error(`${report} returned an invalid pagination cursor.`);
    }
    cursors.add(page.next_page);
    url.searchParams.set("page", page.next_page);
  }
}

function summarizeCostBuckets(dailyTotals, unitsPerDollar = 1) {
  const daily = [...dailyTotals.keys()].sort().map(date => ({ date, spent: dailyTotals.get(date) / unitsPerDollar }));
  const spent = [...dailyTotals.values()].reduce((sum, amount) => sum + amount, 0) / unitsPerDollar;
  return { daily, spent, spendPerDay: daily.length ? spent / daily.length : 0 };
}

function priceAnthropicUsage(result) {
  const { model, speed, cache_creation, server_tool_use } = result;
  if (!Object.hasOwn(ANTHROPIC_PRICES, model) || (speed !== "standard" && speed !== null)) {
    throw new Error(`Anthropic's usage report has usage on ${model} (${speed}), which AI Manager has no price for.`);
  }
  const [input, output, read, write5m, write1h] = ANTHROPIC_PRICES[model];
  const tokenCost = result.uncached_input_tokens * input
    + result.output_tokens * output
    + result.cache_read_input_tokens * read
    + (cache_creation?.ephemeral_5m_input_tokens ?? 0) * write5m
    + (cache_creation?.ephemeral_1h_input_tokens ?? 0) * write1h;
  return tokenCost / 1_000_000 + (server_tool_use?.web_search_requests ?? 0) * 0.01;
}

async function readWorkspaceCosts({ budget, adminKey, fetchImpl, nowMs }) {
  const start = Date.parse(budget.startDate);
  const today = Date.parse(new Date(nowMs).toISOString().slice(0, 10));
  const dailyCents = new Map();
  const headers = { "x-api-key": adminKey, "anthropic-version": "2023-06-01" };
  if (start < today) {
    const url = new URL(ANTHROPIC_COST_REPORT_URL);
    url.searchParams.set("starting_at", `${budget.startDate}T00:00:00Z`);
    url.searchParams.set("bucket_width", "1d");
    url.searchParams.set("group_by[]", "workspace_id");
    for await (const bucket of readCostBuckets(url, headers, "Anthropic's cost report", fetchImpl)) {
      if (!Number.isFinite(Date.parse(bucket?.starting_at)) || !Array.isArray(bucket.results)) {
        throw new Error("Anthropic's cost report returned an invalid daily bucket.");
      }
      const date = new Date(bucket.starting_at).toISOString().slice(0, 10);
      let cents = dailyCents.get(date) ?? 0;
      for (const result of bucket.results) {
        if (result?.workspace_id !== budget.scopeId) continue;
        const amount = result.amount;
        const numeric = typeof amount === "number" || (typeof amount === "string" && amount.trim())
          ? Number(amount) : NaN;
        if (result.currency !== "USD" || !Number.isFinite(numeric) || numeric < 0) {
          throw new Error("Anthropic's cost report returned an invalid USD amount.");
        }
        cents += numeric;
      }
      dailyCents.set(date, cents);
    }
  }

  const last24hStart = Math.floor((nowMs - DAY_MS) / HOUR_MS) * HOUR_MS;
  let usageStart = last24hStart;
  const uncovered = new Set();
  for (let day = start; day <= today; day += DAY_MS) {
    const date = new Date(day).toISOString().slice(0, 10);
    if (dailyCents.has(date)) continue;
    uncovered.add(date);
    dailyCents.set(date, 0);
    usageStart = Math.min(usageStart, day);
  }

  const usageUrl = new URL(ANTHROPIC_USAGE_REPORT_URL);
  usageUrl.searchParams.set("starting_at", `${new Date(usageStart).toISOString().slice(0, 19)}Z`);
  usageUrl.searchParams.set("bucket_width", "1h");
  for (const group of ["workspace_id", "model", "speed"]) usageUrl.searchParams.append("group_by[]", group);
  usageUrl.searchParams.set("limit", "168");
  let spentLast24h = 0;
  for await (const bucket of readCostBuckets(usageUrl, headers, "Anthropic's usage report", fetchImpl)) {
    const hour = Date.parse(bucket?.starting_at);
    if (!Number.isFinite(hour) || !Array.isArray(bucket.results)) {
      throw new Error("Anthropic's usage report returned an invalid hourly bucket.");
    }
    const date = new Date(hour).toISOString().slice(0, 10);
    const needsDailyCost = uncovered.has(date);
    const inLast24h = hour >= last24hStart;
    if (!needsDailyCost && !inLast24h) continue;
    for (const result of bucket.results) {
      if (result?.workspace_id !== budget.scopeId) continue;
      const dollars = priceAnthropicUsage(result);
      if (needsDailyCost) dailyCents.set(date, dailyCents.get(date) + dollars * 100);
      if (inLast24h) spentLast24h += dollars;
    }
  }
  return { ...summarizeCostBuckets(dailyCents, 100), spentLast24h };
}

async function readProjectCosts({ budget, adminKey, fetchImpl }) {
  const url = new URL(OPENAI_COST_REPORT_URL);
  url.searchParams.set("start_time", String(Date.parse(`${budget.startDate}T00:00:00Z`) / 1000));
  url.searchParams.set("bucket_width", "1d");
  url.searchParams.set("group_by", "project_id");
  const headers = { Authorization: `Bearer ${adminKey}` };
  const dailyDollars = new Map();
  for await (const bucket of readCostBuckets(url, headers, "OpenAI's cost report", fetchImpl)) {
    const startTime = bucket?.start_time;
    const start = new Date(Number.isSafeInteger(startTime) ? startTime * 1000 : NaN);
    if (!Number.isFinite(start.getTime()) || !Array.isArray(bucket.results)) {
      throw new Error("OpenAI's cost report returned an invalid daily bucket.");
    }
    const date = start.toISOString().slice(0, 10);
    let dollars = dailyDollars.get(date) ?? 0;
    for (const result of bucket.results) {
      if (result?.project_id !== budget.scopeId) continue;
      const { currency, value } = result.amount ?? {};
      if (typeof currency !== "string" || currency.toUpperCase() !== "USD" || !Number.isFinite(value) || value < 0) {
        throw new Error("OpenAI's cost report returned an invalid USD amount.");
      }
      dollars += value;
    }
    dailyDollars.set(date, dollars);
  }
  return summarizeCostBuckets(dailyDollars);
}

async function readBudgetSpend(store, record, budget, { adminProvider, missingAdminMessage, readCosts }, {
  fresh = false, fetchImpl = globalThis.fetch, nowMs = Date.now(), hostname = os.hostname(),
} = {}) {
  const age = nowMs - Date.parse(budget.spend?.readAt);
  if (!fresh && age >= 0 && age < SPEND_CACHE_MS) return budget.spend;

  // One machine reads the provider per five-minute window, and a rate limit holds every machine off until its retry
  // time. Anthropic allows the admin key 90 report requests an hour; on December 5, 2026 twelve Macs retrying on
  // every status call after one 429 kept it spent, and the key showed no spend at all. The rest keep the last reading.
  const { provider, label } = record;
  const holdKey = store.keys.apiSpendHold({ provider, label });
  if (!fresh) {
    const heldUntil = Date.parse(await store.client.get(holdKey));
    const window = Math.floor(nowMs / SPEND_CACHE_MS);
    const claimed = !(heldUntil > nowMs) && await store.client.set(
      store.keys.apiSpendRead({ provider, label, window }), new Date(nowMs).toISOString(),
      { condition: "NX", expiration: { type: "PX", value: 2 * SPEND_CACHE_MS } });
    if (!claimed) {
      if (budget.spend) return budget.spend;
      throw new Error("Spend is being read on another machine, or the provider asked to wait.");
    }
  }
  let costs;
  try {
    const admin = await readApiCredentialRecord(store, { provider: adminProvider, label: API_ADMIN_LABEL });
    if (!admin?.credential?.apiKey) throw new Error(missingAdminMessage);
    const adminKey = normalizeApiKey(admin.credential.apiKey, adminProvider);
    costs = await readCosts({ budget, adminKey, fetchImpl, nowMs });
  } catch (error) {
    if (error.retryAfterMs) {
      await store.client.set(holdKey, new Date(nowMs + error.retryAfterMs).toISOString(),
        { expiration: { type: "PX", value: error.retryAfterMs } });
    }
    if (!fresh && budget.spend) return budget.spend;
    throw error;
  }
  const spend = { ...costs, currency: "USD", readAt: new Date(nowMs).toISOString(), readOn: hostname };
  const outcome = await writeApiBudgetSpend(store, {
    provider: record.provider, label: record.label, createdAt: record.createdAt, budget, spend,
  });
  if (!outcome.ok) {
    throw new Error("The API budget account changed while reading spend. Retry with its current budget.");
  }
  return outcome.spend ?? spend;
}

export async function readAnthropicBudgetSpend(store, record, options) {
  if (record?.provider !== ANTHROPIC_API_PROVIDER) throw new Error("Anthropic spend requires an Anthropic API budget account.");
  const budget = normalizeApiBudget(record.budget);
  if (budget.scopeType !== "workspace") throw new Error("Anthropic spend requires a workspace scope.");
  return readBudgetSpend(store, record, budget, {
    adminProvider: ANTHROPIC_ADMIN_PROVIDER,
    missingAdminMessage: "Anthropic spend requires an admin key. Store it with `aim keys admin anthropic`.",
    readCosts: readWorkspaceCosts,
  }, options);
}

export async function readOpenAiBudgetSpend(store, record, options) {
  if (record?.provider !== OPENAI_API_PROVIDER) throw new Error("OpenAI spend requires an OpenAI API budget account.");
  const budget = normalizeApiBudget(record.budget);
  if (budget.scopeType !== "project") throw new Error("OpenAI spend requires a project scope.");
  return readBudgetSpend(store, record, budget, {
    adminProvider: OPENAI_ADMIN_PROVIDER,
    missingAdminMessage: "OpenAI spend requires an admin key. Store it with `aim keys admin openai`.",
    readCosts: readProjectCosts,
  }, options);
}

// AI Studio reports cumulative monthly project spend. Retain the observations
// needed to calculate the latest pace and trailing day without inventing a
// zero or a daily cost when there is no comparable reading.
export function readGeminiSpend(project, previous, readAt) {
  const now = Date.parse(readAt);
  const samples = (previous?.samples ?? []).filter(sample =>
    sample.readAt.slice(0, 7) === readAt.slice(0, 7) && sample.spent <= project.spent);
  const cutoff = now - DAY_MS;
  const baseline = samples.findLast(sample => Date.parse(sample.readAt) <= cutoff);
  // Measure from the trailing day's first reading, once the readings span an
  // hour: two readings minutes apart turn a few cents into a daily rate.
  const first = baseline ?? samples[0];
  const span = first ? now - Date.parse(first.readAt) : 0;
  const spendPerDay = span >= HOUR_MS ? (project.spent - first.spent) * DAY_MS / span : null;
  const spendObservedHours = spendPerDay === null ? null : span / HOUR_MS;
  const spentLast24h = baseline ? Math.round((project.spent - baseline.spent) * 100) / 100 : null;
  return {
    ...project, spendPerDay, spendObservedHours, spentLast24h,
    samples: [...(baseline ? [baseline] : []), ...samples.filter(sample => Date.parse(sample.readAt) > cutoff),
      { readAt, spent: project.spent }],
  };
}
