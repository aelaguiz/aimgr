import test from "node:test";
import assert from "node:assert/strict";
import { connectRedisStore } from "../../src/coordination/redis-store.js";
import { CLAUDE_PLANNING_BASELINE_AT_MS, CLAUDE_PLANNING_END_AT_MS, projectLastsUntil, readStatusPoolPace } from "../../src/status/pool-pace.js";
import { formatPoolPaceLines } from "../../src/status/table.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-25T14:00:00Z");
const RESET = NOW + 2 * DAY;

function reading(hoursAgo, weekUsedPercent, weekResetAt = RESET) {
  return { observedAtMs: NOW - hoursAgo * HOUR, weekUsedPercent, weekResetAt };
}

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} should equal ${expected}`);
}

async function reporter() {
  const client = new FakeRedisClient({ nowMs: NOW });
  const store = await connectRedisStore({ client, keyPrefix: "aimgr:pace-test" });
  return {
    client,
    key: (pool = "claude", label = "seat") => store.keys.poolUsage({ pool, label }),
    seed: (samples, pool = "claude", label = "seat") => client.set(store.keys.poolUsage({ pool, label }), JSON.stringify(samples)),
    async report(rows, name = "claude", nowMs = NOW, left = 1) {
      const pool = { left, accountRows: rows };
      await readStatusPoolPace(store, { [name]: pool }, nowMs, { recordPace: true });
      return pool;
    },
  };
}

const seat = (sample, fields = {}) => ({ label: "seat", weight: 1, ...sample, ...fields });

test("Claude planning pace uses the new weight only for a span measured on the new baseline", async () => {
  const { client, key, seed, report } = await reporter();
  const baseline = CLAUDE_PLANNING_BASELINE_AT_MS;
  const plan = "max/max_20x";
  const ampleWeek = (offset, weekUsedPercent) => ({
    plan, observedAtMs: baseline + offset * HOUR, weekUsedPercent, weekResetAt: baseline + DAY,
  });
  const samples = [ampleWeek(-2, 20), ampleWeek(1, 25), ampleWeek(2, 30)];
  await seed(samples.slice(0, -1));
  const pool = await report([seat(samples.at(-1), { weight: 2 })], "claude", baseline + 2 * HOUR, 1.4);
  near(pool.pace.used, 0.1);
  assert.equal(pool.pace.partial, false);
  near(pool.pace4h.used, 0.1);
  assert.equal(pool.pace4h.partial, true);
  assert.deepEqual(JSON.parse(await client.get(key())), samples);
});

test("Claude planning pace returns to the measured weight when the offer ends and keeps earlier use doubled", async () => {
  const { seed, report } = await reporter();
  const end = CLAUDE_PLANNING_END_AT_MS;
  const plan = "max/max_20x";
  const week = (offset, weekUsedPercent) => ({
    plan, observedAtMs: end + offset * HOUR, weekUsedPercent, weekResetAt: end + DAY,
  });
  const samples = [week(-3, 10), week(-2, 20), week(1, 25), week(2, 30)];
  await seed(samples.slice(0, 1));
  near((await report([seat(samples[1], { weight: 2 })], "claude", end - 2 * HOUR, 1.6)).pace.used, 0.2);
  await seed(samples.slice(0, -1));
  const after = await report([seat(samples.at(-1), { weight: 1 })], "claude", end + 2 * HOUR, 0.7);
  near(after.pace.used, 0.05);
  assert.equal(after.pace.partial, false);
  assert.equal(after.pace4h.partial, true);
});

test("three trailing paces use the same fresh meter as the balance inside Redis save spacing", async () => {
  const { client, key, seed, report } = await reporter();
  const samples = [reading(24, 13), reading(4, 13), reading(1, 13), reading(0.1, 44)];
  await seed(samples);
  const pool = await report([seat(reading(0, 50))]);
  near(pool.pace.used, .37);
  near(pool.pace.perDay, 8.88);
  near(pool.pace4h.perDay, 2.22);
  near(pool.pace24h.perDay, .37);
  assert.equal(pool.pace.hours, 1);
  assert.equal(pool.pace4h.hours, 4);
  assert.equal(pool.pace24h.hours, 24);
  assert.equal(pool.pace4h.lastsUntilMs, NOW + Math.round(DAY / 2.22));
  assert.notEqual(pool.pace.lastsUntilMs, pool.pace4h.lastsUntilMs);
  assert.deepEqual(JSON.parse(await client.get(key())), samples);
});

test("twenty points in one hour count once and show 4.8, 1.2 and 0.2 across the three windows", async () => {
  const { seed, report } = await reporter();
  await seed([reading(24, 20), reading(4, 20), reading(1, 20)]);
  const pool = await report([seat(reading(0, 40))]);
  near(pool.pace.perDay, 4.8);
  near(pool.pace4h.perDay, 1.2);
  near(pool.pace24h.perDay, .2);
});

test("the start interpolates within a period and the end never extends past the provider reading", async () => {
  const { seed, report } = await reporter();
  await seed([reading(7 / 6, 10), reading(5 / 6, 14), reading(0.25, 20)]);
  const pool = await report([seat(reading(0.1, 24))]);
  near(pool.pace.used, .12);
  near(pool.pace.hours, .9);
  near(pool.pace.perDay, .12 * 24 / .9);
  assert.equal(pool.pace.oldestObservedAtMs, NOW - 0.1 * HOUR);
  assert.equal(pool.pace.partial, false);
});

test("cumulative peaks and resets count once, without interpolating a reset jump", async () => {
  const { seed, report } = await reporter();
  const resetAt = NOW - 0.5 * HOUR;
  await seed([
    reading(3, 90, resetAt), reading(1, 90, resetAt), reading(0.75, 95, resetAt),
    reading(0.65, 92, resetAt), reading(0.45, 0, RESET), reading(0.25, 5, RESET),
  ]);
  const pool = await report([seat(reading(0, 10))]);
  near(pool.pace.used, .15);
  near(pool.pace.perDay, 3.6);

  await seed([reading(1.1, 90), reading(0.9, 0, RESET + DAY)]);
  const crossing = await report([seat(reading(0, 10, RESET + DAY))]);
  near(crossing.pace.used, .1);
  near(crossing.pace.hours, .9);
  assert.equal(crossing.pace.partial, true);
  assert.equal(crossing.pace.resetGapAccounts, 1);
});

test("a free reset that keeps its reset date counts use on both sides, and a stale dip doesn't", async () => {
  const { seed, report } = await reporter();
  await seed([reading(3.9, 60), reading(3, 64), reading(2.8, 0), reading(1, 7)]);
  const refilled = await report([seat(reading(0, 9))]);
  near(refilled.pace.used, .02);
  near(refilled.pace4h.used, .13);
  assert.equal(refilled.pace4h.resetGapAccounts, 1);

  await seed([reading(3.9, 60), reading(3, 64), reading(2.8, 62), reading(1, 64)]);
  const dipped = await report([seat(reading(0, 65))]);
  near(dipped.pace4h.used, .05);
  assert.equal(dipped.pace4h.resetGapAccounts, 0);
});

test("idle is an observed zero; stale, short, invalid and excluded meters have explicit coverage", async () => {
  const { seed, report } = await reporter();
  await seed([reading(24, 50), reading(4, 50), reading(1, 50)]);
  await seed([reading(1.2, 5), reading(50 / 60, 10)], "claude", "stale");
  const rows = [
    seat(reading(0, 50)),
    seat(reading(50 / 60, 10), { label: "stale" }),
    seat(reading(0, -5), { label: "invalid" }),
    seat(reading(-0.1, 20), { label: "future" }),
    seat(reading(0, 100), { label: "credits", countsTowardPool: false }),
  ];
  const idle = await report(rows.slice(0, 1));
  assert.equal(idle.pace4h.perDay, 0);
  assert.equal(idle.pace4h.partial, false);
  assert.equal(idle.pace4h.lastsUntilMs, null);
  const pool = await report(rows, "claude", NOW, .5);
  near(pool.pace.perDay, 6 / 11);
  assert.equal(pool.pace.coveredAccounts, 2);
  assert.equal(pool.pace.totalAccounts, 4);
  assert.equal(pool.pace.staleAccounts, 1);
  assert.equal(pool.pace.oldestStaleObservedAtMs, NOW - 50 * MINUTE);
  assert.equal(pool.pace4h.shortAccounts, 1);
  assert.equal(pool.pace.incompleteAccounts, 3);
  assert.equal(pool.pace4h.partial, true);
  assert.equal(pool.pace4h.lastsUntilMs, NOW + 40 * HOUR);
  const missing = await report([rows[1]], "claude", NOW, .5);
  assert.equal(missing.pace4h.lastsUntilMs, null);
  assert.equal(missing.paceQuality.pace4h.staleAccounts, 1);
  const mixed = await report([seat(reading(0, 70)), rows[1]]);
  assert.equal(mixed.pace.partial, true);
  assert.equal(mixed.pace4h.forecastComputed, true);
  assert.equal(mixed.pace4h.lastsUntilMs, NOW + 16 * HOUR);
  const empty = await report([rows.at(-1)]);
  assert.equal(empty.paceQuality.pace4h.totalAccounts, 0);
  assert.equal(empty.pace4h, null);

  await seed([reading(3, 50)]);
  const short = await report([seat(reading(0, 60))]);
  near(short.pace24h.perDay, .1);
  assert.equal(short.pace4h.partial, true);
  assert.equal(short.pace4h.lastsUntilMs, NOW + 40 * HOUR);
});

test("five points observed over 90 minutes give a four-hour estimate without extrapolating the burst", async () => {
  const { seed, report } = await reporter();
  await seed([reading(1.5, 10)]);
  const pool = await report([seat(reading(0, 15))], "claude", NOW, .1);
  near(pool.pace4h.used, .05);
  near(pool.pace4h.perDay, .3);
  assert.equal(pool.pace4h.hours, 1.5);
  assert.equal(pool.pace4h.shortAccounts, 1);
  assert.equal(pool.pace4h.forecastComputed, true);
  assert.equal(pool.pace4h.lastsUntilMs, NOW + 8 * HOUR);
  assert.match(formatPoolPaceLines(pool, NOW).join("\n"),
    /Runs out at the 4-hour pace: in 8\.0h at the earliest at measured use · incomplete \(1\/1 measured, 1 incomplete\) · 1 short/);
});

test("a last-known pace is returned with its timestamp only when no observations overlap the window", async () => {
  const { seed, report } = await reporter();
  const older = [reading(5.1, 10), reading(5, 20)];
  await seed(older, "claude", "stale");
  const stale = seat({ observedAtMs: null, weekUsedPercent: null }, { label: "stale" });
  const fallback = await report([stale]);
  near(fallback.pace4h.perDay, .6);
  assert.equal(fallback.pace4h.outsideWindowAccounts, 1);
  assert.equal(fallback.pace4h.partial, true);
  assert.equal(fallback.pace4h.newestObservedAtMs, NOW - 5 * HOUR);
  assert.equal(fallback.pace4h.lastsUntilMs, null);
  assert.match(formatPoolPaceLines(fallback, NOW).join("\n"), /4h pace: .*last known.*5\.0h ago/);
  await seed([reading(.1, 8)]);
  const mixed = await report([seat(reading(0, 9)), stale]);
  near(mixed.pace4h.perDay, .06);
  assert.equal(mixed.pace4h.outsideWindowAccounts, 0);
  assert.equal(mixed.pace4h.coveredAccounts, 1);
  assert.equal(mixed.pace4h.staleAccounts, 1);
  assert.equal(mixed.pace4h.forecastComputed, true);
  assert.equal(mixed.pace4h.lastsUntilMs, null);
});

test("per-plan rates and dates use that plan's own weeks, independent of provisional pool weights", async () => {
  const { seed, report } = await reporter();
  await seed([reading(4, 10), reading(1, 20)], "codex");
  await seed([reading(4, 5), reading(1, 40)], "codex-member-week", "business");
  await seed([reading(4, 95), reading(1, 99)], "codex", "business");
  const plans = [
    seat(reading(0, 30), { plan: "promax" }),
    seat(reading(0, 50), { plan: "self_serve_business_prolite", label: "business", estimatedWeight: true, memberBound: true }),
  ];
  const pooled = await report(plans, "codex", NOW, 1.2);
  near(pooled.pace4h.perDay, 3.9);
  assert.equal(pooled.pace4h.estimatedWeights, true);
  const business = pooled.planPaces.find(plan => plan.plan === plans[1].plan);
  near(business.pace4h.perDay, 2.7);
  assert.equal(business.pace4h.lastsUntilMs, NOW + Math.round(0.5 * DAY / 2.7));
  assert.equal(business.pace4h.estimatedWeights, false);
  plans[1].weight = .5;
  const changed = await report(plans, "codex", NOW, .95);
  near(changed.pace4h.perDay, 2.55);
  assert.notEqual(changed.pace4h.lastsUntilMs, pooled.pace4h.lastsUntilMs);
  assert.equal(changed.planPaces.find(plan => plan.plan === plans[1].plan).weight, .5);
  for (const [i, plan] of changed.planPaces.entries()) assert.deepEqual(plan.pace4h, pooled.planPaces[i].pace4h);
});

test("a plan change or an incompatible reset starts a new history; team uses its weekly key", async () => {
  const { seed, report, client, key } = await reporter();
  const old = [reading(4, 25, RESET), reading(1, 35, RESET)];
  await seed(old, "codex");
  assert.equal((await report([seat(reading(0, 35), { plan: "team" })], "codex")).pace, null);
  assert.deepEqual(JSON.parse(await client.get(key("codex"))), old);
  assert.equal(JSON.parse(await client.get(key("codex-team-week")))[0].plan, "team");
  await seed([{ ...reading(1, 35), plan: "pro" }], "codex");
  assert.equal((await report([seat(reading(0, 5), { plan: "promax" })], "codex")).pace, null);
  await seed(old);
  assert.equal((await report([seat(reading(0, 5, RESET - HOUR - 1))])).pace, null);
});

test("atomic sampling leaves newer data alone, ignores future points and trims the retained history", async () => {
  const { client, key, seed, report } = await reporter();
  await seed([reading(26, 0), reading(1, 13), reading(-1 / 6, 60)]);
  const pool = await report([seat(reading(0, 50))]);
  near(pool.pace.used, .37);
  assert.deepEqual(JSON.parse(await client.get(key())), [reading(1, 13), reading(-1 / 6, 60)]);

  const current = [seat(reading(-2 / 6, 65))];
  await Promise.all([report(current, "claude", NOW + HOUR / 3), report(current, "claude", NOW + HOUR / 3)]);
  assert.deepEqual(JSON.parse(await client.get(key())), [reading(1, 13), reading(-1 / 6, 60), reading(-2 / 6, 65)]);
});

test("forecast checks exhaustion before crediting snapshot-spent units, within seven days", () => {
  const rows = [{ weight: 1, weekUsedPercent: 100, weekResetAt: NOW + HOUR / 2 }];
  assert.equal(projectLastsUntil(rows, .5, 12, NOW), NOW + 3 * HOUR);
  rows[0].weekResetAt = NOW + 2 * HOUR;
  assert.equal(projectLastsUntil(rows, .5, 12, NOW), NOW + HOUR);
  rows[0].weekResetAt = NOW + HOUR;
  assert.equal(projectLastsUntil(rows, .5, 12, NOW), NOW + HOUR);
  assert.equal(projectLastsUntil(rows, .5, 0, NOW), null);
  assert.equal(projectLastsUntil(rows, 0, 0, NOW), NOW);
  assert.equal(projectLastsUntil(rows, 5, .1, NOW), null);
});

test("only a verified opening establishes the full window when a new member joins", async () => {
  const { seed, report } = await reporter();
  await seed([{ ...reading(1.5, 10), verifiedOpening: true }]);
  const fresh = await report([seat(reading(0, 15))]);
  near(fresh.pace4h.perDay, .3);
  assert.equal(fresh.pace4h.joinedAccounts, 1);
  assert.equal(fresh.pace4h.partial, false);
  await seed([reading(1.5, 10)]);
  const unknown = await report([seat(reading(0, 15))]);
  assert.equal(unknown.pace4h.joinedAccounts, 0);
  assert.equal(unknown.pace4h.shortAccounts, 1);
  assert.equal(unknown.pace4h.partial, true);
});

test("a reset retains measured usage on both sides without inventing boundary use", async () => {
  const { seed, report } = await reporter();
  await seed([reading(4, 30, NOW - 2 * HOUR), reading(3, 41, NOW - 2 * HOUR), reading(1, 14)]);
  const pool = await report([seat(reading(0, 20))]);
  near(pool.pace4h.used, .17);
  assert.equal(pool.pace4h.partial, true);
  assert.equal(pool.pace4h.resetGapAccounts, 1);
  assert.equal(pool.pace4h.daysWithoutRefills, 1 / pool.pace4h.perDay);
});
