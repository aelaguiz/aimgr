import { HOUR_MS, PACE_WINDOWS, SAMPLE_SPACING_MS } from "./pool-pace.js";

// Google can give back part of an account's quota within a reset period.
// Use the net drop in remaining quota, floored at zero. The samples are private
// to the enrollment. Each exported rate independently describes its span.
const HISTORY_MS = 25 * HOUR_MS;
const MAX_SAMPLES = HISTORY_MS / SAMPLE_SPACING_MS;
export const AGY_PACE_FIELDS = {
  weeklyPace: PACE_WINDOWS.pace,
  weeklyPace4h: PACE_WINDOWS.pace4h,
  weeklyPace24h: PACE_WINDOWS.pace24h,
};

export function weeklyWindow(observation) {
  return observation?.buckets?.find(b => b.id === "gemini-weekly");
}

export function parseWeeklyPace(pace, observedAtMs, { windowMs, minMs }) {
  // Old hosts export rates without coverage. Retain those rates and report
  // them as partial, since we cannot recover the window they actually saw.
  const legacy = pace?.complete === undefined;
  const minHours = legacy && windowMs === PACE_WINDOWS.pace24h.windowMs ? 2 : minMs / HOUR_MS;
  const maxHours = (windowMs + (legacy && windowMs === HOUR_MS ? SAMPLE_SPACING_MS : 0)) / HOUR_MS;
  if (!pace || !Number.isFinite(pace.fractionPerDay) || pace.fractionPerDay < 0 || pace.fractionPerDay > 48
      || !Number.isFinite(pace.hours) || pace.hours < minHours || pace.hours > maxHours
      || !Number.isSafeInteger(pace.observedAtMs) || pace.observedAtMs <= 0 || pace.observedAtMs > observedAtMs
      || (!legacy && typeof pace.complete !== "boolean")) return null;
  const { fractionPerDay, hours } = pace;
  return { fractionPerDay, hours, observedAtMs: pace.observedAtMs, ...(legacy ? {} : { complete: pace.complete }) };
}

export function weeklyHistory(cache, observation) {
  const previous = cache?.observation;
  const current = weeklyWindow(observation);
  const before = weeklyWindow(previous);
  if (!observation?.plan || observation.plan !== previous?.plan || current?.disabled || before?.disabled
      || !Number.isFinite(current?.remainingFraction) || !Number.isFinite(before?.remainingFraction)
      || !(current.resetAtMs > observation.observedAtMs) || before.resetAtMs !== current.resetAtMs
      || previous.observedAtMs > observation.observedAtMs) return [];
  const cutoff = observation.observedAtMs - HISTORY_MS;
  const history = (cache.weeklySamples ?? []).filter(([at]) => at >= cutoff);
  if (previous.observedAtMs >= cutoff && previous.observedAtMs < observation.observedAtMs
      && (!history.length || previous.observedAtMs - history.at(-1)[0] >= SAMPLE_SPACING_MS)) {
    history.push([previous.observedAtMs, before.remainingFraction]);
  }
  return history;
}

export function parseWeeklySamples(samples, observation) {
  if (!Array.isArray(samples) || samples.length > MAX_SAMPLES || !observation) return [];
  const weekly = weeklyWindow(observation);
  let previousTime = 0;
  for (const sample of samples) {
    if (!Array.isArray(sample) || sample.length !== 2) return [];
    const [at, left] = sample;
    if (!Number.isSafeInteger(at) || at < observation.observedAtMs - HISTORY_MS || at >= observation.observedAtMs
        || (previousTime && at - previousTime < SAMPLE_SPACING_MS) || !Number.isFinite(left)
        || left > 1 || left < 0) return [];
    previousTime = at;
  }
  if (!observation.plan || weekly?.disabled || !Number.isFinite(weekly?.remainingFraction)
      || !(weekly.resetAtMs > observation.observedAtMs)) return [];
  return samples;
}

export function measuredWeeklyPace(samples, observation, { windowMs, minMs }) {
  if (samples.length === 0) return null;
  const { observedAtMs } = observation;
  const latestLeft = weeklyWindow(observation).remainingFraction;
  const from = observedAtMs - windowMs;
  const points = [...samples, [observedAtMs, latestLeft]];
  const after = points.findIndex(([at]) => at >= from);
  const [at, left] = points[after];
  const [beforeAt, beforeLeft] = points[after - 1] ?? points[after];
  const start = Math.max(from, beforeAt);
  const elapsed = observedAtMs - start;
  if (elapsed < minMs) return null;
  const startLeft = at === beforeAt ? left : beforeLeft + (left - beforeLeft) * (start - beforeAt) / (at - beforeAt);
  return {
    fractionPerDay: Math.max(0, startLeft - latestLeft) * 24 * HOUR_MS / elapsed,
    hours: elapsed / HOUR_MS,
    observedAtMs,
    complete: start - from <= SAMPLE_SPACING_MS && (at === from || at - beforeAt <= 2 * SAMPLE_SPACING_MS),
  };
}
