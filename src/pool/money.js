import { ANTHROPIC_PROVIDER, OPENAI_CODEX_PROVIDER } from "../core/constants.js";
import { isObject } from "../core/normalize.js";

const RATE_LIMIT_TYPE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/;
const CREDIT_DOLLARS = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const CREDIT_UNITS = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const WORKSPACE_PLANS = new Set(["team", "business", "self_serve_business_prolite", "self_serve_business_usage_based", "enterprise"]);

function findNamedWindow(windows, names) {
  return Array.isArray(windows)
    ? windows.find((window) => names.includes(String(window?.label ?? window?.name ?? "").trim().toLowerCase())) ?? null
    : null;
}

export function findCodexWeekWindow(windows) {
  return findNamedWindow(windows, ["week", "weekly", "168h"]);
}

export function findCodexSessionWindow(windows) {
  return findNamedWindow(windows, ["5h", "session"]);
}

// A zero passed through an older status reader may have come from an omitted field.
export function projectCodexWindowUsage(window) {
  const used = window?.usedPercent;
  if (used === 0 && window.zeroUsageObserved === true) return { usedPercent: 0, zeroUsageObserved: true };
  return { usedPercent: Number.isFinite(used) && used > 0 && used <= 100 ? used : null };
}

function reportedNumber(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function describeClaudeExtraUsage({ enabled, used, limit, currency }) {
  if (!enabled && !used) return "extra usage off";
  if (used === null) return "extra usage on";
  const format = currency === "USD" ? CREDIT_DOLLARS : new Intl.NumberFormat("en-US", {
    style: "currency", currency, currencyDisplay: "code",
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  });
  const spent = format.format(used);
  const line = limit === null
    ? `${spent} extra usage (no limit)`
    : `${spent} / ${format.format(limit)} extra usage`;
  return enabled ? line : `${line}, now off`;
}

// Only the provider fields are in cents. Re-projecting a status or cache
// reading uses the same allowlist without converting those amounts again.
export function projectClaudeExtraUsage(usage) {
  const raw = isObject(usage?.extra_usage) ? usage.extra_usage : null;
  const value = usage?.extraUsage;
  const enabled = raw ? raw.is_enabled : value?.enabled;
  if (typeof enabled !== "boolean") return null;
  const amount = (input) => {
    const number = reportedNumber(input);
    return number === null ? null : raw ? number / 100 : number;
  };
  const rawCurrency = raw ? raw.currency : value?.currency;
  const currency = typeof rawCurrency === "string" ? rawCurrency.trim().toUpperCase() : "";
  const reason = raw ? raw.disabled_reason : value?.disabledReason;
  const used = amount(raw ? raw.used_credits : value.used);
  const limit = amount(raw ? raw.monthly_limit : value.limit);
  const extraUsage = {
    enabled,
    used,
    limit,
    utilization: reportedNumber(raw ? raw.utilization : value.utilization)
      ?? (used !== null && limit > 0 ? (used / limit) * 100 : null),
    currency: /^[A-Z]{3}$/.test(currency) ? currency : "USD",
    disabledReason: typeof reason === "string" && /^[A-Za-z0-9][A-Za-z0-9_. -]{0,79}$/.test(reason.trim())
      ? reason.trim() : null,
  };
  return { ...extraUsage, line: describeClaudeExtraUsage(extraUsage) };
}

export function projectClaudeUsageMoney(usage) {
  const extraUsage = projectClaudeExtraUsage(usage);
  const at = reportedNumber(usage?.extraUsageObservedAtMs);
  return { extraUsage, extraUsageObservedAtMs: extraUsage && at > 0 ? at : null };
}

// Use the same allowlist in the provider and diagnostic caches.
export function projectCodexUsageMoney(usage) {
  const credits = isObject(usage?.credits) ? usage.credits : null;
  const hasCredits = typeof credits?.hasCredits === "boolean" ? credits.hasCredits : null;
  const unlimited = typeof credits?.unlimited === "boolean" ? credits.unlimited : null;
  const spendControl = isObject(usage?.spendControl) ? usage.spendControl : null;
  const balance = credits?.balanceVisible === false ? null : reportedNumber(credits?.balance);
  const type = typeof usage?.rateLimitReachedType === "string" ? usage.rateLimitReachedType.trim() : "";
  return {
    credits: credits ? {
      hasCredits,
      unlimited,
      overageLimitReached: credits.overageLimitReached === true,
      balance,
      balanceVisible: balance !== null,
    } : null,
    // Older readings already collapsed missing flags to false. Only the
    // provider reader can confirm that both switches were reported off.
    ...(usage?.creditsExplicitlyOff === true && hasCredits === false && unlimited === false
      ? { creditsExplicitlyOff: true } : {}),
    spendControl: spendControl ? {
      reached: spendControl.reached === true,
      individualLimit: reportedNumber(spendControl.individualLimit),
    } : null,
    ...(usage?.weeklyOnly === true ? { weeklyOnly: true } : {}),
    limitReached: usage?.limitReached === true,
    allowed: typeof usage?.allowed === "boolean" ? usage.allowed : null,
    rateLimitReachedType: RATE_LIMIT_TYPE_PATTERN.test(type) ? type : null,
  };
}

// Keep a rejection across caches without persisting arbitrary response text.
export function getCodexUsageRejectionStatus(usage) {
  if (!usage || usage.ok === true) return null;
  const status = Number(usage.status);
  if (status === 409 || status === 429) return status;
  return usage.status === "rate_limited"
    || /rate limit|usage limit|too many requests|exhaust/i.test(String(usage.error ?? ""))
    ? "rate_limited"
    : null;
}

export function isCodexPlanLimitReached(usage, threshold = 95) {
  return usage?.limitReached === true || usage?.allowed === false
    || (typeof usage?.rateLimitReachedType === "string" && Boolean(usage.rateLimitReachedType.trim()))
    || getCodexUsageRejectionStatus(usage) !== null
    || (usage?.ok === true && Array.isArray(usage.windows)
      && usage.windows.some((window) => Number(window?.usedPercent) >= threshold));
}

function isCodexCreditSpendStopped(usage) {
  return usage?.credits?.overageLimitReached === true || usage?.spendControl?.reached === true;
}

function hasUsageWindows(usage) {
  return usage?.ok === true && Array.isArray(usage.windows) && usage.windows.length > 0;
}

export function hasCodexUsageStop(usage) {
  return isCodexPlanLimitReached(usage, 100)
    || (isCodexCreditSpendStopped(usage) && (!hasUsageWindows(usage) || isCodexPlanLimitReached(usage)));
}

export function hasCodexUsageObservation(usage) {
  return hasUsageWindows(usage) || hasCodexUsageStop(usage)
    || isObject(usage?.credits) || isObject(usage?.spendControl);
}

function describeCodexCredits(credits, plan, explicitlyOff) {
  const isWorkspace = WORKSPACE_PLANS.has(String(plan ?? "").trim().toLowerCase());
  const noun = isWorkspace ? "workspace credits" : "credits";
  const Noun = isWorkspace ? "Workspace credits" : "Credits";
  if (credits.overageLimitReached) return `${isWorkspace ? "Workspace credit" : "Credit"} limit reached`;
  if (credits.spendControlReached) return `${Noun} stopped at member limit`;
  if (explicitlyOff) return `${Noun} off`;
  if (credits.balanceVisible) return `${CREDIT_UNITS.format(credits.balance)} ${noun}`;
  if (credits.unlimited) return `${Noun} unlimited`;
  return "unknown credits";
}

function resolveCodexMoney(usage, fallbackPlan = "") {
  const { credits: reportedCredits, creditsExplicitlyOff, spendControl, rateLimitReachedType } = projectCodexUsageMoney(usage);
  const planLimitReached = isCodexPlanLimitReached(usage);
  const hasWindows = hasUsageWindows(usage);
  const spendStopped = isCodexCreditSpendStopped(usage);
  const credits = reportedCredits || spendControl ? {
    hasCredits: reportedCredits?.hasCredits === true,
    unlimited: reportedCredits?.unlimited === true,
    balance: reportedCredits?.balance ?? null,
    balanceVisible: reportedCredits?.balanceVisible === true,
    overageLimitReached: reportedCredits?.overageLimitReached === true,
    spendControlReached: spendControl?.reached === true,
    individualLimit: spendControl?.individualLimit ?? null,
    planLimitReached,
    rateLimitReachedType,
  } : null;
  if (credits) {
    credits.line = reportedCredits || spendStopped
      ? describeCodexCredits(credits, usage?.plan ?? fallbackPlan, creditsExplicitlyOff) : "Credits not reported";
  }

  if (planLimitReached && usage?.ok === true && (credits?.hasCredits || credits?.unlimited) && !spendStopped) {
    return { kind: "workspace_credits", state: "credits", credits };
  }
  if (planLimitReached || (!hasWindows && spendStopped)) {
    return { kind: "none", state: "limited", credits };
  }
  if (hasWindows) return { kind: "allowance", state: "ready", credits };
  return { kind: "none", state: "unavailable", credits };
}

export function isCodexCreditsPaying(usage) {
  return resolveCodexMoney(usage).state === "credits";
}

export function resolveBudgetMoney(record, { spendReading = record?.budget?.spend, error } = {}) {
  const configured = record?.budget;
  const amount = (value) => Number.isFinite(value) && value >= 0 ? value : null;
  const dollars = amount(configured?.dollars);
  const providerLimit = amount(configured?.providerLimit);
  const mayGoPast = configured?.mayGoPast === true;
  const reading = !error && spendReading?.currency === "USD" && amount(spendReading.spent) !== null
    ? spendReading : null;
  const spent = reading?.spent ?? null;
  let left = spent !== null && dollars !== null ? Math.max(0, dollars - spent) : null;
  // Subtracting decimal amounts in binary floating point can put an equal
  // provider limit just above the amount left.
  if (left > 0 && providerLimit > 0 && Math.abs(left - providerLimit) <= Number.EPSILON * dollars) {
    left = providerLimit;
  }
  const state = spent === null ? "unavailable" : left === 0 && !mayGoPast ? "budget_spent" : "ready";
  return {
    money: {
      kind: "api_budget",
      state,
      budget: {
        dollars,
        spent,
        left,
        currency: "USD",
        spendPerDay: amount(reading?.spendPerDay),
        spentLast24h: amount(reading?.spentLast24h),
        startDate: configured?.startDate ?? null,
        providerLimit,
        providerLimitWarning: providerLimit !== null && left !== null && left < providerLimit,
        mayGoPast,
        readAt: reading?.readAt ?? null,
        readOn: reading?.readOn ?? null,
      },
    },
    operatorStatus: state === "budget_spent" ? "budget spent" : state,
  };
}

// Local login, locks and pool eligibility are separate from the provider reading.
export function resolveAccountMoney(account, usage) {
  const provider = account?.provider ?? usage?.provider;
  if (provider === OPENAI_CODEX_PROVIDER) return resolveCodexMoney(usage, account?.usage?.plan ?? account?.plan);
  const reportedMoney = provider === ANTHROPIC_PROVIDER ? { extraUsage: projectClaudeExtraUsage(usage) } : {};
  if (usage?.status === "usage_limited"
    || (hasUsageWindows(usage) && usage.windows.some((window) => window?.active !== false && Number(window?.usedPercent) >= 100))) {
    return { kind: "none", state: "limited", credits: null, ...reportedMoney };
  }
  return hasUsageWindows(usage)
    ? { kind: "allowance", state: "ready", credits: null, ...reportedMoney }
    : { kind: "none", state: "unavailable", credits: null, ...reportedMoney };
}
