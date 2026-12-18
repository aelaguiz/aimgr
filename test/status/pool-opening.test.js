import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { connectRedisStore } from "../../src/coordination/redis-store.js";
import { readAgyObservation, writeAgyUsageCache } from "../../src/status/agy-observation.js";
import { runCli } from "../helpers/cli-runner.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";
import { mkTempHome } from "../helpers/files.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 12);
const START = NOW - 1.5 * HOUR;
const RESET = NOW + 24 * HOUR;
const opening = { label: "seat", verifiedStartedAtMs: START, observedAtMs: START, weekResetAt: RESET, weekUsedPercent: 10 };
const member = "b".repeat(64);

function runner(t) {
  const home = mkTempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".devcluster"));
  fs.writeFileSync(path.join(home, ".devcluster", "machine"), "mini-4");
  const file = path.join(home, "opening.json");
  const deps = { nowImpl: () => NOW, clusterRemoteStatusImpl: async () => JSON.stringify({ view: { accounts: [] }, claude: { accounts: [] } }) };
  const run = (...args) => runCli(["cluster", ...args, "--home", home], deps);
  return {
    home, deps,
    record: sample => {
      fs.writeFileSync(file, JSON.stringify(sample));
      return run("record-opening", file);
    },
    report: async (...args) => JSON.parse(await run("status", "--json", ...args)).pools,
  };
}

for (const pool of ["claude", "codex"]) test(`${pool} scheduled history accepts only corroborated openings, visible on ordinary reads`, async t => {
  const { home, deps, record, report } = runner(t);
  const keyPrefix = "aimgr:opening";
  writeAimgrConfig({ homeDir: home, config: { redis: { url: "redis://fixture", keyPrefix } } });
  const client = new FakeRedisClient({ nowMs: NOW });
  const store = await connectRedisStore({ client, keyPrefix });
  deps.connectRedisStoreImpl = async () => store;
  const provider = pool === "claude" ? "anthropic" : "openai-codex";
  const label = opening.label;
  const recordKey = store.keys.credential({ provider, label });
  const index = store.keys.credentialsByProvider(provider);
  await client.sAdd(index, recordKey);
  await client.set(recordKey, JSON.stringify({ provider, label, createdAt: new Date(START).toISOString() }));
  if (pool === "codex") await client.hSet(index + ":members", { [label]: member });
  const key = store.keys.poolUsage({ pool: pool === "codex" ? "codex-member-week" : pool, label });
  let observedAtMs = NOW - HOUR, usedPercent = 12;
  deps.clusterLocalStatusImpl = async () => {
    const usage = { ok: true, observedAtMs, windows: [{ label: "Week", kind: "weekly_all", active: true, usedPercent, resetAt: RESET }] };
    return { view: { accounts: [{ label, provider: "openai-codex", operator: { status: "ready" }, memberBinding: member,
      plan: "self_serve_business_prolite", usage }] }, claude: { accounts: [{ label, usage, usageObservedAtMs: observedAtMs,
      subscriptionType: "max", rateLimitTier: "max_20x", credentialReady: true, credentialState: "credential_ready", authState: "usage_readable" }] } };
  };
  const first = (await report("--record-pace"))[pool];
  const plan = first.accountRows[0].plan;
  const proof = { ...opening, pool, plan };
  const stored = await client.get(key);
  const expires = client.expirations.get(key);
  assert.ok(stored);
  observedAtMs = NOW;
  usedPercent = 15;
  const before = (await report())[pool];
  assert.equal(before.pace4h.partial, true);
  assert.equal(before.pace4h.joinedAccounts, 0);
  for (const invalid of [{ verifiedStartedAtMs: undefined }, { observedAtMs: START + 1 }, { weekUsedPercent: null },
    { label: "unknown" }, { plan: "other" }, { weekResetAt: RESET + 1 }, { observedAtMs: NOW, verifiedStartedAtMs: NOW },
    { verifiedStartedAtMs: NOW - HOUR, observedAtMs: NOW - HOUR, weekUsedPercent: 11 }]) {
    await assert.rejects(record({ ...proof, ...invalid }), /verified|conflicts|enrolled/);
  }
  assert.equal(await client.get(key), stored);
  await record(proof);
  await record(proof);
  const restored = JSON.parse(await client.get(key));
  assert.equal(restored.length, 2);
  assert.equal(restored[0].verifiedOpening, true);
  assert.deepEqual(restored.slice(1), JSON.parse(stored));
  assert.equal(client.expirations.get(key), expires);
  const after = (await report())[pool];
  assert.equal(after.pace4h.joinedAccounts, 1);
  assert.equal(after.pace4h.partial, false);
  // A Codex Business Premium seat counts 0.2 Pro Max weeks; a Claude Max 20x seat counts 1.
  assert.ok(Math.abs(after.pace4h.perDay - (pool === "codex" ? .06 : .3)) < 1e-10);
  assert.equal(after.pace.joinedAccounts, 0);
  assert.deepEqual(JSON.parse(await client.get(key)), restored);
  const same = (await report("--record-pace"))[pool];
  assert.deepEqual(same.pace4h, after.pace4h);
  assert.equal(JSON.parse(await client.get(key)).length, 3);
  // A proof for the exact first reading can mark a matching existing meter
  // without duplicating it. A planless old sample needs later corroboration.
  const [old, newer] = JSON.parse(await client.get(key)).slice(1);
  delete old.plan;
  await client.set(key, JSON.stringify([old, newer]));
  await record({ ...proof, ...old, verifiedStartedAtMs: old.observedAtMs });
  const tagged = [{ ...old, verifiedOpening: true }, newer];
  assert.deepEqual(JSON.parse(await client.get(key)), tagged);

  const dispatch = client.eval.bind(client);
  const concurrent = [...tagged, { ...newer, observedAtMs: NOW + 60_000 }];
  client.eval = async (script, opts) => {
    if (script.includes("AIMGR_WEEKLY_OPENING_V1")) await client.set(key, JSON.stringify(concurrent));
    return dispatch(script, opts);
  };
  await assert.rejects(record({ ...proof, ...old, verifiedStartedAtMs: old.observedAtMs }), /changed during import/);
  assert.deepEqual(JSON.parse(await client.get(key)), concurrent);
});

test("Antigravity opening stays with the enrolled machine, survives a new sample and cannot fill a reset gap", async t => {
  const { home, deps, record, report } = runner(t);
  const directory = path.join(home, ".aimgr", "agy", "seat");
  const local = path.join(directory, "home");
  const fixture = path.join(local, ".gemini", "antigravity-cli");
  fs.mkdirSync(fixture, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(directory, "connection.json"), JSON.stringify({ version: 1, label: "seat" }), { mode: 0o600 });
  fs.writeFileSync(path.join(fixture, "antigravity-oauth-token"), "fixture", { mode: 0o600 });
  const write = (observedAtMs, left, resetAtMs = RESET, plan = "Ultra 20x") => writeAgyUsageCache(local,
    { observedAtMs, plan, buckets: [{ id: "gemini-weekly", remainingFraction: left, resetAtMs }] }, undefined, true);
  const read = () => JSON.parse(fs.readFileSync(path.join(directory, "status.json")));
  deps.clusterLocalStatusImpl = async () => ({ view: { accounts: [], agy: { runtime: "supported", localState: "available",
    connections: [{ label: "seat", status: "ready", observation: readAgyObservation(local) }] } }, claude: { accounts: [] } });
  write(NOW - HOUR, .88);
  const proof = { ...opening, pool: "agy", plan: "Ultra 20x" };
  await assert.rejects(record({ ...proof, plan: "Pro" }), /conflicts/);
  await record(proof);
  write(NOW, .85);
  await record(proof);
  const cache = read();
  assert.equal(cache.weeklySamples.length, 3);
  assert.equal(cache.observedAtMs, NOW);
  const { agy } = await report();
  assert.equal(agy.pace4h.joinedAccounts, 1);
  assert.equal(agy.pace4h.partial, false);
  assert.ok(Math.abs(agy.pace4h.perDay - .3) < 1e-10);
  assert.deepEqual(read(), cache);
  write(NOW + 1, .98, RESET + 7 * 24 * HOUR);
  assert.equal(readAgyObservation(local).weeklyPace4h.complete, false);
  write(NOW + 2, .9, RESET + 7 * 24 * HOUR, "Ultra 5x");
  assert.equal(read().verifiedOpeningAtMs, undefined);
});
