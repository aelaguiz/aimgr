import path from "node:path";
import { resolveAimgrStateDir } from "../io/paths.js";
import { PACE_MAX_AGE_MS, PACE_WINDOWS } from "./pool-pace.js";
import { AIMGR_REDIS_STATUS_CACHE_KIND, readCachedRedisStatusView, writeCachedRedisStatusView } from "./redis-cache.js";

// One dated fallback on the scheduled collector. Never copy a machine's
// grant, eligibility, session, API key or provider payload into this file.
function meter({ label, plan, weight, observedAtMs, weekUsedPercent, weekResetAt, sessionUsedPercent, sessionResetAt }) {
  return { label, plan, weight, observedAtMs, weekUsedPercent, weekResetAt, sessionUsedPercent, sessionResetAt };
}

export function retainClusterReadings({ homeDir, pools, machines, nowMs, recordPace }) {
  const cachePath = path.join(resolveAimgrStateDir({ homeDir }), "cluster-status.json");
  const previous = readCachedRedisStatusView({ homeDir, cachePath }).view;
  if (previous?.checkedAtMs > nowMs) return;
  const view = { kind: AIMGR_REDIS_STATUS_CACHE_KIND, checkedAtMs: nowMs };
  for (const name of ["claude", "codex", "agy"]) {
    const pool = pools[name];
    const prior = previous?.[name];
    const missingHost = machines.some(m => m.error || (name === "claude" && !m.claude)
      || (name === "agy" && m.view?.agy?.localState !== "available"));
    let missingMeters = 0;
    if (missingHost && Array.isArray(prior?.rows)) {
      const current = new Map(pool.accountRows.map(row => [row.label, row]));
      for (const saved of prior.rows) {
        if (typeof saved?.label !== "string" || !Number.isFinite(saved.observedAtMs) || saved.observedAtMs > nowMs) continue;
        const row = current.get(saved.label);
        if (row?.kind === "api-key" || Number.isFinite(row?.observedAtMs)) continue;
        const retained = { ...meter(saved), status: "unknown", machines: {}, lastKnown: true,
          subscriptionVerified: false, providerAllowed: null, exclusionReason: null, countsTowardPool: false };
        if (!row || row.countsTowardPool === false) missingMeters++;
        if (row) Object.assign(row, retained, { machines: row.machines ?? {} });
        else {
          pool.accountRows.push(retained);
          pool.accounts++;
        }
        pool.lastKnownAccounts = (pool.lastKnownAccounts ?? 0) + 1;
      }
    }
    if (pool.lastKnownAccounts) {
      for (const field of Object.keys(PACE_WINDOWS)) {
        for (const quality of [pool.paceQuality[field], pool[field]]) {
          if (!quality) continue;
          quality.partial = true;
          quality.totalAccounts += missingMeters;
          quality.incompleteAccounts += missingMeters;
        }
      }
    }
    const rows = pool.accountRows.filter(row => row.kind !== "api-key" && Number.isFinite(row.observedAtMs)
      && (row.countsTowardPool !== false || row.lastKnown)).map(meter);
    const rates = {};
    for (const field of Object.keys(PACE_WINDOWS)) {
      const pace = pool[field];
      const saved = prior?.rates?.[field];
      if (pace && !pace.historyFailedAccounts && !pool.lastKnownAccounts && nowMs - pace.newestObservedAtMs <= PACE_MAX_AGE_MS) {
        rates[field] = pace;
      } else if (saved && saved.newestObservedAtMs <= nowMs && Number.isFinite(saved.perDay)) {
        (pool.lastKnownPace ??= {})[field] = rates[field] = saved;
      }
    }
    view[name] = { rows, rates };
  }
  if (recordPace) {
    try { writeCachedRedisStatusView({ homeDir, cachePath, view }); }
    catch { return "write_failed"; }
  }
}
