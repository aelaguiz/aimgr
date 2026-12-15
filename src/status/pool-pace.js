const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const SAMPLE_SPACING_MS = 10 * 60_000;
const HISTORY_MS = DAY_MS + HOUR_MS;
// Pace is a one-hour moving average (Amir, Dec 10 2026: "a 1-hour moving average, showing me weeks a day"),
// so a change in how hard the seats work shows within the hour. Readings are still kept for a day.
export const PACE_WINDOW_MS = HOUR_MS;
const MIN_PACE_HOURS = 0.5;
// Beside it, the trailing day's rate, as the pace was before Dec 10 (at least two hours, at most a day).
export const DAY_PACE_WINDOW_MS = DAY_MS;
const MIN_DAY_PACE_HOURS = 2;

// A single Redis command checks the latest reading, appends, and trims so
// status running on two machines cannot overwrite or duplicate a reading.
const RECORD_WEEKLY_USAGE = `
-- AIMGR_WEEKLY_USAGE_V1
local raw = redis.call('GET', KEYS[1])
local history = raw and cjson.decode(raw) or {}
local sample = cjson.decode(ARGV[1])
local cutoff = tonumber(ARGV[2])
local spacing = tonumber(ARGV[3])
local windowStart = tonumber(ARGV[4])
local now = windowStart + ${PACE_WINDOW_MS}
local dayFrom = tonumber(ARGV[5] or windowStart)
local recent = {}
for _, entry in ipairs(history) do
  if entry.observedAtMs >= cutoff then table.insert(recent, entry) end
end
local changed = #recent ~= #history
local newest = recent[#recent]
if sample ~= cjson.null and sample.observedAtMs >= cutoff
  and (not newest or sample.observedAtMs - newest.observedAtMs >= spacing) then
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
local function rises(from)
  local used = 0
  local start = nil
  local previous = nil
  local peak = 0
  for _, entry in ipairs(recent) do
    if entry.observedAtMs > now then break end
    -- The weekly meter is cumulative. Keep its high reading even before
    -- the rate window, so recovering from a dip cannot spend the week twice.
    local baseline = 0
    if previous and type(previous.weekResetAt) == 'number' and type(entry.weekResetAt) == 'number' then
      local shift = entry.weekResetAt - previous.weekResetAt
      if math.abs(shift) <= ${HOUR_MS} then baseline = peak end
      if shift >= -${HOUR_MS} and entry.observedAtMs >= from then
        used = used + math.max(0, entry.weekUsedPercent - baseline)
        if not start or previous.observedAtMs < start then start = previous.observedAtMs end
      end
    end
    peak = math.max(baseline, entry.weekUsedPercent)
    previous = entry
  end
  return used, start or -1
end
local used, start = rises(windowStart)
local dayUsed, dayStart = rises(dayFrom)
-- Lua number replies truncate to integers. Send the percentages as decimal strings; -1 means no start.
return {string.format('%.17g', used), start, string.format('%.17g', dayUsed), dayStart}
`;

export function computePoolPace(pool, perAccount, nowMs, { minHours = MIN_PACE_HOURS, maxHours = Infinity } = {}) {
  const allowanceRows = pool.accountRows.filter((row) => row.countsTowardPool !== false);
  let used = 0;
  let perDay = 0;
  let earliestStart = nowMs;
  for (const account of allowanceRows) {
    const [usedPercent, startMs] = perAccount.get(account.label) ?? [0];
    const accountUsed = account.weight * usedPercent / 100;
    used += accountUsed;
    if (startMs !== undefined) {
      earliestStart = Math.min(earliestStart, startMs);
      perDay += accountUsed / Math.max(minHours, Math.min(maxHours, (nowMs - startMs) / HOUR_MS)) * 24;
    }
  }

  const hours = Math.min(maxHours, (nowMs - earliestStart) / HOUR_MS);
  if (hours < minHours) return null;
  return { used, hours, perDay, lastsUntilMs: projectLastsUntil(allowanceRows, pool.left, perDay, nowMs) };
}

// When the pool runs out at this pace, counting each week that resets within the next seven days back in.
// Every pool (Claude, Codex, Antigravity) projects through here, so their forecasts agree on method.
export function projectLastsUntil(rows, left, perDay, nowMs) {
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
    if (depletedAt < reset.at) return Math.round(depletedAt);
    left += reset.used - usedPerMs * (reset.at - cursor);
    cursor = reset.at;
  }
  return null;
}

export async function recordStatusPoolPace(store, pools, nowMs) {
  const results = await Promise.all(Object.entries(pools).map(async ([name, pool]) => {
    const perAccount = await Promise.all(pool.accountRows.filter((row) => row.countsTowardPool !== false).map(async ({
      label, plan, memberBound, observedAtMs, weekUsedPercent, weekResetAt,
    }) => {
      const sample = observedAtMs !== null && weekUsedPercent !== null
        ? { observedAtMs, weekUsedPercent, weekResetAt }
        : null;
      const [usedPercent, startMs, dayUsedPercent, dayStartMs] = await store.client.eval(RECORD_WEEKLY_USAGE, {
        // Workspace-only histories may alternate between different members.
        // Old Team samples measured its first (5-hour) window, not the week.
        keys: [store.keys.poolUsage({ pool: name === "codex" && memberBound ? "codex-member-week"
          : name === "codex" && plan === "team" ? "codex-team-week" : name, label })],
        arguments: [JSON.stringify(sample), String(nowMs - HISTORY_MS), String(SAMPLE_SPACING_MS), String(nowMs - PACE_WINDOW_MS),
          String(nowMs - DAY_PACE_WINDOW_MS)],
      });
      const begun = (ms) => (ms === undefined || ms === null || Number(ms) < 0 ? undefined : Number(ms));
      return [label, [Number(usedPercent), begun(startMs)], [Number(dayUsedPercent ?? 0), begun(dayStartMs)]];
    }));
    const hour = new Map(perAccount.map(([label, reading]) => [label, reading]));
    const day = new Map(perAccount.map(([label, , reading]) => [label, reading]));
    return [pool, computePoolPace(pool, hour, nowMs),
      computePoolPace(pool, day, nowMs, { minHours: MIN_DAY_PACE_HOURS, maxHours: DAY_PACE_WINDOW_MS / HOUR_MS })];
  }));
  for (const [pool, pace, pace24h] of results) {
    pool.pace = pace; // the last hour's rate, which the forecast uses
    pool.pace24h = pace24h;
  }
}
