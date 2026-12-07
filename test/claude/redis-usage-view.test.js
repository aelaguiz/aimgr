import { ClaudeRouteError } from "../../src/network/claude-egress-policy.js";
import { readClaudeOfflineBinding, invalidateClaudeOfflineBinding } from "../../src/network/claude-offline-binding.js";
import { resolveNativeAccountProfile } from "../../src/network/claude-native-route.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { buildStableIdentityForCredential } from "../../src/coordination/login-publish.js";
import {
  connectRedisStore,
  importCredentialsSnapshot,
  readCredentialRecordsByProvider,
} from "../../src/coordination/redis-store.js";
import { acquireRedisCredentialLease } from "../../src/coordination/redis-credential-lease.js";
import { ANTHROPIC_PROVIDER, OPENAI_CODEX_PROVIDER } from "../../src/core/constants.js";
import path from "node:path";
import {
  resolveAimgrClaudeSessionUsagePath,
  resolveAimgrLocalStatePath,
  resolveAimgrRedisCachePath,
} from "../../src/io/paths.js";
import { fetchClaudeUsageSnapshot } from "../../src/pool/usage.js";
import {
  CLAUDE_REDIS_USAGE_FRESH_MS,
  CLAUDE_REDIS_USAGE_STALE_MAX_MS,
  collectClaudeRedisAccountInventory as collectInventory,
  collectClaudeRedisAccountUsageStatus as collectUsageStatus,
  renderClaudeRedisAccountInventory,
  renderClaudeRedisAccountUsageStatus,
  selectClaudeAccountForSession,
  selectLeastUsedUnlockedClaudeAccount,
} from "../../src/status/claude-redis-view.js";
import {
  AIMGR_PROVIDER_USAGE_CACHE_VERSION,
  AIMGR_REDIS_CACHE_MAX_BYTES,
  AIMGR_REDIS_STATUS_CACHE_KIND,
  readRedisCacheEnvelope,
  writeCachedProviderUsage,
  writeCachedRedisStatusView,
} from "../../src/status/redis-cache.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";
import { buildAnthropicClaudeCredential } from "../helpers/claude.js";
import { runCliWithExitCode } from "../helpers/cli-runner.js";
import { mkTempHome, writeJson } from "../helpers/files.js";
import { localClaudeFixture, readClaudeTestEnvironment, CLAUDE_TEST_ENVIRONMENT } from "../helpers/claude-local.js";
import { readLocalClaudeCredential, markLocalClaudeGrantRejected } from "../../src/credentials/claude-local.js";

const collectClaudeRedisAccountInventory = options => collectInventory({ readClaudeEnvironmentImpl: readClaudeTestEnvironment, ...options });
const collectClaudeRedisAccountUsageStatus = options => collectUsageStatus({ readClaudeEnvironmentImpl: readClaudeTestEnvironment, ...options });

const NOW_MS = Date.now();
const KEY_PREFIX = "aimgr:claude-redis-view";

function buildCredential(label, index = 0) {
  const credential = buildAnthropicClaudeCredential({
    access: `ACCESS_SECRET_${label}`,
    refresh: `REFRESH_SECRET_${label}`,
    expiresAtMs: NOW_MS + 2 * 60 * 60_000,
    emailAddress: `${label}@private.example.test`,
    organizationName: `Private ${label}`,
    organizationUuid: `org-private-${label}`,
  });
  credential.nativeClaudeBundle.oauthAccount.accountUuid = `acct-private-${label}-${index}`;
  return credential;
}

function anthropicRecord(label, { credential = buildCredential(label), health } = {}) {
  return {
    provider: ANTHROPIC_PROVIDER,
    label,
    credential,
    identity: buildStableIdentityForCredential(ANTHROPIC_PROVIDER, credential),
    policy: {
      expect: { email: `${label}@private.example.test` },
      reauth: { mode: "native-claude" },
      pool: { enabled: true },
    },
    ...(health ? { health } : {}),
  };
}

async function setup(records) {
  const homeDir = mkTempHome();
  const client = new FakeRedisClient();
  writeAimgrConfig({
    homeDir,
    config: { redis: { url: "redis://fake:6379", keyPrefix: KEY_PREFIX } },
  });
  const store = await connectRedisStore({ client, keyPrefix: KEY_PREFIX });
  await importCredentialsSnapshot(
    store,
    { credentials: records },
    { updatedBy: "test", observedAt: new Date(NOW_MS - 60_000).toISOString() },
  );
  for (const record of records) {
    if (record.provider === ANTHROPIC_PROVIDER) await localClaudeFixture(homeDir, record);
  }
  const connectRedisStoreImpl = () => connectRedisStore({ client, keyPrefix: KEY_PREFIX });
  return { homeDir, client, connectRedisStoreImpl };
}

function successSnapshot(percent = 12, resetAt = NOW_MS + 60 * 60_000) {
  return {
    provider: ANTHROPIC_PROVIDER,
    ok: true,
    windows: [
      { label: "5h", kind: "session", usedPercent: percent, resetAt, active: true },
      { label: "Week", kind: "weekly_all", usedPercent: 31, resetAt: NOW_MS + 24 * 60 * 60_000, active: true },
    ],
  };
}

const paidExtraUsage = {
  enabled: true, used: 42.50, limit: 100, utilization: 42.5,
  currency: "USD", disabledReason: null, line: "$42.50 / $100.00 extra usage",
};

test("Claude's OAuth usage snapshot preserves all four extra usage states", async (t) => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const record = anthropicRecord("paid");
  const cases = [
    [{ extra_usage: { is_enabled: true, used_credits: 4250, monthly_limit: 10000, utilization: 42.5, currency: "USD" } }, paidExtraUsage],
    [{ extra_usage: { is_enabled: true, used_credits: 1100, monthly_limit: null } }, {
      enabled: true, used: 11, limit: null, utilization: null,
      currency: "USD", disabledReason: null, line: "$11.00 extra usage (no limit)",
    }],
    [{ extra_usage: { is_enabled: false, disabled_reason: "organization_disabled" } }, {
      enabled: false, used: null, limit: null, utilization: null,
      currency: "USD", disabledReason: "organization_disabled", line: "extra usage off",
    }],
    [{}, null],
  ];
  for (const [fields, expected] of cases) {
    const usage = await fetchClaudeUsageSnapshot({
      homeDir, record, profiles: {},
      fetchJsonWithTimeoutImpl: async (url) => {
        assert.equal(url, "https://api.anthropic.com/api/oauth/usage");
        return { ok: true, status: 200, json: async () => ({ seven_day: { utilization: 31 }, ...fields }) };
      },
    });
    assert.equal(usage.ok, true);
    assert.deepEqual(usage.extraUsage, expected);
  }
});

test("Claude status shows OAuth extra usage in text and JSON without paying for a new launch", async (t) => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("paid"), anthropicRecord("unreported")]);
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  let requests = 0;
  const args = ["claude", "status", "--home", homeDir];
  const deps = {
    nowImpl: () => NOW_MS, connectRedisStoreImpl, readClaudeEnvironmentImpl: readClaudeTestEnvironment,
    fetchJsonWithTimeoutImpl: async (url, { headers }) => {
      requests++;
      assert.equal(url, "https://api.anthropic.com/api/oauth/usage");
      const paid = headers.Authorization.endsWith("_paid");
      return { ok: true, status: 200, json: async () => ({
        five_hour: { utilization: paid ? 100 : 30, resets_at: new Date(NOW_MS + 60 * 60_000).toISOString() },
        seven_day: { utilization: 31, resets_at: new Date(NOW_MS + 86_400_000).toISOString() },
        ...(paid ? { extra_usage: {
          is_enabled: true, used_credits: 4250, monthly_limit: 10000, utilization: 42.5, currency: "usd",
          unlisted: "RAW_PRIVATE_USAGE",
        } } : {}),
      }) };
    },
  };
  const result = await runCliWithExitCode([...args, "--json"], deps);
  assert.equal(result.exitCode, 0);
  assert.doesNotMatch(result.stdout, /RAW_PRIVATE_USAGE/);
  const status = JSON.parse(result.stdout);
  assert.deepEqual(status.accounts[0].usage.extraUsage, paidExtraUsage);
  assert.deepEqual(status.accounts[0].money.extraUsage, paidExtraUsage);
  assert.equal(status.accounts[0].money.state, "limited");
  assert.equal(status.accounts[1].usage.extraUsage, null);
  assert.equal(status.accounts[1].money.extraUsage, null);
  assert.equal(selectLeastUsedUnlockedClaudeAccount(status, { preset: "opus" })?.label, "unreported");
  assert.equal(selectLeastUsedUnlockedClaudeAccount({ ...status, accounts: [status.accounts[0]] }, { preset: "opus" }), null);

  const summary = /Paid extra usage: paid: \$42\.50 \/ \$100\.00 extra usage\n/;
  for (const flags of [[], ["--verbose"]]) {
    const text = await runCliWithExitCode([...args, ...flags], deps);
    assert.match(text.stdout, /Pool: 2\.0 Max 20x weeks/);
    assert.match(text.stdout, summary);
  }
  assert.equal(requests, 2, "text reads the same cached projection without another provider request");
});

test("spend survives when a fresh response has no usable Claude allowance windows", async (t) => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("paid")]);
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  for (const [offset, windows] of [[0, {}], [1000, {
    five_hour: { utilization: 100, resets_at: new Date(NOW_MS - 60_000).toISOString() },
  }]]) {
    const status = await collectClaudeRedisAccountUsageStatus({
      homeDir, connectRedisStoreImpl, fresh: true, nowMs: NOW_MS + offset,
      fetchJsonWithTimeoutImpl: async () => ({ ok: true, status: 200, json: async () => ({
        ...windows, extra_usage: { is_enabled: true, used_credits: 1100, monthly_limit: null },
      }) }),
    });
    const account = status.accounts[0];
    assert.equal(account.usage.ok, false);
    assert.equal(account.usageObservedAtMs, null);
    assert.equal(account.usage.extraUsageObservedAtMs, NOW_MS + offset);
    assert.equal(account.money.kind, "none");
    assert.equal(account.money.extraUsage.line, "$11.00 extra usage (no limit)");
    const usageNotReported = { ...status, accounts: [{ ...account, usage: { ...account.usage, extraUsage: null }, money: null }] };
    assert.deepEqual(selectLeastUsedUnlockedClaudeAccount(status, { preset: "opus" }),
      selectLeastUsedUnlockedClaudeAccount(usageNotReported, { preset: "opus" }));
  }
  const cached = await collectClaudeRedisAccountUsageStatus({ homeDir, connectRedisStoreImpl, nowMs: NOW_MS + 2000 });
  assert.equal(cached.requestCount, 0);
  assert.equal(cached.accounts[0].money.extraUsage.used, 11);
  assert.equal(cached.accounts[0].usage.extraUsageObservedAtMs, NOW_MS + 1000);

  await collectClaudeRedisAccountUsageStatus({
    homeDir, connectRedisStoreImpl, fresh: true, nowMs: NOW_MS + 3000,
    fetchClaudeUsageSnapshotImpl: async () => successSnapshot(100),
  });
  const stillExhausted = await collectClaudeRedisAccountUsageStatus({
    homeDir, connectRedisStoreImpl, fresh: true, nowMs: NOW_MS + 4000,
    fetchJsonWithTimeoutImpl: async () => ({ ok: true, status: 200, json: async () => ({
      extra_usage: { is_enabled: true, used_credits: 1200, monthly_limit: null },
    }) }),
  });
  assert.equal(stillExhausted.accounts[0].usage.windows[0].usedPercent, 100);
  assert.equal(stillExhausted.accounts[0].usageObservedAtMs, NOW_MS + 3000);
  assert.equal(stillExhausted.accounts[0].usage.extraUsageObservedAtMs, NOW_MS + 4000);
  assert.equal(stillExhausted.accounts[0].money.extraUsage.used, 12);
  assert.equal(stillExhausted.accounts[0].money.state, "limited");
  assert.equal(selectLeastUsedUnlockedClaudeAccount(stillExhausted, { preset: "opus" }), null);
});

test("Claude automatic selection prioritizes five-hour usage for every model preset", () => {
  const account = (label, fiveHourUsedPercent, fableUsedPercent, options = {}) => ({
    label,
    subscriptionType: "max",
    authState: options.authState ?? "usage_readable",
    credentialState: options.credentialState ?? "credential_ready",
    credentialReady: options.credentialReady !== false,
    locked: options.locked === true,
    usage: {
      ok: true,
      windows: [
        { label: "5h", kind: "session", usedPercent: fiveHourUsedPercent, active: true },
        { label: "Week", kind: "weekly_all", usedPercent: 40, active: true },
        ...(fableUsedPercent === null
          ? []
          : [{
              label: "Fable",
              kind: "weekly_scoped",
              usedPercent: fableUsedPercent,
              active: true,
              ...(options.fableSeverity ? { severity: options.fableSeverity } : {}),
            }]),
      ],
    },
  });
  const result = {
    accounts: [
      account("locked", 0, 0, { locked: true }),
      account("limited", 1, 1, { authState: "usage_limited" }),
      account("provider-blocked", 0, 0, { fableSeverity: "blocked" }),
      account("missing-scoped-window", 3, null),
      account("lowest-five-hour", 2, 70),
      account("lowest-fable-high-five-hour", 20, 10),
    ],
  };

  for (const preset of ["fable", "opus", "sonnet"]) {
    assert.deepEqual(selectLeastUsedUnlockedClaudeAccount(result, { preset }), {
      label: "lowest-five-hour",
      usedPercent: 2,
    });
  }
  assert.deepEqual(selectLeastUsedUnlockedClaudeAccount({
    accounts: [account("refreshing", 0, 20, { authState: "refresh_in_progress" })],
  }, { preset: "opus" }), {
    label: "refreshing",
    usedPercent: 0,
  });
  assert.equal(selectLeastUsedUnlockedClaudeAccount({
    accounts: [account("locked", 0, 0, { locked: true })],
  }, { preset: "fable" }), null);
  assert.equal(selectLeastUsedUnlockedClaudeAccount({
    accounts: [account("credential-unavailable", 0, 0, {
      authState: "status_unavailable",
      credentialReady: false,
    })],
  }, { preset: "fable" }), null);
  assert.throws(
    () => selectLeastUsedUnlockedClaudeAccount(result),
    /requires the fable, opus, or sonnet preset/,
  );
});

test("Claude automatic selection breaks five-hour ties by overall weekly usage, then label", () => {
  const account = (label, fiveHourUsedPercent, weeklyUsedPercent) => ({
    label,
    subscriptionType: "max",
    authState: "usage_readable",
    locked: false,
    usage: {
      ok: true,
      windows: [
        { label: "5h", kind: "session", usedPercent: fiveHourUsedPercent },
        ...(weeklyUsedPercent === undefined ? [] : [
          { label: "Week", kind: "weekly_all", usedPercent: weeklyUsedPercent },
        ]),
      ],
    },
  });
  const legacy = account("legacy", 0, 10);
  legacy.usage.windows[1] = { label: "Weekly", usedPercent: 10 };
  const scoped = account("pro15", 0, 92);
  scoped.usage.windows.unshift({ label: "Fable", kind: "weekly_scoped", usedPercent: 0 });
  scoped.usage.windows[2].label = "All models";

  for (const preset of ["opus", "fable", "sonnet"]) {
    for (const { accounts, label, usedPercent = 0 } of [
      { accounts: [account("pro15", 0, 92), account("product_growth", 0, 19)], label: "product_growth" },
      { accounts: [account("pro15", 1, 92), account("product_growth", 2, 19)], label: "pro15", usedPercent: 1 },
      { accounts: [account("zulu", 0, 19), account("alpha", 0, 19)], label: "alpha" },
      { accounts: [account("alpha", 0), account("known", 0, 19)], label: "known" },
      { accounts: [account("zulu", 0), account("alpha", 0)], label: "alpha" },
      { accounts: [account("alpha", 0, 92), legacy], label: "legacy" },
      { accounts: [scoped, account("product_growth", 0, 19)], label: "product_growth" },
    ]) {
      assert.deepEqual(selectLeastUsedUnlockedClaudeAccount({ accounts }, { preset }), {
        label,
        usedPercent,
      }, `${preset}: ${accounts.map((entry) => entry.label).join(" vs ")}`);
    }
  }
});

test("automatic sessions and scheduled jobs skip unsupported subscriptions before ranking usage", () => {
  const account = (subscriptionType, usedPercent = 0) => ({
    label: subscriptionType ?? "unknown-plan", subscriptionType,
    authState: "usage_readable", credentialReady: true, locked: false,
    usage: successSnapshot(usedPercent),
  });
  const unsupported = ["enterprise", "free", "MAX", "", null, undefined].map(plan => account(plan));
  for (const preset of ["opus", "sonnet", "fable"]) {
    for (const select of [selectClaudeAccountForSession, selectLeastUsedUnlockedClaudeAccount]) {
      assert.equal(select({ accounts: unsupported }, { preset, requireIndividualOAuth: true }), null);
      for (const plan of ["pro", "max", "team"]) {
        assert.deepEqual(select({ accounts: [...unsupported, account(plan, 70)] }, { preset, requireIndividualOAuth: true }),
          { label: plan, usedPercent: 70 }, "supported account wins even with less usage left");
      }
    }
    assert.deepEqual(selectClaudeAccountForSession({ accounts: [
      { ...account("enterprise"), locked: true, localSessions: 3 },
      { ...account("max", 60), locked: true, localSessions: 1 },
    ] }, { preset }), { label: "max", usedPercent: 60 }, "existing local Enterprise sessions do not make it eligible");
  }
});

test("native-only eligibility keeps other harnesses unchanged and never hides proxy failures", () => {
  const team = { label: "enterprise", subscriptionType: "enterprise", authState: "usage_readable",
    locked: false, usage: successSnapshot(0) };
  assert.deepEqual(selectLeastUsedUnlockedClaudeAccount({ accounts: [team] }, { preset: "opus" }),
    { label: "enterprise", usedPercent: 0 }, "other harnesses retain their existing supported accounts");
  for (const select of [selectClaudeAccountForSession, selectLeastUsedUnlockedClaudeAccount]) {
    assert.throws(() => select({ accounts: [
      { ...team, errorKind: "proxy_unavailable" },
      { ...team, label: "individual", subscriptionType: "max" },
    ] }, { preset: "opus", requireIndividualOAuth: true }), { code: "proxy_unavailable" });
  }
});

test("real status collection preserves Enterprise visibility but automatic selection chooses an admitted account on live and cached reads", async t => {
  const team = buildCredential("enterprise"); team.nativeClaudeBundle.claudeAiOauth.subscriptionType = "enterprise";
  const { homeDir, connectRedisStoreImpl } = await setup([
    anthropicRecord("enterprise", { credential: team }), anthropicRecord("individual"),
  ]);
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  let requests = 0;
  for (const offset of [0, 1]) {
    const result = await collectClaudeRedisAccountUsageStatus({
      homeDir, connectRedisStoreImpl, nowMs: NOW_MS + offset,
      fetchClaudeUsageSnapshotImpl: async ({ record }) => {
        requests += 1; return successSnapshot(record.label === "enterprise" ? 0 : 70);
      },
    });
    assert.equal(result.accounts.find(a => a.label === "enterprise").subscriptionType, "enterprise");
    assert.equal(result.accounts.find(a => a.label === "enterprise").authState, "usage_readable");
    for (const select of [selectClaudeAccountForSession, selectLeastUsedUnlockedClaudeAccount]) {
      assert.deepEqual(select(result, { preset: "opus", requireIndividualOAuth: true }), { label: "individual", usedPercent: 70 });
    }
  }
  assert.equal(requests, 2, "second read uses the identity-bound cache without more provider calls");
});

test("automatic Claude selection honors disabled pool accounts on fresh and cached status", async t => {
  const excluded = anthropicRecord("excluded");
  excluded.policy.pool.enabled = false;
  const { homeDir, connectRedisStoreImpl } = await setup([excluded, anthropicRecord("available")]);
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const probed = [];
  for (const offset of [0, 1]) {
    const result = await collectClaudeRedisAccountUsageStatus({
      homeDir, connectRedisStoreImpl, nowMs: NOW_MS + offset,
      fetchClaudeUsageSnapshotImpl: async ({ record }) => { probed.push(record.label); return successSnapshot(70); },
    });
    assert.deepEqual(result.accounts.map(account => account.label), ["available"]);
    assert.doesNotMatch(renderClaudeRedisAccountUsageStatus(result), /excluded/);
    const disabled = { ...result.accounts[0], label: "excluded", poolEnabled: false, errorKind: "proxy_unavailable" };
    for (const select of [selectClaudeAccountForSession, selectLeastUsedUnlockedClaudeAccount]) {
      assert.deepEqual(select(result, { preset: "opus", requireIndividualOAuth: true }), { label: "available", usedPercent: 70 });
      assert.deepEqual(select({ accounts: [disabled, result.accounts[0]] },
        { preset: "opus", requireIndividualOAuth: true }), { label: "available", usedPercent: 70 });
    }
  }
  assert.deepEqual(probed, ["available"]);
  const named = await collectClaudeRedisAccountUsageStatus({
    homeDir, connectRedisStoreImpl, nowMs: NOW_MS, selectedLabels: ["excluded"],
    fetchClaudeUsageSnapshotImpl: async () => successSnapshot(0),
  });
  assert.equal(named.accounts[0].label, "excluded");
  assert.equal(named.accounts[0].poolEnabled, false);
});

test("Redis Claude inventory is provider-filtered, offline, candidate-safe, and strictly allowlisted", async () => {
  const ready = anthropicRecord("ready");
  ready.provenance = {
    evidenceGrade: "provider-current",
    evidenceAsOf: "2026-07-22",
    privateNote: "DO_NOT_EXPOSE_PROVENANCE_NOTE",
  };
  const candidate = {
    provider: ANTHROPIC_PROVIDER,
    label: "candidate",
    credential: {},
    identity: {},
    policy: { expect: { email: "candidate@private.example.test" }, pool: { enabled: true } },
    provenance: {
      evidenceGrade: "contradictory",
      evidenceAsOf: "2026-07-20",
    },
  };
  const { homeDir, connectRedisStoreImpl } = await setup([
    ready,
    candidate,
    {
      provider: OPENAI_CODEX_PROVIDER,
      label: "codex-only",
      credential: { access: "CODEX_ACCESS_SECRET" },
      identity: { accountId: "codex-private-id" },
    },
  ]);

  const result = await collectClaudeRedisAccountInventory({
    homeDir,
    nowMs: NOW_MS,
    connectRedisStoreImpl,
  });

  assert.deepEqual(result.accounts.map((account) => account.label), ["candidate", "ready"]);
  assert.equal(result.requestCount, 0);
  assert.equal(result.counts.total, 2);
  assert.equal(result.counts.credentialReady, 1);
  assert.equal(result.counts.credentialMissing, 1);
  assert.equal(result.accounts[0].state, "credential_missing");
  assert.equal(result.accounts[0].evidenceGrade, null);
  assert.equal(result.accounts[0].evidenceAsOf, null);
  assert.equal(result.accounts[1].credentialReady, true);
  assert.equal(result.accounts[1].evidenceGrade, null);
  assert.deepEqual(Object.keys(result).sort(), [
    "accounts", "cacheState", "checkedAtMs", "complete", "counts", "ok", "requestCount", "source",
  ]);
  assert.deepEqual(Object.keys(result.accounts[1]).sort(), [
    "credentialReady", "evidenceAsOf", "evidenceGrade", "identityPolicyMatched", "label", "rateLimitTier",
    "source", "stale", "state", "subscriptionType", "usage", "usageObservedAtMs",
  ]);

  const serialized = `${JSON.stringify(result)}\n${renderClaudeRedisAccountInventory(result)}`;
  assert.doesNotMatch(serialized, /ACCESS_SECRET|REFRESH_SECRET|private\.example|acct-private|org-private|codex-private/i);
  assert.doesNotMatch(serialized, /"identity"|"policy"|"credential"|nativeClaudeBundle|emailAddress|organizationUuid/);
  assert.doesNotMatch(serialized, /DO_NOT_EXPOSE_PROVENANCE_NOTE|privateNote/);
});

test("Claude Redis views expose reauth_required without probing and preserve ordinary expiry", async () => {
  const marked = anthropicRecord("marked");
  marked.policy.reauth.blockedReason = "oauth_reauth_required";
  const expiredCredential = buildCredential("expired");
  expiredCredential.nativeClaudeBundle.claudeAiOauth.expiresAt = NOW_MS - 1;
  const expired = anthropicRecord("expired", { credential: expiredCredential });
  const { homeDir, connectRedisStoreImpl } = await setup([marked, expired]);
  const local = readLocalClaudeCredential({ homeDir, label: "marked", metadata: marked, environment: CLAUDE_TEST_ENVIRONMENT });
  await markLocalClaudeGrantRejected({ homeDir, label: "marked", metadata: marked, environment: CLAUDE_TEST_ENVIRONMENT,
    grantId: local.owner.grant.id, generation: local.generation });

  const inventory = await collectClaudeRedisAccountInventory({
    homeDir,
    nowMs: NOW_MS,
    connectRedisStoreImpl,
  });
  const inventoryByLabel = new Map(inventory.accounts.map((account) => [account.label, account]));
  assert.equal(inventoryByLabel.get("marked").state, "reauth_required");
  assert.equal(inventoryByLabel.get("expired").state, "credential_expired");
  assert.equal(inventory.counts.reauthRequired, 1);
  assert.match(renderClaudeRedisAccountInventory(inventory), /reauth_required/);

  let providerRequests = 0;
  const status = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    connectRedisStoreImpl,
    nowMs: NOW_MS,
    fetchClaudeUsageSnapshotImpl: async () => {
      providerRequests += 1;
      throw new Error("terminal and expired rows must not probe");
    },
  });
  const statusByLabel = new Map(status.accounts.map((account) => [account.label, account]));
  assert.equal(statusByLabel.get("marked").authState, "reauth_required");
  assert.equal(statusByLabel.get("expired").authState, "credential_expired");
  assert.equal(status.requestCount, 0);
  assert.equal(providerRequests, 0);
  const rendered = renderClaudeRedisAccountUsageStatus(status);
  assert.match(rendered, /marked\s+BLOCKED.*aim claude login marked/);
  assert.match(rendered, /expired\s+READY.*use now/);
  assert.doesNotMatch(rendered, /reauth_required|credential_expired/);
  const verbose = renderClaudeRedisAccountUsageStatus(status, { verbose: true });
  assert.match(verbose, /reauth_required/);
  assert.match(verbose, /credential_expired/);
});

test("Claude status distinguishes missing login from a mismatched local identity", async () => {
  const record = anthropicRecord("mismatch");
  const { homeDir, connectRedisStoreImpl } = await setup([record]);
  const local = readLocalClaudeCredential({ homeDir, label: record.label, metadata: record, environment: CLAUDE_TEST_ENVIRONMENT });
  const statePath = path.join(local.configDir, ".claude.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.oauthAccount.accountUuid = "different-account";
  fs.writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });

  const status = await collectClaudeRedisAccountUsageStatus({ homeDir, connectRedisStoreImpl, nowMs: NOW_MS });
  assert.equal(status.accounts[0].credentialState, "identity_mismatch");
  assert.match(renderClaudeRedisAccountUsageStatus(status), /mismatch\s+NEEDS YOU.*aim claude login mismatch/);
});

test("Claude status ignores legacy credential leases, avoids web fallback, and reuses the shared cache", async () => {
  const { homeDir, client, connectRedisStoreImpl } = await setup([
    anthropicRecord("ready"),
    {
      provider: ANTHROPIC_PROVIDER,
      label: "candidate",
      credential: {},
      identity: {},
      policy: { expect: { email: "candidate@private.example.test" }, pool: { enabled: true } },
    },
  ]);
  writeJson(resolveAimgrLocalStatePath({ homeDir }), { targets: { claudeCli: {} } });
  const cachePath = resolveAimgrRedisCachePath({ homeDir });
  writeCachedRedisStatusView({
    homeDir,
    cachePath,
    view: { kind: AIMGR_REDIS_STATUS_CACHE_KIND, generatedAt: "safe", accounts: [] },
  });
  const leaseStore = await connectRedisStoreImpl();
  await acquireRedisCredentialLease(leaseStore, {
    provider: ANTHROPIC_PROVIDER,
    label: "ready",
  });

  const calls = [];
  const fetchClaudeUsageSnapshotImpl = async (options) => {
    calls.push(options);
    return successSnapshot();
  };
  const first = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["candidate", "ready"],
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl,
  });

  assert.equal(first.requestCount, 1);
  assert.deepEqual(Object.keys(first).sort(), [
    "accounts", "cacheState", "cacheTtlSeconds", "cacheWriteFailed", "checkedAtMs", "freshRequested",
    "missingAccounts", "ok", "refreshInProgress", "requestCount", "source", "staleMaxSeconds",
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].allowWebFallback, false);
  assert.deepEqual(calls[0].env, {});
  assert.equal(first.accounts[0].authState, "credential_missing");
  assert.equal(first.accounts[0].locked, false);
  assert.equal(first.accounts[1].authState, "usage_readable");
  assert.equal(first.accounts[1].locked, false);
  assert.deepEqual(first.missingAccounts, ["candidate"]);
  assert.deepEqual(Object.keys(first.accounts[1]).sort(), [
    "ageMs", "authState", "credentialExpiresAt", "credentialReady", "credentialState", "egress", "errorKind", "label",
    "lastAttemptAtMs", "lock", "locked", "money", "poolEnabled", "rateLimitTier", "source", "stale", "subscriptionType",
    "usage", "usageObservedAtMs",
  ]);

  const second = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    nowMs: NOW_MS + 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl,
  });
  assert.equal(second.requestCount, 0);
  assert.equal(calls.length, 1);
  assert.equal(second.accounts[0].source, "cache");

  const cache = readRedisCacheEnvelope({ homeDir, cachePath });
  assert.equal(cache.envelope.statusView.generatedAt, "safe");
  assert.equal(cache.envelope.providerUsage.version, AIMGR_PROVIDER_USAGE_CACHE_VERSION);
  assert.ok(cache.envelope.providerUsage.providers.anthropic.ready);
  assert.equal(fs.statSync(cachePath).mode & 0o777, 0o600);
  const serializedCache = fs.readFileSync(cachePath, "utf8");
  assert.doesNotMatch(serializedCache, /ACCESS_SECRET|REFRESH_SECRET|private\.example|acct-private|org-private/i);
  const rendered = renderClaudeRedisAccountUsageStatus(first);
  assert.match(rendered, /^CLAUDE: 1 ready · 0 limited · 0 in use · 1 not signed in · 0 needs you · 0 unknown/m);
  assert.match(rendered, /candidate\s+NOT SIGNED IN.*aim claude login candidate/);
  assert.match(rendered, /ready\s+READY.*use now/);
  assert.match(rendered, /ready\s+READY\s+max\/max_20x/);
  assert.doesNotMatch(rendered, /usage_readable/);
  assert.match(
    renderClaudeRedisAccountUsageStatus(first, { verbose: true }),
    /ready\s+max\/max_20x\s+usage_readable\s+--/,
  );
  assert.ok(client.values.size > 0);
});

test("the shared block skips a local grant without exposing the legacy maintenance streak", async () => {
  const stuck = anthropicRecord("stuck");
  stuck.policy.reauth = {
    mode: "native-claude",
    blockedReason: "oauth_reauth_required",
    maintenance: {
      firstFailedAt: "2026-07-22T15:30:00.000Z",
      reason: "local_state_conflict",
      count: 13,
    },
  };
  const { homeDir, client, connectRedisStoreImpl } = await setup([
    stuck,
    anthropicRecord("plain"),
  ]);
  writeJson(resolveAimgrLocalStatePath({ homeDir }), { targets: { claudeCli: {} } });

  const result = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => successSnapshot(),
  });
  const byLabel = new Map(result.accounts.map((account) => [account.label, account]));

  const stuckAccount = byLabel.get("stuck");
  assert.equal(Object.hasOwn(stuckAccount, "maintenance"), false);
  assert.equal(stuckAccount.authState, "reauth_required");
  assert.equal(stuckAccount.blockedReason, "oauth_reauth_required");
  assert.equal(stuckAccount.eligible, false);
  assert.equal(byLabel.get("plain").authState, "usage_readable");
  const verbose = renderClaudeRedisAccountUsageStatus(result, { verbose: true });
  assert.doesNotMatch(verbose, /maintenance stuck/);

  // The default table is untouched by the new diagnostics.
  const rendered = renderClaudeRedisAccountUsageStatus(result);
  assert.doesNotMatch(rendered, /failing_for|maintenance stuck/);
  assert.match(rendered, /^CLAUDE: \d+ ready · \d+ limited · \d+ in use · \d+ needs you · \d+ unknown$/m);
});

test("Claude human status renders the four launch states with frozen precedence", () => {
  const account = (label, overrides = {}) => ({
    label,
    authState: "usage_readable",
    credentialState: "credential_ready",
    credentialReady: true,
    locked: false,
    source: "cache",
    ageMs: 120_000,
    usage: { provider: ANTHROPIC_PROVIDER, ok: false, windows: [] },
    ...overrides,
  });
  const rendered = renderClaudeRedisAccountUsageStatus({
    checkedAtMs: NOW_MS,
    accounts: [
      account("ready"),
      account("active", {
        locked: true,
        authState: "reauth_required",
        credentialState: "reauth_required",
      }),
      account("fixing", {
        authState: "credential_expired",
        credentialState: "credential_expired",
        credentialReady: false,
      }),
      account("needs", {
        authState: "reauth_required",
        credentialState: "reauth_required",
        credentialReady: false,
      }),
      account("invalid", {
        authState: "auth_invalid",
        credentialState: "credential_missing",
        credentialReady: false,
      }),
      account("unknown", { locked: null }),
    ],
  });

  assert.match(rendered, /^CLAUDE: 2 ready · 0 limited · 1 in use · 2 needs you · 1 unknown/m);
  assert.match(rendered, /ready\s+READY.*2m\s+unknown\s+--\s+use now/);
  assert.match(rendered, /active\s+IN USE.*session active/);
  assert.match(rendered, /fixing\s+READY.*use now/);
  assert.match(rendered, /needs\s+NEEDS YOU.*aim claude login needs/);
  assert.match(rendered, /invalid\s+NEEDS YOU.*aim claude login invalid/);
  assert.match(rendered, /unknown\s+UNKNOWN.*retry status/);
});

test("Claude usage status weighs each readable window in plain and verbose output", () => {
  const result = {
    checkedAtMs: NOW_MS,
    accounts: [
      {
        label: "alpha",
        subscriptionType: "max",
        rateLimitTier: "oauth_claude_max_20x",
        authState: "usage_readable",
        credentialState: "credential_ready",
        credentialReady: true,
        locked: false,
        source: "live",
        ageMs: 0,
        usage: {
          ok: true,
          windows: [
            { label: "5h", kind: "session", usedPercent: 10, resetAt: NOW_MS + 1 * 60 * 60_000 },
            { label: "Week", kind: "weekly_all", usedPercent: 20, resetAt: NOW_MS + 2 * 24 * 60 * 60_000 },
            { label: "Fable", kind: "weekly_scoped", usedPercent: 40, resetAt: NOW_MS + 4 * 24 * 60 * 60_000 },
            { label: "Context", kind: "weekly_scoped", usedPercent: 60, resetAt: NOW_MS + 6 * 24 * 60 * 60_000 },
          ],
        },
      },
      {
        label: "beta",
        subscriptionType: "team",
        authState: "usage_readable",
        credentialState: "credential_ready",
        credentialReady: true,
        locked: false,
        source: "cache",
        ageMs: 120_000,
        usage: {
          ok: true,
          windows: [
            { label: "5h", kind: "session", usedPercent: 30, resetAt: NOW_MS + 3 * 60 * 60_000 },
            { label: "Fable", kind: "weekly_scoped", usedPercent: 80, resetAt: NOW_MS + 6 * 24 * 60 * 60_000 },
            { label: "Opus", kind: "weekly_scoped", usedPercent: 50 },
          ],
        },
      },
    ],
  };

  for (const verbose of [false, true]) {
    const rendered = renderClaudeRedisAccountUsageStatus(result, { verbose });
    assert.match(rendered, /^pool\s+(?:--\s+){2,3}16%\s+--\s+20%\s+2\.0d\s+53%\s+--\s+50%\s+--\s+60%\s+--\s+--\s+--/m);
    assert.match(rendered, /\nPool: 1\.0 Max 20x weeks \(a team account counts 0\.46\) · 0\.2 used \(20%\) · 0\.8 left \(80%\)/);
    assert.equal(rendered.match(/^pool\s/gm)?.length, 1);
  }
});

test("Claude pool row includes readable scoped windows even when no account has a weekly reading", () => {
  const buildAccount = (label, windows) => ({
    label,
    subscriptionType: "max",
    rateLimitTier: "max_20x",
    authState: "usage_readable",
    credentialState: "credential_ready",
    credentialReady: true,
    locked: false,
    source: "live",
    ageMs: 0,
    usage: { ok: true, windows },
  });

  const rendered = renderClaudeRedisAccountUsageStatus({
    checkedAtMs: NOW_MS,
    accounts: [
      buildAccount("busy", [
        { label: "5h", kind: "session", usedPercent: 40, resetAt: NOW_MS + 2 * 60 * 60_000 },
        { label: "Fable", kind: "weekly_scoped", usedPercent: 100, resetAt: NOW_MS + 4 * 24 * 60 * 60_000 },
      ]),
      buildAccount("idle", [
        { label: "5h", kind: "session", usedPercent: 0 },
        { label: "Fable", kind: "weekly_scoped", usedPercent: 0 },
      ]),
      buildAccount("blocked", [
        { label: "5h", kind: "session", usedPercent: 100 },
        { label: "Fable", kind: "weekly_scoped", usedPercent: 100, resetAt: NOW_MS + 4 * 24 * 60 * 60_000 },
      ]),
    ],
  });

  assert.match(rendered, /pool\s+--\s+--\s+47%\s+--\s+--\s+--\s+67%\s+--\s+--\s+--/);
  assert.match(rendered, /\nPool: no weekly usage readings\n$/);
});

test("failed refresh keeps last-known usage and caches provider backoff without re-aging it", async () => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("ready")]);
  let calls = 0;
  const success = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      calls += 1;
      return { ...successSnapshot(), extraUsage: paidExtraUsage };
    },
  });
  assert.equal(success.accounts[0].usageObservedAtMs, NOW_MS);

  const failedAt = NOW_MS + 6 * 60_000;
  const failed = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    nowMs: failedAt,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      calls += 1;
      return { provider: ANTHROPIC_PROVIDER, ok: false, status: 503, error: "RAW_PRIVATE_ERROR" };
    },
  });
  assert.equal(failed.requestCount, 1);
  assert.equal(failed.accounts[0].authState, "provider_error");
  assert.equal(failed.accounts[0].usageObservedAtMs, NOW_MS);
  assert.equal(failed.accounts[0].lastAttemptAtMs, failedAt);
  assert.equal(failed.accounts[0].source, "stale-cache");
  assert.deepEqual(failed.accounts[0].money.extraUsage, paidExtraUsage);
  assert.equal(failed.accounts[0].usage.extraUsageObservedAtMs, NOW_MS);

  const repeat = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    nowMs: failedAt + 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      calls += 1;
      throw new Error("must not run inside backoff");
    },
  });
  assert.equal(repeat.requestCount, 0);
  assert.equal(calls, 2);
  assert.equal(repeat.accounts[0].authState, "provider_error");
  assert.equal(repeat.accounts[0].usageObservedAtMs, NOW_MS);
  assert.equal(repeat.accounts[0].ageMs, 7 * 60_000);
  assert.doesNotMatch(JSON.stringify(repeat), /RAW_PRIVATE_ERROR/);

  const offlineInventory = await collectClaudeRedisAccountInventory({
    homeDir,
    nowMs: failedAt + 6 * 60_000,
    connectRedisStoreImpl,
  });
  assert.equal(offlineInventory.accounts[0].state, "credential_ready");
  assert.equal(offlineInventory.accounts[0].usage.ok, true);
  assert.equal(offlineInventory.accounts[0].stale, true);

  // Past the five-hour reset the window reads 0%; the weekly reading still holds.
  const afterReset = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    nowMs: NOW_MS + 61 * 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => ({ provider: ANTHROPIC_PROVIDER, ok: false, status: 429 }),
  });
  assert.equal(afterReset.accounts[0].usage.ok, true);
  assert.equal(afterReset.accounts[0].usageObservedAtMs, NOW_MS);
  assert.deepEqual(afterReset.accounts[0].usage.extraUsage, paidExtraUsage);
  assert.deepEqual(afterReset.accounts[0].usage.windows.map((window) => [
    window.label,
    window.usedPercent,
    window.resetAt ?? null,
  ]), [
    ["5h", 0, null],
    ["Week", 31, NOW_MS + 24 * 60 * 60_000],
  ]);

  const tooOld = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    nowMs: NOW_MS + 9 * 24 * 60 * 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => ({ provider: ANTHROPIC_PROVIDER, ok: false, status: 429 }),
  });
  assert.equal(tooOld.accounts[0].usage.ok, false);
  assert.equal(tooOld.accounts[0].usageObservedAtMs, null);
  assert.equal(tooOld.accounts[0].usage.extraUsage, null);
});

test("fresh and an expired active window each force one bounded refresh", async () => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("ready")]);
  let calls = 0;
  await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      calls += 1;
      return successSnapshot(12, NOW_MS + 30_000);
    },
  });

  const resetRefresh = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    nowMs: NOW_MS + 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      calls += 1;
      return successSnapshot(13, NOW_MS + 60 * 60_000);
    },
  });
  assert.equal(resetRefresh.requestCount, 1);

  const freshRefresh = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    fresh: true,
    nowMs: NOW_MS + 2 * 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      calls += 1;
      return successSnapshot(14, NOW_MS + 60 * 60_000);
    },
  });
  assert.equal(freshRefresh.requestCount, 1);
  assert.equal(freshRefresh.freshRequested, true);
  assert.equal(calls, 3);
});

test("account switch reads ordinary cached usage before requesting only selected checks", async t => {
  const { homeDir, connectRedisStoreImpl } = await setup([
    anthropicRecord("other"), anthropicRecord("target"),
  ]);
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const checkAt = NOW_MS + CLAUDE_REDIS_USAGE_FRESH_MS + 60_000;
  await collectClaudeRedisAccountUsageStatus({
    homeDir, connectRedisStoreImpl, nowMs: NOW_MS,
    fetchClaudeUsageSnapshotImpl: async () => successSnapshot(20),
  });

  const calls = [];
  const opts = {
    homeDir, connectRedisStoreImpl, nowMs: checkAt, forAccountSwitch: true,
    fetchClaudeUsageSnapshotImpl: async ({ record }) => {
      calls.push(record.label);
      const general = successSnapshot(60);
      return {
        ...general,
        windows: [...general.windows, {
          label: "Fable", kind: "weekly_scoped", active: true,
          usedPercent: 100, resetAt: checkAt - 1,
        }],
      };
    },
  };
  const preview = await collectClaudeRedisAccountUsageStatus(opts);
  assert.equal(preview.requestCount, 0);
  assert.deepEqual(preview.accounts.map(account => account.source), ["stale-cache", "stale-cache"]);

  const checked = await collectClaudeRedisAccountUsageStatus({
    ...opts, fresh: true, selectedLabels: ["target"],
  });
  assert.deepEqual(calls, ["target"]);
  assert.equal(checked.accounts[0].source, "live");
  assert.deepEqual(checked.accounts[0].usage.windows.map(window => window.label), ["5h", "Week", "Fable"]);
  assert.equal(checked.accounts[0].usage.windows[2].resetAt, checkAt - 1);
});

test("an account switch ignores the previous local grant's statusline data", async t => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("target")]);
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const usagePath = resolveAimgrClaudeSessionUsagePath({ homeDir, label: "target" });
  fs.writeFileSync(usagePath, JSON.stringify({
    rate_limits: { five_hour: { used_percentage: 10, resets_at: (NOW_MS + 3_600_000) / 1000 } },
  }));
  const beforeGrant = new Date(NOW_MS - 30_000);
  fs.utimesSync(usagePath, beforeGrant, beforeGrant);

  const checked = await collectClaudeRedisAccountUsageStatus({
    homeDir, connectRedisStoreImpl, nowMs: NOW_MS, forAccountSwitch: true,
  });
  assert.equal(checked.requestCount, 0);
  assert.equal(checked.accounts[0].usage.ok, false);
});

test("a newer failed usage check keeps its backoff when a session reading is older", async t => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("target")]);
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const usagePath = resolveAimgrClaudeSessionUsagePath({ homeDir, label: "target" });
  fs.writeFileSync(usagePath, JSON.stringify({
    rate_limits: { five_hour: { used_percentage: 10, resets_at: (NOW_MS + 3_600_000) / 1000 } },
  }));
  const observedAt = new Date();
  const checkedAtMs = observedAt.getTime() + 1_000;
  fs.utimesSync(usagePath, observedAt, observedAt);
  const base = { homeDir, connectRedisStoreImpl, forAccountSwitch: true };
  const failure = await collectClaudeRedisAccountUsageStatus({
    ...base, fresh: true, nowMs: checkedAtMs,
    fetchClaudeUsageSnapshotImpl: async () => ({ ok: false, status: 429 }),
  });
  assert.equal(failure.accounts[0].errorKind, "provider_throttled");

  const preview = await collectClaudeRedisAccountUsageStatus({ ...base, nowMs: checkedAtMs + 1_000 });
  assert.equal(preview.requestCount, 0);
  assert.equal(preview.accounts[0].errorKind, "provider_throttled");
  assert.equal(preview.accounts[0].lastAttemptAtMs, checkedAtMs);
});

test("cached statusline readings keep their source after the session ends", async t => {
  const { homeDir, connectRedisStoreImpl } = await setup([
    anthropicRecord("other"), anthropicRecord("target"),
  ]);
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const usagePath = resolveAimgrClaudeSessionUsagePath({ homeDir, label: "target" });
  const observedAt = new Date(Date.now() + 1_000);
  fs.writeFileSync(usagePath, JSON.stringify({
    rate_limits: { five_hour: { used_percentage: 10, resets_at: (NOW_MS + 3_600_000) / 1000 } },
  }));
  fs.utimesSync(usagePath, observedAt, observedAt);
  const base = { homeDir, connectRedisStoreImpl };
  const populated = await collectClaudeRedisAccountUsageStatus({
    ...base, nowMs: observedAt.getTime() + 1_000,
    fetchClaudeUsageSnapshotImpl: async ({ record }) => {
      assert.equal(record.label, "other");
      return successSnapshot(25);
    },
  });
  assert.equal(populated.requestCount, 1);
  assert.equal(populated.accounts.find(({ label }) => label === "target").source, "session");

  fs.unlinkSync(usagePath);
  const preview = await collectClaudeRedisAccountUsageStatus({
    ...base, nowMs: observedAt.getTime() + 2_000, forAccountSwitch: true,
  });
  assert.equal(preview.requestCount, 0);
  assert.equal(preview.accounts.find(({ label }) => label === "target").source, "session");
});

test("unknown selected labels fail before provider work and simultaneous refreshes single-flight", async () => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("ready")]);
  let providerCalls = 0;
  await assert.rejects(
    collectClaudeRedisAccountUsageStatus({
      homeDir,
      selectedLabels: ["unknown"],
      nowMs: NOW_MS,
      connectRedisStoreImpl,
      fetchClaudeUsageSnapshotImpl: async () => {
        providerCalls += 1;
        return successSnapshot();
      },
    }),
    (error) => {
      assert.equal(error.message, "Unknown Claude account label.");
      return true;
    },
  );
  assert.equal(providerCalls, 0);

  let releaseProvider;
  const providerGate = new Promise((resolve) => {
    releaseProvider = resolve;
  });
  const firstPromise = collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      providerCalls += 1;
      await providerGate;
      return successSnapshot();
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const second = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      providerCalls += 1;
      return successSnapshot();
    },
  });
  assert.equal(second.requestCount, 0);
  assert.equal(second.refreshInProgress, true);
  assert.equal(providerCalls, 1);
  releaseProvider();
  const first = await firstPromise;
  assert.equal(first.requestCount, 1);
  assert.equal(providerCalls, 1);
});

test("automatic selection uses bounded cached usage while another process refreshes it", async () => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("ready")]);
  await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => successSnapshot(0),
  });

  let releaseProvider;
  const providerGate = new Promise((resolve) => {
    releaseProvider = resolve;
  });
  const refreshAt = NOW_MS + CLAUDE_REDIS_USAGE_FRESH_MS + 1;
  const refreshPromise = collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: refreshAt,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      await providerGate;
      return successSnapshot(1);
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  try {
    const concurrent = await collectClaudeRedisAccountUsageStatus({
      homeDir,
      nowMs: refreshAt,
      connectRedisStoreImpl,
      fetchClaudeUsageSnapshotImpl: async () => {
        throw new Error("single-flight caller must not duplicate provider work");
      },
    });
    assert.equal(concurrent.refreshInProgress, true);
    assert.equal(concurrent.accounts[0].authState, "refresh_in_progress");
    assert.equal(concurrent.accounts[0].stale, true);
    assert.deepEqual(selectLeastUsedUnlockedClaudeAccount(concurrent, { preset: "opus" }), {
      label: "ready",
      usedPercent: 0,
    });
  } finally {
    releaseProvider();
  }
  await refreshPromise;
});

test("invalid selections fail before Redis I/O and Redis availability errors are value-free", async () => {
  const homeDir = mkTempHome();
  writeAimgrConfig({
    homeDir,
    config: { redis: { url: "redis://private-user:private-password@fake:6379", keyPrefix: KEY_PREFIX } },
  });
  let connectCalls = 0;
  for (const selectedLabels of ["ready", ["status"]]) {
    await assert.rejects(
      collectClaudeRedisAccountUsageStatus({
        homeDir,
        selectedLabels,
        connectRedisStoreImpl: async () => {
          connectCalls += 1;
          throw new Error("must not connect");
        },
      }),
      /Invalid Claude account label selection|Invalid Claude account label/,
    );
  }
  assert.equal(connectCalls, 0);

  let connectOptions;
  await assert.rejects(
    collectClaudeRedisAccountInventory({
      homeDir,
      connectRedisStoreImpl: async (options) => {
        connectOptions = options;
        throw new Error("redis://private-user:private-password@fake:6379 RAW_REDIS_ERROR");
      },
    }),
    (error) => {
      assert.equal(error.message, "Claude Redis account inventory is unavailable.");
      assert.doesNotMatch(error.message, /private|password|RAW_REDIS_ERROR/);
      return true;
    },
  );
  assert.equal(connectOptions.connectionPolicy, "observe");
  assert.equal(connectOptions.initialConnectTimeoutMs, 2_000);
});

test("uncached Redis Claude status caps concurrency at three and performs one request per account", async () => {
  const labels = ["one", "two", "three", "four", "five"];
  const { homeDir, connectRedisStoreImpl } = await setup(labels.map((label, index) =>
    anthropicRecord(label, { credential: buildCredential(label, index) })));
  let active = 0;
  let maxActive = 0;
  let calls = 0;

  const result = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async ({ allowWebFallback }) => {
      assert.equal(allowWebFallback, false);
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return successSnapshot();
    },
  });

  assert.equal(result.requestCount, 5);
  assert.equal(calls, 5);
  assert.equal(maxActive, 3);
  assert.ok(result.accounts.every((account) => account.authState === "usage_readable"));
});

test("local ownership and identity gate provider work independently of Redis record version", async () => {
  const mixedCredential = buildCredential("mixed");
  const mixed = anthropicRecord("mixed", { credential: mixedCredential });
  const partial = anthropicRecord("partial");
  partial.identity = { emailAddress: "partial@private.example.test" };
  const noExpectedEmail = anthropicRecord("no-expected-email");
  noExpectedEmail.policy.expect = {};
  const mixedPlanCredential = buildCredential("mixed-plan");
  const mixedPlan = anthropicRecord("mixed-plan", { credential: mixedPlanCredential });
  const invalidGeneration = anthropicRecord("invalid-generation");
  const { homeDir, client, connectRedisStoreImpl } = await setup([
    mixed,
    partial,
    noExpectedEmail,
    mixedPlan,
    invalidGeneration,
  ]);

  const store = await connectRedisStore({ client, keyPrefix: KEY_PREFIX });
  const invalidGenerationKey = store.keys.credential({
    provider: ANTHROPIC_PROVIDER,
    label: "invalid-generation",
  });
  const invalidGenerationRecord = JSON.parse(await client.get(invalidGenerationKey));
  invalidGenerationRecord.version = 0;
  await client.set(invalidGenerationKey, JSON.stringify(invalidGenerationRecord));

  let providerCalls = 0;
  const result = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      providerCalls += 1;
      return successSnapshot();
    },
  });

  assert.equal(providerCalls, 3);
  assert.equal(result.requestCount, 3);
  assert.deepEqual(
    Object.fromEntries(result.accounts.map((account) => [account.label, account.authState])),
    {
      "invalid-generation": "usage_readable",
      mixed: "usage_readable",
      "mixed-plan": "usage_readable",
      "no-expected-email": "identity_unverified",
      partial: "credential_missing",
    },
  );
});

test("local relogin, not a legacy Redis token update, invalidates cached auth status", async () => {
  const { homeDir, client, connectRedisStoreImpl } = await setup([anthropicRecord("ready")]);
  const seenTokens = [];
  const fetchClaudeUsageSnapshotImpl = async ({ credential }) => {
    const accessToken = credential.access;
    seenTokens.push(accessToken);
    return successSnapshot();
  };
  await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl,
  });
  const before = readRedisCacheEnvelope({ homeDir }).envelope.providerUsage.providers.anthropic.ready.identityBinding;

  const rotatedCredential = buildCredential("ready");
  rotatedCredential.nativeClaudeBundle.claudeAiOauth.accessToken = "ROTATED_ACCESS_SECRET";
  rotatedCredential.nativeClaudeBundle.claudeAiOauth.refreshToken = "ROTATED_REFRESH_SECRET";
  const store = await connectRedisStore({ client, keyPrefix: KEY_PREFIX });
  const update = await importCredentialsSnapshot(
    store,
    { credentials: [anthropicRecord("ready", { credential: rotatedCredential })] },
    {
      replaceExisting: true,
      updatedBy: "test-rotation",
      observedAt: new Date(NOW_MS + 30_000).toISOString(),
    },
  );
  assert.equal(update[0].record.version, 2);
  const afterLegacyUpdate = await collectClaudeRedisAccountUsageStatus({
    homeDir, selectedLabels: ["ready"], nowMs: NOW_MS + 30_000, connectRedisStoreImpl, fetchClaudeUsageSnapshotImpl,
  });
  assert.equal(afterLegacyUpdate.requestCount, 0);
  assert.deepEqual(seenTokens, ["ACCESS_SECRET_ready"]);
  await localClaudeFixture(homeDir, anthropicRecord("ready", { credential: rotatedCredential }));

  const result = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["ready"],
    nowMs: NOW_MS + 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl,
  });
  const after = readRedisCacheEnvelope({ homeDir }).envelope.providerUsage.providers.anthropic.ready.identityBinding;

  assert.equal(result.requestCount, 1);
  assert.equal(seenTokens.length, 2);
  assert.equal(seenTokens[1], "ROTATED_ACCESS_SECRET");
  assert.notEqual(after, before);
});

test("duplicate stable identities fail closed even when only one alias is selected", async () => {
  const sharedCredential = buildCredential("shared");
  const one = anthropicRecord("one", { credential: sharedCredential });
  const expiredDuplicateCredential = structuredClone(sharedCredential);
  expiredDuplicateCredential.nativeClaudeBundle.claudeAiOauth.expiresAt = NOW_MS - 1_000;
  const two = anthropicRecord("two", { credential: expiredDuplicateCredential });
  one.policy.expect.email = "shared@private.example.test";
  two.policy.expect.email = "shared@private.example.test";
  const { homeDir, client, connectRedisStoreImpl } = await setup([one]);
  let providerCalls = 0;

  await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["one"],
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      providerCalls += 1;
      return successSnapshot();
    },
  });
  const store = await connectRedisStore({ client, keyPrefix: KEY_PREFIX });
  await importCredentialsSnapshot(
    store,
    { credentials: [two] },
    { updatedBy: "test-duplicate", observedAt: new Date(NOW_MS + 30_000).toISOString() },
  );

  const inventory = await collectClaudeRedisAccountInventory({
    homeDir,
    nowMs: NOW_MS + 60_000,
    connectRedisStoreImpl,
  });
  assert.ok(inventory.accounts.every((account) => account.state === "duplicate_account"));
  assert.ok(inventory.accounts.every((account) => account.usage.ok === false));

  const result = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["one"],
    nowMs: NOW_MS + 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      providerCalls += 1;
      return successSnapshot();
    },
  });

  assert.equal(providerCalls, 1);
  assert.equal(result.requestCount, 0);
  assert.equal(result.accounts[0].authState, "duplicate_account");
});

test("limited usage is readable and expired provider windows back off", async () => {
  const { homeDir, connectRedisStoreImpl } = await setup([
    anthropicRecord("limited"),
    anthropicRecord("expired-window"),
  ]);
  let calls = 0;
  const first = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["limited", "expired-window"],
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async ({ credential }) => {
      const accessToken = credential.access;
      calls += 1;
      return accessToken.includes("limited")
        ? successSnapshot(100)
        : {
            provider: ANTHROPIC_PROVIDER,
            ok: true,
            windows: [
              { label: "5h", kind: "session", usedPercent: 12, resetAt: NOW_MS - 1, active: true },
              {
                label: "Week",
                kind: "weekly_all",
                usedPercent: 31,
                resetAt: NOW_MS + 24 * 60 * 60_000,
                active: true,
              },
            ],
          };
    },
  });

  assert.equal(first.requestCount, 2);
  assert.equal(first.accounts[0].authState, "usage_limited");
  assert.equal(first.accounts[1].authState, "malformed_response");
  assert.equal(first.ok, false);
  assert.deepEqual(first.missingAccounts, ["expired-window"]);

  const limitedOnly = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["limited"],
    nowMs: NOW_MS + 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      calls += 1;
      throw new Error("cached limited usage should be readable");
    },
  });
  assert.equal(limitedOnly.requestCount, 0);
  assert.equal(limitedOnly.ok, true);
  assert.deepEqual(limitedOnly.missingAccounts, []);

  const expiredRepeat = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    selectedLabels: ["expired-window"],
    nowMs: NOW_MS + 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      calls += 1;
      throw new Error("malformed provider window should back off");
    },
  });
  assert.equal(expiredRepeat.requestCount, 0);
  assert.equal(expiredRepeat.accounts[0].authState, "malformed_response");
  assert.equal(calls, 2);
});

test("unsafe cache files fail closed without probing", async () => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("ready")]);
  const cachePath = resolveAimgrRedisCachePath({ homeDir });
  writeCachedProviderUsage({ homeDir, cachePath, provider: ANTHROPIC_PROVIDER, entries: {} });
  fs.chmodSync(cachePath, 0o644);
  let providerCalls = 0;

  const result = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      providerCalls += 1;
      return successSnapshot();
    },
  });

  assert.equal(providerCalls, 0);
  assert.equal(result.requestCount, 0);
  assert.equal(result.accounts[0].authState, "cache_unsafe");
});

test("cache write failures are explicit after a single live provider attempt", async () => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("ready")]);
  let providerCalls = 0;
  const result = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      providerCalls += 1;
      return successSnapshot();
    },
    writeCachedProviderUsageImpl: () => {
      throw new Error("RAW_CACHE_WRITE_ERROR");
    },
  });

  assert.equal(providerCalls, 1);
  assert.equal(result.requestCount, 1);
  assert.equal(result.cacheWriteFailed, true);
  assert.equal(result.cacheState, "write_failed");
  assert.doesNotMatch(JSON.stringify(result), /RAW_CACHE_WRITE_ERROR/);
  assert.match(renderClaudeRedisAccountUsageStatus(result, { verbose: true }), /cache_write=failed/);
});

test("Redis cache envelope writers preserve each other's sections in both orders", () => {
  const homeDir = mkTempHome();
  const cachePath = resolveAimgrRedisCachePath({ homeDir });
  const safeEntry = {
    ready: {
      identityBinding: `sha256:${"a".repeat(64)}`,
      subscriptionType: "max",
      rateLimitTier: "max_20x",
      authState: "usage_readable",
      errorKind: null,
      usageObservedAtMs: NOW_MS,
      lastAttemptAtMs: NOW_MS,
      usage: { ...successSnapshot(), extraUsage: paidExtraUsage, extraUsageObservedAtMs: NOW_MS },
    },
  };

  writeCachedProviderUsage({ homeDir, cachePath, provider: ANTHROPIC_PROVIDER, entries: safeEntry });
  writeCachedRedisStatusView({
    homeDir,
    cachePath,
    view: { kind: AIMGR_REDIS_STATUS_CACHE_KIND, generatedAt: "first", accounts: [] },
  });
  let envelope = readRedisCacheEnvelope({ homeDir, cachePath }).envelope;
  assert.equal(envelope.statusView.generatedAt, "first");
  assert.deepEqual(envelope.providerUsage.providers.anthropic, safeEntry);

  writeCachedRedisStatusView({
    homeDir,
    cachePath,
    view: { kind: AIMGR_REDIS_STATUS_CACHE_KIND, generatedAt: "second", accounts: [] },
  });
  writeCachedProviderUsage({ homeDir, cachePath, provider: ANTHROPIC_PROVIDER, entries: safeEntry });
  envelope = readRedisCacheEnvelope({ homeDir, cachePath }).envelope;
  assert.equal(envelope.statusView.generatedAt, "second");
  assert.deepEqual(envelope.providerUsage.providers.anthropic, safeEntry);

  writeCachedProviderUsage({
    homeDir,
    cachePath,
    provider: ANTHROPIC_PROVIDER,
    entries: {
      ready: {
        ...safeEntry.ready,
        accessToken: "CACHE_ACCESS_SECRET",
        arbitraryPrivateField: "CACHE_PRIVATE_VALUE",
        usage: {
          ...safeEntry.ready.usage,
          privateNote: "CACHE_USAGE_PRIVATE_VALUE",
        },
      },
    },
  });
  envelope = readRedisCacheEnvelope({ homeDir, cachePath }).envelope;
  assert.deepEqual(envelope.providerUsage.providers.anthropic, safeEntry);
  assert.doesNotMatch(
    fs.readFileSync(cachePath, "utf8"),
    /CACHE_ACCESS_SECRET|CACHE_PRIVATE_VALUE|CACHE_USAGE_PRIVATE_VALUE|accessToken|arbitraryPrivateField|privateNote/,
  );

  const beforeOversizedWrite = fs.readFileSync(cachePath, "utf8");
  assert.throws(
    () => writeCachedRedisStatusView({
      homeDir,
      cachePath,
      view: {
        kind: AIMGR_REDIS_STATUS_CACHE_KIND,
        generatedAt: "oversized",
        payload: "x".repeat(AIMGR_REDIS_CACHE_MAX_BYTES),
      },
    }),
    /oversized AIM Redis cache/,
  );
  assert.equal(fs.readFileSync(cachePath, "utf8"), beforeOversizedWrite);
  envelope = readRedisCacheEnvelope({ homeDir, cachePath }).envelope;
  assert.deepEqual(envelope.providerUsage.providers.anthropic, safeEntry);
});

test("provider-index reads reject records stored under inconsistent Redis keys", async () => {
  const client = new FakeRedisClient();
  const store = await connectRedisStore({ client, keyPrefix: KEY_PREFIX });
  const record = {
    ...anthropicRecord("ready"),
    version: 1,
  };
  const wrongKey = `${store.keyPrefix}credential:${ANTHROPIC_PROVIDER}:wrong-label`;
  await client.set(wrongKey, JSON.stringify(record));
  await client.sAdd(store.keys.credentialsByProvider(ANTHROPIC_PROVIDER), wrongKey);

  await assert.rejects(
    readCredentialRecordsByProvider(store, ANTHROPIC_PROVIDER),
    /provider credential index is inconsistent/,
  );
});

test("Claude OAuth usage never falls back to claude.ai cookies", async (t) => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const calls = [];
  const result = await fetchClaudeUsageSnapshot({
    homeDir,
    record: { ...anthropicRecord("ready"), policy: { egress: { profileRef: "proxy5" } } },
    profiles: { proxy5: { socksPort: 1085, expectedExits: ["127.0.0.2"] } },
    timeoutMs: 1000,
    allowWebFallback: true,
    env: {
      CLAUDE_WEB_COOKIE: "sessionKey=COOKIE_SECRET_MUST_NOT_ESCAPE",
    },
    fetchJsonWithTimeoutImpl: async (url) => {
      calls.push(url);
      return {
        ok: false,
        status: 403,
        json: async () => ({ error: { message: "scope requirement user:profile" } }),
      };
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0], "https://api.anthropic.com/api/oauth/usage");
  assert.equal(result.ok, false);
  assert.equal(result.missingScope, true);
  assert.doesNotMatch(JSON.stringify(result), /ACCESS_SECRET|COOKIE_SECRET/);
});

test("Claude session selection shares this machine's accounts by headroom per session", () => {
  const account = (label, { fiveHour, weekly, locked = false, localSessions = 0 }) => ({
    label,
    subscriptionType: "max",
    authState: "usage_readable",
    locked,
    localSessions,
    usage: {
      ok: true,
      windows: [
        { label: "5h", kind: "session", usedPercent: fiveHour },
        { label: "Week", kind: "weekly_all", usedPercent: weekly },
      ],
    },
  });

  for (const preset of ["fable", "opus", "sonnet"]) {
    assert.equal(selectClaudeAccountForSession({
      accounts: [account("other-machine", { fiveHour: 0, weekly: 0, locked: true })],
    }, { preset }), null, "an account held by another machine is never shared");
    assert.deepEqual(selectClaudeAccountForSession({
      accounts: [
        account("nearly-spent", { fiveHour: 0, weekly: 95 }),
        account("shared", { fiveHour: 10, weekly: 10, locked: true, localSessions: 1 }),
      ],
    }, { preset }), { label: "shared", usedPercent: 10 });
    assert.deepEqual(selectClaudeAccountForSession({
      accounts: [
        account("busy", { fiveHour: 0, weekly: 0, locked: true, localSessions: 1 }),
        account("free", { fiveHour: 50, weekly: 0 }),
      ],
    }, { preset }), { label: "free", usedPercent: 50 }, "equal headroom goes to fewer sessions");
    assert.equal(selectClaudeAccountForSession({
      accounts: [account("spent", { fiveHour: 100, weekly: 10, locked: true, localSessions: 2 })],
    }, { preset }), null, "an exhausted account is never shared");
  }
  assert.throws(() => selectClaudeAccountForSession({ accounts: [] }), /requires the fable, opus, or sonnet preset/);
});

test("Claude automatic selection keeps idle accounts whose expired token hides their usage, ranked after known usage", () => {
  const unknownUsage = (label, { authState = "credential_expired", locked = false } = {}) => ({
    label,
    subscriptionType: "max",
    authState,
    credentialState: authState,
    credentialReady: false,
    locked,
    usage: { ok: false, windows: [] },
  });
  const known = (label, { fiveHour, weekly, authState = "usage_readable" }) => ({
    label,
    subscriptionType: "max",
    authState,
    credentialState: "credential_ready",
    credentialReady: true,
    locked: false,
    usage: {
      ok: true,
      windows: [
        { label: "5h", kind: "session", usedPercent: fiveHour, active: true },
        { label: "Week", kind: "weekly_all", usedPercent: weekly, active: true },
      ],
    },
  });

  for (const preset of ["fable", "opus", "sonnet"]) {
    for (const select of [selectLeastUsedUnlockedClaudeAccount, selectClaudeAccountForSession]) {
      assert.deepEqual(
        select({ accounts: [unknownUsage("idle")] }, { preset }),
        { label: "idle", usedPercent: null },
        "a saved login whose access token lapsed still launches",
      );
      assert.deepEqual(
        select({ accounts: [unknownUsage("idle"), known("busy-ish", { fiveHour: 80, weekly: 50 })] }, { preset }),
        { label: "busy-ish", usedPercent: 80 },
        "known usage ranks before unknown usage",
      );
      assert.deepEqual(
        select({
          accounts: [
            known("week-spent", { fiveHour: 9, weekly: 100, authState: "usage_limited" }),
            unknownUsage("idle"),
          ],
        }, { preset }),
        { label: "idle", usedPercent: null },
        "an idle account beats one whose week is spent",
      );
      assert.equal(select({ accounts: [unknownUsage("needs-login", { authState: "reauth_required" })] }, { preset }), null);
      assert.equal(select({ accounts: [unknownUsage("elsewhere", { locked: true })] }, { preset }), null);
    }
  }
});

test("idle accounts keep last-known usage for days and read LIMITED until the full window resets", async () => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("idle")]);
  const DAY_MS = 24 * 60 * 60_000;
  await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => ({
      provider: ANTHROPIC_PROVIDER,
      ok: true,
      windows: [
        { label: "5h", kind: "session", usedPercent: 40, resetAt: NOW_MS + 60 * 60_000, active: true },
        { label: "Week", kind: "weekly_all", usedPercent: 100, resetAt: NOW_MS + 3 * DAY_MS, active: true },
      ],
    }),
  });
  const noRequests = async () => {
    throw new Error("an idle account must not reach the provider");
  };

  // Two days later the access token has expired; the reading is still shown.
  const limited = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS + 2 * DAY_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: noRequests,
  });
  assert.equal(limited.requestCount, 0);
  assert.equal(limited.accounts[0].credentialState, "credential_expired");
  assert.equal(limited.accounts[0].authState, "usage_limited");
  assert.equal(limited.accounts[0].ageMs, 2 * DAY_MS);
  const limitedText = renderClaudeRedisAccountUsageStatus(limited);
  assert.match(limitedText, /^CLAUDE: 0 ready · 1 limited · 0 in use · 0 needs you · 0 unknown$/m);
  assert.match(limitedText, /idle\s+LIMITED\s+max\/max_20x\s+0%\s+--\s+100%\s+24\.0h\s.*2\.0d\s+none\s+--\s+free in 24\.0h/);
  assert.equal(selectLeastUsedUnlockedClaudeAccount(limited, { preset: "opus" }), null);

  // After the weekly reset the account is free again.
  const free = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS + 4 * DAY_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: noRequests,
  });
  assert.equal(free.requestCount, 0);
  assert.equal(free.accounts[0].authState, "usage_readable");
  assert.match(renderClaudeRedisAccountUsageStatus(free), /idle\s+READY\s+max\/max_20x\s+0%\s+--\s+0%\s+--\s.*use now/);
  assert.deepEqual(selectLeastUsedUnlockedClaudeAccount(free, { preset: "opus" }), { label: "idle", usedPercent: 0 });
});

test("a running session's own usage reading replaces the provider request and keeps per-model windows", async () => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("busy")]);
  const fableWindow = {
    label: "Fable",
    kind: "weekly_scoped",
    usedPercent: 50,
    resetAt: NOW_MS + 2 * 24 * 60 * 60_000,
    active: true,
  };
  let calls = 0;
  await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      calls += 1;
      return { ...successSnapshot(12), windows: [...successSnapshot(12).windows, fableWindow], extraUsage: paidExtraUsage };
    },
  });

  const usagePath = resolveAimgrClaudeSessionUsagePath({ homeDir, label: "busy" });
  fs.mkdirSync(path.dirname(usagePath), { recursive: true });
  fs.writeFileSync(usagePath, JSON.stringify({
    session_id: "irrelevant",
    rate_limits: {
      five_hour: { used_percentage: 60, resets_at: (NOW_MS + 2 * 60 * 60_000) / 1000 },
      seven_day: { used_percentage: 40, resets_at: (NOW_MS + 24 * 60 * 60_000) / 1000 },
    },
  }));
  const readAtMs = NOW_MS + 6 * 60_000;
  fs.utimesSync(usagePath, new Date(readAtMs), new Date(readAtMs));

  const fromSession = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS + 7 * 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      calls += 1;
      throw new Error("a fresh session reading must replace the provider request");
    },
  });
  assert.equal(fromSession.requestCount, 0);
  assert.equal(fromSession.accounts[0].source, "session");
  assert.equal(fromSession.accounts[0].usageObservedAtMs, readAtMs);
  assert.deepEqual(fromSession.accounts[0].money.extraUsage, paidExtraUsage);
  assert.equal(fromSession.accounts[0].usage.extraUsageObservedAtMs, NOW_MS);
  assert.deepEqual(fromSession.accounts[0].usage.windows.map((window) => [window.label, window.usedPercent]), [
    ["5h", 60],
    ["Week", 40],
    ["Fable", 50],
  ]);

  const afterSpendExpiresAt = NOW_MS + CLAUDE_REDIS_USAGE_STALE_MAX_MS + 1;
  const laterSession = await collectClaudeRedisAccountUsageStatus({
    homeDir, connectRedisStoreImpl, nowMs: afterSpendExpiresAt, cachePath: resolveAimgrRedisCachePath({ homeDir }),
    readClaudeSessionUsageImpl: () => new Map([["busy", {
      observedAtMs: afterSpendExpiresAt, windows: [{ label: "Week", usedPercent: 20 }],
    }]]),
  });
  assert.equal(laterSession.requestCount, 0);
  assert.equal(laterSession.accounts[0].usage.extraUsage, null, "a new session allowance cannot re-age paid spend");

  // Once the session reading is older than the cache window, one request
  // refreshes the account, and the newer provider reading then wins.
  const probed = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS + 20 * 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      calls += 1;
      return successSnapshot(70);
    },
  });
  assert.equal(probed.requestCount, 1);
  assert.equal(probed.accounts[0].source, "live");
  const cached = await collectClaudeRedisAccountUsageStatus({
    homeDir,
    nowMs: NOW_MS + 21 * 60_000,
    connectRedisStoreImpl,
    fetchClaudeUsageSnapshotImpl: async () => {
      calls += 1;
      throw new Error("cached");
    },
  });
  assert.equal(cached.accounts[0].source, "cache");
  assert.equal(cached.accounts[0].usage.windows[0].usedPercent, 70);
  assert.equal(calls, 2);
});


test("cached route failures remain visible and cannot select another account", async () => {
  const { homeDir, connectRedisStoreImpl } = await setup([anthropicRecord("a"), anthropicRecord("b")]);
  const live = await collectClaudeRedisAccountUsageStatus({
    homeDir, connectRedisStoreImpl, nowMs: NOW_MS, fresh: true,
    fetchClaudeUsageSnapshotImpl: async ({ record }) => {
      if (record.label === "a") throw new ClaudeRouteError("proxy_exit_mismatch", { label: "a" });
      return successSnapshot();
    },
  });
  const cached = await collectClaudeRedisAccountUsageStatus({
    homeDir, connectRedisStoreImpl, nowMs: NOW_MS + 1,
    fetchClaudeUsageSnapshotImpl: async () => { throw new Error("must use cache"); },
  });
  assert.equal(cached.requestCount, 0);
  for (const result of [live, cached]) {
    const a = result.accounts.find((account) => account.label === "a");
    assert.equal(a.authState, "proxy_exit_mismatch");
    assert.equal(a.errorKind, "proxy_exit_mismatch");
    for (const select of [selectLeastUsedUnlockedClaudeAccount, selectClaudeAccountForSession]) {
      assert.throws(() => select(result, { preset: "opus" }), { code: "proxy_exit_mismatch" });
    }
    assert.match(renderClaudeRedisAccountUsageStatus(result), /PROXY ERROR/);
    a.locked = true;
    assert.match(renderClaudeRedisAccountUsageStatus(result), /PROXY ERROR/);
  }
});

test("accounts without a local route remain visible, are not probed or selected, and reject explicit launch", async () => {
  const proxied = anthropicRecord("remote");
  proxied.policy.egress = { profileRef: "office" };
  const deps = await setup([proxied, anthropicRecord("ordinary")]);
  const calls = [];
  const collect = extra => collectClaudeRedisAccountUsageStatus({
    ...deps, nowMs: NOW_MS, ...extra,
    fetchClaudeUsageSnapshotImpl: async ({ record }) => { calls.push(record.label); return successSnapshot(record.label === "remote" ? 0 : 50); },
  });
  const absent = await collect();
  const remote = absent.accounts.find(account => account.label === "remote");
  assert.deepEqual(remote.egress, { mode: "proxy", profileRef: "office", localStatus: "not_configured" });
  assert.equal(remote.errorKind, "proxy_profile_unavailable");
  assert.deepEqual(calls, ["ordinary"]);
  assert.ok(readClaudeOfflineBinding(deps.homeDir, "remote"));
  assert.match(renderClaudeRedisAccountUsageStatus(absent), /remote\s+NO ROUTE.*office\s+no route\s+don't have a route to this account/);
  for (const select of [selectLeastUsedUnlockedClaudeAccount, selectClaudeAccountForSession]) {
    assert.equal(select(absent, { preset: "opus" }).label, "ordinary");
    assert.equal(select({ accounts: [remote] }, { preset: "opus" }), null);
    assert.equal(select({ accounts: [{ ...remote, locked: true, localSessions: 2 }] }, { preset: "opus" }), null);
  }
  assert.throws(() => resolveNativeAccountProfile({ homeDir: deps.homeDir,
    label: "remote", state: { accounts: { remote: proxied } } }), { code: "proxy_profile_unavailable" });

  // Installing the route makes this account eligible on the next status read.
  writeAimgrConfig({ homeDir: deps.homeDir, config: {
    redis: { url: "redis://fake:6379", keyPrefix: KEY_PREFIX },
    claudeProxyProfiles: { office: { socksPort: 1081, expectedExits: ["127.0.0.2"] } },
  } });
  const available = await collect();
  assert.equal(available.accounts.find(account => account.label === "remote").egress.localStatus, "configured");
  assert.equal(selectClaudeAccountForSession(available, { preset: "opus" }).label, "remote");
  assert.deepEqual(calls, ["ordinary", "remote"]);

  // Removing the local config cannot reuse that fresh, lower-usage cache to
  // select or probe the account. Explicit admission remains fail closed.
  writeAimgrConfig({ homeDir: deps.homeDir, config: { redis: { url: "redis://fake:6379", keyPrefix: KEY_PREFIX } } });
  const removed = await collect({ nowMs: NOW_MS + 1_000 });
  assert.equal(selectClaudeAccountForSession(removed, { preset: "opus" }).label, "ordinary");
  assert.deepEqual(calls, ["ordinary", "remote"]);
});

test("a configured proxy failure remains fatal and never selects an ordinary replacement", async () => {
  const proxied = anthropicRecord("protected");
  proxied.policy.egress = { profileRef: "office" };
  const deps = await setup([proxied, anthropicRecord("ordinary")]);
  writeAimgrConfig({ homeDir: deps.homeDir, config: {
    redis: { url: "redis://fake:6379", keyPrefix: KEY_PREFIX },
    claudeProxyProfiles: { office: { socksPort: 1081, expectedExits: ["127.0.0.2"] } },
  } });
  const result = await collectClaudeRedisAccountUsageStatus({ ...deps, nowMs: NOW_MS,
    readClaudeProxyHealthImpl: async () => ({ office: "running" }),
    fetchClaudeUsageSnapshotImpl: async ({ record }) => {
      if (record.label === "protected") throw new ClaudeRouteError("proxy_unavailable", { label: record.label, profileRef: "office" });
      return successSnapshot();
    },
  });
  assert.match(renderClaudeRedisAccountUsageStatus(result), /protected\s+PROXY ERROR.*office\s+running\s+repair assigned proxy/);
  for (const select of [selectLeastUsedUnlockedClaudeAccount, selectClaudeAccountForSession]) {
    assert.throws(() => select(result, { preset: "opus" }), { code: "proxy_unavailable" });
  }
});

test("remembered protection blocks missing assignment even with healthy or unsafe usage cache", async () => {
  const deps = await setup([anthropicRecord("protected"), anthropicRecord("ordinary")]);
  let calls = 0;
  const collect = () => collectClaudeRedisAccountUsageStatus({ ...deps, nowMs: NOW_MS,
    fetchClaudeUsageSnapshotImpl: async () => { calls += 1; return successSnapshot(); },
  });
  await collect();
  assert.equal(calls, 2);
  invalidateClaudeOfflineBinding(deps.homeDir, "protected");
  for (const unsafe of [false, true]) {
    if (unsafe) fs.chmodSync(resolveAimgrRedisCachePath({ homeDir: deps.homeDir }), 0o644);
    const result = await collect();
    const account = result.accounts.find(account => account.label === "protected");
    assert.deepEqual(account.egress, { mode: "missing_assignment" });
    assert.equal(account.errorKind, "missing_proxy_assignment");
    assert.equal(account.usage.ok, false);
    assert.equal(calls, 2);
    assert.match(renderClaudeRedisAccountUsageStatus(result), /protected\s+PROXY ERROR/);
    for (const select of [selectLeastUsedUnlockedClaudeAccount, selectClaudeAccountForSession]) {
      assert.throws(() => select(result, { preset: "opus" }), { code: "missing_proxy_assignment" });
    }
  }
});
