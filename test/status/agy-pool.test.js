import test from "node:test";
import assert from "node:assert/strict";

import { summarizeAgyPool } from "../../src/status/agy-pool.js";
import { computePoolPace } from "../../src/status/pool-pace.js";
import { summarizePoolCapacity } from "../../src/status/table.js";

const NOW = Date.parse("2026-12-06T13:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// One account's week, as Google reports it for Antigravity and as AI Manager holds it for Claude and Codex.
const accounts = [
  { label: "a", used: 60, resetAt: NOW + 10 * HOUR, rate: 0.3, hours: 12 },
  { label: "b", used: 100, resetAt: NOW + 3 * DAY, rate: 0.5, hours: 6 },
  { label: "c", used: 20, resetAt: NOW - HOUR, rate: null, hours: null },
];

const agyRows = accounts.map(({ label, used, resetAt, rate, hours }) => ({
  label,
  observation: {
    observedAtMs: NOW - 60_000,
    plan: "Ultra",
    buckets: [{ id: "gemini-weekly", remainingFraction: 1 - used / 100, ...(used === 100 ? { remainingAmount: 0 } : {}), resetAtMs: resetAt }],
    ...(rate === null ? {} : { weeklyPace: { fractionPerDay: rate, hours, observedAtMs: NOW - 60_000 } }),
  },
}));

test("Antigravity's pool reads the same as a Claude or Codex pool given the same weeks", () => {
  const agy = summarizeAgyPool(agyRows, NOW);
  const same = summarizePoolCapacity(accounts.map(({ used, resetAt }) => ({
    weight: 1, planKey: "max_20x", knownPlan: true, week: { usedPercent: used, resetAt }, session: null, observedAtMs: NOW - 60_000,
  })), NOW);
  for (const field of ["capacity", "used", "left", "returns", "halfBackMs", "nearlyFull", "held", "open"]) {
    assert.deepEqual(agy[field], same[field], field);
  }
  assert.equal(agy.left, 3 - 1.6, "the week that already reset counts as fully back, as it does for Claude and Codex");
  assert.equal(agy.returns["24h"], 0.6);
  assert.equal(agy.unit, "Ultra weeks");

  // The same rates through Claude and Codex's pace give the same rate and run-out time.
  const pool = { left: agy.left, accountRows: accounts.map(({ label, used, resetAt }) => ({
    label, weight: 1, weekUsedPercent: resetAt <= NOW ? 0 : used, weekResetAt: resetAt,
  })) };
  const perAccount = new Map(accounts.filter(({ rate }) => rate !== null).map(({ label, rate, hours }) => (
    [label, [rate * 100 * hours / 24, NOW - hours * HOUR]]
  )));
  const claudeWay = computePoolPace(pool, perAccount, NOW);
  assert.ok(Math.abs(agy.pace.perDay - claudeWay.perDay) < 1e-9);
  assert.equal(agy.pace.perDay, 0.8);
  assert.equal(agy.pace.lastsUntilMs, claudeWay.lastsUntilMs);
});

test("an unknown plan or a stale rate stays out of Antigravity's pool, as it does elsewhere", () => {
  const rows = [
    ...agyRows.slice(0, 1),
    { label: "mystery", observation: { ...agyRows[1].observation, plan: "Something New" } },
  ];
  rows[0] = { ...rows[0], observation: { ...rows[0].observation, weeklyPace: { fractionPerDay: 0.3, hours: 12, observedAtMs: NOW - 2 * HOUR } } };
  const agy = summarizeAgyPool(rows, NOW);
  assert.equal(agy.capacity, 1);
  assert.deepEqual(agy.unknownPlans, ["Something New"]);
  assert.equal(agy.pace, null, "a rate older than an hour does not count");
});

test("Antigravity's pace keeps fresh rates, tolerates a little clock skew, and counts a Pro week as a twentieth", () => {
  const pace = (observedAtMs, fractionPerDay = 0.5) => ({ fractionPerDay, hours: 6, observedAtMs });
  const row = (label, plan, left, rate) => ({
    label,
    observation: { observedAtMs: NOW, plan, buckets: [{ id: "gemini-weekly", remainingFraction: left, resetAtMs: NOW + 4 * DAY }], weeklyPace: rate },
  });
  const at = (observedAtMs) => summarizeAgyPool([row("ultra", "Ultra", 0.5, pace(observedAtMs))], NOW).pace;
  assert.equal(at(NOW - 59 * 60_000).perDay, 0.5, "a rate stays good for an hour");
  assert.equal(at(NOW + 4 * 60_000).perDay, 0.5, "a reporting machine's clock a few minutes ahead still counts");
  assert.equal(at(NOW - HOUR), null);
  assert.equal(at(NOW + 6 * 60_000), null);

  const mixed = summarizeAgyPool([
    row("ultra", "Ultra", 0.5, pace(NOW)),
    row("pro", "Pro", 0, pace(NOW, 2)),
    { label: "never-read", observation: null },
  ], NOW);
  assert.equal(mixed.accounts, 3);
  assert.equal(mixed.measured, 2);
  assert.equal(mixed.capacity, 1.05);
  assert.ok(Math.abs(mixed.pace.perDay - 0.6) < 1e-9, "Ultra 0.5 a day plus a Pro week's 2 a day at a twentieth");

  const idle = summarizeAgyPool([row("ultra", "Ultra", 0.5, pace(NOW, 0))], NOW);
  assert.equal(idle.pace.perDay, 0);
  assert.equal(idle.pace.lastsUntilMs, null, "no use means it lasts at least the week");
});
