import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { isSubscriptionRefusalErrorMessage } from "../src/core/account-block.js";
import { writeAimgrConfig } from "../src/config/aimgr-config.js";
import { readLocalAccountBlock } from "../src/coordination/account-block.js";
import { buildStableIdentityForCredential } from "../src/coordination/login-publish.js";
import { connectRedisStore, importCredentialsSnapshot, readSnapshot } from "../src/coordination/redis-store.js";
import { inspectHarnessCredentialRecord } from "../src/credentials/harness-access.js";
import { recordAccountMaintenanceSuccess } from "../src/credentials/anthropic-maintenance.js";
import { derivePoolAccountStatus } from "../src/pool/account-status.js";
import { rankClaudeSwitchAccounts } from "../src/pool/claude-switch.js";
import { collectAnthropicPoolStatus } from "../src/pool/ranking.js";
import {
  collectClaudeRedisAccountUsageStatus, describeClaudeOperatorState, selectClaudeAccountForSession,
} from "../src/status/claude-redis-view.js";
import { buildClusterPools } from "../src/status/cluster-view.js";
import { runClaudeCli } from "../src/targets/claude-runner.js";
import { recordSubscriptionHookEvent } from "../src/targets/claude-subscription-hook.js";
import { runCli } from "./helpers/cli-runner.js";
import { FakeRedisClient } from "./helpers/fake-redis.js";
import { buildAnthropicClaudeCredential } from "./helpers/claude.js";
import { localClaudeFixture, readClaudeTestEnvironment } from "./helpers/claude-local.js";
import { prepareSyntheticNativeInvocation } from "./helpers/claude-native-invocation.js";
import { mkTempHome, writeJson } from "./helpers/files.js";

const refusal = "cant use your Claude subscription, usually because a payment is past due";
const keyPrefix = "aimgr:tl403:";
const nowMs = Date.now();
const usage = { ok: true, provider: "anthropic",
  windows: [{ label: "Week", kind: "weekly_all", usedPercent: 5, resetAt: nowMs + 3600_000 }] };

function claudeRecord(label, blockedReason) {
  const email = `${label}@example.invalid`;
  const credential = buildAnthropicClaudeCredential({ emailAddress: email, organizationUuid: `org-${label}` });
  credential.nativeClaudeBundle.oauthAccount.accountUuid = `acct-${label}`;
  return { label, provider: "anthropic", credential, policy: { expect: { email }, reauth: { blockedReason } },
    identity: buildStableIdentityForCredential("anthropic", credential), version: 1 };
}

function grokRecord(label, blockedReason) {
  const emailAddress = `${label}@example.invalid`;
  return { label, provider: "xai", identity: { emailAddress }, health: { status: "ready" },
    credential: { access: "access", refresh: "refresh", expiresAt: new Date(nowMs + 3600_000).toISOString(), emailAddress },
    policy: { reauth: { blockedReason } } };
}

async function fixture(t, records) {
  const client = new FakeRedisClient();
  const connectRedisStoreImpl = () => connectRedisStore({ client, keyPrefix });
  const store = await connectRedisStoreImpl();
  await importCredentialsSnapshot(store, { credentials: records });
  const machine = async () => {
    const homeDir = mkTempHome();
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake:6379", keyPrefix } } });
    for (const record of records.filter(record => record.provider === "anthropic")) await localClaudeFixture(homeDir, record);
    return { homeDir, connectRedisStoreImpl, readClaudeEnvironmentImpl: readClaudeTestEnvironment,
      readCodexEnvironmentImpl: () => null, env: { HOME: homeDir } };
  };
  return { store, machine };
}

test("Claude subscription refusals are specific and case insensitive", () => {
  for (const text of [refusal, "Can't use your CLAUDE subscription", "Can’t use your Claude subscription",
    "payment is past due", "SUBSCRIPTION_INACTIVE", "subscription has expired", "subscription is inactive", "billing_past_due"]) {
    assert.equal(isSubscriptionRefusalErrorMessage(text), true, text);
  }
  for (const text of [null, "429 rate limit exceeded", "403 model suspended", "invalid_grant", "You reached your subscription limit"]) {
    assert.equal(isSubscriptionRefusalErrorMessage(text), false, String(text));
  }
});

test("a usage refusal retires a fresh Claude login across machines despite an old usage reading", async t => {
  const lapsed = claudeRecord("a-lapsed");
  const disabled = claudeRecord("b-disabled", "disabled_by_operator");
  const healthy = claudeRecord("c-healthy");
  const { store, machine } = await fixture(t, [lapsed, disabled, healthy]);
  const first = await machine();
  const second = await machine();
  const observed = await collectClaudeRedisAccountUsageStatus({
    ...second, nowMs: nowMs - 3 * 3600_000, fetchClaudeUsageSnapshotImpl: async () => usage,
  });
  assert.equal(describeClaudeOperatorState(observed.accounts[0], nowMs).status, "READY");

  const firstResult = await collectClaudeRedisAccountUsageStatus({
    ...first, nowMs, fresh: true, fetchClaudeUsageSnapshotImpl: async ({ record }) =>
      record.label === lapsed.label ? { ok: false, status: 403, error: refusal } : usage,
  });
  assert.equal(firstResult.accounts[0].blockedReason, "subscription_inactive");
  assert.equal(readLocalAccountBlock({ ...first, provider: "anthropic", label: lapsed.label }).reauth.blockedReason,
    "subscription_inactive");
  assert.equal((await readSnapshot(store)).credentials[0].policy.reauth.blockedReason, "subscription_inactive");

  const secondResult = await collectClaudeRedisAccountUsageStatus({
    ...second, nowMs, fetchClaudeUsageSnapshotImpl: async ({ record }) => {
      assert.equal(record.label, healthy.label);
      return usage;
    },
  });
  for (const [index, reason] of ["subscription_inactive", "disabled_by_operator"].entries()) {
    const account = secondResult.accounts[index];
    const state = derivePoolAccountStatus({
      account: { provider: "anthropic", reauth: { blockedReason: reason } }, credentials: lapsed.credential, now: nowMs,
    });
    assert.deepEqual({ status: state.operatorStatus, eligible: state.eligible }, { status: "blocked", eligible: false });
    assert.equal(account.blockedReason, reason);
    assert.equal(account.operatorStatus, "blocked");
    assert.equal(account.eligible, false);
    assert.equal(describeClaudeOperatorState(account, nowMs).status, "BLOCKED");
  }
  assert.equal(selectClaudeAccountForSession(secondResult, { preset: "sonnet" }).label, healthy.label);
  assert.deepEqual(rankClaudeSwitchAccounts(secondResult.accounts, { preset: "sonnet", nowMs })
    .candidates.map(candidate => candidate.account.label), [healthy.label]);
  const records = (await readSnapshot(store)).credentials;
  const state = { accounts: Object.fromEntries(records.map(record => [record.label,
    { provider: record.provider, reauth: record.policy.reauth }])),
    credentials: { anthropic: Object.fromEntries(records.map(record => [record.label, record.credential])) } };
  assert.deepEqual(collectAnthropicPoolStatus({ state, homeDir: second.homeDir,
    usageByLabel: Object.fromEntries(records.map(record => [record.label, usage])), now: nowMs }).eligibleLabels, [healthy.label]);
  assert.throws(() => inspectHarnessCredentialRecord(records[0]), /OAuth|login|reauth/i);
  assert.throws(() => inspectHarnessCredentialRecord(records[1]), /OAuth|login|reauth/i);
  const pool = buildClusterPools([{ name: "first", claude: firstResult }, { name: "second", claude: observed }], { nowMs });
  assert.equal(pool.claude.accountRows.find(account => account.label === lapsed.label).status, "blocked");
});

test("auth disable and enable persist account policy and maintenance leaves blocks intact", async t => {
  const lapsed = claudeRecord("lapsed", "subscription_inactive");
  const manual = claudeRecord("manual");
  const { store, machine } = await fixture(t, [lapsed, manual]);
  const first = await machine();
  const second = await machine();
  const cli = (args, deps = first) => runCli([...args, "--home", deps.homeDir], deps);
  assert.equal(await cli(["auth", "disable", manual.label]), "Disabled manual (anthropic): disabled_by_operator\n");
  assert.equal(readLocalAccountBlock({ ...first, provider: "anthropic", label: manual.label }).reauth.blockedReason,
    "disabled_by_operator");
  const maintained = await cli(["auth", "maintain"], {
    ...first, resolveExecutableOnPathImpl: () => assert.fail("blocked accounts must skip native maintenance"),
  });
  assert.match(maintained, /label=lapsed outcome=skipped reason=subscription_inactive/);
  assert.match(maintained, /label=manual outcome=skipped reason=disabled_by_operator/);
  const blocked = (await readSnapshot(store)).credentials;
  const text = await cli(["status", "--accounts"], second);
  assert.match(text, /manual\s+BLOCKED/);
  assert.match(text, /lapsed\s+BLOCKED/);
  for (const record of blocked) {
    const state = { accounts: { [record.label]: { provider: "anthropic", reauth: { ...record.policy.reauth } } } };
    recordAccountMaintenanceSuccess(state, record.label, { homeDir: first.homeDir });
    assert.equal(state.accounts[record.label].reauth.blockedReason, record.policy.reauth.blockedReason);
  }
  assert.equal(await cli(["auth", "enable", manual.label, "--provider", "claude"]), "Enabled manual (anthropic).\n");
  assert.equal(readLocalAccountBlock({ ...first, provider: "anthropic", label: manual.label }).reauth.blockedReason, undefined);
  assert.equal((await readSnapshot(store)).credentials.find(record => record.label === manual.label).policy.reauth.blockedReason, undefined);
  const view = await collectClaudeRedisAccountUsageStatus({ ...second, nowMs, fetchClaudeUsageSnapshotImpl: async () => usage });
  assert.equal(selectClaudeAccountForSession(view, { preset: "opus" }).label, manual.label);
  assert.equal(await cli(["auth", "disable", manual.label, "--reason", " Billing Follow-Up "]),
    "Disabled manual (anthropic): billing_follow_up\n");
});

test("Prime's Grok auto-pick skips both stored reasons and exact bindings are refused", async t => {
  const { machine } = await fixture(t, [grokRecord("a-lapsed", "subscription_inactive"), grokRecord("b-manual", "disabled_by_operator"), grokRecord("c-healthy")]);
  const deps = await machine();
  const run = selection => runCli(["prime", "use", "--grok", selection, "--home", deps.homeDir], deps);
  const { receipt } = JSON.parse(await run("auto"));
  assert.equal(receipt.providers.find(provider => provider.provider === "xai").binding, "c-healthy");
  for (const label of ["a-lapsed", "b-manual"]) {
    await assert.rejects(run(label), /OAuth|login|reauth/i);
  }
});

test("auth disable and enable update local policy without Redis", async t => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  writeJson(path.join(homeDir, ".aimgr", "secrets.json"), { schemaVersion: "0.2", accounts: { local: { provider: "anthropic" } } });
  await runCli(["auth", "disable", "local", "--home", homeDir]);
  assert.equal(readLocalAccountBlock({ homeDir, provider: "anthropic", label: "local" }).reauth.blockedReason, "disabled_by_operator");
  await runCli(["auth", "enable", "local", "--home", homeDir]);
  assert.deepEqual(readLocalAccountBlock({ homeDir, provider: "anthropic", label: "local" }).reauth, {});
});

test("native maintenance and session refusals both persist a subscription block", async t => {
  const due = claudeRecord("due");
  due.credential.nativeClaudeBundle.claudeAiOauth.expiresAt = nowMs + 60_000;
  const session = claudeRecord("session");
  const { store, machine } = await fixture(t, [due, session]);
  const deps = await machine();
  const resolveExecutableOnPathImpl = () => process.execPath;
  resolveExecutableOnPathImpl.prepareClaudeCliLaunchImpl = async options => options;
  const maintained = await runCli(["auth", "maintain", "--home", deps.homeDir], {
    ...deps, resolveExecutableOnPathImpl,
    runClaudeCliNoninteractiveImpl: async () => ({ status: 1, stderr: refusal }),
  });
  assert.match(maintained, /label=due outcome=skipped reason=subscription_inactive/);
  await runCli(["claude", "run", "session", "--home", deps.homeDir], {
    ...deps, resolveExecutableOnPathImpl, setExitCode: () => {},
    runClaudeCliImpl: async () => ({ status: 1, stderr: refusal }),
  });
  for (const record of (await readSnapshot(store)).credentials) {
    assert.equal(record.policy.reauth.blockedReason, "subscription_inactive");
    assert.equal(readLocalAccountBlock({ ...deps, provider: "anthropic", label: record.label }).reauth.blockedReason,
      "subscription_inactive");
  }
});

test("the interactive runner reports a StopFailure subscription refusal before exit", { timeout: 5000 }, async t => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const configDir = path.join(homeDir, ".claude");
  fs.mkdirSync(configDir);
  const child = new EventEmitter();
  const preparedLaunch = { command: process.execPath, userHomeDir: homeDir, homeDir, configDir };
  const result = await runClaudeCli({
    preparedLaunch, cwd: homeDir, env: {}, noMcp: true,
    prepareClaudeNativeInvocationImpl: options => {
      assert.match(options.subscriptionHook.hooks[0].command, /claude-subscription-hook\.js/);
      return prepareSyntheticNativeInvocation(options);
    },
    spawnImpl: (_command, _args, options) => {
      assert.deepEqual(options.stdio.slice(0, 3), ["inherit", "inherit", "inherit"]);
      const [observerDir] = fs.readdirSync(configDir);
      const marker = path.join(configDir, observerDir, "refused");
      recordSubscriptionHookEvent({ hook_event_name: "Stop", last_assistant_message: refusal }, marker);
      recordSubscriptionHookEvent({ hook_event_name: "StopFailure", error: "rate_limit", error_details: "429 Too Many Requests" }, marker);
      assert.equal(fs.existsSync(marker), false);
      setImmediate(() => {
        recordSubscriptionHookEvent({ hook_event_name: "StopFailure", error: "billing_error", last_assistant_message: refusal }, marker);
      });
      return child;
    },
    onSubscriptionRefusal: async reason => {
      assert.equal(reason, "subscription_inactive");
      child.emit("close", 1, null);
    },
  });
  assert.equal(result.status, 1);
  assert.deepEqual(fs.readdirSync(configDir), []);
});
