import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { clearAgyObservation, parseAgyObservation, readAgyObservation, writeAgyUsageCache } from "../../src/status/agy-observation.js";
import { buildClusterPools } from "../../src/status/cluster-view.js";

const HOUR = 3_600_000;
const START = Date.UTC(2026, 10, 28);
const RESET = START + 7 * 24 * HOUR;

function observation(at, left, plan = "Ultra 20x", resetAtMs = RESET) {
  return { observedAtMs: START + at * HOUR, plan, buckets: [{ id: "gemini-weekly", resetAtMs, remainingFraction: left }] };
}

function enrollment(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aim-agy-pace-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const home = path.join(directory, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  return home;
}

test("account pace measures the first positive span, survives a retry and keeps reset gaps and restarts after a plan change", t => {
  const home = enrollment(t);
  const put = reading => { writeAgyUsageCache(home, reading, reading.observedAtMs, true); return readAgyObservation(home); };
  assert.equal(put(observation(0, .75)).weeklyPace, undefined);
  const short = put(observation(.25, .74)).weeklyPace4h;
  assert.equal(short.hours, .25);
  assert.equal(short.complete, false);
  const measured = put(observation(1, .625));
  assert.deepEqual(measured.weeklyPace, { fractionPerDay: 3, hours: 1, observedAtMs: START + HOUR, complete: true });
  writeAgyUsageCache(home, measured, START + 2 * HOUR);
  assert.deepEqual(readAgyObservation(home), measured);
  assert.ok(!("weeklySamples" in measured));
  assert.equal(put(observation(1.5, .9)).weeklyPace.fractionPerDay, 0);
  assert.equal(put(observation(2, .9)).weeklyPace.fractionPerDay, 0);
  assert.equal(put(observation(2.5, .8, "Starter")).weeklyPace, undefined);
  assert.equal(put(observation(3, .7, "Starter", RESET + 24 * HOUR)).weeklyPace, undefined);
  // A gap across an interpolation boundary can only give a partial estimate.
  assert.equal(put(observation(5, .6, "Starter", RESET + 24 * HOUR)).weeklyPace.complete, false);
  writeAgyUsageCache(home, observation(4.9, .2, "Starter", RESET + 24 * HOUR));
  assert.equal(readAgyObservation(home).observedAtMs, START + 5 * HOUR);
  clearAgyObservation(home);
  assert.equal(readAgyObservation(home), null);
});

test("a small rise in the weekly allowance between readings keeps the measurement going", t => {
  const home = enrollment(t);
  const put = reading => { writeAgyUsageCache(home, reading, reading.observedAtMs, true); return readAgyObservation(home); };
  // iPhone SE 2, Dec 2: 76.06%, 75.44%, then 75.84% left as Google gave a little back, then down again.
  for (const [at, left] of [[0, .7606], [.25, .7544], [.5, .7584], [.75, .7534], [1, .7480], [1.25, .7431]]) put(observation(at, left));
  const pace = readAgyObservation(home).weeklyPace;
  assert.equal(pace.hours, 1);
  assert.ok(Math.abs(pace.fractionPerDay - (.7544 - .7431) * 24) < 1e-9);
});

test("only a bounded day of weekly percentages is retained and only normalized pace leaves the host", t => {
  const home = enrollment(t);
  for (let i = 0; i <= 30 * 12; i++) writeAgyUsageCache(home, observation(i / 12, 1 - i / 1000), undefined, true);
  const cache = JSON.parse(fs.readFileSync(path.join(path.dirname(home), "status.json")));
  assert.ok(cache.weeklySamples.length <= 151);
  assert.ok(cache.weeklySamples[0][0] >= cache.observedAtMs - 25 * HOUR);
  for (const sample of cache.weeklySamples) assert.equal(sample.length, 3);
  const row = readAgyObservation(home);
  assert.equal(row.weeklyPace.hours, 1);
  assert.equal(row.weeklyPace4h.hours, 4);
  assert.equal(row.weeklyPace24h.hours, 24);
  assert.ok(Math.abs(row.weeklyPace24h.fractionPerDay - row.weeklyPace.fractionPerDay) < 1e-6);
  assert.equal(parseAgyObservation({ ...row, weeklySamples: ["private"] }).weeklySamples, undefined);
  assert.equal(parseAgyObservation({ ...row, weeklyPace: { ...row.weeklyPace, hours: 0 } }).weeklyPace, undefined);
  // A rate measured over a longer window (an older aimgr) is not shown as the hour's.
  assert.equal(parseAgyObservation({ ...row, weeklyPace: { ...row.weeklyPace, hours: 2 } }).weeklyPace, undefined);
  writeAgyUsageCache(home, observation(80, .6));
  assert.equal(readAgyObservation(home).weeklyPace, undefined);
});

test("a second machine can supply fresh pace for the same plan and window without replacing newer quota", () => {
  const source = observation(2, .9);
  source.weeklyPace = { fractionPerDay: .2, hours: 1, observedAtMs: source.observedAtMs };
  const newest = observation(2.05, .85);
  const machine = (name, obs) => ({ name, view: { accounts: [], agy: { runtime: "supported", localState: "available",
    connections: [{ label: "work", status: "ready", observation: obs }] } } });
  const result = () => buildClusterPools([machine("first", source), machine("second", newest)],
    { nowMs: newest.observedAtMs }).agy.accountRows[0].observation;
  assert.deepEqual(result(), { ...newest, weeklyPace: source.weeklyPace });
  newest.plan = "Starter";
  assert.equal(result().weeklyPace, undefined);
  newest.plan = "Ultra 20x";
  newest.buckets[0].resetAtMs += HOUR;
  assert.equal(result().weeklyPace, undefined);
});

test("each Antigravity window chooses its own host for one account and prefers fresh observations", () => {
  const nowMs = START + 25 * HOUR;
  const latest = observation(25, .70);
  const dayHost = observation(24.95, .72);
  const future = observation(25.02, .01);
  const stale = observation(24.72, .73);
  const addPace = (row, field, hours, rate, complete = true) => {
    row[field] = { fractionPerDay: rate, hours, observedAtMs: row.observedAtMs, complete };
  };
  addPace(latest, "weeklyPace", 1, .24);
  addPace(latest, "weeklyPace24h", 13, .95, false);
  addPace(latest, "weeklyPace4h", 3, .44, false);
  addPace(dayHost, "weeklyPace24h", 24, .17);
  addPace(dayHost, "weeklyPace4h", 4, .19);
  addPace(future, "weeklyPace", 1, 7);
  addPace(stale, "weeklyPace4h", 4, 3);
  const machine = (row, index) => ({ name: String(index), view: { accounts: [], agy: {
    runtime: "supported", localState: "available", connections: [{ label: "shared", status: "ready", observation: row }],
  } } });
  const pool = buildClusterPools([latest, dayHost, future, stale].map(machine), { nowMs }).agy;
  assert.equal(pool.accountRows.length, 1);
  assert.ok(Math.abs(pool.left - .7) < 1e-9);
  assert.equal(pool.pace.perDay, .24);
  assert.equal(pool.pace4h.perDay, .19);
  assert.equal(pool.pace24h.perDay, .17);
  assert.equal(pool.pace4h.partial, false);
});

test("fresh partial Antigravity rates prefer a longer applicable span before recency", () => {
  const nowMs = START + 25 * HOUR;
  const latest = observation(25, .70);
  const longFourHours = observation(24.90, .72);
  const longDay = observation(24.85, .75);
  const stale = observation(24.70, .80);
  const differentReset = observation(24.99, .95, "Ultra 20x", RESET + HOUR);
  const addPace = (row, field, hours, fractionPerDay, complete = false) => {
    row[field] = { fractionPerDay, hours, observedAtMs: row.observedAtMs, complete };
  };
  addPace(latest, "weeklyPace", 1, .15, true);
  addPace(longFourHours, "weeklyPace", 1, .25, true);
  addPace(latest, "weeklyPace4h", .69, .10);
  addPace(longFourHours, "weeklyPace4h", 3.79, .20);
  addPace(longDay, "weeklyPace4h", 3.79, .25);
  addPace(stale, "weeklyPace4h", 4, .30, true);
  addPace(differentReset, "weeklyPace4h", 4, .60, true);
  addPace(latest, "weeklyPace24h", 5, .08);
  addPace(longFourHours, "weeklyPace24h", 7, .12);
  addPace(longDay, "weeklyPace24h", 14, .35);
  const reports = [latest, longFourHours, longDay, stale, differentReset].map((value, index) => ({
    name: String(index), view: { accounts: [], agy: { runtime: "supported", localState: "available",
      connections: [{ label: "shared", status: "ready", observation: value }],
    } },
  }));
  const [account] = buildClusterPools(reports, { nowMs }).agy.accountRows;
  assert.equal(account.observation.observedAtMs, latest.observedAtMs);
  assert.deepEqual(account.observation.weeklyPace, latest.weeklyPace);
  assert.deepEqual(account.observation.weeklyPace4h, longFourHours.weeklyPace4h);
  assert.deepEqual(account.observation.weeklyPace24h, longDay.weeklyPace24h);
});

test("only a scheduled Antigravity sample extends history, preserving both measured reset segments", t => {
  const home = enrollment(t);
  const save = reading => writeAgyUsageCache(home, reading, undefined, true);
  const samples = () => JSON.parse(fs.readFileSync(path.join(path.dirname(home), "status.json"))).weeklySamples;
  const reset = START + 2 * HOUR;
  const old = (at, left) => observation(at, left, "Ultra 20x", reset);
  save(old(0, .65));
  writeAgyUsageCache(home, old(.5, .6));
  assert.deepEqual(samples(), [[START, .65, reset]]);
  save(old(1, .55));
  save(observation(2.1, .73));
  save(observation(4, .68));
  const before = samples();
  const result = readAgyObservation(home);
  assert.equal(result.weeklyPace4h.complete, false);
  assert.equal(result.weeklyPace4h.resetGap, true);
  assert.ok(Math.abs(result.weeklyPace4h.fractionPerDay - (.10 + .05) * 6) < 1e-9);
  save(observation(4, .68));
  assert.deepEqual(samples(), before);
  save(observation(4.1, .20, "Ultra 5x"));
  assert.equal(readAgyObservation(home).weeklyPace4h, undefined);
  assert.equal(samples().length, 1);
});

test("a two-column enrollment history remains usable at its original time", t => {
  const home = enrollment(t);
  const file = path.join(path.dirname(home), "status.json");
  fs.writeFileSync(file, JSON.stringify({ ...observation(4, .6), weeklySamples: [[START, .8]] }), { mode: 0o600 });
  assert.ok(Math.abs(readAgyObservation(home).weeklyPace4h.fractionPerDay - 1.2) < 1e-9);
  writeAgyUsageCache(home, observation(5, .55), undefined, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).weeklySamples[0], [START, .8, RESET]);
});

test("an unreadable Antigravity history is distinct from an empty baseline", async t => {
  const { readAgyUsageCache } = await import("../../src/status/agy-observation.js");
  const home = enrollment(t);
  const file = path.join(path.dirname(home), "status.json");
  const meter = observation(4, .6);
  fs.writeFileSync(file, JSON.stringify({ ...meter, weeklySamples: [["bad"]] }), { mode: 0o600 });
  const cache = readAgyUsageCache(home);
  assert.equal(cache.historyFailed, true);
  const { agy } = buildClusterPools([{
    name: "host", view: { accounts: [], agy: { runtime: "supported", localState: "available", connections: [
      { label: "bad", status: "ready", observation: cache.observation, historyFailed: cache.historyFailed },
      { label: "new", status: "ready", observation: meter },
    ] } },
  }], { nowMs: meter.observedAtMs });
  assert.equal(agy.historyStatus, "partial");
  assert.equal(agy.paceQuality.pace4h.historyFailedAccounts, 1);
  assert.equal(agy.paceQuality.pace4h.missingBaselineAccounts, 1);
  assert.equal(agy.left, 1.2);
  assert.equal(agy.pace4h, null);
});
