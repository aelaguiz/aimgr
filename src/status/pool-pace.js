export const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const SAMPLE_SPACING_MS = 10 * 60_000;
const HISTORY_MS = DAY_MS + HOUR_MS;
// The collectors retry after five minutes. Allow three intervals for an
// observation to reach the fleet, but never turn the unobserved tail into idle time.
export const PACE_MAX_AGE_MS = 15 * 60_000;
export const PACE_WINDOWS = {
  pace: { windowMs: HOUR_MS, minMs: HOUR_MS / 2 },
  pace4h: { windowMs: 4 * HOUR_MS, minMs: 2 * HOUR_MS },
  pace24h: { windowMs: DAY_MS, minMs: 12 * HOUR_MS },
};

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
local append = sample ~= cjson.null and valid(sample)
  and sample.observedAtMs >= cutoff and sample.observedAtMs <= now and sample.observedAtMs > lastAt
if append and (#recent == 0 or sample.observedAtMs - lastAt >= spacing) then
  table.insert(recent, sample)
  changed = true
end
if changed then
  if #recent == 0 then
    redis.call('DEL', KEYS[1])
  else
    local ttl = math.max(1, recent[#recent].observedAtMs - cutoff)
    redis.call('SET', KEYS[1], cjson.encode(recent), 'PX', ttl)
  end
end
if sample == cjson.null or not valid(sample) or sample.observedAtMs > now
    or now - sample.observedAtMs > ${PACE_MAX_AGE_MS} then return {} end
-- Use the meter that supplied the balance as the last point, even if a
-- report taken later has already written something newer to Redis.
while #recent > 0 and recent[#recent].observedAtMs >= sample.observedAtMs do
  table.remove(recent)
end
table.insert(recent, sample)

local function measure(from, minimum)
  local used = 0
  local start = nil
  local partial = false
  local previous = recent[1]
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
      peak = entry.weekUsedPercent
    elseif shift > ${HOUR_MS} then
      if at > from then
        if at - before > 2 * spacing then partial = true end
        if before >= from then
          -- The reset happened after a reading in the window. The first
          -- post-reset reading measures usage after it, even on early resets.
          used = used + entry.weekUsedPercent
          start = start or before
        elseif previous.weekResetAt >= from and previous.weekResetAt <= at then
          start = previous.weekResetAt
          used = used + entry.weekUsedPercent
        else
          -- The reset may straddle the start. Begin at the first sure baseline.
          start = at
        end
      end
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
  if elapsed < minimum then return {'0', 0, 0} end
  local complete = not partial and start - from <= spacing and sample.weekResetAt > now
  -- Redis's integer Lua replies would truncate fractional percentages.
  return {string.format('%.17g', used), elapsed, complete and 1 or 0}
end
return {
  measure(now - ${HOUR_MS}, ${PACE_WINDOWS.pace.minMs}),
  measure(now - ${4 * HOUR_MS}, ${PACE_WINDOWS.pace4h.minMs}),
  measure(now - ${DAY_MS}, ${PACE_WINDOWS.pace24h.minMs})
}
`;

// Each account contributes over its own observed span within the common
// trailing window. "Used" is equivalent plan weeks; "perDay" is the sum of
// unrounded rates. Missing rows or short histories can leave a partial rate.
// "hours" is the longest included span and completeness is a separate field.
export function summarizePoolPaces(pool, rows, measurements, nowMs) {
  const estimatedWeights = rows.some((row) => row.estimatedWeight === true);
  const staleAccounts = rows.filter(({ observedAtMs }) => Number.isFinite(observedAtMs)
    && nowMs - observedAtMs > PACE_MAX_AGE_MS).length;
  pool.paceQuality = {};
  for (const [field, { windowMs }] of Object.entries(PACE_WINDOWS)) {
    let used = 0;
    let perDay = 0;
    let hours = 0;
    let coveredAccounts = 0;
    let partial = false;
    let oldestObservedAtMs = null;
    let newestObservedAtMs = null;
    for (const [index, row] of rows.entries()) {
      const point = measurements[index]?.[field];
      if (!point) {
        partial = true;
        continue;
      }
      const accountUsed = row.weight * point.usedFraction;
      used += accountUsed;
      perDay += accountUsed * 24 / point.hours;
      hours = Math.max(hours, point.hours);
      coveredAccounts += 1;
      partial ||= !point.complete;
      oldestObservedAtMs = Math.min(oldestObservedAtMs ?? Infinity, point.observedAtMs);
      newestObservedAtMs = Math.max(newestObservedAtMs ?? 0, point.observedAtMs);
    }
    const quality = {
      coveredAccounts, totalAccounts: rows.length, staleAccounts, partial, estimatedWeights,
      windowStartMs: nowMs - windowMs, windowEndMs: nowMs, oldestObservedAtMs, newestObservedAtMs,
    };
    pool.paceQuality[field] = quality;
    pool[field] = coveredAccounts ? {
      used, hours, perDay, ...quality,
      // Existing one-hour readers interpret a null date as seven days of room.
      // Keep their prior projection. A new forecast always reads pace4h and
      // requires a complete window, regardless of the one-hour field.
      lastsUntilMs: partial && field !== "pace" ? null : projectLastsUntil(rows, pool.left, perDay, nowMs),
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

function codexPlanPaces(rows, measurements, nowMs) {
  const groups = new Map();
  for (const [index, row] of rows.entries()) {
    if (!groups.has(row.plan)) groups.set(row.plan, { rows: [], measurements: [] });
    const group = groups.get(row.plan);
    group.rows.push({ ...row, weight: 1, estimatedWeight: false });
    group.measurements.push(measurements[index]);
  }
  if (groups.size < 2) return [];
  return [...groups.entries()].sort(([a], [b]) => (a ?? "").localeCompare(b ?? "")).map(([plan, group]) => {
    const measured = group.rows.filter((row) => Number.isFinite(row.weekUsedPercent));
    const left = measured.reduce((total, row) => total + (row.weekResetAt > nowMs || !row.weekResetAt
      ? 1 - row.weekUsedPercent / 100 : 1), 0);
    return summarizePoolPaces({ plan, unit: "plan weeks", capacity: measured.length, left }, group.rows, group.measurements, nowMs);
  });
}

export async function recordStatusPoolPace(store, pools, nowMs) {
  await Promise.all(Object.entries(pools).map(async ([name, pool]) => {
    const rows = pool.accountRows.filter((row) => row.countsTowardPool !== false);
    const measurements = await Promise.all(rows.map(async ({
      label, plan, memberBound, observedAtMs, weekUsedPercent, weekResetAt,
    }) => {
      if (!Number.isSafeInteger(observedAtMs) || observedAtMs <= 0 || observedAtMs > nowMs
          || nowMs - observedAtMs > PACE_MAX_AGE_MS || !Number.isFinite(weekUsedPercent)
          || weekUsedPercent < 0 || weekUsedPercent > 100 || !(weekResetAt > observedAtMs)) return null;
      const sample = { observedAtMs, weekUsedPercent, weekResetAt, ...(plan && plan !== "--" ? { plan } : {}) };
      try {
        const result = await store.client.eval(RECORD_WEEKLY_USAGE, {
          // Workspace-only histories may alternate between different members.
          // Old Team samples measured its first (5-hour) window, not the week.
          keys: [store.keys.poolUsage({ pool: name === "codex" && memberBound ? "codex-member-week"
            : name === "codex" && plan === "team" ? "codex-team-week" : name, label })],
          arguments: [JSON.stringify(sample), String(nowMs)],
        });
        return Object.fromEntries(Object.keys(PACE_WINDOWS).flatMap((field, index) => {
          const [percent, elapsedMs, complete] = result[index] ?? [];
          return elapsedMs > 0 ? [[field, {
            usedFraction: Number(percent) / 100, hours: elapsedMs / HOUR_MS, complete: complete === 1, observedAtMs,
          }]] : [];
        }));
      } catch {
        // A failed history for one account is a missing contribution.
        return null;
      }
    }));
    summarizePoolPaces(pool, rows, measurements, nowMs);
    if (name === "codex") pool.planPaces = codexPlanPaces(rows, measurements, nowMs);
  }));
}
