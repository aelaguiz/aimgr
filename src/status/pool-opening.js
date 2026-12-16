import { readAimgrConfig } from "../config/aimgr-config.js";
import { readClaudeAccountMetadata } from "../coordination/claude-metadata.js";
import { readCodexAccountMetadata } from "../coordination/codex-metadata.js";
import { connectRedisStore, closeRedisStore } from "../coordination/redis-store.js";
import { withAgyConnection } from "../credentials/agy-local.js";
import { readAgyUsageCache, saveAgyUsageCache } from "./agy-observation.js";
import { MAX_SAMPLES } from "./agy-pace.js";
import { HISTORY_MS, weeklyUsageKey } from "./pool-pace.js";

// An enrollment timestamp is not a subscription start. Only accept an
// explicitly verified start with a simultaneous provider reading, and never
// replace an earlier observation, another opening or a different meter.
function matchesFirst(sample, first, verified) {
  if (!Number.isSafeInteger(first?.observedAtMs) || first.weekResetAt <= first.observedAtMs
      || !Number.isFinite(first.weekUsedPercent) || first.weekUsedPercent < 0 || first.weekUsedPercent > 100
      || first.plan !== sample.plan || first.weekResetAt !== sample.weekResetAt
      || first.observedAtMs < sample.observedAtMs || (verified && first.observedAtMs !== sample.observedAtMs)) {
    throw new Error("Opening conflicts with the first stored subscription reading.");
  }
  if (first.observedAtMs !== sample.observedAtMs) return false;
  if (Math.abs(first.weekUsedPercent - sample.weekUsedPercent) > 1e-10) {
    throw new Error("Opening conflicts with the stored balance.");
  }
  return true;
}

async function recordAgyOpening(homeDir, label, sample) {
  await withAgyConnection(homeDir, label, connection => {
    if (connection.status !== "ready" || connection.kind === "api-key") throw new Error("Expected a local subscription.");
    const cache = readAgyUsageCache(connection.accountHome);
    if (!cache?.weeklySamples?.length || cache.historyFailed) throw new Error("Missing local subscription history.");
    const { observation, weeklySamples } = cache;
    const [at, left, reset] = weeklySamples[0];
    const same = matchesFirst(sample, { observedAtMs: at, weekUsedPercent: (1 - left) * 100, weekResetAt: reset,
      plan: observation.tier ?? observation.plan }, cache.verifiedOpeningAtMs);
    if (!same) {
      if (weeklySamples.length >= MAX_SAMPLES) throw new Error("Local history is full.");
      weeklySamples.unshift([sample.observedAtMs, 1 - sample.weekUsedPercent / 100, sample.weekResetAt]);
    }
    saveAgyUsageCache(connection.accountHome, { ...cache, verifiedOpeningAtMs: sample.observedAtMs });
  });
}

// Compare the original bytes under Redis's lock so a concurrent capture can
// never be lost. Keep the original expiry tied to the newest observation.
const SAVE_OPENING = `
-- AIMGR_WEEKLY_OPENING_V1
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
return 1`;

export async function recordOpening({ homeDir, nowMs, connectRedisStoreImpl = connectRedisStore }, input) {
  const { pool, label, plan, verifiedStartedAtMs, observedAtMs, weekUsedPercent, weekResetAt } = input ?? {};
  if (!["claude", "codex", "agy"].includes(pool) || typeof label !== "string" || !label
      || typeof plan !== "string" || !plan.trim() || plan === "--" || verifiedStartedAtMs !== observedAtMs
      || !Number.isSafeInteger(observedAtMs) || observedAtMs > nowMs || observedAtMs < nowMs - HISTORY_MS
      || !Number.isSafeInteger(weekResetAt) || weekResetAt <= observedAtMs
      || !Number.isFinite(weekUsedPercent) || weekUsedPercent < 0 || weekUsedPercent > 100) {
    throw new Error("Expected a verified subscription start and a matching dated opening balance.");
  }
  const sample = { plan, observedAtMs, weekUsedPercent, weekResetAt, verifiedOpening: true };
  if (pool === "agy") return recordAgyOpening(homeDir, label, sample);
  const store = await connectRedisStoreImpl(readAimgrConfig({ homeDir }).config.redis);
  try {
    const inventory = pool === "codex" ? await readCodexAccountMetadata(store) : await readClaudeAccountMetadata(store);
    const account = inventory.find(row => row.label === label);
    if (!account || account.unbound) throw new Error("Missing enrolled account or member binding.");
    const key = weeklyUsageKey(store, pool, label, plan, account.memberBinding);
    const raw = await store.client.get(key);
    const history = JSON.parse(raw);
    if (!Array.isArray(history) || !history.length || history[0]?.observedAtMs > nowMs) {
      throw new Error("Missing scheduled subscription history.");
    }
    const first = history[0];
    // Old samples may have no plan. Require a corroborating sample on the
    // same reset before linking them to the supplied opening.
    const firstPlan = history.find(entry => entry?.plan);
    const same = matchesFirst(sample, { ...first, plan: firstPlan && firstPlan.weekResetAt === first?.weekResetAt ? firstPlan.plan : null },
      first?.verifiedOpening);
    if (same) first.verifiedOpening = true;
    else history.unshift(sample);
    const saved = await store.client.eval(SAVE_OPENING, { keys: [key], arguments: [raw, JSON.stringify(history)] });
    if (!saved) throw new Error("Weekly history changed during import. Retry with the current history.");
  } finally {
    await closeRedisStore(store);
  }
}
