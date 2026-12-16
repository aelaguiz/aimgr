import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { OPENAI_CODEX_PROVIDER as provider } from "../../src/core/constants.js";
import { fetchCodexUsageSnapshot } from "../../src/pool/usage.js";
import { buildClusterPools } from "../../src/status/cluster-view.js";
import { readCachedProviderUsage, writeCachedProviderUsage } from "../../src/status/redis-cache.js";
import { readStatusAccountUsedPercent } from "../../src/status/table.js";
import { mkTempHome } from "../helpers/files.js";

test("native zero and unknown Codex readings stay distinct through the local cache and fleet report", async t => {
  const now = Date.now();
  const reset_at = Math.floor(now / 1000) + 7200;
  const session = { limit_window_seconds: 18_000, reset_at };
  const week = { limit_window_seconds: 604_800, reset_at, used_percent: 0 };
  async function read(primary_window, secondary_window, managedSubscription = false) {
    const data = { plan_type: "promax",
      rate_limit: { allowed: true, limit_reached: false, primary_window, secondary_window } };
    return fetchCodexUsageSnapshot({
      accessToken: "fixture", managedSubscription,
      fetchJsonWithTimeoutImpl: async () => ({ ok: true, json: async () => data }),
    });
  }

  const explicit = await read({ ...session, used_percent: 0 }, week);
  const missing = await read(session, { ...week, used_percent: null });
  const weekOnly = await read(week, null, true);
  assert.equal(weekOnly.managedWindowUsage.weekOnly, true);
  const legacy = { ...explicit, windows: explicit.windows.map(({ label, resetAt }) => ({
    label, resetAt, usedPercent: 0,
  })) };

  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const cachePath = path.join(homeDir, "redis-cache.json");
  const source = { explicit, missing, week_only: weekOnly, legacy };
  writeCachedProviderUsage({ cachePath, provider, entries: Object.fromEntries(
    Object.entries(source).map(([label, usage]) => [label, {
      identityBinding: `sha256:${"a".repeat(64)}`, lastAttemptAtMs: now, usageObservedAtMs: now, usage,
    }]),
  ) });
  const accounts = Object.entries(readCachedProviderUsage({ cachePath, provider }).entries).map(([label, entry]) => ({
    label, provider, plan: "promax", operator: { status: "ready", eligible: true },
    usage: { ...entry.usage, observedAtMs: entry.usageObservedAtMs },
  }));
  const rows = buildClusterPools([{ name: "fixture", view: { accounts } }], { nowMs: now }).codex.accountRows;
  assert.equal(rows.find(row => row.label === "week_only").weeklyOnly, true);
  assert.equal(rows.find(row => row.label === "missing").weeklyOnly, false);
  assert.deepEqual(Object.fromEntries(rows.map(row => [row.label, [
    row.weekUsedPercent, row.sessionUsedPercent, row.usage.windows.map(window => window.zeroUsageObserved),
    readStatusAccountUsedPercent(row.usage, 0),
  ]])), {
    explicit: [0, 0, [true, true], 0],
    missing: [null, null, [undefined, undefined], null],
    legacy: [null, null, [undefined, undefined], null],
    week_only: [0, null, [true], 0],
  });
});
