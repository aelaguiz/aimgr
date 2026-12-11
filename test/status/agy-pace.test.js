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

function observation(at, left, plan = "Ultra", resetAtMs = RESET) {
  return { observedAtMs: START + at * HOUR, plan, buckets: [{ id: "gemini-weekly", resetAtMs, remainingFraction: left }] };
}

function enrollment(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "aim-agy-pace-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const home = path.join(directory, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  return home;
}

test("account pace survives a retry, matures after half an hour, and does not cross resets or plan changes", t => {
  const home = enrollment(t);
  const put = reading => { writeAgyUsageCache(home, reading); return readAgyObservation(home); };
  assert.equal(put(observation(0, .75)).weeklyPace, undefined);
  assert.equal(put(observation(.25, .74)).weeklyPace, undefined);
  const measured = put(observation(1, .625));
  assert.deepEqual(measured.weeklyPace, { fractionPerDay: 3, hours: 1, observedAtMs: START + HOUR });
  writeAgyUsageCache(home, measured, START + 2 * HOUR);
  assert.deepEqual(readAgyObservation(home), measured);
  assert.ok(!("weeklySamples" in measured));
  assert.equal(put(observation(1.5, .9)).weeklyPace.fractionPerDay, 0);
  assert.equal(put(observation(2, .9)).weeklyPace.fractionPerDay, 0);
  assert.equal(put(observation(2.5, .8, "Starter")).weeklyPace, undefined);
  assert.equal(put(observation(3, .7, "Starter", RESET + 24 * HOUR)).weeklyPace, undefined);
  // Readings more than an hour old don't start a measurement.
  assert.equal(put(observation(5, .6, "Starter", RESET + 24 * HOUR)).weeklyPace, undefined);
  clearAgyObservation(home);
  assert.equal(readAgyObservation(home), null);
});

test("a small rise in the weekly allowance between readings keeps the measurement going", t => {
  const home = enrollment(t);
  const put = reading => { writeAgyUsageCache(home, reading); return readAgyObservation(home); };
  // iPhone SE 2, Dec 2: 76.06%, 75.44%, then 75.84% left as Google gave a little back, then down again.
  for (const [at, left] of [[0, .7606], [.25, .7544], [.5, .7584], [.75, .7534], [1, .7480], [1.25, .7431]]) put(observation(at, left));
  const pace = readAgyObservation(home).weeklyPace;
  assert.equal(pace.hours, 1);
  assert.ok(Math.abs(pace.fractionPerDay - (.7544 - .7431) * 24) < 1e-9);
});

test("only a bounded day of weekly percentages is retained and only normalized pace leaves the host", t => {
  const home = enrollment(t);
  for (let i = 0; i <= 30 * 12; i++) writeAgyUsageCache(home, observation(i / 12, 1 - i / 1000));
  const cache = JSON.parse(fs.readFileSync(path.join(path.dirname(home), "status.json")));
  assert.ok(cache.weeklySamples.length <= 144);
  assert.ok(cache.weeklySamples[0][0] >= cache.observedAtMs - 24 * HOUR);
  for (const sample of cache.weeklySamples) assert.equal(sample.length, 2);
  const row = readAgyObservation(home);
  assert.ok(row.weeklyPace.hours <= 7 / 6 && row.weeklyPace.hours >= 1);
  // Beside the hour's rate, the trailing day's, measured over the day of retained readings.
  assert.ok(row.weeklyPace24h.hours <= 24 && row.weeklyPace24h.hours > 23);
  assert.ok(Math.abs(row.weeklyPace24h.fractionPerDay - row.weeklyPace.fractionPerDay) < 1e-6);
  assert.equal(parseAgyObservation({ ...row, weeklySamples: ["private"] }).weeklySamples, undefined);
  assert.equal(parseAgyObservation({ ...row, weeklyPace: { ...row.weeklyPace, hours: .25 } }).weeklyPace, undefined);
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
  const result = () => buildClusterPools([machine("first", source), machine("second", newest)]).agy.accountRows[0].observation;
  assert.deepEqual(result(), { ...newest, weeklyPace: source.weeklyPace });
  newest.plan = "Starter";
  assert.equal(result().weeklyPace, undefined);
  newest.plan = "Ultra";
  newest.buckets[0].resetAtMs += HOUR;
  assert.equal(result().weeklyPace, undefined);
});
