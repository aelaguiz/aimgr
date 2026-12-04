import { OPENAI_CODEX_PROVIDER } from "../core/constants.js";
import { isObject } from "../core/normalize.js";

const RATE_LIMIT_TYPE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/;
const CREDIT_DOLLARS = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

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

function reportedNumber(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

// Use the same allowlist in the provider and diagnostic caches.
export function projectCodexUsageMoney(usage) {
  const credits = isObject(usage?.credits) ? usage.credits : null;
  const spendControl = isObject(usage?.spendControl) ? usage.spendControl : null;
  const balance = credits?.balanceVisible === false ? null : reportedNumber(credits?.balance);
  const type = typeof usage?.rateLimitReachedType === "string" ? usage.rateLimitReachedType.trim() : "";
  return {
    credits: credits ? {
      hasCredits: credits.hasCredits === true,
      unlimited: credits.unlimited === true,
      overageLimitReached: credits.overageLimitReached === true,
      balance,
      balanceVisible: balance !== null,
    } : null,
    spendControl: spendControl ? {
      reached: spendControl.reached === true,
      individualLimit: reportedNumber(spendControl.individualLimit),
    } : null,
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

function describeCodexCredits(credits) {
  if (credits.overageLimitReached) return "Workspace credit limit reached";
  if (credits.spendControlReached) return "Workspace credits stopped at member limit";
  if (!credits.hasCredits && !credits.unlimited) return "Workspace credits off";
  if (credits.balanceVisible) return `${CREDIT_DOLLARS.format(credits.balance)} in workspace credits`;
  if (credits.unlimited) return "Workspace credits unlimited";
  return "Workspace credits on, balance not visible to this login";
}

function resolveCodexMoney(usage) {
  const { credits: reportedCredits, spendControl, rateLimitReachedType } = projectCodexUsageMoney(usage);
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
    credits.line = reportedCredits || spendStopped ? describeCodexCredits(credits) : "Workspace credits not reported";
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

// Local login, locks and pool eligibility are separate from the provider reading.
export function resolveAccountMoney(account, usage) {
  if ((account?.provider ?? usage?.provider) === OPENAI_CODEX_PROVIDER) return resolveCodexMoney(usage);
  if (usage?.status === "usage_limited"
    || (hasUsageWindows(usage) && usage.windows.some((window) => window?.active !== false && Number(window?.usedPercent) >= 100))) {
    return { kind: "none", state: "limited", credits: null };
  }
  return hasUsageWindows(usage)
    ? { kind: "allowance", state: "ready", credits: null }
    : { kind: "none", state: "unavailable", credits: null };
}
