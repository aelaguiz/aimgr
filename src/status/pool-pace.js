export const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const SAMPLE_SPACING_MS = 10 * 60_000;
export const HISTORY_MS = DAY_MS + HOUR_MS;
// The planning decision doubled the known Claude allowances in Nov 24 units.
// The effective time is for our planning estimates, independent of provider resets.
export const CLAUDE_PLANNING_BASELINE_AT_MS = Date.parse("2026-12-21T20:06:55.685Z");
export const CLAUDE_PLANNING_MULTIPLIER = 2;
// Claude's holiday offer counts use at half until 4 pm Pacific on January 3, 2027. Amir asked
// on December 24, 2026 for plans to slow down when it ends, and may change this date.
export const CLAUDE_PLANNING_END_AT_MS = Date.parse("2027-01-04T00:00:00Z");

export function claudePlanningMultiplier(atMs) {
  return atMs >= CLAUDE_PLANNING_BASELINE_AT_MS && atMs < CLAUDE_PLANNING_END_AT_MS ? CLAUDE_PLANNING_MULTIPLIER : 1;
}
// The collectors retry after five minutes. Mark three missed intervals as
// stale, but retain observed usage and never treat the unobserved tail as idle.
export const PACE_MAX_AGE_MS = 15 * 60_000;
export const PACE_WINDOWS = {
  pace: { windowMs: HOUR_MS },
  pace4h: { windowMs: 4 * HOUR_MS },
  pace24h: { windowMs: DAY_MS },
};

// On December 24, 2026, 120 Claude accounts took a free reset. Stale readings
// in the same day's history dipped by 1 or 2 points and came back.
export const REFILL_DROP_POINTS = 5;

// Keep the same Redis keys and timestamped samples across fleet upgrades.
// Append and trim atomically. A recent sample that is too close to persist
// still belongs in this snapshot: in the Dec 15 audit the saved 13% → 44%
// missed the fresh 50% reading already used for the balance.
const RECORD_WEEKLY_USAGE = `
-- AIMGR_WEEKLY_USAGE_V2
local raw = redis.call('GET', KEYS[1])
local history = raw and cjson.decode(raw) or {}
local sample = cjson.decode(ARGV[1])
local now = tonumber(ARGV[2])
local plan = ARGV[3]
local record = ARGV[4] == "record"
local cutoff = now - ${HISTORY_MS}
local spacing = ${SAMPLE_SPACING_MS}
local recent = {}
local lastAt = cutoff - 1
local function valid(entry)
  return type(entry.observedAtMs) == 'number' and type(entry.weekUsedPercent) == 'number'
    and entry.weekUsedPercent >= 0 and entry.weekUsedPercent <= 100
    and type(entry.weekResetAt) == 'number' and entry.weekResetAt > entry.observedAtMs
end
for _, entry in ipairs(history) do
  if type(entry) == 'table' and valid(entry) and entry.observedAtMs > lastAt then
    table.insert(recent, entry)
    lastAt = entry.observedAtMs
  end
end
local changed = #recent ~= #history
-- A concurrent caller can already have advanced the saved samples. Do not
-- rewind its history or include its later observations in this snapshot.
local live = sample ~= cjson.null and valid(sample) and sample.observedAtMs <= now
local append = live and sample.observedAtMs >= cutoff and sample.observedAtMs > lastAt
if append and (#recent == 0 or sample.observedAtMs - lastAt >= spacing
    or math.abs(sample.weekResetAt - recent[#recent].weekResetAt) > ${HOUR_MS}
    or sample.plan ~= recent[#recent].plan) then
  table.insert(recent, sample)
  changed = true
end
if changed and record then
  if #recent == 0 then
    redis.call('DEL', KEYS[1])
  else
    local ttl = math.max(1, recent[#recent].observedAtMs - cutoff)
    redis.call('SET', KEYS[1], cjson.encode(recent), 'PX', ttl)
  end
end
-- Use the meter that supplied the balance as the last point, even if a
-- report taken later wrote something newer. If the provider meter is absent,
-- use the latest compatible saved observation at the snapshot's cutoff.
if live then
  while #recent > 0 and recent[#recent].observedAtMs >= sample.observedAtMs do
    table.remove(recent)
  end
  table.insert(recent, sample)
else
  while #recent > 0 and recent[#recent].observedAtMs > now do table.remove(recent) end
  sample = recent[#recent]
  if not sample or (plan ~= '' and sample.plan and sample.plan ~= plan) then return {} end
end

local function measure(window)
  local from = now - window
  local outside = sample.observedAtMs <= from
  if outside then from = sample.observedAtMs - window end
  local used = 0
  local start = nil
  local partial = false
  local resetGap = false
  local previous = recent[1]
  local joined = previous.verifiedOpening == true and previous.observedAtMs >= from
  local peak = previous.weekUsedPercent
  for i = 2, #recent do
    local entry = recent[i]
    local at = entry.observedAtMs
    local before = previous.observedAtMs
    local shift = entry.weekResetAt - previous.weekResetAt
    local samePlan = not entry.plan or not previous.plan or entry.plan == previous.plan
    if not samePlan or shift < -${HOUR_MS} then
      -- An incompatible plan or reset breaks the time series.
      start = nil
      used = 0
      partial = false
      resetGap = false
      joined = entry.verifiedOpening == true and at >= from
      peak = entry.weekUsedPercent
    elseif shift > ${HOUR_MS} or previous.weekUsedPercent - entry.weekUsedPercent >= ${REFILL_DROP_POINTS} then
      -- The last pre-reset counter and first post-reset counter are not
      -- observations of the boundary. Keep both segments, never debit a jump.
      -- A free Claude reset empties the meter and leaves its reset date alone.
      if at > from then resetGap = true end
      peak = entry.weekUsedPercent
    else
      if at > from then
        local observedStart = math.max(before, from)
        start = start or observedStart
        if before < from and at - before > 2 * spacing then partial = true end
        -- Interpolate only within one reset period. The peak includes earlier
        -- readings, so a dip and rebound cannot consume the same week twice.
        local rise = math.max(0, entry.weekUsedPercent - peak)
        used = used + rise * (at - observedStart) / (at - before)
      end
      peak = math.max(peak, entry.weekUsedPercent)
    end
    previous = entry
  end
  local elapsed = start and sample.observedAtMs - start or 0
  if elapsed <= 0 then return {} end
  local complete = live and not outside and not partial and not resetGap and (joined or start - from <= spacing) and sample.weekResetAt > now
  -- Redis's integer Lua replies would truncate fractional percentages.
  return {string.format('%.17g', used), elapsed, complete and 1 or 0, sample.observedAtMs, outside and 1 or 0, resetGap and 1 or 0, joined and 1 or 0}
end
return {
  measure(${HOUR_MS}),
  measure(${4 * HOUR_MS}),
  measure(${DAY_MS})
}
`;

// Each account contributes over its own observed span within the common
// trailing window. "Used" is equivalent plan weeks; "perDay" is the sum of
// unrounded rates. Missing rows or short histories can leave a partial rate.
// "hours" is the longest included span and completeness is a separate field.
export function summarizePoolPaces(pool, rows, measurements, nowMs) {
  const estimatedWeights = rows.some((row) => row.estimatedWeight === true);
  const hasBalance = (pool.measured ?? pool.capacity ?? rows.length) > (pool.awaitingResetReading ?? 0);
  const historyFailedAccounts = measurements.filter(item => item === null).length;
  pool.historyStatus = !historyFailedAccounts ? "ok" : historyFailedAccounts === rows.length ? "unavailable" : "partial";
  pool.paceQuality = {};
  for (const [field, { windowMs }] of Object.entries(PACE_WINDOWS)) {
    const hasInWindow = measurements.some((item, i) => Number.isFinite(rows[i]?.weight) && item?.[field] && !item[field].outsideWindow);
    let used = 0;
    let perDay = 0;
    let hours = 0;
    let coveredAccounts = 0;
    let completeAccounts = 0;
    let shortAccounts = 0;
    let staleAccounts = 0;
    let outsideWindowAccounts = 0;
    let joinedAccounts = 0;
    let resetGapAccounts = 0;
    let missingBaselineAccounts = 0;
    let oldestStaleObservedAtMs = null;
    let oldestObservedAtMs = null;
    let newestObservedAtMs = null;
    for (const [index, row] of rows.entries()) {
      const point = measurements[index]?.[field];
      const observedAtMs = point?.observedAtMs ?? row.observedAtMs;
      const stale = Number.isFinite(observedAtMs) && nowMs - observedAtMs > PACE_MAX_AGE_MS;
      if (stale) {
        staleAccounts += 1;
        oldestStaleObservedAtMs = Math.min(oldestStaleObservedAtMs ?? Infinity, observedAtMs);
      }
      // Dates from old windows are useful only as a last known estimate.
      // Avoid summing them into a rate that has observations in this window.
      if (!point && measurements[index] !== null) missingBaselineAccounts++;
      if (!point || !Number.isFinite(row.weight) || (hasInWindow && point.outsideWindow)) continue;
      if (point.joined) joinedAccounts++;
      if (point.resetGap) resetGapAccounts++;
      const accountUsed = (point.weight ?? row.weight) * point.usedFraction;
      const availableWindowMs = point.outsideWindow ? windowMs : windowMs - (nowMs - point.observedAtMs);
      const short = point.hours * HOUR_MS < availableWindowMs - SAMPLE_SPACING_MS;
      // A five-point rise observed over only 90 minutes of a four-hour
      // window contributes 0.3 weeks/day, rather than extrapolating to 0.8.
      // Keep the actual span when reads cover the window with normal polling lag.
      const rateHours = short || stale || point.joined ? windowMs / HOUR_MS : point.hours;
      used += accountUsed;
      perDay += accountUsed * 24 / rateHours;
      hours = Math.max(hours, point.hours);
      coveredAccounts += 1;
      if (short && !point.joined) shortAccounts += 1;
      if (point.outsideWindow) outsideWindowAccounts += 1;
      if (point.complete && (!short || point.joined) && !stale && !point.outsideWindow) completeAccounts += 1;
      oldestObservedAtMs = Math.min(oldestObservedAtMs ?? Infinity, point.observedAtMs);
      newestObservedAtMs = Math.max(newestObservedAtMs ?? 0, point.observedAtMs);
    }
    const incompleteAccounts = rows.length - completeAccounts;
    const quality = {
      historyFailedAccounts, missingBaselineAccounts, joinedAccounts, resetGapAccounts,
      coveredAccounts, totalAccounts: rows.length, incompleteAccounts, shortAccounts, outsideWindowAccounts,
      staleAccounts, oldestStaleObservedAtMs, partial: incompleteAccounts > 0, estimatedWeights,
      windowStartMs: nowMs - windowMs, windowEndMs: nowMs, oldestObservedAtMs, newestObservedAtMs,
    };
    pool.paceQuality[field] = quality;
    const forecastComputed = hasBalance && perDay > 0 && hasInWindow && nowMs - newestObservedAtMs <= PACE_MAX_AGE_MS;
    pool[field] = coveredAccounts ? {
      used, hours, perDay, ...quality,
      // A partial forecast still spends the observed rate against all usable
      // reserves. Readers use pace4h and show its coverage beside the date.
      forecastComputed,
      daysWithoutRefills: forecastComputed ? pool.left / perDay : null,
      lastsUntilMs: forecastComputed ? projectLastsUntil(rows, pool.left, perDay, nowMs) : null,
    } : null;
  }
  return pool;
}

// Earliest weekly depletion at this rate through seven days. Deduct usage
// before each refill, crediting only allowance already spent at the snapshot.
// Future usage on seats about to reset could bring back more. This assumes
// work can move between eligible accounts and ignores their shorter limits.
export function projectLastsUntil(rows, left, perDay, nowMs) {
  if (left <= 0) return nowMs;
  if (!(perDay > 0)) return null;
  const horizon = nowMs + 7 * DAY_MS;
  const resets = rows
    .filter((row) => row.weekResetAt > nowMs && row.weekResetAt <= horizon && row.weekUsedPercent > 0)
    .map((row) => ({ at: row.weekResetAt, used: row.weight * row.weekUsedPercent / 100 }))
    .sort((a, b) => a.at - b.at);
  resets.push({ at: horizon, used: 0 });
  const usedPerMs = perDay / DAY_MS;
  let cursor = nowMs;
  for (const reset of resets) {
    const depletedAt = cursor + left / usedPerMs;
    if (depletedAt <= reset.at) return Math.round(depletedAt);
    left += reset.used - usedPerMs * (reset.at - cursor);
    cursor = reset.at;
  }
  return null;
}

export function nativePlanPaces(rows, measurements, nowMs) {
  const groups = new Map();
  for (const [index, row] of rows.entries()) {
    if (!groups.has(row.plan)) groups.set(row.plan, { rows: [], measurements: [], weight: row.weight, estimatedWeights: !!row.estimatedWeight });
    const group = groups.get(row.plan);
    group.rows.push({ ...row, weight: 1, estimatedWeight: false });
    group.measurements.push(measurements[index]);
  }
  if (groups.size < 2 && rows[0]?.weight !== null) return [];
  return [...groups.entries()].sort(([a], [b]) => (a ?? "").localeCompare(b ?? "")).map(([plan, group]) => {
    const measured = group.rows.filter((row) => Number.isFinite(row.weekUsedPercent));
    const left = measured.reduce((total, row) => total + 1 - row.weekUsedPercent / 100, 0);
    return summarizePoolPaces({ plan, unit: "plan weeks", capacity: measured.length, left,
      awaitingResetReading: measured.filter(row => Number.isFinite(row.weekResetAt) && row.weekResetAt <= nowMs).length,
      weight: group.weight, estimatedWeights: group.estimatedWeights }, group.rows, group.measurements, nowMs);
  });
}

// Workspace-only histories may alternate between different members.
// Old Team samples measured its first (5-hour) window, not the week.
export function weeklyUsageKey(store, name, label, plan, memberBound) {
  const pool = name === "codex" && memberBound ? "codex-member-week"
    : name === "codex" && plan === "team" ? "codex-team-week" : name;
  return store.keys.poolUsage({ pool, label });
}

export async function readStatusPoolPace(store, pools, nowMs, { recordPace = false } = {}) {
  await Promise.all(Object.entries(pools).map(async ([name, pool]) => {
    const rows = pool.accountRows.filter((row) => row.countsTowardPool !== false);
    const measurements = await Promise.all(rows.map(async ({
      label, plan, memberBound, observedAtMs, weekUsedPercent, weekResetAt,
    }) => {
      if (!store) return null;
      const valid = Number.isSafeInteger(observedAtMs) && observedAtMs > 0 && observedAtMs <= nowMs
        && Number.isFinite(weekUsedPercent) && weekUsedPercent >= 0 && weekUsedPercent <= 100 && weekResetAt > observedAtMs;
      const planName = plan && plan !== "--" ? plan : "";
      const sample = valid ? { observedAtMs, weekUsedPercent, weekResetAt, ...(planName ? { plan: planName } : {}) } : null;
      try {
        const result = await store.client.eval(RECORD_WEEKLY_USAGE, {
          keys: [weeklyUsageKey(store, name, label, plan, memberBound)],
          arguments: [JSON.stringify(sample), String(nowMs), planName, recordPace ? "record" : "read"],
        });
        return Object.fromEntries(Object.keys(PACE_WINDOWS).flatMap((field, index) => {
          const [percent, elapsedMs, complete, observedAtMs, outside, resetGap, joined] = result[index] ?? [];
          return elapsedMs > 0 ? [[field, {
            usedFraction: Number(percent) / 100, hours: elapsedMs / HOUR_MS, complete: complete === 1, observedAtMs,
            outsideWindow: outside === 1, resetGap: resetGap === 1, joined: joined === 1,
          }]] : [];
        }));
      } catch {
        // A failed history for one account is a missing contribution.
        return null;
      }
    }));
    const planningMeasurements = name === "claude"
      ? measurements.map((item, index) => {
        const row = rows[index];
        if (!item || row.estimatedWeight || !["max_20x", "team"].includes(row.plan?.split("/").at(-1))) return item;
        return Object.fromEntries(Object.entries(item).map(([field, point]) => {
          const startedAtMs = point.observedAtMs - point.hours * HOUR_MS;
          const crossesChange = [CLAUDE_PLANNING_BASELINE_AT_MS, CLAUDE_PLANNING_END_AT_MS]
            .some((changeAtMs) => startedAtMs < changeAtMs && point.observedAtMs > changeAtMs);
          const scale = claudePlanningMultiplier(startedAtMs) / claudePlanningMultiplier(nowMs);
          if (scale === 1 && !crossesChange) return [field, point];
          // Keep earlier percentage changes on their measured scale. A span
          // across a change has no observed split, so its rate is incomplete.
          return [field, { ...point, weight: row.weight * scale, complete: point.complete && !crossesChange }];
        }));
      })
      : measurements;
    summarizePoolPaces(pool, rows, planningMeasurements, nowMs);
    pool.planPaces = nativePlanPaces(rows, measurements, nowMs);
  }));
}
