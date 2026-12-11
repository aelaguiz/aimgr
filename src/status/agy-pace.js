// Keep at most one prior weekly reading per ten minutes, within the last day
// of this enrollment's current plan and reset window. Only the rate is shared.
// The rate is a one-hour moving average, like the Claude and Codex pools' (pool-pace.js).
// Google's weekly allowance for an account in use can tick back up between
// readings (75.3% to 75.8% left on Dec 2), so a rise is part of the net rate;
// only a plan change or a new reset time starts a new measurement.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SPACING = HOUR / 6;
const MAX_SAMPLES = DAY / SPACING;
// Two rates: the last hour's (shown as the pace and used for the forecast) and the trailing day's.
export const PACE_WINDOWS = {
  hour: { window: HOUR, minHours: 0.5 },
  day: { window: DAY, minHours: 2 },
};

export function weeklyWindow(observation) {
  return observation?.buckets?.find(b => b.id === "gemini-weekly");
}

export function parseWeeklyPace(pace, observedAtMs, { window, minHours } = PACE_WINDOWS.hour) {
  if (!pace || !Number.isFinite(pace.fractionPerDay) || pace.fractionPerDay < 0 || pace.fractionPerDay > 12
      || !Number.isFinite(pace.hours) || pace.hours < minHours || pace.hours > Math.min(24, (window + SPACING) / HOUR)
      || !Number.isSafeInteger(pace.observedAtMs) || pace.observedAtMs <= 0 || pace.observedAtMs > observedAtMs) return null;
  return { fractionPerDay: pace.fractionPerDay, hours: pace.hours, observedAtMs: pace.observedAtMs };
}

export function weeklyHistory(cache, observation) {
  const previous = cache?.observation;
  const current = weeklyWindow(observation);
  const before = weeklyWindow(previous);
  if (!observation?.plan || observation.plan !== previous?.plan || current?.disabled || before?.disabled
      || !Number.isFinite(current?.remainingFraction) || !Number.isFinite(before?.remainingFraction)
      || !(current.resetAtMs > observation.observedAtMs) || before.resetAtMs !== current.resetAtMs
      || previous.observedAtMs > observation.observedAtMs) return [];
  const history = (cache.weeklySamples ?? []).filter(([at]) => at >= observation.observedAtMs - DAY);
  if (previous.observedAtMs >= observation.observedAtMs - DAY && previous.observedAtMs < observation.observedAtMs
      && (!history.length || previous.observedAtMs - history.at(-1)[0] >= SPACING)) {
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
    if (!Number.isSafeInteger(at) || at < observation.observedAtMs - DAY || at >= observation.observedAtMs
        || (previousTime && at - previousTime < SPACING) || !Number.isFinite(left)
        || left > 1 || left < 0) return [];
    previousTime = at;
  }
  if (!observation.plan || weekly?.disabled || !Number.isFinite(weekly?.remainingFraction)
      || !(weekly.resetAtMs > observation.observedAtMs)) return [];
  return samples;
}

export function measuredWeeklyPace(samples, observation, { window, minHours } = PACE_WINDOWS.hour) {
  // The oldest reading no more than one window (plus one reading's spacing) back starts the measurement.
  const first = samples.find(([at]) => at >= observation.observedAtMs - window - SPACING);
  if (!first) return null;
  const [start, left] = first;
  const hours = (observation.observedAtMs - start) / HOUR;
  if (hours < minHours) return null;
  return { fractionPerDay: Math.max(0, left - weeklyWindow(observation).remainingFraction) * (24 / hours),
    hours, observedAtMs: observation.observedAtMs };
}
