const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const SAMPLE_SPACING_MS = 10 * 60_000;
const HISTORY_MS = DAY_MS + HOUR_MS;
// Pace is a one-hour moving average (Amir, Dec 10 2026: "a 1-hour moving average, showing me weeks a day"),
// so a change in how hard the seats work shows within the hour. Readings are still kept for a day.
export const PACE_WINDOW_MS = HOUR_MS;
const MIN_PACE_HOURS = 0.5;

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
local used = 0
local start = nil
local previous = nil
for _, entry in ipairs(recent) do
  if entry.observedAtMs > now then break end
  if entry.observedAtMs >= windowStart and previous
    and type(previous.weekResetAt) == 'number' and type(entry.weekResetAt) == 'number' then
    local shift = entry.weekResetAt - previous.weekResetAt
    if shift >= -${HOUR_MS} then
      local rise = shift > ${HOUR_MS} and entry.weekUsedPercent
        or math.max(0, entry.weekUsedPercent - previous.weekUsedPercent)
      used = used + rise
      if not start or previous.observedAtMs < start then start = previous.observedAtMs end
    end
  end
  previous = entry
end
-- Lua number replies truncate to integers. Send the percentage as a decimal string.
return {string.format('%.17g', used), start}
`;

export function computePoolPace(pool, perAccount, nowMs) {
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
      perDay += accountUsed / Math.max(MIN_PACE_HOURS, (nowMs - startMs) / HOUR_MS) * 24;
    }
  }

  const hours = (nowMs - earliestStart) / HOUR_MS;
  if (hours < MIN_PACE_HOURS) return null;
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
      label, plan, observedAtMs, weekUsedPercent, weekResetAt,
    }) => {
      const sample = observedAtMs !== null && weekUsedPercent !== null
        ? { observedAtMs, weekUsedPercent, weekResetAt }
        : null;
      const [usedPercent, startMs] = await store.client.eval(RECORD_WEEKLY_USAGE, {
        // Old Team samples measured its first (5-hour) window, not the week.
        keys: [store.keys.poolUsage({ pool: name === "codex" && plan === "team" ? "codex-team-week" : name, label })],
        arguments: [JSON.stringify(sample), String(nowMs - HISTORY_MS), String(SAMPLE_SPACING_MS), String(nowMs - PACE_WINDOW_MS)],
      });
      return [label, [Number(usedPercent), startMs]];
    }));
    return [pool, computePoolPace(pool, new Map(perAccount), nowMs)];
  }));
  for (const [pool, pace] of results) pool.pace = pace;
}
