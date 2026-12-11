import { summarizePoolCapacity } from "./table.js";
import { projectLastsUntil } from "./pool-pace.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
// A rate taken on a reporting machine whose clock runs a little ahead still counts.
const PACE_FUTURE_SKEW_MS = 5 * 60_000;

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
    weekResetAt: Number.isFinite(week?.resetAtMs) ? week.resetAtMs : null,
    sessionUsedPercent: usedPercent(session),
    sessionResetAt: Number.isFinite(session?.resetAtMs) ? session.resetAtMs : null,
    observedAtMs: Number.isFinite(observation?.observedAtMs) ? observation.observedAtMs : null,
    weeklyPace: observation?.weeklyPace ?? null,
    weeklyPace24h: observation?.weeklyPace24h ?? null,
  };
}

// Capacity, what comes back and when, and pace for the Antigravity pool, by the same calculation as the
// Claude and Codex pools (summarizePoolCapacity and projectLastsUntil), so every pool reads the same way.
// Google gives each account's own weekly rate (agy-pace.js); the pool's pace is their sum.
export function summarizeAgyPool(accountRows, nowMs) {
  const rows = accountRows.filter(({ kind }) => kind !== "api-key").map(({ observation }) => agyPoolRow(observation));
  const { unknownPlans, ...summary } = summarizePoolCapacity(rows.map((row) => ({
    weight: row.weight,
    planKey: row.plan,
    knownPlan: row.weight !== null,
    week: { usedPercent: row.weekUsedPercent, resetAt: row.weekResetAt },
    session: { usedPercent: row.sessionUsedPercent, resetAt: row.sessionResetAt },
    observedAtMs: row.observedAtMs,
  })), nowMs);
  const measured = rows.filter((row) => row.weight !== null && Number.isFinite(row.weekUsedPercent));
  const poolPace = (field) => {
    const paced = measured.filter(({ [field]: pace }) => Number.isFinite(pace?.fractionPerDay)
      && Number.isFinite(pace?.hours) && nowMs - pace.observedAtMs >= -PACE_FUTURE_SKEW_MS && nowMs - pace.observedAtMs < HOUR_MS);
    const perDay = paced.reduce((total, row) => total + row.weight * row[field].fractionPerDay, 0);
    return paced.length ? {
      used: paced.reduce((total, row) => total + row.weight * row[field].fractionPerDay * row[field].hours / 24, 0),
      hours: Math.max(...paced.map((row) => row[field].hours)),
      perDay,
      lastsUntilMs: projectLastsUntil(measured, summary.left, perDay, nowMs),
    } : null;
  };
  // pace is the last hour's rate, which the forecast uses; pace24h is the trailing day's.
  return { unit: "Ultra weeks", ...summary, unknownPlans, pace: poolPace("weeklyPace"), pace24h: poolPace("weeklyPace24h") };
}

export function withAgyPoolSummary(accountRows, nowMs) {
  return { ...summarizeAgyPool(accountRows, nowMs), accountRows };
}
