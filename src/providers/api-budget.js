import { createHash } from "node:crypto";
import {
  ANTHROPIC_ADMIN_PROVIDER,
  ANTHROPIC_API_PROVIDER,
  OPENAI_ADMIN_PROVIDER,
  OPENAI_API_PROVIDER,
  GEMINI_API_PROVIDER,
} from "../core/constants.js";
import { isObject } from "../core/normalize.js";

export const API_ADMIN_LABEL = "default";

const KEY_PATTERNS = new Map([
  [ANTHROPIC_API_PROVIDER, /^sk-ant-(?!admin)[A-Za-z0-9_-]{4,}$/],
  // Google issues both AIza... keys and newer AQ.-prefixed keys, which contain dots.
  [GEMINI_API_PROVIDER, /^[A-Za-z0-9._-]{5,}$/],
  [OPENAI_API_PROVIDER, /^sk-(?!ant-|admin-)[A-Za-z0-9_-]{4,}$/],
  [ANTHROPIC_ADMIN_PROVIDER, /^sk-ant-admin[A-Za-z0-9_-]{4,}$/],
  [OPENAI_ADMIN_PROVIDER, /^sk-admin-[A-Za-z0-9_-]{4,}$/],
]);

export function normalizeApiKey(raw, provider) {
  const key = typeof raw === "string" ? raw.trim() : "";
  if (!key) throw new Error("Missing API key on stdin.");
  // Claude records a 20-character approval suffix. A shorter value would
  // cause the full credential to be persisted in its app state.
  if (!KEY_PATTERNS.get(provider)?.test(key) || (provider === ANTHROPIC_API_PROVIDER && key.length <= 20)) {
    throw new Error("Invalid API key for this provider and key type.");
  }
  return key;
}

export async function validateGeminiApiKey(raw, fetchImpl = globalThis.fetch) {
  const key = normalizeApiKey(raw, GEMINI_API_PROVIDER);
  let status;
  try {
    const response = await fetchImpl("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
      headers: { "x-goog-api-key": key }, redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    status = response.status;
  } catch { /* Request errors can contain the key. */ }
  if (status !== 200) throw new Error("Google refused the Gemini API key or could not be reached.");
  return key;
}

export function buildApiKeyFingerprint(apiKey) {
  return `sha256:${createHash("sha256").update(apiKey).digest("hex").slice(0, 16)}`;
}

export function apiKeyHint(apiKey) {
  return `***${apiKey.slice(-4)}`;
}

export function normalizeApiDollars(value, field = "Budget") {
  const decimal = typeof value === "string" && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim());
  const amount = decimal ? Number(value) : value;
  if (!Number.isFinite(amount) || amount < 0) throw new Error(`${field} must be a nonnegative dollar amount.`);
  return amount;
}

export function normalizeApiScopeId(value, field = "API budget scope ID") {
  const id = typeof value === "string" ? value.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw new Error(`Missing or invalid ${field}.`);
  return id;
}

function normalizeCurrency(value = "USD") {
  if (typeof value !== "string" || value.trim().toUpperCase() !== "USD") {
    throw new Error("API budgets only support USD.");
  }
  return "USD";
}

function normalizeApiDate(value, field) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value) return value;
  }
  throw new Error(`${field} must be a calendar date in YYYY-MM-DD format.`);
}

function normalizeTimestamp(value, field) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${field} must be an ISO timestamp.`);
  }
  return new Date(value).toISOString();
}

export function normalizeApiBudgetSpend(spend) {
  if (spend == null) return null;
  if (!isObject(spend)) throw new Error("Invalid API spend reading.");
  // Redis's Lua JSON codec represents an empty array as an empty object.
  const daily = Array.isArray(spend.daily) ? spend.daily
    : isObject(spend.daily) && Object.keys(spend.daily).length === 0 ? [] : null;
  if (!daily) throw new Error("Invalid daily API spend readings.");
  const readOn = typeof spend.readOn === "string" ? spend.readOn.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(readOn)) throw new Error("Invalid API spend reading machine.");
  return {
    spent: normalizeApiDollars(spend.spent, "Spend"),
    currency: normalizeCurrency(spend.currency),
    readAt: normalizeTimestamp(spend.readAt, "Spend reading time"),
    readOn,
    daily: daily.map((entry) => ({
      date: normalizeApiDate(entry?.date, "Daily spend date"),
      spent: normalizeApiDollars(entry?.spent, "Daily spend"),
    })),
    spendPerDay: normalizeApiDollars(spend.spendPerDay, "Spend per day"),
    ...(spend.spentLast24h === undefined ? {} : {
      spentLast24h: normalizeApiDollars(spend.spentLast24h, "Spend over the last 24 hours"),
    }),
  };
}

export function normalizeApiBudget(budget, { now = new Date() } = {}) {
  if (!isObject(budget)) throw new Error("Missing API budget.");
  const { scopeType, mayGoPast = false } = budget;
  if (scopeType !== "workspace" && scopeType !== "project") throw new Error("API budget scope must be a workspace or project.");
  if (typeof mayGoPast !== "boolean") throw new Error("May go past budget must be on or off.");
  return {
    dollars: budget.dollars === null ? null : normalizeApiDollars(budget.dollars),
    currency: normalizeCurrency(budget.currency),
    startDate: normalizeApiDate(budget.startDate ?? new Date(now).toISOString().slice(0, 10), "Budget start date"),
    scopeType,
    scopeId: normalizeApiScopeId(budget.scopeId),
    providerLimit: budget.providerLimit == null ? null : normalizeApiDollars(budget.providerLimit, "Provider limit"),
    providerLimitCheckedAt: budget.providerLimitCheckedAt == null ? null : normalizeTimestamp(budget.providerLimitCheckedAt, "Provider limit check time"),
    mayGoPast,
    spend: normalizeApiBudgetSpend(budget.spend),
  };
}
