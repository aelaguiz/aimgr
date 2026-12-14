import assert from "node:assert/strict";
import test from "node:test";
import { requireSubscriptionAllowance } from "../../src/cli/commands/codex-work.js";
import { fetchCodexUsageSnapshot } from "../../src/pool/usage.js";

const week = { limit_window_seconds: 604_800, used_percent: 20, reset_at: Math.ceil(Date.now()/1000) + 3600 };
const short = { ...week, limit_window_seconds: 18_000 };

async function measure(rate, other) {
  const data = {
    plan_type: "promax", credits: { has_credits: false, unlimited: false },
    rate_limit: { allowed: true, limit_reached: false, primary_window: week, secondary_window: null, ...rate },
    ...other,
  };
  return fetchCodexUsageSnapshot({ managedSubscription: true,
    fetchJsonWithTimeoutImpl: async () => ({ ok: true, json: async () => data }) });
}

test("a sole current weekly primary can be used, and a later short limit must be respected", async () => {
  const current = await measure();
  assert.equal(current.managedWindowUsage.weekOnly, true);
  requireSubscriptionAllowance(current);
  const paired = await measure({ primary_window: short, secondary_window: week });
  assert.equal(paired.managedWindowUsage.weekOnly, false);
  requireSubscriptionAllowance(paired);
  const full = await measure({ primary_window: { ...short, used_percent: 100 }, secondary_window: week });
  assert.throws(() => requireSubscriptionAllowance(full), /subscription allowance/);
});

test("unknown or exhausted limits, unverified credits and incomplete measurements remain ineligible", async () => {
  const reject = async (rate, other) => {
    const measured = await measure(rate, other);
    assert.throws(() => requireSubscriptionAllowance(measured), /subscription allowance/);
  };
  for (const rate of [
    { primary_window: null }, { primary_window: short }, { primary_window: null, secondary_window: week },
    { secondary_window: undefined }, { secondary_window: {} }, { secondary_window: week },
    { secondary_window: { ...short, used_percent: null } }, { allowed: false }, { limit_reached: true },
    { limit_reached: undefined }, { rate_limit_reached_type: "model_limit" },
  ]) await reject(rate);
  for (const field of [{ limit_window_seconds: 604_799 }, { used_percent: null }, { used_percent: -1 },
    { used_percent: 100 }, { used_percent: "0" }, { reset_at: 1 }, { reset_at: undefined }]) {
    await reject({ primary_window: { ...week, ...field } });
  }
  for (const other of [{ credits: null }, { credits: { has_credits: true, unlimited: false } },
    { credits: { has_credits: false, unlimited: true } }, { plan_type: "free" }, { additional_rate_limits: [{}] }]) {
    await reject({}, other);
  }
});

test("Business Pro Lite can use its weekly allowance with credits explicitly off", async () => {
  const plan = { plan_type: "self_serve_business_prolite" };
  requireSubscriptionAllowance(await measure({}, plan));
  for (const other of [
    { ...plan, credits: { has_credits: true, unlimited: false } },
    { ...plan, credits: undefined },
    { plan_type: "self_serve_business_usage_based" },
  ]) {
    const usage = await measure({}, other);
    assert.throws(() => requireSubscriptionAllowance(usage), /subscription allowance/);
  }
});
