import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { connectRedisStore, createApiCredential, importCredentialsSnapshot, writeApiBudgetSpend } from "../../src/coordination/redis-store.js";
import { acquireRedisCredentialLease } from "../../src/coordination/redis-credential-lease.js";
import { ensureCodexAccountMetadata } from "../../src/coordination/codex-metadata.js";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { ANTHROPIC_API_PROVIDER, ANTHROPIC_PROVIDER, OPENAI_CODEX_PROVIDER } from "../../src/core/constants.js";
import { resolveAimgrRedisCachePath } from "../../src/io/paths.js";
import { writeLocalState } from "../../src/state/local-state.js";
import {
  AIMGR_REDIS_STATUS_CACHE_KIND,
  buildRedisDiagnosticCacheView,
  buildRedisStatusView,
} from "../../src/status/redis-view.js";
import { CODEX_TEST_ENVIRONMENT, localCodexFixture, readCodexTestEnvironment } from "../helpers/codex-local.js";
import { logoutLocalCodexCredential, maintainLocalCodexCredential } from "../../src/credentials/codex-local.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";
import { withAgyPoolSummary } from "../../src/status/agy-pool.js";
import { makeFakeJwt, mkTempHome } from "../helpers/files.js";
import { buildAnthropicClaudeCredential } from "../helpers/claude.js";
import { localClaudeFixture, readClaudeTestEnvironment, CLAUDE_TEST_ENVIRONMENT } from "../helpers/claude-local.js";
import { loadClaudeRuntime } from "../../src/coordination/claude-runtime.js";
import { closeRedisRuntime } from "../../src/coordination/runtime.js";
import { logoutLocalClaudeCredential } from "../../src/credentials/claude-local.js";
import { writeClaudeOfflineBinding, invalidateClaudeOfflineBinding } from "../../src/network/claude-offline-binding.js";
import { renderStatusText } from "../../src/status/render.js";
import { writeCachedRedisStatusView } from "../../src/status/redis-cache.js";
import { runCli } from "../helpers/cli-runner.js";

test("Codex cache projects the legacy 168h window as Week", () => {
  const view = buildRedisDiagnosticCacheView({
    generatedAt: "2026-09-05T12:00:00.000Z",
    nowMs: Date.parse("2026-09-05T12:00:00.000Z"),
    accounts: [
      {
        label: "codex",
        provider: OPENAI_CODEX_PROVIDER,
        usage: {
          ok: true,
          windows: [{ label: "168h", usedPercent: 42 }],
        },
      },
      {
        label: "claude",
        provider: ANTHROPIC_PROVIDER,
        usage: {
          ok: true,
          windows: [{ label: "168h", usedPercent: 42 }],
        },
      },
      {
        label: "old-codex",
        provider: OPENAI_CODEX_PROVIDER,
        operator: { status: "ready", eligible: true },
        usage: { ok: true, windows: [{ name: "Week", usedPercent: 100 }] },
      },
    ],
  });

  assert.equal(view.accounts[0].usage.windows[0].label, "Week");
  assert.equal(view.accounts[1].usage.windows[0].label, "168h");
  assert.deepEqual(view.accounts[2].operator, { status: "limited", eligible: false });
  assert.equal(view.accounts[2].usage.windows[0].label, "Week");
});

async function seedRedis(client, home, { plan = "pro" } = {}) {
  const store = await connectRedisStore({ client, keyPrefix: "aimgr:status-test" });
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const token = makeFakeJwt({
    exp,
    "https://api.openai.com/auth": {
      chatgpt_account_id: "acct_boss",
      chatgpt_plan_type: plan,
    },
  });
  localCodexFixture(home, "acct_boss", { access: token, idToken: token, refresh: "REFRESH_BOSS", accountId: "acct_boss", expiresAt: new Date(exp * 1000).toISOString() });
  await importCredentialsSnapshot(
    store,
    {
      credentials: [
        {
          provider: OPENAI_CODEX_PROVIDER,
          label: "boss",
          identity: {
            accountId: "acct_boss",
            emailAddress: "cache-private@example.test",
            organizationUuid: "org-cache-private",
          },
          credential: {
            access: token,
            refresh: "REFRESH_BOSS",
            idToken: token,
            accountId: "acct_boss",
            expiresAt: new Date(exp * 1000).toISOString(),
          },
          policy: {
            expect: { email: "cache-private@example.test" },
            reauth: { mode: "manual-callback" },
            browser: { userDataDir: "/private/cache/browser/path" },
            pool: { enabled: true },
          },
          health: { status: "ready", reason: "RAW_PRIVATE_HEALTH_REASON" },
        },
      ],
    },
    { updatedBy: "test", observedAt: "2026-05-30T14:00:00.000Z" },
  );
}

test("status JSON and text share pool capacity, counts, account details, and pace", async (t) => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const keyPrefix = "aimgr:status-test";
  const nowMs = Date.now();
  const hour = 3_600_000;
  const weekResetAt = nowMs + 24 * hour;
  const fableResetAt = nowMs + 12 * hour;
  const client = new FakeRedisClient({ nowMs: nowMs - 3 * hour });
  writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake:6379", keyPrefix } } });
  await seedRedis(client, homeDir);
  const connect = () => connectRedisStore({ client, keyPrefix });
  const store = await connect();
  const record = {
    provider: ANTHROPIC_PROVIDER,
    label: "claude",
    credential: buildAnthropicClaudeCredential({ expiresAtMs: nowMs + hour }),
    identity: { accountUuid: "acct_boss", organizationUuid: "org_boss", emailAddress: "boss@example.com" },
    policy: { expect: { email: "boss@example.com" }, pool: { enabled: true } },
  };
  await importCredentialsSnapshot(store, { credentials: [record] });
  await localClaudeFixture(homeDir, record);
  const runtime = await loadClaudeRuntime({ homeDir, connectRedisStoreImpl: connect, readClaudeEnvironmentImpl: readClaudeTestEnvironment });
  await closeRedisRuntime(runtime);

  let usedPercent = 10;
  let claudeRequests = 0;
  let codexRequests = 0;
  const deps = {
    nowImpl: () => client.nowMs,
    readCodexEnvironmentImpl: readCodexTestEnvironment,
    readClaudeEnvironmentImpl: readClaudeTestEnvironment,
    connectRedisStoreImpl: connect,
    probeUsageSnapshotsByProviderImpl: async () => {
      codexRequests += 1;
      return { [OPENAI_CODEX_PROVIDER]: { boss: {
        ok: true, plan: "pro", resetCreditsAvailable: 4,
        windows: [{ label: "Week", usedPercent, resetAt: weekResetAt }],
      } } };
    },
    fetchJsonWithTimeoutImpl: async () => {
      claudeRequests += 1;
      return { ok: true, status: 200, json: async () => ({
        seven_day: { utilization: usedPercent, resets_at: new Date(weekResetAt).toISOString() },
        seven_day_sonnet: { utilization: 100, resets_at: new Date(fableResetAt).toISOString() },
        extra_usage: { is_enabled: true, used_credits: 4250, monthly_limit: 10_000, currency: "USD" },
      }) };
    },
  };
  const args = ["status", "--home", homeDir];
  assert.doesNotMatch(await runCli(args, deps), /1h pace:/);
  const history = [4, 3, 1].map(hoursAgo => ({
    observedAtMs: nowMs - hoursAgo * hour, weekUsedPercent: 10, weekResetAt,
  }));
  await client.set(store.keys.poolUsage({ pool: "claude", label: "claude" }), JSON.stringify(history));
  await client.set(store.keys.poolUsage({ pool: "codex", label: "boss" }), JSON.stringify(history));
  client.advanceTime(3 * hour);
  usedPercent = 50;
  const { accounts, pools: { claude, codex } } = JSON.parse(await runCli([...args, "--json"], deps));
  const output = await runCli(args, deps);

  const [codexText, claudeText] = output.split("\nCLAUDE:");
  const extraUsage = {
    enabled: true, used: 42.5, limit: 100, utilization: 42.5,
    currency: "USD", disabledReason: null, line: "$42.50 / $100.00 extra usage",
  };
  const claudeAccount = accounts.find(({ provider }) => provider === ANTHROPIC_PROVIDER);
  assert.deepEqual(claudeAccount.usage.extraUsage, extraUsage);
  assert.deepEqual(claudeAccount.money.extraUsage, extraUsage);
  assert.match(claudeText, /Paid extra usage: claude: \$42\.50 \/ \$100\.00 extra usage/);
  for (const [pool, text] of [[claude, claudeText], [codex, codexText]]) {
    assert.ok(text.includes(`Pool: ${pool.capacity.toFixed(1)} ${pool.unit}`));
    assert.ok(text.includes(`· ${pool.used.toFixed(1)} used (50%) · ${pool.left.toFixed(1)} left (50%)`));
    const returns = Object.entries(pool.returns).map(([window, amount]) => `${amount.toFixed(1)} in ${window}`);
    assert.ok(text.includes(`Comes back: ${returns.join(" · ")}`));
    assert.equal(pool.pace.hours, 1);
    assert.equal(pool.pace4h.hours, 4);
    assert.equal(pool.pace4h.lastsUntilMs, nowMs + 5 * hour);
    assert.match(text, /Runs out at the 4-hour pace: in 5.0h at the earliest/);
  }
  assert.equal(claude.readings, "this machine", "one machine's status never passes for the whole pool");
  assert.equal(codex.readings, "this machine");
  assert.deepEqual(claude.counts, { ready: 0, limited: 1, needsLogin: 0 });
  assert.match(claudeText, /^ 0 ready · 1 limited · 0 in use · 0 needs you/);
  assert.deepEqual(claude.fable, { usedPercent: 100, atLimit: 1 });
  assert.equal(claude.resetCredits, null);
  assert.deepEqual(claude.accountRows, [{
    subscriptionVerified: true, providerAllowed: null, exclusionReason: "provider_limit",
    label: "claude", status: "limited", plan: "max/max_20x", weight: 1,
    weekUsedPercent: 50, weekResetAt, sessionUsedPercent: null, sessionResetAt: null,
    fableUsedPercent: 100, fableResetAt, freeAtMs: fableResetAt, observedAtMs: nowMs, resetCredits: null,
    opusUsedPercent: null, opusResetAt: null, opusObservedAtMs: null, opusBlocked: null,
    usage: { extraUsage, extraUsageObservedAtMs: nowMs },
    money: { kind: "none", state: "limited", credits: null, extraUsage },
  }]);
  assert.match(claudeText, /claude\s+LIMITED.*free in 12\.0h/);
  assert.deepEqual(codex.counts, { ready: 1, limited: 0, needsLogin: 0, credits: 0, usable: 1, blocked: 0 });
  assert.match(codexText, /CODEX ACCOUNTS \(1\)[\s\S]*\nboss\s+ready.*\s4\s+openai-codex/);
  assert.equal(codex.fable, null);
  assert.equal(codex.resetCredits, 4);
  assert.equal(codex.accountRows[0].resetCredits, 4);
  assert.equal(claudeRequests, 2);
  assert.equal(codexRequests, 2);

  // Both calls read a warm provider cache. Compare every Claude field,
  // including a real scoped limit and paid usage.
  const general = JSON.parse(await runCli([...args, "--all-accounts", "--json"], {
    ...deps, env: { HOME: homeDir, AIM_CLUSTER_STATUS: "read" },
  }));
  const dedicated = JSON.parse(await runCli(["claude", "status", "--json", "--home", homeDir], deps));
  assert.deepEqual(general.claude, dedicated);
  for (const [name, label] of [["claude", "claude"], ["codex", "boss"]]) {
    assert.deepEqual(JSON.parse(await client.get(store.keys.poolUsage({ pool: name, label }))), history);
  }
  const redisEval = client.eval.bind(client);
  client.eval = (script, options) => {
    if (script.includes("AIMGR_WEEKLY_USAGE_V2")) throw new Error("history unavailable");
    return redisEval(script, options);
  };
  const unavailable = JSON.parse(await runCli([...args, "--json"], deps));
  assert.equal(unavailable.redis.status, "live");
  const withoutPace = ({ pace, pace4h, pace24h, paceQuality, historyStatus, ...balance }) => balance;
  const { claude: unavailableClaude, codex: unavailableCodex, ...otherPools } = unavailable.pools;
  for (const [current, missed] of [[claude, unavailableClaude], [codex, unavailableCodex]]) {
    assert.deepEqual(withoutPace(current), withoutPace(missed));
    assert.equal(missed.historyStatus, "unavailable");
    assert.equal(missed.paceQuality.pace4h.historyFailedAccounts, 1);
    assert.equal(missed.pace, null);
    assert.equal(missed.pace4h, null);
    assert.equal(missed.pace24h, null);
    assert.equal(missed.paceQuality.pace4h.partial, true);
  }
  assert.deepEqual(otherPools, {
    apiKeys: {
      unit: "USD", readings: "this machine", accounts: 0, ready: 0, budgetSpent: 0, unavailable: 0,
      totalBudget: null, totalSpent: 0, totalLeft: null, totalSpendPerDay: 0, totalSpentLast24h: null, accountRows: [], console: {}, providers: {},
    },
    agy: { readings: "this machine", ...withAgyPoolSummary([], nowMs) },
  });
});

test("status shows shared Console credit above spend for a key with no budget", async (t) => {
  const home = mkTempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const keyPrefix = "aimgr:console-status";
  const nowMs = Date.parse("2026-12-05T12:44:00Z");
  const client = new FakeRedisClient({ nowMs });
  const store = await connectRedisStore({ client, keyPrefix });
  writeAimgrConfig({ homeDir: home, config: { redis: { url: "redis://fake:6379", keyPrefix } } });
  const reading = {
    provider: "anthropic", organizationId: "00000000-0000-4000-8000-000000000001",
    organizationName: "Fun Country", balance: 10144.54, currency: "USD", grants: [],
    readAt: "2026-12-05T12:40:00.000Z", readOn: "Amir-M5",
  };
  await client.set(store.keys.apiConsoleBalance(), JSON.stringify({ ...reading, rawPage: "PRIVATE_PAGE" }));
  const budget = { dollars: null, scopeType: "workspace", scopeId: "wrkspc_team", startDate: "2026-12-05" };
  const account = { provider: ANTHROPIC_API_PROVIDER, label: "team-credit" };
  await createApiCredential(store, { ...account, budget,
    apiKey: "sk-ant-api03-synthetic-credit-key", observedAt: reading.readAt });
  await writeApiBudgetSpend(store, {
    ...account, budget, createdAt: reading.readAt,
    spend: { spent: 24, currency: "USD", daily: [{ date: budget.startDate, spent: 24 }], spendPerDay: 24, spentLast24h: 24,
      readAt: reading.readAt, readOn: "mini-3" },
  });
  const deps = { connectRedisStoreImpl: async () => store, nowImpl: () => nowMs,
    fetchImpl: async () => assert.fail("the stored spend reading is current") };
  const args = ["status", "--home", home];
  const { apiKeys } = JSON.parse(await runCli([...args, "--json"], deps)).pools;
  assert.deepEqual(apiKeys.console, { anthropic: reading });
  assert.equal(apiKeys.totalBudget, null);
  assert.equal(apiKeys.totalLeft, null);
  assert.equal(apiKeys.totalSpent, 24);
  assert.equal(apiKeys.totalSpentLast24h, 24);
  assert.equal(apiKeys.ready, 1);
  assert.equal(apiKeys.accountRows[0].budget, null);
  assert.equal(apiKeys.accountRows[0].left, null);
  const text = await runCli(args, deps);
  assert.match(text, /API KEYS \(1\)\nAnthropic credit \(Console\): \$10,144\.54 left, read 4m ago on Amir-M5/);
  assert.match(text, /team-credit\s+Anthropic\s+none\s+\$24\.00\s+--\s+\$24\.00\s+\$24\.00\s+ready/);
  assert.doesNotMatch(text, /provider limit|may go past|PRIVATE_PAGE/);
  const cached = JSON.parse(await runCli([...args, "--json"], { ...deps,
    connectRedisStoreImpl: async () => { throw new Error("Redis unavailable"); },
  }));
  assert.equal(cached.redis.status, "cache");
  assert.deepEqual(cached.pools.apiKeys.console, { anthropic: reading });
});

test("Redis status view uses local Codex credentials, writes redacted cache, and has no session matrix", async () => {
  const home = mkTempHome();
  const client = new FakeRedisClient();
  writeAimgrConfig({
    homeDir: home,
    config: {
      redis: {
        url: "redis://cache-user:cache-password@fake:6379/0?token=cache-query-secret",
        keyPrefix: "aimgr:status-test",
        primaryHost: "fake",
        transport: "test",
      },
    },
  });
  writeLocalState({
    homeDir: home,
    localState: {
      targets: {
        codexCli: {
          activeLabel: "boss",
          expectedAccountId: "acct_boss",
        },
      },
    },
  });
  await seedRedis(client, home);

  const result = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment,
    homeDir: home,
    nowMs: Date.parse("2026-05-30T14:01:00.000Z"),
    connectRedisStoreImpl: () => connectRedisStore({ client, keyPrefix: "aimgr:status-test" }),
    probeUsageSnapshotsByProviderImpl: async () => ({ [OPENAI_CODEX_PROVIDER]: {} }),
  });

  assert.equal(result.used, true);
  assert.equal(result.view.statePath, "redis:aimgr:status-test:");
  assert.equal(result.view.redis.status, "live");
  assert.equal(result.view.redis.url, "redis://fake:6379/0");
  assert.equal(result.view.redis.credentialCount, 1);
  assert.equal(result.view.accounts[0].label, "boss");
  assert.equal(result.view.accounts[0].plan, "pro");
  assert.equal(result.view.codexCli.activeLabel, "boss");
  assert.equal(result.view.redisCredentials[0].status, "ready");
  assert.equal(Object.hasOwn(result.view, "redisSessionMatrix"), false);
  assert.equal(Object.hasOwn(result.view, "redisMachines"), false);
  assert.equal(result.view.warnings.some((warning) => warning.kind === "codex_import_missing"), false);

  const cachePath = resolveAimgrRedisCachePath({ homeDir: home });
  const cache = fs.readFileSync(cachePath, "utf8");
  const cacheEnvelope = JSON.parse(cache);
  assert.equal(cacheEnvelope.statusView.kind, AIMGR_REDIS_STATUS_CACHE_KIND);
  assert.equal(cacheEnvelope.statusView.accounts[0].plan, "pro");
  assert.doesNotMatch(cache, /REFRESH_BOSS/);
  assert.doesNotMatch(
    cache,
    /cache-user|cache-password|cache-query-secret|cache-private@example|acct_boss|org-cache-private|private\/cache\/browser|RAW_PRIVATE_HEALTH_REASON/,
  );
  assert.doesNotMatch(cache, /"identity"|"policy"|"reason"/);
});

test("Codex Pro Max is shown from account credentials when usage has no plan", async () => {
  const home = mkTempHome();
  const client = new FakeRedisClient();
  writeAimgrConfig({ homeDir: home, config: { redis: { url: "redis://fake:6379", keyPrefix: "aimgr:status-test" } } });
  await seedRedis(client, home, { plan: "promax" });
  const result = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment,
    homeDir: home,
    connectRedisStoreImpl: () => connectRedisStore({ client, keyPrefix: "aimgr:status-test" }),
    probeUsageSnapshotsByProviderImpl: async () => ({ [OPENAI_CODEX_PROVIDER]: {} }),
  });
  assert.equal(result.view.accounts[0].plan, "promax");
  assert.match(renderStatusText(result.view), /boss\s+ready\s+promax/);
});

test("Redis status view uses diagnostic cache when Redis is unavailable", async () => {
  const home = mkTempHome();
  const client = new FakeRedisClient();
  writeAimgrConfig({
    homeDir: home,
    config: { redis: { url: "redis://fake:6379", keyPrefix: "aimgr:status-test" } },
  });
  await seedRedis(client, home);
  const observedAtMs = Date.parse("2026-07-22T18:00:00.000Z");

  const live = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment,
    homeDir: home,
    nowMs: observedAtMs,
    connectRedisStoreImpl: () => connectRedisStore({ client, keyPrefix: "aimgr:status-test" }),
    probeUsageSnapshotsByProviderImpl: async () => ({
      [OPENAI_CODEX_PROVIDER]: {
        boss: {
          provider: OPENAI_CODEX_PROVIDER,
          ok: true,
          plan: "promax",
          resetCreditsAvailable: 4,
          windows: [{ label: "5h", usedPercent: 10 }],
        },
      },
    }),
  });
  assert.equal(live.view.accounts[0].plan, "promax");
  const freshCache = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment,
    homeDir: home,
    nowMs: observedAtMs + 10_000,
    connectRedisStoreImpl: () => connectRedisStore({ client, keyPrefix: "aimgr:status-test" }),
    probeUsageSnapshotsByProviderImpl: async () => { throw new Error("unexpected probe"); },
  });
  assert.equal(freshCache.view.accounts[0].plan, "promax");
  const cached = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment,
    homeDir: home,
    nowMs: observedAtMs + 60_000,
    connectRedisStoreImpl: async () => {
      throw new Error("redis down");
    },
    probeUsageSnapshotsByProviderImpl: async () => ({ [OPENAI_CODEX_PROVIDER]: {} }),
  });

  assert.equal(cached.used, true);
  assert.equal(cached.view.redis.status, "cache");
  assert.equal(cached.view.redis.error, "unavailable");
  assert.equal(cached.view.accounts[0].usage.resetCreditsAvailable, 4);
  assert.equal(cached.view.accounts[0].plan, "promax");
  assert.equal(cached.view.warnings.at(-1).kind, "redis_status_cache_used");

  const oldCached = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment,
    homeDir: home,
    nowMs: observedAtMs + 24 * 60 * 60_000,
    connectRedisStoreImpl: async () => {
      throw new Error("RAW_STALE_CACHE_ERROR");
    },
    probeUsageSnapshotsByProviderImpl: async () => ({ [OPENAI_CODEX_PROVIDER]: {} }),
  });
  assert.equal(oldCached.view.redis.status, "cache");
  assert.equal(oldCached.view.redis.cacheAgeMs, 24 * 60 * 60_000 - 10_000);
});

test("status carries real Codex credit readings through both caches and keeps them after local logout", async (t) => {
  const home = mkTempHome(), client = new FakeRedisClient();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const keyPrefix = "aimgr:status-test";
  writeAimgrConfig({ homeDir: home, config: { redis: { url: "redis://fake:6379", keyPrefix } } });
  await seedRedis(client, home, { plan: "team" });
  const hour = 3_600_000, start = Date.now() - 5 * hour;
  let nowMs = start;
  let balance = 15;
  let memberStop = false;
  let requests = 0;
  const args = ["status", "--home", home];
  const connect = () => connectRedisStore({ client, keyPrefix });
  const deps = {
    nowImpl: () => nowMs,
    readCodexEnvironmentImpl: readCodexTestEnvironment,
    connectRedisStoreImpl: connect,
    probeUsageSnapshotsByProviderImpl: async () => {
      requests++;
      return { [OPENAI_CODEX_PROVIDER]: { boss: {
        ok: true, plan: "team", limitReached: true, allowed: false, rateLimitReachedType: "plan_limit",
        credits: { hasCredits: true, balanceVisible: balance !== null, balance },
        spendControl: { reached: memberStop, individualLimit: 50 },
        windows: [
          { label: "5h", usedPercent: 100, resetAt: start + 5 * hour },
          { label: "Week", usedPercent: 56, resetAt: start + 48 * hour },
        ],
      } } };
    },
  };
  const json = async (options = {}) => JSON.parse(await runCli([...args, "--json"], { ...deps, ...options }));
  const text = (options = {}) => runCli(args, { ...deps, ...options });
  const offline = { connectRedisStoreImpl: async () => { throw new Error("fixture outage"); } };
  const initial = await json();
  assert.deepEqual(initial.accounts[0].operator, { status: "credits", eligible: true });
  assert.equal(initial.accounts[0].money.credits.spendPerDay, undefined);
  assert.equal(initial.accounts[0].plan, "team");
  assert.equal(initial.pools.codex.capacity, 0);
  assert.equal(initial.pools.codex.pace, null);
  const cached = await json();
  assert.equal(requests, 1);
  assert.deepEqual(cached.accounts[0].money, initial.accounts[0].money);
  assert.deepEqual(cached.pools.codex.accountRows[0].money, initial.accounts[0].money);

  nowMs += 3 * hour;
  balance = 12;
  const falling = await json();
  assert.equal(falling.accounts[0].money.credits.spendPerDay, 24);
  assert.equal(falling.pools.codex.accountRows[0].weekUsedPercent, 56);
  assert.equal(falling.pools.codex.accountRows[0].sessionUsedPercent, 100);
  assert.equal(falling.pools.codex.pace, null, "nothing on credits enters the weekly pace");
  assert.match(await text(), /boss: 12 workspace credits · 24 credits\/day over 3h/);
  const fallback = await json(offline);
  assert.equal(fallback.redis.status, "cache");
  assert.deepEqual(fallback.accounts[0].money, falling.accounts[0].money);
  for (const field of ["credits", "spendControl", "limitReached", "allowed", "rateLimitReachedType"]) {
    assert.deepEqual(fallback.accounts[0].usage[field], falling.accounts[0].usage[field], field);
  }
  assert.match(await text(offline), /boss\s+on credits\s+team.*100%.*56%.*5h_full/);

  const store = await connect();
  const held = await acquireRedisCredentialLease(store, { provider: OPENAI_CODEX_PROVIDER, label: "boss" });
  try {
    const locked = await json();
    assert.deepEqual(locked.accounts[0].operator, { status: "blocked", eligible: false });
    assert.equal(locked.accounts[0].money.kind, "workspace_credits");
    assert.equal(locked.accounts[0].lock.status, "held");
    assert.match(await text(), /boss\s+blocked\s+team\s+held/);
  } finally {
    await held.release();
  }

  nowMs += 30 * 60_000;
  balance = 20;
  assert.equal((await json()).accounts[0].money.credits.spendPerDay, undefined, "a top-up isn't spend");
  nowMs += 30 * 60_000;
  balance = null;
  const hidden = await json();
  assert.equal(hidden.accounts[0].money.credits.balanceVisible, false);
  assert.match(await text(), /boss: unknown credits/);
  assert.doesNotMatch(await text(), /\/day/);
  nowMs += 30 * 60_000;
  balance = 10;
  assert.equal((await json()).accounts[0].money.credits.spendPerDay, undefined, "don't skip a newer hidden reading for an older visible one");

  nowMs += 6 * 60_000;
  memberStop = true;
  const limited = await json();
  assert.deepEqual(limited.accounts[0].operator, { status: "limited", eligible: false });
  assert.deepEqual(limited.pools.codex.counts, { ready: 0, limited: 1, credits: 0, needsLogin: 0, usable: 0, blocked: 0 });
  assert.equal(limited.accounts[0].money.credits.spendControlReached, true);
  assert.equal((await json(offline)).accounts[0].operator.status, "limited");
  assert.match(await text(), /0 on credits · 1 at a limit/);

  logoutLocalCodexCredential({ homeDir: home, accountId: "acct_boss", environment: CODEX_TEST_ENVIRONMENT });
  nowMs += 6 * 60_000;
  const signedOut = await json();
  assert.equal(signedOut.redis.status, "live");
  assert.deepEqual(signedOut.accounts[0].operator, { status: "blocked", eligible: false });
  assert.equal(signedOut.accounts[0].usage.observedAtMs, limited.accounts[0].usage.observedAtMs);
  assert.deepEqual(signedOut.accounts[0].money, limited.accounts[0].money);
});

test("live and offline status report the same local reauthorization requirement", async t => {
  const home = mkTempHome(), client = new FakeRedisClient();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writeAimgrConfig({ homeDir: home, config: { redis: { url: "redis://fake:6379", keyPrefix: "aimgr:status-test" } } });
  await seedRedis(client, home);
  await maintainLocalCodexCredential({ homeDir: home, accountId: "acct_boss", environment: CODEX_TEST_ENVIRONMENT }, {
    refreshBeforeMs: 24 * 3600_000, fetchJsonWithTimeoutImpl: async () => ({ ok: false, json: async () => ({ error: "invalid_grant" }) }),
  });
  const options = { homeDir: home, readCodexEnvironmentImpl: readCodexTestEnvironment,
    probeUsageSnapshotsByProviderImpl: async () => ({ [OPENAI_CODEX_PROVIDER]: {} }) };
  const online = await buildRedisStatusView({ ...options, connectRedisStoreImpl: () => connectRedisStore({ client, keyPrefix: "aimgr:status-test" }) });
  const offline = await buildRedisStatusView({ ...options, connectRedisStoreImpl: async () => { throw new Error("offline"); } });
  for (const { view } of [online, offline]) {
    assert.equal(view.accounts[0].credentials.status, "reauth_required");
    assert.equal(view.accounts[0].operator.status, "reauth");
    assert.equal(view.accounts[0].operator.eligible, false);
  }
});

test("status confirms fresh Codex 401s with and without cached usage and preserves other logins", async t => {
  const homeDir = mkTempHome(), keyPrefix = "aimgr:status-test", client = new FakeRedisClient();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake:6379", keyPrefix } } });
  await seedRedis(client, homeDir);
  const connect = () => connectRedisStore({ client, keyPrefix });
  const store = await connect();
  const accountId = "synthetic-other", expiresAtMs = Date.now() + 24 * 3600_000;
  const access = makeFakeJwt({ exp: Math.floor(expiresAtMs / 1000), chatgpt_account_id: accountId });
  await ensureCodexAccountMetadata(store, { label: "other", accountId });
  localCodexFixture(homeDir, accountId, { access, idToken: access, refresh: "REFRESH_OTHER", accountId });
  const claude = { provider: ANTHROPIC_PROVIDER, label: "boss", credential: buildAnthropicClaudeCredential({ expiresAtMs }),
    identity: { accountUuid: "acct_boss", organizationUuid: "org_boss", emailAddress: "boss@example.com" },
    policy: { expect: { email: "boss@example.com" }, pool: { enabled: true } } };
  await importCredentialsSnapshot(store, { credentials: [claude] });
  await localClaudeFixture(homeDir, claude);
  const runtime = await loadClaudeRuntime({ homeDir, connectRedisStoreImpl: connect, readClaudeEnvironmentImpl: readClaudeTestEnvironment });
  await closeRedisRuntime(runtime);

  let nowMs = Date.now(), refused = false;
  const refreshes = [];
  const deps = {
    env: { AIM_CLUSTER_STATUS: "read" }, nowImpl: () => nowMs, connectRedisStoreImpl: connect,
    readCodexEnvironmentImpl: readCodexTestEnvironment, readClaudeEnvironmentImpl: readClaudeTestEnvironment,
    readClaudeProxyHealthImpl: async () => ({}),
    fetchJsonWithTimeoutImpl: async (url, init) => {
      if (url === "https://api.anthropic.com/api/oauth/usage") {
        return { ok: true, json: async () => ({ seven_day: { utilization: 12, resets_at: new Date(expiresAtMs).toISOString() } }) };
      }
      if (url === "https://auth.openai.com/oauth/token") {
        const grant = init.body.get("refresh_token");
        refreshes.push(grant);
        if (grant === "LOCAL_REFRESH_OTHER") throw new DOMException("Fixture timeout", "TimeoutError");
        assert.equal(grant, "LOCAL_REFRESH_BOSS");
        return { ok: false, status: 401, json: async () => ({ error: { code: "refresh_token_invalidated", message: "PRIVATE_REFRESH_RESPONSE" } }) };
      }
      assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
      if (refused || init.headers["ChatGPT-Account-Id"] === accountId) {
        return { ok: false, status: refused ? 401 : 403, json: async () => ({}) };
      }
      return { ok: true, json: async () => ({ plan_type: "pro", rate_limit: {
        primary_window: { limit_window_seconds: 604_800, used_percent: 10 },
      } }) };
    },
  };
  const args = ["status", "--home", homeDir, "--json"];
  const before = JSON.parse(await runCli(args, deps));
  assert.equal(before.accounts.find(account => account.label === "other").usage.status, 403);
  assert.deepEqual(refreshes, []);

  nowMs += 6 * 60_000;
  refused = true;
  const output = await runCli([...args, "--all-accounts"], deps);
  const { view: { accounts } } = JSON.parse(output);
  const get = (label, provider) => accounts.find(account => account.label === label && account.provider === provider);
  const boss = get("boss", OPENAI_CODEX_PROVIDER);
  assert.equal(boss.credentials.status, "reauth_required");
  assert.deepEqual(boss.operator, { status: "reauth", eligible: false });
  assert.equal(boss.usage.source, "cache");
  assert.equal(boss.usage.liveStatus, 401);
  const other = get("other", OPENAI_CODEX_PROVIDER);
  assert.equal(other.usage.status, 401);
  assert.equal(other.credentials.status, "ok");
  assert.deepEqual(other.operator, { status: "ready", eligible: true });
  assert.deepEqual(get("boss", ANTHROPIC_PROVIDER).operator, { status: "ready", eligible: true });
  assert.deepEqual(refreshes.sort(), ["LOCAL_REFRESH_BOSS", "LOCAL_REFRESH_OTHER"]);
  const cache = fs.readFileSync(resolveAimgrRedisCachePath({ homeDir }), "utf8");
  assert.doesNotMatch(output + cache, /LOCAL_REFRESH_|PRIVATE_REFRESH_RESPONSE|grantRaw|failedGeneration/);
});

test("offline status revalidates local login after logout and complete user-state copying", async t => {
  const home = mkTempHome(), destination = mkTempHome(), client = new FakeRedisClient();
  t.after(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(destination, { recursive: true, force: true }); });
  writeAimgrConfig({ homeDir: home, config: { redis: { url: "redis://fake:6379", keyPrefix: "aimgr:status-test" } } });
  await seedRedis(client, home);
  const deps = { homeDir: home, readCodexEnvironmentImpl: readCodexTestEnvironment,
    probeUsageSnapshotsByProviderImpl: async () => ({ [OPENAI_CODEX_PROVIDER]: {} }) };
  await buildRedisStatusView({ ...deps, connectRedisStoreImpl: () => connectRedisStore({ client, keyPrefix: "aimgr:status-test" }) });
  const offline = { ...deps, connectRedisStoreImpl: async () => { throw new Error("offline"); } };
  const healthy = await buildRedisStatusView(offline);
  assert.equal(healthy.view.accounts[0].credentials.status, "ok");
  fs.cpSync(home, destination, { recursive: true });
  const copied = await buildRedisStatusView({ ...offline, homeDir: destination,
    readCodexEnvironmentImpl: () => ({ binding: "d".repeat(64) }) });
  assert.equal(copied.view.accounts[0].credentials.status, "login_required");
  assert.equal(copied.view.accounts[0].operator.status, "blocked");
  logoutLocalCodexCredential({ homeDir: home, accountId: "acct_boss", environment: CODEX_TEST_ENVIRONMENT });
  const loggedOut = await buildRedisStatusView(offline);
  assert.equal(loggedOut.view.accounts[0].credentials.status, "login_required");
  assert.equal(loggedOut.view.accounts[0].operator.eligible, false);
  const missingRuntime = await buildRedisStatusView({ ...offline, readCodexEnvironmentImpl: () => { throw new Error("unconfigured"); } });
  assert.equal(missingRuntime.view.accounts[0].credentials.status, "runtime_required");
});

test("offline status rechecks Claude local login after logout", async () => {
  const homeDir = mkTempHome();
  const keyPrefix = "aimgr:offline-claude-test";
  const client = new FakeRedisClient();
  writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake:6379", keyPrefix } } });
  const store = await connectRedisStore({ client, keyPrefix });
  const credential = buildAnthropicClaudeCredential({ expiresAtMs: Date.now() + 3_600_000 });
  const record = { provider: ANTHROPIC_PROVIDER, label: "claude", credential,
    identity: { accountUuid: "acct_boss", organizationUuid: "org_boss", emailAddress: "boss@example.com" },
    policy: { expect: { email: "boss@example.com" }, pool: { enabled: true } } };
  await importCredentialsSnapshot(store, { credentials: [record] });
  await localClaudeFixture(homeDir, record);
  const connect = () => connectRedisStore({ client, keyPrefix });
  const runtime = await loadClaudeRuntime({ homeDir, connectRedisStoreImpl: connect, readClaudeEnvironmentImpl: readClaudeTestEnvironment });
  await closeRedisRuntime(runtime);
  const deps = { homeDir, readCodexEnvironmentImpl: readCodexTestEnvironment, readClaudeEnvironmentImpl: readClaudeTestEnvironment,
    readClaudeProxyHealthImpl: async () => ({}),
    probeUsageSnapshotsByProviderImpl: async () => ({ [OPENAI_CODEX_PROVIDER]: {} }),
    fetchJsonWithTimeoutImpl: async () => ({ ok: true, status: 200, json: async () => ({
      five_hour: { utilization: 12, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
      seven_day: { utilization: 34, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
      extra_usage: { is_enabled: true, used_credits: 1100, monthly_limit: null, unlisted: "RAW_PRIVATE_USAGE" },
    }) }),
  };
  const online = await buildRedisStatusView({ ...deps, connectRedisStoreImpl: connect });
  assert.equal(online.view.accounts[0].operator.eligible, true);
  const offline = () => buildRedisStatusView({ ...deps, connectRedisStoreImpl: async () => { throw new Error("offline"); } });
  assert.equal((await offline()).view.accounts[0].operator.eligible, true);
  writeClaudeOfflineBinding(homeDir, "claude", { identity: record.identity, version: 1 });
  const direct = await offline();
  assert.equal(direct.view.accounts[0].egress.mode, "direct");
  assert.equal(direct.view.accounts[0].operator.eligible, true);
  const copied = await buildRedisStatusView({ ...deps, readClaudeEnvironmentImpl: () => ({ binding: "b".repeat(64) }),
    connectRedisStoreImpl: async () => { throw new Error("offline"); } });
  assert.equal(copied.view.accounts[0].operator.eligible, false);
  await logoutLocalClaudeCredential({ homeDir, label: "claude", metadata: record, environment: CLAUDE_TEST_ENVIRONMENT,
    command: process.execPath, assertStopped: async () => {} });
  const after = await offline();
  assert.equal(after.view.redis.status, "cache");
  assert.equal(after.view.accounts[0].credentials.status, "login_required");
  assert.deepEqual(after.view.accounts[0].operator, { status: "blocked", eligible: false });
  assert.deepEqual(after.view.accounts[0].usage.extraUsage, online.view.accounts[0].usage.extraUsage);
  assert.equal(after.view.accounts[0].usage.extraUsageObservedAtMs, online.view.accounts[0].usage.extraUsageObservedAtMs);
  assert.deepEqual(after.view.accounts[0].money.extraUsage, online.view.accounts[0].money.extraUsage);
  const offlineText = renderStatusText(after.view, { tables: after.tables });
  assert.match(offlineText, /CLAUDE ACCOUNTS \(0\)/, "the signed-out local account is still hidden from allowance");
  assert.match(offlineText, /Paid extra usage: claude: \$11\.00 extra usage \(no limit\)/);
  assert.doesNotMatch(JSON.stringify(after), /ACCESS_BOSS|REFRESH_BOSS|RAW_PRIVATE_USAGE/);
  const expired = await buildRedisStatusView({
    ...deps, nowMs: online.view.nowMs + 9 * 86_400_000,
    connectRedisStoreImpl: async () => { throw new Error("offline"); },
  });
  assert.equal(expired.view.accounts[0].usage.extraUsage, null);
  assert.equal(expired.view.accounts[0].money.extraUsage, null);
});

test("ordinary Redis status routes Claude through the bounded canonical cache", async () => {
  const home = mkTempHome();
  const client = new FakeRedisClient();
  const nowMs = Date.now();
  writeAimgrConfig({
    homeDir: home,
    config: { claudeProxyProfiles: { test: { socksPort: 1085, expectedExits: ["127.0.0.2"] } }, redis: { url: "redis://fake:6379", keyPrefix: "aimgr:status-claude-test" } },
  });
  const store = await connectRedisStore({ client, keyPrefix: "aimgr:status-claude-test" });
  const credential = buildAnthropicClaudeCredential({ expiresAtMs: nowMs + 3_600_000 });
  const record = {
    provider: ANTHROPIC_PROVIDER, label: "claude", credential,
    identity: { accountUuid: "acct_boss", emailAddress: "boss@example.com", organizationUuid: "org_boss" },
    policy: { egress: { profileRef: "test" }, expect: { email: "boss@example.com" }, pool: { enabled: true } },
    health: { status: "ready", reason: null },
  };
  await importCredentialsSnapshot(store, { credentials: [record] });
  await localClaudeFixture(home, record);
  const localRuntime = await loadClaudeRuntime({ homeDir: home,
    connectRedisStoreImpl: () => connectRedisStore({ client, keyPrefix: "aimgr:status-claude-test" }),
    readClaudeEnvironmentImpl: readClaudeTestEnvironment });
  await closeRedisRuntime(localRuntime);
  await acquireRedisCredentialLease(store, {
    provider: ANTHROPIC_PROVIDER,
    label: "claude",
  });

  let directProbeCalls = 0;
  let claudeRequests = 0;
  let proxyHealth = "running";
  const deps = {
    homeDir: home,
    readClaudeEnvironmentImpl: readClaudeTestEnvironment,
    readClaudeProxyHealthImpl: async () => ({ test: proxyHealth }),
    connectRedisStoreImpl: () => connectRedisStore({ client, keyPrefix: "aimgr:status-claude-test" }),
    probeUsageSnapshotsByProviderImpl: async (state) => {
      directProbeCalls += 1;
      assert.deepEqual(state.credentials[ANTHROPIC_PROVIDER], {});
      return { [OPENAI_CODEX_PROVIDER]: {}, [ANTHROPIC_PROVIDER]: { forbidden: true } };
    },
    fetchJsonWithTimeoutImpl: async (url, options) => {
      claudeRequests += 1;
      assert.equal(url, "https://api.anthropic.com/api/oauth/usage");
      assert.match(options.headers.Authorization, /^Bearer /);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          five_hour: { utilization: 12, resets_at: new Date(nowMs + 3_600_000).toISOString() },
          seven_day: { utilization: 34, resets_at: new Date(nowMs + 7 * 86_400_000).toISOString() },
        }),
      };
    },
  };

  const first = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment, ...deps, nowMs });
  const second = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment, ...deps, nowMs: nowMs + 60_000 });

  assert.equal(first.view.accounts[0].usage.ok, true);
  assert.equal(first.view.accounts[0].plan, "max/max_20x");
  assert.equal(first.view.accounts[0].usage.status, "usage_readable");
  assert.notEqual(first.view.accounts[0].lock.status, "held");
  assert.equal(first.claudeUsageStatus.accounts[0].label, "claude");
  assert.equal(first.claudeUsageStatus.accounts[0].locked, false);
  assert.equal(first.claudeUsageStatus.accounts[0].usage.ok, true);
  assert.deepEqual(first.view.accounts[0].egress, { mode: "proxy", profileRef: "test", localStatus: "configured", health: "running" });
  assert.deepEqual(first.claudeUsageStatus.accounts[0].egress, first.view.accounts[0].egress);
  const text = renderStatusText(first.view, { claudeUsageStatus: first.claudeUsageStatus });
  assert.match(text, /updated\s+proxy\s+health\s+next/);
  assert.match(text, /claude\s+READY.*\s+test\s+running\s+use now/);
  assert.equal(second.view.accounts[0].usage.ok, true);
  assert.equal(second.claudeUsageStatus.accounts[0].source, "cache");
  assert.equal(buildRedisDiagnosticCacheView(first.view).accounts[0].plan, "max/max_20x");
  assert.deepEqual(second.view.accounts[0].egress, first.view.accounts[0].egress);
  writeClaudeOfflineBinding(home, "claude", { identity: record.identity, egress: record.policy.egress, version: 1 });
  const offlineDeps = { readCodexEnvironmentImpl: readCodexTestEnvironment, ...deps,
    connectRedisStoreImpl: async () => { throw new Error("offline"); } };
  assert.equal((await buildRedisStatusView({ ...offlineDeps, nowMs: nowMs + 60_001 })).view.accounts[0].operator.eligible, true);
  invalidateClaudeOfflineBinding(home, "claude");
  const invalidated = await buildRedisStatusView({ ...offlineDeps, nowMs: nowMs + 60_002 });
  assert.deepEqual(invalidated.view.accounts[0].operator, { status: "blocked", eligible: false });
  writeClaudeOfflineBinding(home, "claude", { identity: record.identity, egress: record.policy.egress, version: 1 });
  // A fresh usage cache cannot hide a service that has stopped since that read.
  proxyHealth = "stopped";
  const stopped = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment, ...deps, nowMs: nowMs + 61_000 });
  assert.equal(stopped.claudeUsageStatus.accounts[0].source, "cache");
  assert.equal(stopped.view.accounts[0].egress.health, "stopped");
  assert.deepEqual(stopped.view.accounts[0].operator, { status: "proxy_down", eligible: false });
  assert.match(renderStatusText(stopped.view, { claudeUsageStatus: stopped.claudeUsageStatus }), /claude\s+PROXY DOWN.*test\s+stopped\s+restart assigned proxy/);
  assert.match(renderStatusText(stopped.view), /claude\s+proxy_down.*proxy_health=stopped/);
  const offline = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment, ...deps, nowMs: nowMs + 120_000,
    connectRedisStoreImpl: async () => { throw new Error("offline"); } });
  assert.deepEqual(offline.view.accounts[0].egress, { mode: "proxy", profileRef: "test", localStatus: "configured", health: "stopped" });
  assert.deepEqual(offline.view.accounts[0].operator, { status: "proxy_down", eligible: false });
  assert.match(renderStatusText(offline.view), /proxy=test/);
  // Local recovery is visible even without Redis, but does not claim fresh account readiness.
  proxyHealth = "running";
  const recovered = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment, ...deps, nowMs: nowMs + 120_000,
    connectRedisStoreImpl: async () => { throw new Error("offline"); } });
  assert.equal(recovered.view.accounts[0].egress.health, "running");
  assert.deepEqual(recovered.view.accounts[0].operator, { status: "unknown", eligible: false });
  writeAimgrConfig({ homeDir: home, config: { redis: { url: "redis://fake:6379", keyPrefix: "aimgr:status-claude-test" } } });
  const absentOffline = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment, ...deps, nowMs: nowMs + 120_001,
    connectRedisStoreImpl: async () => { throw new Error("offline"); } });
  assert.equal(absentOffline.view.accounts[0].egress.localStatus, "not_configured");
  assert.deepEqual(absentOffline.view.accounts[0].operator, { status: "no_route", eligible: false });
  assert.match(renderStatusText(absentOffline.view), /don't have a route to this account/);

  // Persist a NO ROUTE view, then install the profile while Redis is offline.
  await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment, ...deps, nowMs: nowMs + 120_002 });
  writeAimgrConfig({ homeDir: home, config: {
    redis: { url: "redis://fake:6379", keyPrefix: "aimgr:status-claude-test" },
    claudeProxyProfiles: { test: { socksPort: 1085, expectedExits: ["127.0.0.2"] } },
  } });
  const installedOffline = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment, ...deps, nowMs: nowMs + 120_003,
    connectRedisStoreImpl: async () => { throw new Error("offline"); } });
  assert.equal(installedOffline.view.accounts[0].egress.localStatus, "configured");
  assert.deepEqual(installedOffline.view.accounts[0].operator, { status: "unknown", eligible: false });
  assert.equal(directProbeCalls, 0);
  assert.equal(claudeRequests, 1);
});

test("offline status does not call an account ordinary when a local protection binding exists", async () => {
  const homeDir = mkTempHome();
  writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake:6379", keyPrefix: "test" } } });
  invalidateClaudeOfflineBinding(homeDir, "protected");
  for (const egress of [undefined, { mode: "direct" }]) {
    writeCachedRedisStatusView({ homeDir, view: buildRedisDiagnosticCacheView({
      nowMs: Date.now(), accounts: [{ label: "protected", provider: ANTHROPIC_PROVIDER,
        egress, operator: { status: "ready", eligible: true } }],
    }) });
    const result = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment, homeDir,
      connectRedisStoreImpl: async () => { throw new Error("offline"); } });
    assert.deepEqual(result.view.accounts[0].egress, { mode: "missing_assignment" });
    assert.deepEqual(result.view.accounts[0].operator, { status: "blocked", eligible: false });
    assert.doesNotMatch(renderStatusText(result.view), /proxy=none|proxy=unknown/);
  }
});

test("diagnostic status never invents direct routing from an old cache or exposes proxy configuration", () => {
  const view = buildRedisDiagnosticCacheView({ accounts: [
    { label: "old", provider: ANTHROPIC_PROVIDER },
    { label: "ordinary", provider: ANTHROPIC_PROVIDER, egress: { mode: "direct" } },
    { label: "proxied", provider: ANTHROPIC_PROVIDER,
      egress: { mode: "proxy", profileRef: "office", socksHost: "PRIVATE_IP", chrome: { userDataDir: "PRIVATE_PATH" }, token: "SECRET" } },
    { label: "invalid", provider: ANTHROPIC_PROVIDER, egress: { mode: "proxy", profileRef: "https://SECRET@example.test" } },
  ] });
  assert.deepEqual(view.accounts.map(account => account.egress), [
    { mode: "unknown" }, { mode: "direct" }, { mode: "proxy", profileRef: "office" }, { mode: "invalid" },
  ]);
  const text = renderStatusText(view);
  assert.match(text, /old.*proxy=unknown/);
  assert.match(text, /ordinary.*proxy=none/);
  assert.match(text, /proxied.*proxy=office/);
  assert.match(text, /invalid.*proxy=invalid/);
  assert.doesNotMatch(JSON.stringify(view) + text, /PRIVATE_|SECRET/);
});

test("unconfigured status returns local active facts without reading legacy credentials", async () => {
  const home = mkTempHome();
  writeLocalState({
    homeDir: home,
    localState: {
      targets: {
        codexCli: { activeLabel: "boss" },
        claudeCli: { lastRunLabel: "writer" },
      },
    },
  });

  const result = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment, homeDir: home, nowMs: Date.now() });

  assert.equal(result.used, true);
  assert.equal(result.view.redis.status, "unconfigured");
  assert.equal(result.view.codexCli.activeLabel, "boss");
  assert.equal(result.view.claudeCli.lastRunLabel, "writer");
  assert.deepEqual(result.view.accounts, []);
});

test("lock observation failure degrades independently from Redis credentials and usage", async () => {
  const home = mkTempHome();
  const client = new FakeRedisClient();
  writeAimgrConfig({
    homeDir: home,
    config: { redis: { url: "redis://fake:6379", keyPrefix: "aimgr:status-test" } },
  });
  await seedRedis(client, home);

  const result = await buildRedisStatusView({ readCodexEnvironmentImpl: readCodexTestEnvironment,
    homeDir: home,
    connectRedisStoreImpl: () => connectRedisStore({ client, keyPrefix: "aimgr:status-test" }),
    probeUsageSnapshotsByProviderImpl: async () => ({
      [OPENAI_CODEX_PROVIDER]: {
        boss: {
          provider: OPENAI_CODEX_PROVIDER,
          ok: true,
          windows: [{ label: "5h", usedPercent: 10 }],
        },
      },
    }),
    readHeldRedisCredentialLeaseLabelsImpl: async () => {
      throw new Error("lease backend unavailable");
    },
  });

  assert.equal(result.view.redis.status, "live");
  assert.equal(result.view.accounts[0].credentials.status, "ok");
  assert.equal(result.view.accounts[0].usage.ok, true);
  assert.deepEqual(result.view.accounts[0].lock, { status: "unknown", source: "unavailable" });
});


test("keeper evidence runs only alongside a recorded cluster health sample", async () => {
  const homeDir = mkTempHome();
  writeAimgrConfig({ homeDir, config: { redis: {
    url: "redis://fake:6379", keyPrefix: "aimgr:status-test", primaryHost: "fake", transport: "test",
  } } });
  let observations = 0;
  let finishObservation;
  let beginStatus = () => {};
  const deps = {
    homeDir, readCodexEnvironmentImpl: readCodexTestEnvironment,
    connectRedisStoreImpl: async () => { beginStatus(); throw new Error("offline fixture"); },
    observeRunningClaudeKeeperImpl: async () => {
      observations++;
      await new Promise(resolve => { finishObservation = resolve; });
      throw new Error("unavailable keeper fixture");
    },
  };
  await buildRedisStatusView({ ...deps, forCluster: true });
  await buildRedisStatusView({ ...deps, recordPace: true });
  assert.equal(observations, 0);
  // Start a new signal so the recording call must enter the ordinary report
  // while its keeper check is still pending.
  const recordingReachedStatus = new Promise(resolve => { beginStatus = resolve; });
  const report = buildRedisStatusView({ ...deps, forCluster: true, recordPace: true });
  await recordingReachedStatus;
  assert.equal(observations, 1);
  finishObservation();
  assert.equal((await report).used, true);
});
