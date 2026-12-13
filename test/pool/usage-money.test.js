import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ANTHROPIC_PROVIDER, OPENAI_CODEX_PROVIDER } from "../../src/core/constants.js";
import { normalizeCodexPlan } from "../../src/core/codex-plan.js";
import { createEmptyState } from "../../src/state/empty.js";
import {
  findCodexSessionWindow,
  findCodexWeekWindow,
  hasCodexUsageStop,
  isCodexCreditsPaying,
  isCodexPlanLimitReached,
  projectClaudeExtraUsage,
  projectCodexUsageMoney,
  resolveAccountMoney,
} from "../../src/pool/money.js";
import {
  CODEX_USAGE_FRESH_MS,
  collectCodexUsageSnapshots,
  fetchCodexUsageSnapshot,
  getCodexUsagePercents,
} from "../../src/pool/usage.js";
import { buildClusterPools } from "../../src/status/cluster-view.js";
import { buildLabelCapacityInfo } from "../../src/pool/token-usage.js";
import { mkTempHome } from "../helpers/files.js";

const codex = { provider: OPENAI_CODEX_PROVIDER, operator: { status: "reauth" }, lock: { status: "held" } };
const money = (usage) => resolveAccountMoney(codex, usage);

async function wham(data, status = 200) {
  return fetchCodexUsageSnapshot({
    accessToken: "fixture-token",
    fetchJsonWithTimeoutImpl: async () => ({ ok: status === 200, status, json: async () => data }),
  });
}

test("WHAM retains workspace credit fields without putting the balance in the plan", async () => {
  for (const [balance, expected] of [
    ["12.75", 12.75], [0, 0], ["-12.50", -12.5], [null, null], [undefined, null], ["  ", null], ["12usd", null],
  ]) {
    const usage = await wham({
      plan_type: "team",
      credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance },
      spend_control: { reached: false, individual_limit: "100" },
      rate_limit: { allowed: false, limit_reached: true, rate_limit_reached_type: "secondary" },
    });
    assert.equal(usage.plan, "team");
    assert.deepEqual(usage.credits, {
      hasCredits: true,
      unlimited: false,
      overageLimitReached: false,
      balance: expected,
      balanceVisible: expected !== null,
    });
    assert.deepEqual(usage.spendControl, { reached: false, individualLimit: 100 });
    assert.equal(usage.allowed, false);
    assert.equal(usage.limitReached, true);
    assert.equal(usage.rateLimitReachedType, "secondary");
    assert.equal(money(usage).state, "credits");
    assert.match(money(usage).credits.line, expected === null ? /^unknown credits$/ : /^-?[0-9,]+(?:\.[0-9]{1,2})? workspace credits$/);
  }
  assert.equal(normalizeCodexPlan(" Team "), "team");
  assert.equal(normalizeCodexPlan("team ($12.75)"), null);
  assert.deepEqual(await wham({}), {
    provider: OPENAI_CODEX_PROVIDER, ok: true, plan: null, windows: [],
    credits: null, spendControl: null, limitReached: false, allowed: null, rateLimitReachedType: null,
  });
});

test("WHAM credit-off confirmation survives the cluster reading without granting ambiguous readings", async () => {
  const rateLimit = {
    allowed: true,
    limit_reached: false,
    primary_window: { limit_window_seconds: 18_000, used_percent: 10 },
    secondary_window: { limit_window_seconds: 604_800, used_percent: 20 },
  };
  const reportedOff = await wham({
    plan_type: "promax", rate_limit: rateLimit, credits: { has_credits: false, unlimited: false },
  });
  const partial = await wham({
    plan_type: "promax", rate_limit: rateLimit, credits: { has_credits: false, unlimited: "false" },
  });
  const legacy = { ...reportedOff };
  delete legacy.creditsExplicitlyOff;
  assert.equal(partial.credits.unlimited, null);

  // The provider cache uses this projection before cluster status can read it.
  const accounts = Object.entries({ reportedOff, partial, legacy }).map(([label, usage]) => ({
    label,
    provider: OPENAI_CODEX_PROVIDER,
    plan: "promax",
    operator: { status: "ready", eligible: true },
    usage: { ...usage, ...projectCodexUsageMoney(usage) },
  }));
  const rows = buildClusterPools([{ name: "fixture", view: { accounts } }]).codex.accountRows;
  assert.deepEqual(Object.fromEntries(rows.map(row => [row.label, {
    explicit: row.usage.creditsExplicitlyOff, flags: [row.usage.credits.hasCredits, row.usage.credits.unlimited],
    line: row.money.credits.line, state: row.money.state, countsTowardPool: row.countsTowardPool !== false,
  }])), {
    reportedOff: { explicit: true, flags: [false, false], line: "Credits off", state: "ready", countsTowardPool: true },
    partial: { explicit: undefined, flags: [false, null], line: "unknown credits", state: "ready", countsTowardPool: true },
    legacy: { explicit: undefined, flags: [false, false], line: "unknown credits", state: "ready", countsTowardPool: true },
  });
});

test("Codex money uses allowance first and credits only once a plan window or flag reaches its limit", () => {
  const reportedCredits = { hasCredits: true, balance: 50 };
  const usage = {
    ok: true,
    windows: [{ label: "Week", usedPercent: 10 }, { label: "5h", usedPercent: 25 }, { label: "Day", usedPercent: 94 }],
    credits: reportedCredits,
  };
  assert.equal(money(usage).kind, "allowance");
  assert.equal(isCodexCreditsPaying(usage), false);
  assert.equal(hasCodexUsageStop({ ...usage, spendControl: { reached: true } }), false, "the member cap cannot stop plan allowance");
  usage.windows[2].usedPercent = 95;
  assert.equal(isCodexPlanLimitReached(usage), true, "exhaustion checks every window");
  assert.deepEqual(money(usage), {
    kind: "workspace_credits",
    state: "credits",
    credits: {
      hasCredits: true, unlimited: false, balance: 50, balanceVisible: true, overageLimitReached: false,
      spendControlReached: false, individualLimit: null, planLimitReached: true, rateLimitReachedType: null,
      line: "50 credits",
    },
  });
  assert.equal(isCodexCreditsPaying(usage), true);
  assert.equal(money({ ...usage, credits: { unlimited: true } }).state, "credits");

  for (const overrides of [
    { credits: null },
    { credits: { ...reportedCredits, overageLimitReached: true } },
    { spendControl: { reached: true, individualLimit: 20 } },
    { ok: false, status: 429 },
  ]) {
    assert.equal(money({ ...usage, ...overrides }).state, "limited");
    assert.equal(isCodexCreditsPaying({ ...usage, ...overrides }), false);
  }
  assert.equal(money(null).state, "unavailable");
  assert.deepEqual(resolveAccountMoney({ provider: ANTHROPIC_PROVIDER }, usage), {
    kind: "allowance", state: "ready", credits: null, extraUsage: null,
  });
});

test("Claude extra usage keeps spend, settings and provider utilization without changing allowance", () => {
  const provider = ANTHROPIC_PROVIDER;
  const raw = { extra_usage: {
    is_enabled: true, used_credits: 4250, monthly_limit: 10000, utilization: 42.5,
    currency: "usd", note: "unapproved",
  } };
  const extraUsage = {
    enabled: true, used: 42.5, limit: 100, utilization: 42.5, currency: "USD",
    disabledReason: null, line: "$42.50 / $100.00 extra usage",
  };
  assert.deepEqual(projectClaudeExtraUsage(raw), extraUsage);
  assert.deepEqual(projectClaudeExtraUsage({ extraUsage: { ...extraUsage, line: "unapproved" } }), extraUsage);
  assert.deepEqual(resolveAccountMoney({ provider }, {
    ...raw, ok: true, windows: [{ label: "Week", usedPercent: 100 }],
  }), { kind: "none", state: "limited", credits: null, extraUsage });
  assert.equal(projectClaudeExtraUsage({
    extra_usage: { ...raw.extra_usage, used_credits: 10100, utilization: 101 },
  }).utilization, 101);
  assert.equal(projectClaudeExtraUsage({
    extra_usage: { ...raw.extra_usage, used_credits: 1000, utilization: null },
  }).utilization, 10);

  assert.deepEqual(projectClaudeExtraUsage({ extra_usage: {
    is_enabled: true, monthly_limit: null, used_credits: 1100,
  } }), {
    enabled: true, used: 11, limit: null, utilization: null, currency: "USD",
    disabledReason: null, line: "$11.00 extra usage (no limit)",
  });
  assert.deepEqual(projectClaudeExtraUsage({ extra_usage: { is_enabled: false, disabled_reason: "organization_disabled" } }), {
    enabled: false, used: null, limit: null, utilization: null, currency: "USD",
    disabledReason: "organization_disabled", line: "extra usage off",
  });
  assert.equal(projectClaudeExtraUsage({ extra_usage: {
    is_enabled: true, currency: { toString: "invalid" }, disabled_reason: "unapproved@example.com",
  } }).line, "extra usage on");
  assert.equal(projectClaudeExtraUsage({ extra_usage: { used_credits: 1100 } }), null);
  assert.equal(projectClaudeExtraUsage({}), null);
});

test("WHAM uses nested allowance and does not let a false flag mask a reported limit", async () => {
  for (const topReached of [true, false]) {
    const usage = await wham({
      allowed: true,
      limit_reached: topReached,
      rate_limit: { allowed: false, limit_reached: !topReached },
    });
    assert.equal(usage.allowed, false);
    assert.equal(usage.limitReached, true);
    assert.equal(money(usage).state, "limited");
  }
  assert.equal((await wham({ allowed: false, rate_limit: { allowed: true } })).allowed, true);
});

test("week and five-hour windows are selected by name, not position", () => {
  const week = { label: "Week", usedPercent: 30 };
  const session = { label: "5h", usedPercent: 12 };
  const day = { label: "Day", usedPercent: 6 };
  assert.equal(findCodexWeekWindow([day, session, week]), week);
  assert.equal(findCodexWeekWindow([week, session]), week);
  assert.equal(findCodexSessionWindow([week, day, session]), session);
  assert.equal(findCodexWeekWindow([session, day]), null);
  assert.equal(findCodexSessionWindow([week]), null);
  assert.deepEqual(findCodexWeekWindow([{ label: "168h" }]), { label: "168h" });
  assert.deepEqual(findCodexWeekWindow([{ name: "Weekly" }]), { name: "Weekly" });
  assert.deepEqual(findCodexSessionWindow([{ name: "Session" }]), { name: "Session" });
});

test("Codex planning uses the named week and keeps the short window as primary", () => {
  const week = { label: "Week", usedPercent: 80 };
  const session = { label: "5h", usedPercent: 20 };
  const use = (windows) => ({ provider: OPENAI_CODEX_PROVIDER, ok: true, windows });

  for (const windows of [[week, session], [session, week]]) {
    const snapshot = use(windows);
    assert.deepEqual(getCodexUsagePercents(snapshot), { primaryUsedPct: 20, secondaryUsedPct: 80 });
    assert.equal(buildLabelCapacityInfo(snapshot).planningRemainingPct, 20);
    assert.equal(buildLabelCapacityInfo(snapshot).primaryRemainingPct, 80);
  }
  assert.deepEqual(getCodexUsagePercents(use([week])), { primaryUsedPct: 80, secondaryUsedPct: 0 });
  assert.equal(buildLabelCapacityInfo(use([week])).planningRemainingPct, 20);
  assert.equal(buildLabelCapacityInfo(use([session, { label: "Day", usedPercent: 40 }])).planningRemainingPct, 60);
});

test("a fresh WHAM stop replaces cached paying credits even when no windows arrive", async (t) => {
  const nowMs = Date.now();
  const live = await wham({
    plan_type: "team",
    credits: { has_credits: true, balance: "32.45" },
    rate_limit: { allowed: false, limit_reached: true, primary_window: { limit_window_seconds: 604800, used_percent: 100 } },
  });
  for (const [name, stop, status] of [
    ["workspace cap", { credits: { has_credits: true, overage_limit_reached: true } }, 200],
    ["member cap", { spend_control: { reached: true, individual_limit: 50 } }, 200],
    ["plan stop", { rate_limit: { limit_reached: true, allowed: false } }, 200],
    ["bare HTTP 429", {}, 429],
    ["rate-limit error", { message: "Usage limit reached (RAW_PRIVATE_ERROR)" }, 403],
  ]) {
    await t.test(name, async (t) => {
      const homeDir = mkTempHome();
      t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
      const state = createEmptyState();
      state.credentials[OPENAI_CODEX_PROVIDER].team = {
        access: "fixture-access", refresh: "fixture-refresh", accountId: "fixture-team",
        expiresAt: new Date(nowMs + 60 * 60_000).toISOString(),
      };
      const read = async (at, probe) => (await collectCodexUsageSnapshots({
        state, homeDir, nowMs: at, probeUsageSnapshotsByProviderImpl: probe,
      }))[OPENAI_CODEX_PROVIDER].team;
      const fixture = (usage) => async () => ({ [OPENAI_CODEX_PROVIDER]: { team: usage } });
      assert.equal(money(await read(nowMs, fixture(live))).state, "credits");
      const shouldNotProbe = t.mock.fn();
      const cached = await read(nowMs + 1, shouldNotProbe);
      assert.equal(shouldNotProbe.mock.callCount(), 0);
      assert.deepEqual(money(cached), money(live));

      const stopped = await wham(stop, status);
      const stoppedAt = nowMs + CODEX_USAGE_FRESH_MS + 1;
      const fresh = await read(stoppedAt, fixture(stopped));
      assert.equal(fresh.observedAtMs, stoppedAt);
      assert.equal(fresh.source, "live");
      assert.equal(money(fresh).state, "limited");
      assert.equal(fresh.windows?.length ?? 0, 0);
      const stoppedCache = await read(stoppedAt + 1, shouldNotProbe);
      assert.equal(shouldNotProbe.mock.callCount(), 0);
      assert.equal(stoppedCache.source, "cache");
      assert.deepEqual(money(stoppedCache), money(fresh));
      assert.doesNotMatch(JSON.stringify(stoppedCache), /RAW_PRIVATE_ERROR/);
      const backoff = await read(stoppedAt + CODEX_USAGE_FRESH_MS + 1, async () => { throw new Error("unavailable"); });
      assert.equal(backoff.stale, true);
      assert.deepEqual(money(backoff), money(fresh));
    });
  }
});
