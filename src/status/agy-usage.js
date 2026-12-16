import { withAgyConnection } from "../credentials/agy-local.js";
import { runAgyNative } from "../privacy/agy-native-invocation.js";
import { parseAgyNativeObservation, readAgyUsageCache, writeAgyUsageCache } from "./agy-observation.js";
import { AGY_STATUS_STALE_MS, readLocalAgyStatus } from "./agy-view.js";

export async function refreshAgyUsage(connection, { homeDir, config, env, nowMs, runAgyNativeImpl = runAgyNative }) {
  const { label, accountHome, profileRef } = connection;
  const request = { label, accountHome, profileRef, homeDir, config, env, args: [] };
  const usage = await runAgyNativeImpl({ ...request, operation: "usage" });
  if (usage?.exitCode !== 0) throw new Error(`Antigravity could not refresh quota for ${label}.`);
  // The approved commands share this connection's grant. Keep the quota if
  // Google lacks a credits plan, and serialize native calls under the lock.
  let credits;
  try { credits = await runAgyNativeImpl({ ...request, operation: "credits" }); }
  catch { /* The quota response can still be used. */ }
  const creditsReport = credits?.exitCode === 0 ? credits.statusReport : undefined;
  let observation = parseAgyNativeObservation(usage.statusReport, creditsReport, nowMs);
  let receivedPlan = false;
  if (!observation?.plan) {
    // Personal paid and starter accounts can omit plan_name from /credits.
    try {
      const banner = await runAgyNativeImpl({ ...request, operation: "plan" });
      const tier = banner?.statusReport?.trim();
      if (banner?.exitCode === 0 && tier) {
        receivedPlan = true;
        observation = parseAgyNativeObservation(usage.statusReport, creditsReport, nowMs, tier);
      }
    } catch { /* Keep Gemini quota when the signed-in banner is unavailable. */ }
  }
  if (!observation) throw new Error(`Antigravity did not return supported status fields for ${label}.`);
  if (!observation.plan && !receivedPlan) {
    // This cache belongs to the enrollment and is cleared on logout. A quota
    // reset can succeed independently of the plan read. Keep its original age.
    const previous = readAgyUsageCache(accountHome)?.observation;
    if (previous?.plan) return { ...observation, plan: previous.plan,
      planObservedAtMs: previous.planObservedAtMs ?? previous.observedAtMs };
  }
  return observation;
}

function shouldRefresh(cache, nowMs) {
  const elapsed = nowMs - cache?.lastAttemptAtMs;
  if (!(elapsed >= 0 && elapsed < AGY_STATUS_STALE_MS)) return true;
  // As with Claude's status, a reset invalidates the previous window. If a
  // refresh has already failed since the reset, honor its retry interval.
  return cache.observation?.buckets.some(({ resetAtMs }) => resetAtMs > cache.lastAttemptAtMs && resetAtMs <= nowMs) ?? false;
}

export async function collectAgyUsageStatus({
  homeDir, config, env, label, roster = [], recordPace = false, nowMs = Date.now(), runAgyNativeImpl, readLocalAgyStatusImpl = readLocalAgyStatus,
}) {
  const report = readLocalAgyStatusImpl(homeDir, { config, label });
  const ready = report.connections.filter((connection) => connection.availability === "ready"
    && connection.kind !== "api-key"
    && (recordPace || !connection.observation || shouldRefresh({
      observation: connection.observation, lastAttemptAtMs: connection.observation.observedAtMs,
    }, nowMs)));
  const failed = new Set();
  async function refresh({ label: accountLabel }) {
    try {
      await withAgyConnection(homeDir, accountLabel, async (connection) => {
        if (connection.status !== "ready" || connection.kind === "api-key") return;
        const old = readAgyUsageCache(connection.accountHome);
        if (old?.historyFailed) failed.add(accountLabel);
        const due = shouldRefresh(old, nowMs);
        if (!due && !recordPace) return;
        let observation = old?.observation;
        if (due) {
          try { observation = await refreshAgyUsage(connection, { homeDir, config, env, nowMs, runAgyNativeImpl }); }
          catch { /* Keep the provider timestamp unchanged on a failed refresh. */ }
        }
        const tier = roster.find(row => row.label === accountLabel)?.tier;
        if (observation?.plan === "Ultra" && tier) observation = { ...observation, tier };
        try { writeAgyUsageCache(connection.accountHome, observation, due ? nowMs : old.lastAttemptAtMs, recordPace); }
        catch { failed.add(accountLabel); }
      });
    } catch { /* Busy or inaccessible connections still get a local status row. */ }
  }
  for (let offset = 0; offset < ready.length; offset += 3) {
    await Promise.all(ready.slice(offset, offset + 3).map(refresh));
  }
  const result = ready.length ? readLocalAgyStatusImpl(homeDir, { config, label }) : report;
  for (const row of result.connections) {
    if (failed.has(row.label)) row.historyFailed = true;
    const tier = roster.find(entry => entry.label === row.label)?.tier;
    if (tier && row.observation?.plan === "Ultra") row.observation = { ...row.observation, tier };
  }
  return result;
}
