import os from "node:os";
import { ANTHROPIC_ADMIN_PROVIDER, ANTHROPIC_API_PROVIDER } from "../core/constants.js";
import { readApiCredentialRecord, writeApiBudgetSpend } from "../coordination/redis-store.js";
import { API_ADMIN_LABEL, normalizeApiBudget, normalizeApiKey } from "../providers/api-budget.js";

const SPEND_CACHE_MS = 5 * 60_000;
const COST_REPORT_URL = "https://api.anthropic.com/v1/organizations/cost_report";

async function readCostPage(url, adminKey, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { "x-api-key": adminKey, "anthropic-version": "2023-06-01" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("Anthropic's cost report request failed.");
  }
  // Request errors and response bodies may echo credentials or opaque cursors.
  if (!response.ok) throw new Error(`Anthropic's cost report returned HTTP ${response.status}.`);
  let page;
  try { page = await response.json(); }
  catch { throw new Error("Anthropic's cost report returned invalid JSON."); }
  if (!Array.isArray(page?.data) || typeof page.has_more !== "boolean") {
    throw new Error("Anthropic's cost report returned an invalid page.");
  }
  return page;
}

async function readWorkspaceCosts({ budget, adminKey, fetchImpl }) {
  const url = new URL(COST_REPORT_URL);
  url.searchParams.set("starting_at", `${budget.startDate}T00:00:00Z`);
  url.searchParams.set("bucket_width", "1d");
  url.searchParams.set("group_by[]", "workspace_id");
  const dailyCents = new Map();
  const cursors = new Set();
  while (true) {
    const page = await readCostPage(url.toString(), adminKey, fetchImpl);
    for (const bucket of page.data) {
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
    if (!page.has_more) break;
    if (typeof page.next_page !== "string" || !page.next_page || cursors.has(page.next_page)) {
      throw new Error("Anthropic's cost report returned an invalid pagination cursor.");
    }
    cursors.add(page.next_page);
    url.searchParams.set("page", page.next_page);
  }
  const daily = [...dailyCents.keys()].sort().map(date => ({ date, spent: dailyCents.get(date) / 100 }));
  const spent = [...dailyCents.values()].reduce((sum, cents) => sum + cents, 0) / 100;
  return { daily, spent, spendPerDay: daily.length ? spent / daily.length : 0 };
}

export async function readAnthropicBudgetSpend(store, record, {
  fresh = false, fetchImpl = globalThis.fetch, nowMs = Date.now(), hostname = os.hostname(),
} = {}) {
  if (record?.provider !== ANTHROPIC_API_PROVIDER) throw new Error("Anthropic spend requires an Anthropic API budget account.");
  const budget = normalizeApiBudget(record.budget);
  if (budget.scopeType !== "workspace") throw new Error("Anthropic spend requires a workspace scope.");
  const age = nowMs - Date.parse(budget.spend?.readAt);
  if (!fresh && age >= 0 && age < SPEND_CACHE_MS) return budget.spend;

  const admin = await readApiCredentialRecord(store, { provider: ANTHROPIC_ADMIN_PROVIDER, label: API_ADMIN_LABEL });
  if (!admin?.credential?.apiKey) throw new Error("Anthropic spend requires an admin key. Store it with `aim keys admin anthropic`.");
  const adminKey = normalizeApiKey(admin.credential.apiKey, ANTHROPIC_ADMIN_PROVIDER);
  const costs = await readWorkspaceCosts({ budget, adminKey, fetchImpl });
  const spend = { ...costs, currency: "USD", readAt: new Date(nowMs).toISOString(), readOn: hostname };
  const outcome = await writeApiBudgetSpend(store, {
    provider: record.provider, label: record.label, createdAt: record.createdAt, budget, spend,
  });
  if (!outcome.ok) {
    throw new Error("The API budget account changed while reading spend. Retry with its current budget.");
  }
  return outcome.spend ?? spend;
}
