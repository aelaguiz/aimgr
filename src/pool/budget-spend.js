import os from "node:os";
import {
  ANTHROPIC_ADMIN_PROVIDER,
  ANTHROPIC_API_PROVIDER,
  OPENAI_ADMIN_PROVIDER,
  OPENAI_API_PROVIDER,
} from "../core/constants.js";
import { readApiCredentialRecord, writeApiBudgetSpend } from "../coordination/redis-store.js";
import { API_ADMIN_LABEL, normalizeApiBudget, normalizeApiKey } from "../providers/api-budget.js";

const SPEND_CACHE_MS = 5 * 60_000;
const ANTHROPIC_COST_REPORT_URL = "https://api.anthropic.com/v1/organizations/cost_report";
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
      throw new Error(`${report} returned HTTP ${status}.`);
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

async function readWorkspaceCosts({ budget, adminKey, fetchImpl }) {
  const url = new URL(ANTHROPIC_COST_REPORT_URL);
  url.searchParams.set("starting_at", `${budget.startDate}T00:00:00Z`);
  url.searchParams.set("bucket_width", "1d");
  url.searchParams.set("group_by[]", "workspace_id");
  const dailyCents = new Map();
  const headers = { "x-api-key": adminKey, "anthropic-version": "2023-06-01" };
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
  return summarizeCostBuckets(dailyCents, 100);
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

  const admin = await readApiCredentialRecord(store, { provider: adminProvider, label: API_ADMIN_LABEL });
  if (!admin?.credential?.apiKey) throw new Error(missingAdminMessage);
  const adminKey = normalizeApiKey(admin.credential.apiKey, adminProvider);
  const costs = await readCosts({ budget, adminKey, fetchImpl });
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
