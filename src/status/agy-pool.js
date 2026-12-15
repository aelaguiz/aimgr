import { summarizePoolCapacity } from "./table.js";
import { PACE_WINDOWS, summarizePoolPaces } from "./pool-pace.js";

// The Antigravity pool counts in Ultra weeks. Google sells Google AI Ultra, the plan every Ultra account
// here is on, as "20X higher AI usage than Pro plan", so a Pro account's week is a twentieth.
export const AGY_PLAN_WEEKS = { Ultra: 1, Pro: 0.05 };

function bucket(observation, id) {
  return observation?.buckets?.find((b) => b.id === id) ?? null;
}

function usedPercent(window) {
  if (!window) return null;
  if (window.disabled || window.remainingAmount === 0) return 100;
  return Number.isFinite(window.remainingFraction) ? (1 - window.remainingFraction) * 100 : null;
}

// Google's weekly and five-hour Gemini windows, in the week and session fields the Claude and Codex pools use.
export function agyPoolRow(observation) {
  const plan = observation?.plan ?? null;
  const weight = AGY_PLAN_WEEKS[plan] ?? null;
  const week = bucket(observation, "gemini-weekly");
  const session = bucket(observation, "gemini-5h");
  return {
    plan,
    weight,
    weekUsedPercent: weight === null ? null : usedPercent(week),
    hasWeeklyMeter: Number.isFinite(week?.remainingFraction),
    weekResetAt: Number.isFinite(week?.resetAtMs) ? week.resetAtMs : null,
    sessionUsedPercent: usedPercent(session),
    sessionResetAt: Number.isFinite(session?.resetAtMs) ? session.resetAtMs : null,
    observedAtMs: Number.isFinite(observation?.observedAtMs) ? observation.observedAtMs : null,
    weeklyPace: observation?.weeklyPace ?? null,
    weeklyPace4h: observation?.weeklyPace4h ?? null,
    weeklyPace24h: observation?.weeklyPace24h ?? null,
  };
}

// Capacity, what comes back and when, and pace for the Antigravity pool, by the same calculation as the
// Claude and Codex pools (summarizePoolCapacity and projectLastsUntil), so every pool reads the same way.
// Google gives each account's own weekly rate (agy-pace.js); the pool's pace is their sum.
export function summarizeAgyPool(accountRows, nowMs) {
  const rows = accountRows.filter(({ kind }) => kind !== "api-key")
    .map(({ observation }) => agyPoolRow(observation?.observedAtMs <= nowMs ? observation : null));
  const { unknownPlans, ...summary } = summarizePoolCapacity(rows.map((row) => ({
    weight: row.weight,
    planKey: row.plan,
    knownPlan: row.weight !== null,
    week: { usedPercent: row.weekUsedPercent, resetAt: row.weekResetAt },
    session: { usedPercent: row.sessionUsedPercent, resetAt: row.sessionResetAt },
    observedAtMs: row.observedAtMs,
  })), nowMs);
  const eligible = rows.filter((row) => row.weight !== null || !row.plan || row.hasWeeklyMeter);
  const measurements = eligible.map((row) => Object.fromEntries([
    ["pace", row.weeklyPace], ["pace4h", row.weeklyPace4h], ["pace24h", row.weeklyPace24h],
  ].flatMap(([field, pace]) => {
    if (row.weight === null || !Number.isFinite(row.weekUsedPercent) || !Number.isFinite(pace?.fractionPerDay)
        || !(pace.hours > 0) || !Number.isFinite(pace.observedAtMs) || pace.observedAtMs > nowMs) return [];
    return [[field, {
      usedFraction: pace.fractionPerDay * pace.hours / 24,
      hours: pace.hours,
      observedAtMs: pace.observedAtMs,
      complete: pace.complete === true && row.weekResetAt > nowMs,
      outsideWindow: pace.observedAtMs <= nowMs - PACE_WINDOWS[field].windowMs,
    }]];
  })));
  return summarizePoolPaces({ unit: "Ultra weeks", ...summary, unknownPlans }, eligible, measurements, nowMs);
}

export function withAgyPoolSummary(accountRows, nowMs) {
  return { ...summarizeAgyPool(accountRows, nowMs), accountRows };
}
