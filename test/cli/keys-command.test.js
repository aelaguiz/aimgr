import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import {
  connectRedisStore,
  createApiCredential,
  publishCredential,
  readApiCredentialRecord,
  updateApiBudgetCredential,
  writeApiBudgetSpend,
} from "../../src/coordination/redis-store.js";
import { ANTHROPIC_API_PROVIDER, GEMINI_API_PROVIDER, OPENAI_API_PROVIDER } from "../../src/core/constants.js";
import { runCli } from "../helpers/cli-runner.js";
import { mkTempHome, writeJson } from "../helpers/files.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";
import { assertNoRedisSecrets, recordingRedisServer } from "../helpers/recording-redis-server.js";

const ANTHROPIC_KEY = "sk-ant-api03-fake-inference-7812";
const NEW_ANTHROPIC_KEY = "sk-ant-api03-fake-rotated-5218";
const ANTHROPIC_ADMIN = "sk-ant-admin01-fake-admin-8765";
const OPENAI_KEY = "sk-proj-fake-openai-6742";
const OPENAI_ADMIN = "sk-admin-fake-openai-admin-9183";
const NOW = "2026-12-04T02:15:00.000Z";
const OBSERVED = "2026-12-05T02:15:00.000Z";
const LATER = "2026-12-06T02:15:00.000Z";

async function fixture(t) {
  const home = mkTempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const wire = await recordingRedisServer(t);
  const keyPrefix = "aimgr:test:keys:";
  writeAimgrConfig({ homeDir: home, config: { redis: { url: wire.url, keyPrefix } } });
  const store = await connectRedisStore({ client: wire.database, keyPrefix });
  const run = (args, key, now = NOW, deps = {}) => runCli([...args, "--home", home], {
    stdin: Readable.from(key === undefined ? [] : [`${key}\n`]),
    nowImpl: () => Date.parse(now), ...deps,
  });
  return { home, wire, store, run };
}

function spend(readAt = OBSERVED, spent = 10.2) {
  return { spent, currency: "USD", readAt, readOn: "m3", daily: [{ date: "2026-12-04", spent }], spendPerDay: spent };
}

function add(provider, label, ...options) {
  return ["keys", "add", provider, label, "--workspace", "ws_123", "--budget", "100", ...options];
}

test("keys create, rotate, update budget controls, and remove a shared key", async (t) => {
  const { store, run } = await fixture(t);
  const provider = ANTHROPIC_API_PROVIDER;
  const label = "platform";
  const account = () => readApiCredentialRecord(store, { provider, label });

  assert.match(await run(add("anthropic", label), ANTHROPIC_KEY), /Added API key platform/);
  const enrolled = await account();
  assert.deepEqual(enrolled.policy.pool, { enabled: false });
  assert.deepEqual(enrolled.credential, { apiKey: ANTHROPIC_KEY });
  assert.equal(enrolled.identity.keyHint, "***7812");
  assert.match(enrolled.identity.keyFingerprint, /^sha256:[a-f0-9]{16}$/);
  assert.deepEqual(enrolled.budget, {
    dollars: 100, currency: "USD", startDate: "2026-12-04", scopeType: "workspace", scopeId: "ws_123",
    providerLimit: null, providerLimitCheckedAt: null, mayGoPast: false, spend: null,
  });

  const reading = spend();
  await writeApiBudgetSpend(store, { provider, label, createdAt: enrolled.createdAt, budget: enrolled.budget, spend: reading });
  const beforeRotation = await account();
  assert.match(await run(["keys", "rotate", label], NEW_ANTHROPIC_KEY, LATER), /Updated API key platform/);
  const rotated = await account();
  assert.deepEqual(rotated.budget, beforeRotation.budget);
  assert.equal(rotated.credential.apiKey, NEW_ANTHROPIC_KEY);
  assert.equal(rotated.identity.keyHint, "***5218");
  assert.notEqual(rotated.identity.keyFingerprint, enrolled.identity.keyFingerprint);
  assert.equal(rotated.createdAt, enrolled.createdAt);

  await run(["keys", "budget", label, "150.25"], undefined, LATER);
  await run(["keys", "limit", label, "120"], undefined, LATER);
  await run(["keys", "may-go-past", label, "on"], undefined, LATER);
  assert.deepEqual((await account()).budget, {
    ...beforeRotation.budget, dollars: 150.25, providerLimit: 120, providerLimitCheckedAt: LATER, mayGoPast: true,
  });
  await run(["keys", "may-go-past", label, "off"], undefined, LATER);
  assert.equal((await account()).budget.mayGoPast, false);

  assert.match(await run(["keys", "remove", label], undefined, LATER), /Removed API key platform/);
  assert.equal(await account(), null);
  assert.equal((await store.client.sMembers(store.keys.credentials())).length, 0);
  assert.equal((await store.client.sMembers(store.keys.credentialsByProvider(provider))).length, 0);
  await assert.rejects(() => run(["keys", "remove", label]), /No API key named platform/);
});

test("keys add enforces shared label uniqueness across credential providers and Antigravity", async (t) => {
  const { store, run } = await fixture(t);
  await publishCredential(store, { credentialRecord: { provider: "openai-codex", label: "codex-shared" } });
  await store.client.sAdd(store.keys.agyAccountLabels(), "agy-shared");
  for (const label of ["codex-shared", "agy-shared"]) {
    await assert.rejects(() => run(add("anthropic", label), ANTHROPIC_KEY), /already in use/);
  }
  const outcomes = await Promise.allSettled([
    run(add("anthropic", "same-label"), ANTHROPIC_KEY),
    run(add("openai", "same-label"), OPENAI_KEY),
  ]);
  assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 1);
  assert.match(outcomes.find((result) => result.status === "rejected").reason.message, /already in use/);
});

test("keys list and generic Redis snapshots leave key material in Redis", async (t) => {
  const { store, run, home, wire } = await fixture(t);
  const output = path.join(home, "export.json");
  await publishCredential(store, { credentialRecord: { provider: "openai-codex", label: "retained" } });
  await run(add("anthropic", "workspace"), ANTHROPIC_KEY);
  await run(add("openai", "project", "--project", "proj_456", "--start-date", "2026-11-30",
    "--currency", "USD", "--provider-limit", "90.50", "--may-go-past"), OPENAI_KEY);
  assert.deepEqual(JSON.parse(await run(["keys", "list", "--json"])).admin, { anthropic: false, openai: false });
  await run(["keys", "admin", "anthropic"], ANTHROPIC_ADMIN);
  await run(["keys", "admin", "openai"], OPENAI_ADMIN);
  const rotatedAdmin = `${OPENAI_ADMIN}-new`;
  await run(["keys", "admin", "openai"], rotatedAdmin, OBSERVED);
  const adminRecord = await readApiCredentialRecord(store, { provider: "openai-admin", label: "default" });
  assert.equal(adminRecord.credential.apiKey, rotatedAdmin);
  assert.deepEqual(adminRecord.policy.pool, { enabled: false });
  assert.equal(adminRecord.budget, undefined);

  const commandStart = wire.commands.length;
  const jsonText = await run(["keys", "list", "--json"]);
  const json = JSON.parse(jsonText);
  const humanText = await run(["keys", "list"]);
  const snapshotText = await run(["redis", "snapshot"]);
  const inlineExport = await run(["redis", "export"]);
  await run(["redis", "export", "--out", output]);
  const exportText = fs.readFileSync(output, "utf8");
  assert.deepEqual(json.admin, { anthropic: true, openai: true });
  assert.deepEqual(json.accounts[0].budget, {
    dollars: 100, currency: "USD", startDate: "2026-11-30", scopeType: "project", scopeId: "proj_456",
    providerLimit: 90.5, providerLimitCheckedAt: NOW, mayGoPast: true, spend: null,
  });
  assert.equal(json.accounts[0].keyHint, "***6742");
  assert.match(humanText, /anthropic admin key configured/);
  assert.match(humanText, /openai admin key configured/);
  for (const snapshot of [JSON.parse(snapshotText).snapshot, JSON.parse(inlineExport).snapshot, JSON.parse(exportText)]) {
    assert.deepEqual(snapshot.credentials.map((row) => row.label), ["retained"]);
  }
  const secrets = [ANTHROPIC_KEY, OPENAI_KEY, ANTHROPIC_ADMIN, OPENAI_ADMIN, rotatedAdmin];
  for (const text of [jsonText, humanText, snapshotText, inlineExport, exportText]) {
    assert.ok(secrets.every((secret) => !text.includes(secret)));
    assert.doesNotMatch(text, /keyFingerprint|sha256:/);
  }
  const listAndExportCommands = wire.commands.slice(commandStart);
  assertNoRedisSecrets(listAndExportCommands, secrets);
  const expectedRead = ["MGET", store.keys.credential({ provider: "openai-codex", label: "retained" })];
  assert.deepEqual(listAndExportCommands.filter(([name]) => name === "MGET"), [expectedRead, expectedRead, expectedRead]);
  const ingestPath = path.join(home, "api-import.json");
  writeJson(ingestPath, { credentials: [{ provider: " ANTHROPIC_ADMIN ", label: "default", credential: { apiKey: ANTHROPIC_ADMIN } }] });
  await assert.rejects(() => run(["redis", "import", "--in", ingestPath]), /enroll API and admin keys through stdin/);
});

test("keys require stdin and validate enrollment inputs without echoing the supplied key", async (t) => {
  const { run } = await fixture(t);
  await assert.rejects(() => run(add("anthropic", "platform")), /Missing API key on stdin/);
  await assert.rejects(() => run(add("anthropic", "platform", `--key=${ANTHROPIC_KEY}`)), (error) => {
    assert.match(error.message, /through stdin/);
    assert.ok(!error.message.includes(ANTHROPIC_KEY));
    return true;
  });
  await assert.rejects(() => run(add("anthropic", "platform"), OPENAI_KEY), /Invalid API key for this provider/);
  await assert.rejects(() => run(["keys", "admin", "anthropic"], ANTHROPIC_KEY), /Invalid API key for this provider/);
  await assert.rejects(() => run(add("anthropic", "platform", "--start-date", "2026-02-29"), ANTHROPIC_KEY), /calendar date/);
  await assert.rejects(() => run(add("anthropic", "platform", "--currency", "EUR"), ANTHROPIC_KEY), /only support USD/);
  await assert.rejects(() => run(add("anthropic", "platform", "--budget", "Infinity"), ANTHROPIC_KEY), /dollar amount/);
  await assert.rejects(() => run(["keys", "add", "anthropic", "platform", "--budget", "100"], ANTHROPIC_KEY), /--workspace ID/);
});

test("spend writes preserve operator updates and reject older and out-of-scope observations", async (t) => {
  const { store } = await fixture(t);
  const target = { provider: OPENAI_API_PROVIDER, label: "pool" };
  const initial = { dollars: 50, scopeType: "workspace", scopeId: "ws_123" };
  await createApiCredential(store, { ...target, apiKey: OPENAI_KEY, budget: initial, observedAt: NOW });
  const enrolled = await readApiCredentialRecord(store, target);
  const writeReading = (reading, budget = enrolled.budget) => writeApiBudgetSpend(store, {
    ...target, createdAt: enrolled.createdAt, budget, spend: reading,
  });
  const currentSpend = spend(LATER, 11.4);
  await Promise.all([
    writeReading(currentSpend),
    updateApiBudgetCredential(store, { ...target, createdAt: enrolled.createdAt, action: "budget", value: 99, observedAt: OBSERVED }),
  ]);
  assert.deepEqual(await writeReading(spend(OBSERVED)), { ok: true, code: "newer_spend", spend: currentSpend });
  assert.deepEqual(await writeReading(spend(), { ...enrolled.budget, scopeId: "ws_other" }), { ok: false, code: "scope_changed" });
  const current = await readApiCredentialRecord(store, target);
  assert.deepEqual(current.budget, { ...enrolled.budget, dollars: 99, spend: currentSpend });
  assert.equal(current.updatedAt, LATER);
  await updateApiBudgetCredential(store, { ...target, createdAt: enrolled.createdAt, action: "remove", observedAt: OBSERVED });
  assert.deepEqual(await writeReading(currentSpend), { ok: false, code: "missing" });
  await createApiCredential(store, { ...target, apiKey: OPENAI_KEY, budget: initial, observedAt: LATER });
  assert.deepEqual(await writeReading(currentSpend), { ok: false, code: "scope_changed" });
});

test("API key record errors conceal malformed data and Redis errors with key material", async () => {
  const scope = { provider: ANTHROPIC_API_PROVIDER, label: "platform" };
  const client = {
    get: async () => `"${ANTHROPIC_KEY}`,
    eval: async () => { throw new Error(`Redis write failed: ${ANTHROPIC_KEY}`); },
  };
  const store = await connectRedisStore({ client, keyPrefix: "aimgr:test:keys:" });
  await assert.rejects(() => readApiCredentialRecord(store, scope), { message: "Could not read the API key record safely." });
  await assert.rejects(() => createApiCredential(store, {
    ...scope, apiKey: ANTHROPIC_KEY, budget: { dollars: 50, scopeType: "workspace", scopeId: "ws_123" }, observedAt: NOW,
  }), { message: "Could not write the API key record safely." });
});

test("keys add openai accepts --project without --workspace and stores project scope", async (t) => {
  const { store, run } = await fixture(t);
  const res = await run(["keys", "add", "openai", "oai_proj", "--budget", "5", "--project", "proj_12345"], OPENAI_KEY);
  assert.match(res, /Added API key oai_proj/);
  const rec = await readApiCredentialRecord(store, { provider: OPENAI_API_PROVIDER, label: "oai_proj" });
  assert.equal(rec.budget.scopeType, "project");
  assert.equal(rec.budget.scopeId, "proj_12345");
});

test("keys limit <label> none clears providerLimit and providerLimitCheckedAt to null", async (t) => {
  const { store, run } = await fixture(t);
  await run(["keys", "add", "anthropic", "clr_lim", "--workspace", "ws_1", "--budget", "500", "--provider-limit", "2000"], ANTHROPIC_KEY);
  let rec = await readApiCredentialRecord(store, { provider: ANTHROPIC_API_PROVIDER, label: "clr_lim" });
  assert.equal(rec.budget.providerLimit, 2000);
  assert.ok(rec.budget.providerLimitCheckedAt);

  const out = await run(["keys", "limit", "clr_lim", "none"]);
  assert.match(out, /Updated API key clr_lim/);
  rec = await readApiCredentialRecord(store, { provider: ANTHROPIC_API_PROVIDER, label: "clr_lim" });
  assert.equal(rec.budget.providerLimit, null);
  assert.equal(rec.budget.providerLimitCheckedAt, null);
});

test("keys add defaults to no budget and keys budget none clears a set budget", async (t) => {
  const home = mkTempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const client = new FakeRedisClient();
  const keyPrefix = "aimgr:test:optional-budget";
  writeAimgrConfig({ homeDir: home, config: { redis: { url: "redis://fake:6379", keyPrefix } } });
  const store = await connectRedisStore({ client, keyPrefix });
  const run = (args, key) => runCli(["keys", ...args, "--home", home], {
    connectRedisStoreImpl: async () => store,
    nowImpl: () => Date.parse(NOW),
    stdin: Readable.from(key ? [key] : []),
  });
  const account = () => readApiCredentialRecord(store, { provider: ANTHROPIC_API_PROVIDER, label: "credits" });
  await run(["add", "anthropic", "credits", "--workspace", "ws_123"], ANTHROPIC_KEY);
  assert.equal((await account()).budget.dollars, null);
  assert.match(await run(["list"]), /credits.*spend unread, no budget since 2026-12-04/);

  await run(["budget", "credits", "0"]);
  assert.equal((await account()).budget.dollars, 0);
  assert.match(await run(["list"]), /\$0\.00 budget/);
  await run(["budget", "credits", "none"]);
  const cleared = await account();
  assert.equal(cleared.budget.dollars, null);
  assert.equal(cleared.budget.scopeId, "ws_123");
  assert.equal(JSON.parse(await run(["list", "--json"])).accounts[0].budget.dollars, null);
});

test("Gemini keys validate against Google once, enroll one per project and have no budget or member", async t => {
  const { store, run } = await fixture(t);
  const key = "AIza-synthetic-gemini-only-1234";
  const metadata = { project: "example-project", billingAccount: "example-billing", googleAccount: "owner@example.test" };
  const args = label => ["keys", "add", "gemini", label, "--project", metadata.project,
    "--billing-account", metadata.billingAccount, "--google-account", metadata.googleAccount];
  const requests = [];
  const fetchImpl = async (url, { headers }) => {
    requests.push({ url, headers });
    return new Response(null, { status: 200 });
  };
  const invoke = (args, input = key, fetch = fetchImpl) => run(args, input, NOW, { fetchImpl: fetch });
  await assert.rejects(invoke(args("refused"), key, async () => new Response(null, { status: 403 })), /Google refused/);
  assert.equal(await readApiCredentialRecord(store, { provider: GEMINI_API_PROVIDER, label: "refused" }), null);
  await assert.rejects(invoke([...args("member"), "--member", "test/member"]), /Unknown option/);
  await assert.rejects(invoke([...args("budget"), "--budget", "10"]), /no AI Manager budget/);
  await assert.rejects(invoke(args("UPPER")), /lowercase/);
  await store.client.sAdd(store.keys.agyAccountLabels(), "signed-in");
  await assert.rejects(invoke(args("signed-in")), /already in use/);
  requests.length = 0;
  assert.match(await invoke([...args("gemini_test"), "--browser-profile", "Test Profile"]), /Added API key/);
  assert.deepEqual(requests, [{ url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", headers: { "x-goog-api-key": key } }]);
  const record = await readApiCredentialRecord(store, { provider: GEMINI_API_PROVIDER, label: "gemini_test" });
  assert.equal(record.credential.apiKey, key);
  assert.deepEqual(record.gemini, { ...metadata, browserProfile: "Test Profile" });
  assert.equal(record.budget, undefined);
  await assert.rejects(invoke(args("duplicate")), /already enrolled for this Google project/);
  await assert.rejects(invoke(["keys", "limit", "gemini_test", "none"]), /no budget/);
  await assert.rejects(invoke(["keys", "budget", "gemini_test", "10"]), /no budget/);
  assert.doesNotMatch(await invoke(["keys", "list", "--json"]), new RegExp(key));
  assert.doesNotMatch(await invoke(["redis", "snapshot"]), /gemini_test|synthetic-gemini/);
  // Google's newer keys start with AQ. and contain dots.
  const rotated = "AQ.Ab8-synthetic.rotated_key";
  await invoke(["keys", "rotate", "gemini_test"], rotated);
  assert.equal((await readApiCredentialRecord(store, record)).credential.apiKey, rotated);
  await invoke(["keys", "browser-profile", "gemini_test", "none"]);
  assert.deepEqual((await readApiCredentialRecord(store, record)).gemini, metadata);
  await invoke(["keys", "browser-profile", "gemini_test", "Work"]);
  const updated = await readApiCredentialRecord(store, record);
  assert.deepEqual(updated.gemini, { ...metadata, browserProfile: "Work" });
  assert.equal(updated.credential.apiKey, rotated);
  await invoke(["keys", "add", "anthropic", "claude-fixture", "--workspace", "fixture"], ANTHROPIC_KEY);
  await assert.rejects(invoke(["keys", "browser-profile", "claude-fixture", "Work"]), /Only Gemini API keys/);
  await invoke(["keys", "remove", "gemini_test"]);
  assert.equal(await readApiCredentialRecord(store, record), null);
});
