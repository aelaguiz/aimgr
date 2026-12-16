import test from "node:test";
import assert from "node:assert/strict";

import { summarizeAgyPool } from "../../src/status/agy-pool.js";
import { projectLastsUntil } from "../../src/status/pool-pace.js";
import { summarizePoolCapacity } from "../../src/status/table.js";

const NOW = Date.parse("2026-12-06T13:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function row(label, { plan = "Ultra 20x", remainingFraction = .5, resetAtMs = NOW + 3 * DAY,
  observedAtMs = NOW, fractionPerDay = .5, hours = 4, complete = true } = {}) {
  return { label, observation: {
    observedAtMs, plan, buckets: [{ id: "gemini-weekly", remainingFraction, resetAtMs }],
    weeklyPace4h: { fractionPerDay, hours, observedAtMs, complete },
  } };
}

test("Antigravity's only weekly balance and forecast work like equivalent Claude and Codex balances", () => {
  const rows = [row("a", { remainingFraction: .4, resetAtMs: NOW + 10 * HOUR, fractionPerDay: .3 }),
    row("b", { remainingFraction: 0 })];
  const agy = summarizeAgyPool(rows, NOW);
  const meters = rows.map(({ observation }) => {
    const meter = observation.buckets[0];
    return { weight: 1, weekUsedPercent: (1 - meter.remainingFraction) * 100, weekResetAt: meter.resetAtMs };
  });
  const same = summarizePoolCapacity(meters.map(({ weight, weekUsedPercent, weekResetAt }) => ({
    weight, planKey: "max_20x", knownPlan: true, week: { usedPercent: weekUsedPercent, resetAt: weekResetAt },
  })), NOW);
  for (const field of ["capacity", "used", "left", "returns", "halfBackMs", "nearlyFull", "held", "open"]) {
    assert.deepEqual(agy[field], same[field], field);
  }
  assert.equal(agy.returns["24h"], .6);
  assert.equal(agy.unit, "Ultra weeks");
  assert.equal(agy.pace, null);
  assert.equal(agy.pace4h.perDay, .8);
  assert.equal(agy.pace4h.lastsUntilMs, projectLastsUntil(meters, same.left, .8, NOW));
});

test("Antigravity distinguishes a stale rate, future reading, unknown plan and observed idle", () => {
  const mixed = summarizeAgyPool([
    row("stale", { observedAtMs: NOW - 16 * 60_000 }), row("future", { observedAtMs: NOW + 1 }),
    row("other plan", { plan: "Something New" }),
    row("ultra", { fractionPerDay: 0 }),
    { label: "key", kind: "api-key", observation: null },
  ], NOW);
  assert.deepEqual(mixed.unknownPlans, ["Something New"]);
  assert.equal(mixed.capacity, 2);
  assert.equal(mixed.pace4h.perDay, .5);
  assert.equal(mixed.pace4h.coveredAccounts, 2);
  assert.equal(mixed.pace4h.staleAccounts, 1);
  assert.equal(mixed.pace4h.partial, true);
  assert.equal(mixed.pace4h.lastsUntilMs, NOW + 2 * DAY);
  const old = summarizeAgyPool([row("ultra", { observedAtMs: NOW - 5 * HOUR })], NOW).pace4h;
  assert.equal(old.outsideWindowAccounts, 1);
  assert.equal(old.forecastComputed, false);
  assert.equal(old.lastsUntilMs, null);
});

test("Antigravity counts a Pro week as a twentieth of an Ultra week", () => {
  const mixed = summarizeAgyPool([row("ultra"), row("pro", { plan: "Pro", remainingFraction: 0, fractionPerDay: 2 })], NOW);
  assert.equal(mixed.capacity, 1.05);
  assert.ok(Math.abs(mixed.pace4h.perDay - .6) < 1e-9);
  assert.equal(mixed.pace4h.partial, false);
  const idle = summarizeAgyPool([row("ultra", { fractionPerDay: 0 })], NOW);
  assert.equal(idle.pace4h.perDay, 0);
  assert.equal(idle.pace4h.lastsUntilMs, null);
  assert.equal(idle.pace4h.partial, false);
});

test("Antigravity keeps short rates and projects four hours from use actually measured", () => {
  const pool = summarizeAgyPool([row("short", { remainingFraction: .1, hours: 1.5, fractionPerDay: .8, complete: false })], NOW);
  assert.ok(Math.abs(pool.pace4h.used - .05) < 1e-9);
  assert.ok(Math.abs(pool.pace4h.perDay - .3) < 1e-9);
  assert.equal(pool.pace4h.shortAccounts, 1);
  assert.equal(pool.pace4h.forecastComputed, true);
  assert.equal(pool.pace4h.lastsUntilMs, NOW + 8 * HOUR);
});

test("a generic Ultra subscription keeps native windows without inventing a multiplier", async () => {
  const { withAgyPoolSummary } = await import("../../src/status/agy-pool.js");
  const { parseAgyObservation } = await import("../../src/status/agy-observation.js");
  const subscription = (plan, tier) => {
    const seat = row(plan, { plan });
    return { ...seat, observation: parseAgyObservation({ ...seat.observation, tier }) };
  };
  const pool = withAgyPoolSummary([
    subscription("Google AI Ultra (20×)"), subscription("Ultra 5x"), subscription("Pro"),
    subscription("Google AI Ultra", "Ultra 20x"), subscription("Ultra"), subscription("Free"),
  ], NOW);
  assert.deepEqual(pool.accountRows.map(row => row.weight), [1, .25, .05, 1, null, null]);
  assert.deepEqual(pool.accountRows.map(row => row.subscriptionVerified), [true, true, true, true, true, false]);
  assert.deepEqual(pool.accountRows.map(row => row.weekUsedPercent), [50, 50, 50, 50, 50, 50]);
  assert.equal(pool.left, 1.15);
  assert.equal(pool.measured, 4);
  assert.equal(pool.pace4h.coveredAccounts, 4);
  assert.equal(pool.pace4h.partial, true);
  const unknown = pool.planPaces.find(row => row.plan === "Ultra");
  assert.equal(unknown.left, .5);
  assert.equal(unknown.pace4h.perDay, .5);
});
