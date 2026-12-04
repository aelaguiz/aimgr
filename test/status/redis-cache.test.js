import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ANTHROPIC_PROVIDER, OPENAI_CODEX_PROVIDER } from "../../src/core/constants.js";
import {
  AIMGR_REDIS_STATUS_CACHE_KIND,
  createEmptyRedisCacheEnvelope,
  readCachedProviderUsage,
  readRedisCacheEnvelope,
  writeCachedProviderUsage,
} from "../../src/status/redis-cache.js";
import { mkTempHome } from "../helpers/files.js";

test("provider cache v3 discards old stripped usage, preserves status, and allowlists Codex credit fields", (t) => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const cachePath = path.join(homeDir, "redis-cache.json");
  const provider = OPENAI_CODEX_PROVIDER;
  const statusView = { kind: AIMGR_REDIS_STATUS_CACHE_KIND, accounts: [] };
  const entry = {
    identityBinding: `sha256:${"a".repeat(64)}`,
    usageObservedAtMs: 1,
    lastAttemptAtMs: 1,
  };
  fs.writeFileSync(cachePath, JSON.stringify({
    ...createEmptyRedisCacheEnvelope(),
    statusView,
    providerUsage: { version: 1, providers: { [provider]: { old: entry } } },
  }), { mode: 0o600 });
  assert.deepEqual(readCachedProviderUsage({ cachePath, provider }).entries, {});
  assert.deepEqual(readRedisCacheEnvelope({ cachePath }).envelope.statusView, statusView);

  const credits = { hasCredits: true, unlimited: true, overageLimitReached: true, balance: "-2.75", balanceVisible: true };
  const spendControl = { reached: true, individualLimit: 0 };
  const fields = { allowed: false, limitReached: true, rateLimitReachedType: "workspace" };
  writeCachedProviderUsage({
    cachePath,
    provider,
    entries: {
      team: { ...entry, usage: {
        ok: true, windows: [{ name: "168h", usedPercent: 50 }], ...fields,
        credits: { ...credits, note: "RAW_CREDITS" },
        spendControl: { ...spendControl, note: "RAW_SPEND_CONTROL" },
        raw: "RAW_USAGE",
      } },
    },
  });
  const cache = readRedisCacheEnvelope({ cachePath }).envelope;
  assert.equal(cache.providerUsage.version, 3);
  assert.deepEqual(cache.statusView, statusView);
  assert.deepEqual(cache.providerUsage.providers[provider].team.usage, {
    provider, ok: true, windows: [{ label: "Week", usedPercent: 50 }],
    ...fields,
    credits: { ...credits, balance: -2.75 },
    spendControl,
  });
  assert.doesNotMatch(fs.readFileSync(cachePath, "utf8"), /RAW_/);
});

test("the v2 provider cache keeps Claude allowance windows with spend unreported", (t) => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const cachePath = path.join(homeDir, "redis-cache.json");
  const provider = ANTHROPIC_PROVIDER;
  const entry = {
    identityBinding: `sha256:${"a".repeat(64)}`, usageObservedAtMs: 1, lastAttemptAtMs: 1,
    usage: { provider, ok: true, windows: [{ label: "Week", usedPercent: 100 }] },
  };
  fs.writeFileSync(cachePath, JSON.stringify({
    ...createEmptyRedisCacheEnvelope(),
    providerUsage: { version: 2, providers: { [provider]: { team: entry } } },
  }), { mode: 0o600 });
  assert.deepEqual(readCachedProviderUsage({ cachePath, provider }).entries.team.usage,
    { ...entry.usage, extraUsage: null, extraUsageObservedAtMs: null });
});

test("a delayed Codex cache writer cannot replace a newer stop with paying credits", (t) => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const cachePath = path.join(homeDir, "redis-cache.json");
  const provider = OPENAI_CODEX_PROVIDER;
  const identityBinding = `sha256:${"a".repeat(64)}`;
  const write = (observedAtMs, usage) => writeCachedProviderUsage({
    cachePath, provider,
    entries: { team: { identityBinding, usageObservedAtMs: observedAtMs, lastAttemptAtMs: observedAtMs, usage } },
  });
  const paying = {
    ok: true, windows: [{ label: "Week", usedPercent: 100 }], credits: { hasCredits: true },
  };
  write(2, { ok: true, spendControl: { reached: true } });
  write(1, paying);
  const read = () => readCachedProviderUsage({ cachePath, provider }).entries.team;
  assert.equal(read().usageObservedAtMs, 2);
  assert.equal(read().usage.spendControl.reached, true);
  write(3, paying);
  assert.equal(read().usageObservedAtMs, 3);
  assert.equal(read().usage.credits.hasCredits, true);
});
