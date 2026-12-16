import { HISTORY_MS, HOUR_MS, PACE_WINDOWS, SAMPLE_SPACING_MS } from "./pool-pace.js";

// Samples stay with their enrollment. Only the three rates leave the host.
export const MAX_SAMPLES = HISTORY_MS / SAMPLE_SPACING_MS + 2;
export const AGY_PACE_FIELDS = {
  weeklyPace: PACE_WINDOWS.pace,
  weeklyPace4h: PACE_WINDOWS.pace4h,
  weeklyPace24h: PACE_WINDOWS.pace24h,
};

export function weeklyWindow(observation) {
  return observation?.buckets?.find(b => b.id === "gemini-weekly");
}

export function parseWeeklyPace(pace, observedAtMs, { windowMs }) {
  const legacy = pace?.complete === undefined;
  const maxHours = (windowMs + (legacy && windowMs === HOUR_MS ? SAMPLE_SPACING_MS : 0)) / HOUR_MS;
  if (!pace || !Number.isFinite(pace.fractionPerDay) || pace.fractionPerDay < 0
      || !Number.isFinite(pace.hours) || pace.hours <= 0 || pace.hours > maxHours
      || pace.fractionPerDay * pace.hours / 24 > (pace.resetGap === true ? 2 : 1) + Number.EPSILON
      || !Number.isSafeInteger(pace.observedAtMs) || pace.observedAtMs <= 0 || pace.observedAtMs > observedAtMs
      || (!legacy && typeof pace.complete !== "boolean")) return null;
  const { fractionPerDay, hours } = pace;
  return { fractionPerDay, hours, observedAtMs: pace.observedAtMs, ...(legacy ? {} : { complete: pace.complete }),
    ...(pace.joined === true ? { joined: true } : {}),
    ...(pace.resetGap === true ? { resetGap: true, complete: false } : {}) };
}

function validWeeklyMeter(observation) {
  const week = weeklyWindow(observation);
  return observation?.plan && !week?.disabled && Number.isFinite(week?.remainingFraction)
    && week.resetAtMs > observation.observedAtMs;
}

export function weeklyHistory(cache, observation, recordPace) {
  const previous = cache?.observation;
  const plan = obs => obs?.tier ?? obs?.plan;
  // A change to the verified subscription starts a new comparison. The old
  // two-element format only held samples for the previous meter's reset.
  const changed = previous?.plan && observation.plan && previous.plan !== observation.plan
    && plan(previous) !== plan(observation);
  const history = changed || (previous?.tier && observation.tier && previous.tier !== observation.tier)
    ? [] : (cache?.weeklySamples ?? []).filter(([at]) => at >= observation.observedAtMs - HISTORY_MS);
  if (!recordPace || !validWeeklyMeter(observation)) return history;
  const latest = history.at(-1);
  const week = weeklyWindow(observation);
  if (!latest || (observation.observedAtMs > latest[0] &&
      (observation.observedAtMs - latest[0] >= SAMPLE_SPACING_MS || latest[2] !== week.resetAtMs))) {
    history.push([observation.observedAtMs, week.remainingFraction, week.resetAtMs]);
  }
  return history.slice(-MAX_SAMPLES);
}

export function parseWeeklySamples(samples, observation) {
  if (!Array.isArray(samples) || samples.length > MAX_SAMPLES || !observation) return [];
  const result = [];
  for (const sample of samples) {
    if (!Array.isArray(sample) || ![2, 3].includes(sample.length)) return [];
    const [at, left, reset = weeklyWindow(observation)?.resetAtMs] = sample;
    if (!Number.isSafeInteger(at) || at < observation.observedAtMs - HISTORY_MS || at > observation.observedAtMs
        || at <= (result.at(-1)?.[0] ?? 0) || !Number.isFinite(left) || left > 1 || left < 0
        || !Number.isSafeInteger(reset) || reset <= at) return [];
    result.push([at, left, reset]);
  }
  return result;
}

export function measuredWeeklyPace(samples, observation, { windowMs }, openingAtMs) {
  if (!samples.length || !validWeeklyMeter(observation)) return null;
  const { observedAtMs } = observation;
  const week = weeklyWindow(observation);
  const from = observedAtMs - windowMs;
  const joined = openingAtMs === samples[0][0] && openingAtMs >= from;
  const points = [...samples.filter(([at]) => at < observedAtMs), [observedAtMs, week.remainingFraction, week.resetAtMs]];
  let start, segmentLeft;
  let used = 0;
  let resetGap = false;
  let partial = false;
  // Google sometimes restores part of a quota midweek. Take the net change
  // within each reset period. Never subtract across periods or assume a fill.
  for (let i = 1; i < points.length; i++) {
    const [before, previousLeft, previousReset] = points[i - 1];
    const [at, left, reset] = points[i];
    if (at <= from) continue;
    if (reset !== previousReset) {
      if (segmentLeft !== undefined) used += Math.max(0, segmentLeft - previousLeft);
      segmentLeft = undefined;
      resetGap = true;
      continue;
    }
    start ??= Math.max(from, before);
    if (before < from && at - before > 2 * SAMPLE_SPACING_MS) partial = true;
    segmentLeft ??= previousLeft + (left - previousLeft) * Math.max(0, from - before) / (at - before);
  }
  if (start === undefined) return null;
  if (segmentLeft !== undefined) used += Math.max(0, segmentLeft - week.remainingFraction);
  const hours = (observedAtMs - start) / HOUR_MS;
  return {
    fractionPerDay: used * 24 / hours, hours, observedAtMs,
    complete: !resetGap && !partial && (joined || start - from <= SAMPLE_SPACING_MS),
    ...(joined ? { joined: true } : {}),
    ...(resetGap ? { resetGap: true } : {}),
  };
}
