import test from "node:test";
import assert from "node:assert/strict";
import { connectRedisStore } from "../../src/coordination/redis-store.js";
import { computePoolPace, recordStatusPoolPace } from "../../src/status/pool-pace.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-11-25T14:00:00Z");
const RESET = NOW + 2 * DAY;

function reading(hoursAgo, weekUsedPercent, weekResetAt = RESET) {
  return { observedAtMs: NOW - hoursAgo * HOUR, weekUsedPercent, weekResetAt };
}

test("pool pace sums weighted account usage and takes the earliest counted start", () => {
  const perAccount = new Map([
    ["same-week", [2, NOW - 1.25 * HOUR]],
    ["reset", [5, NOW - HOUR]],
    ["stale", [0]],
  ]);
  const pool = { left: 10, accountRows: [
    { label: "same-week", weight: 1 },
    { label: "reset", weight: 0.46 },
    { label: "stale", weight: 1 },
  ] };
  const pace = computePoolPace(pool, perAccount, NOW);
  assert.equal(pace.used.toFixed(3), "0.043");
  assert.equal(pace.hours, 1.25);
  assert.equal(pace.perDay.toFixed(3), "0.936");
  assert.equal(pace.lastsUntilMs, null);
});

test("pool pace sums each account's daily rate over its own observed span", () => {
  const pool = { left: 10, accountRows: [
    { label: "long", weight: 1 },
    { label: "short", weight: 1 },
  ] };
  const perAccount = new Map([
    ["long", [10, NOW - 20 * HOUR]],
    ["short", [30, NOW - 3 * HOUR]],
  ]);
  const pace = computePoolPace(pool, perAccount, NOW);
  assert.equal(pace.used, 0.4);
  assert.equal(pace.hours, 20);
  assert.equal(pace.perDay, 0.1 / 20 * 24 + 0.3 / 3 * 24);
});

test("pool pace needs readings at least half an hour back and measures the observed span", () => {
  const pool = { left: 4, accountRows: [{ label: "account", weight: 1 }, { label: "stale", weight: 1 }] };
  const perAccount = new Map([
    ["stale", [0]],
    ["account", [12.5, NOW - 0.49 * HOUR]],
  ]);
  assert.equal(computePoolPace(pool, perAccount, NOW), null);
  perAccount.set("account", [12.5, NOW - HOUR]);
  assert.deepEqual(computePoolPace(pool, perAccount, NOW), {
    used: 0.125, hours: 1, perDay: 3, lastsUntilMs: NOW + 32 * HOUR,
  });
  // A span shorter than half an hour counts as half an hour, so one fresh reading can't spike the rate.
  perAccount.set("stale", [12.5, NOW - HOUR / 3]);
  assert.equal(computePoolPace(pool, perAccount, NOW).perDay, 9);
});

test("forecast adds remaining weekly resets before it can run out", () => {
  const perAccount = new Map([["account", [50, NOW - 24 * HOUR]]]);
  const resetAt = NOW + 12 * HOUR;
  const pool = { left: 0.5, accountRows: [
    { label: "account", weight: 1, weekUsedPercent: 100, weekResetAt: resetAt },
  ] };
  assert.equal(computePoolPace(pool, perAccount, NOW).lastsUntilMs, NOW + 3 * DAY);

  pool.accountRows[0].weekResetAt = NOW + DAY;
  assert.equal(computePoolPace(pool, perAccount, NOW).lastsUntilMs, NOW + 3 * DAY);

  pool.accountRows[0].weekResetAt = NOW + DAY + MINUTE;
  assert.equal(computePoolPace(pool, perAccount, NOW).lastsUntilMs, NOW + DAY);
});

test("Redis history appends readings ten minutes apart, trims at 25 hours, and scopes by pool", async () => {
  const client = new FakeRedisClient({ nowMs: NOW });
  const store = await connectRedisStore({ client, keyPrefix: "aimgr:pace-test" });
  const label = "account";
  const key = store.keys.poolUsage({ pool: "claude", label });
  assert.equal(key, "aimgr:pace-test:poolUsage:claude:account");
  const write = (nowMs, observedAtMs, weekUsedPercent, name = "claude") => recordStatusPoolPace(store, {
    [name]: { left: 0.5, accountRows: [{ label, weight: 1, observedAtMs, weekUsedPercent, weekResetAt: RESET }] },
  }, nowMs);

  await write(NOW, NOW, 10);
  await write(NOW + 9 * MINUTE, NOW + 9 * MINUTE, 15);
  await write(NOW + 10 * MINUTE, NOW, 20);
  await write(NOW + 10 * MINUTE, NOW - MINUTE, 0);
  await Promise.all([write(NOW + 10 * MINUTE, NOW + 10 * MINUTE, 25), write(NOW + 10 * MINUTE, NOW + 10 * MINUTE, 25)]);
  await write(NOW + 10 * MINUTE, NOW + 10 * MINUTE, 50, "codex");
  assert.deepEqual(JSON.parse(await client.get(key)), [reading(0, 10), reading(-1 / 6, 25)]);
  assert.equal(JSON.parse(await client.get(store.keys.poolUsage({ pool: "codex", label })))[0].weekUsedPercent, 50);

  client.advanceTime(25 * HOUR + MINUTE);
  await write(client.nowMs, NOW + 10 * MINUTE, 25);
  assert.deepEqual(JSON.parse(await client.get(key)), [reading(-1 / 6, 25)]);

  client.advanceTime(10 * MINUTE);
  await write(client.nowMs, NOW + 10 * MINUTE, 25);
  assert.equal(await client.get(key), null);
});

test("Codex Team starts a new weekly history and an account on credits contributes no pace or reset", async () => {
  const client = new FakeRedisClient({ nowMs: NOW });
  const store = await connectRedisStore({ client, keyPrefix: "aimgr:pace-test" });
  const label = "cratejoy";
  const oldKey = store.keys.poolUsage({ pool: "codex", label });
  const weekKey = store.keys.poolUsage({ pool: "codex-team-week", label });
  const oldHistory = [reading(4, 90, NOW + HOUR), reading(3, 20, NOW + 2 * HOUR)];
  await client.set(oldKey, JSON.stringify(oldHistory));
  const team = { label, plan: "team", weight: 1, ...reading(2, 20) };
  const pool = { left: 0.8, accountRows: [team] };
  await recordStatusPoolPace(store, { codex: pool }, NOW);
  assert.equal(pool.pace, null);
  assert.deepEqual(JSON.parse(await client.get(weekKey)), [reading(2, 20)]);
  assert.deepEqual(JSON.parse(await client.get(oldKey)), oldHistory);

  Object.assign(team, { ...reading(0, 100), countsTowardPool: false });
  await recordStatusPoolPace(store, { codex: pool }, NOW);
  assert.equal(pool.pace, null);
  assert.deepEqual(JSON.parse(await client.get(weekKey)), [reading(2, 20)]);
  assert.deepEqual(JSON.parse(await client.get(oldKey)), oldHistory);

  pool.accountRows.push({ label: "pro", weight: 1, weekUsedPercent: 0 });
  const pace = computePoolPace(pool, new Map([
    [label, [100, NOW - 24 * HOUR]], ["pro", [50, NOW - 12 * HOUR]],
  ]), NOW);
  assert.deepEqual(pace, { used: 0.5, hours: 12, perDay: 1, lastsUntilMs: NOW + 0.8 * DAY });
});

test("Redis calculates fractional usage from the latest retained baseline and valid weekly pairs", async () => {
  const client = new FakeRedisClient({ nowMs: NOW });
  const store = await connectRedisStore({ client, keyPrefix: "aimgr:pace-math" });
  const cases = [
    // Readings older than the hour count only as the baseline for the first rise inside it.
    { label: "baseline", samples: [reading(25.01, 0), reading(3, 5), reading(1.5, 10), reading(1, 10.125), reading(0.5, 10.375), reading(-1, 90)], used: 0.00375, hours: 1.5 },
    { label: "reset", samples: [reading(1.2, 80), reading(1, 85, RESET + HOUR), reading(0.6, 90, RESET), reading(0.2, 12.25, RESET + HOUR + 1)], used: 0.2225, hours: 1.2 },
    { label: "falling", samples: [reading(1.25, 50), reading(0.25, 40)], used: 0, hours: 1.25 },
    { label: "rebound", samples: [reading(3, 100), reading(1.5, 100), reading(1.2, 0), reading(0.2, 100, RESET - 444)], used: 0, hours: 1.2 },
    { label: "new-usage", samples: [reading(1.2, 40), reading(0.9, 0), reading(0.7, 30), reading(0.3, 45)], used: 0.05, hours: 1.2 },
    { label: "new-week", samples: [reading(1.2, 100), reading(0.9, 0), reading(0.3, 6, RESET + 7 * DAY)], used: 0.06, hours: 1.2 },
    { label: "earlier-reset", samples: [reading(1.25, 10), reading(0.25, 20, RESET - HOUR - 1)], pace: null },
    { label: "missing-reset", samples: [reading(1.25, 10, null), reading(0.25, 20)], pace: null },
    { label: "string-reset", samples: [reading(1.25, 10, String(RESET)), reading(0.25, 20)], pace: null },
    { label: "future", samples: [reading(1.25, 10), reading(-1, 20)], pace: null },
  ];
  for (const item of cases) {
    const key = store.keys.poolUsage({ pool: "claude", label: item.label });
    await client.set(key, JSON.stringify(item.samples));
    const pool = { left: 10, accountRows: [{ label: item.label, weight: 1, observedAtMs: null, weekUsedPercent: null }] };
    await recordStatusPoolPace(store, { claude: pool }, NOW);
    if (item.pace === null) {
      assert.equal(pool.pace, null, item.label);
    } else {
      assert.equal(pool.pace.used, item.used, item.label);
      assert.equal(pool.pace.hours, item.hours, item.label);
    }
    if (item.label === "rebound") assert.equal(pool.pace24h.used, 0);
    if (item.label === "baseline") {
      // The trailing day counts every rise since 3 hours ago, at least two hours and at most a day.
      assert.equal(pool.pace24h.used, 0.05375);
      assert.equal(pool.pace24h.hours, 3);
      assert.equal(pool.pace24h.perDay, 0.05375 / 3 * 24);
      assert.deepEqual(JSON.parse(await client.get(key)), item.samples.slice(1));
    }
  }
});

test("Business seats ignore mixed history and refill independently at their own weekly resets", async () => {
  const { buildStatusAccountTable } = await import("../../src/status/render.js");
  const client = new FakeRedisClient({ nowMs: NOW });
  const store = await connectRedisStore({ client, keyPrefix: "aimgr:pace-test" });
  const accounts = [1, 2].map(i => ({
    label: "seat" + i, memberBinding: String(i).repeat(64), provider: "openai-codex",
    plan: "self_serve_business_prolite", operator: { status: "ready" },
    usage: { ok: true, observedAtMs: NOW, windows: [
      { label: "Week", usedPercent: i * 10, resetAt: NOW + i * 5 * HOUR },
    ] },
  }));
  const { pool } = buildStatusAccountTable(accounts, NOW, { codex: true });
  assert.equal(pool.returns["6h"], 0.1);
  assert.equal(pool.returns["12h"].toFixed(2), "0.30");
  for (const row of pool.accountRows) {
    const key = pool => store.keys.poolUsage({ pool, label: row.label });
    await client.set(key("codex"), JSON.stringify([reading(1, 90)]));
    await client.set(key("codex-member-week"), JSON.stringify([
      reading(24, row.weekUsedPercent - 8, row.weekResetAt),
      reading(1.1, row.weekUsedPercent - 3, row.weekResetAt),
      reading(1, row.weekUsedPercent - 3, row.weekResetAt),
    ]));
  }
  await recordStatusPoolPace(store, { codex: pool }, NOW);
  assert.equal(pool.pace.used, 0.06);
  assert.equal(pool.pace24h.used, 0.16);
  assert.equal(pool.pace.lastsUntilMs, NOW + Math.round(2 / pool.pace.perDay * DAY));
});
