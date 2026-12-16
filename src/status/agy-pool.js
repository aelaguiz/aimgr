import { summarizePoolCapacity } from "./table.js";
import { PACE_WINDOWS, summarizePoolPaces, nativePlanPaces } from "./pool-pace.js";

// Plan entitlement relative to one Ultra 20x week. "Ultra" by itself proves
// a subscription but does not distinguish the two published quotas.
export const AGY_PLAN_WEEKS = Object.freeze({ "Ultra 20x": 1, "Ultra 5x": 0.25, Pro: 0.05 });

function usedPercent(window) {
  if (!window) return null;
  if (window.disabled || window.remainingAmount === 0) return 100;
  return Number.isFinite(window.remainingFraction) ? (1 - window.remainingFraction) * 100 : null;
}

export function agyPoolRow(observation) {
  const plan = observation?.tier ?? observation?.plan ?? null;
  const weight = Object.hasOwn(AGY_PLAN_WEEKS, plan) ? AGY_PLAN_WEEKS[plan] : null;
  const week = observation?.buckets?.find(b => b.id === "gemini-weekly");
  const session = observation?.buckets?.find(b => b.id === "gemini-5h");
  const weekUsedPercent = usedPercent(week);
  const sessionUsedPercent = usedPercent(session);
  return {
    plan, weight, weekUsedPercent, sessionUsedPercent,
    subscriptionVerified: ["Ultra", "Ultra 20x", "Ultra 5x", "Pro"].includes(plan),
    providerAllowed: null,
    exclusionReason: weekUsedPercent === 100 || sessionUsedPercent === 100 ? "provider_limit" : null,
    weekResetAt: week?.resetAtMs ?? null,
    sessionResetAt: session?.resetAtMs ?? null,
    observedAtMs: observation?.observedAtMs ?? null,
  };
}

export function withAgyAccountFacts(row, nowMs) {
  if (row.kind === "api-key") return row;
  return { ...row, ...agyPoolRow(row.observation?.observedAtMs <= nowMs ? row.observation : null) };
}

export function summarizeAgyPool(accountRows, nowMs) {
  const rows = accountRows.filter(({ kind }) => kind !== "api-key").map(row => withAgyAccountFacts(row, nowMs));
  const summary = summarizePoolCapacity(rows.map(row => ({
    weight: row.weight, planKey: row.plan, knownPlan: row.weight !== null,
    week: { usedPercent: row.weekUsedPercent, resetAt: row.weekResetAt },
    session: { usedPercent: row.sessionUsedPercent, resetAt: row.sessionResetAt },
    observedAtMs: row.observedAtMs,
  })), nowMs);
  const eligible = rows.filter(row => row.subscriptionVerified || !row.plan || Number.isFinite(row.weekUsedPercent));
  const measurements = eligible.map(row => row.historyFailed ? null : Object.fromEntries([
    ["pace", row.observation?.weeklyPace], ["pace4h", row.observation?.weeklyPace4h], ["pace24h", row.observation?.weeklyPace24h],
  ].flatMap(([field, pace]) => {
    if (!Number.isFinite(row.weekUsedPercent) || !Number.isFinite(pace?.fractionPerDay)
        || !(pace.hours > 0) || !Number.isFinite(pace.observedAtMs) || pace.observedAtMs > nowMs) return [];
    return [[field, {
      usedFraction: pace.fractionPerDay * pace.hours / 24,
      hours: pace.hours, observedAtMs: pace.observedAtMs,
      complete: pace.complete === true && row.weekResetAt > nowMs,
      resetGap: pace.resetGap === true, joined: pace.joined === true,
      outsideWindow: pace.observedAtMs <= nowMs - PACE_WINDOWS[field].windowMs,
    }]];
  })));
  const planPaces = nativePlanPaces(eligible, measurements, nowMs);
  return summarizePoolPaces({ unit: "Ultra weeks", ...summary, planPaces }, eligible, measurements, nowMs);
}

export function withAgyPoolSummary(accountRows, nowMs) {
  return { ...summarizeAgyPool(accountRows, nowMs), accountRows: accountRows.map(row => withAgyAccountFacts(row, nowMs)) };
}
