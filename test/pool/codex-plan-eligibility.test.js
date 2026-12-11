import test from "node:test";
import assert from "node:assert/strict";
import { isCodexPoolSupportedPlan } from "../../src/core/codex-plan.js";
import { collectCodexPoolStatus } from "../../src/pool/ranking.js";
import { ensureStateShape } from "../../src/state/schema.js";

test("isCodexPoolSupportedPlan excludes free and go tiers while admitting paid Codex plans and unknown plan", () => {
  assert.equal(isCodexPoolSupportedPlan("free"), false);
  assert.equal(isCodexPoolSupportedPlan("go"), false);
  assert.equal(isCodexPoolSupportedPlan("GO"), false);
  assert.equal(isCodexPoolSupportedPlan("plus"), true);
  assert.equal(isCodexPoolSupportedPlan("pro"), true);
  assert.equal(isCodexPoolSupportedPlan("promax"), true);
  assert.equal(isCodexPoolSupportedPlan("team"), true);
  assert.equal(isCodexPoolSupportedPlan(null), true);
  assert.equal(isCodexPoolSupportedPlan(undefined), true);
});

test("collectCodexPoolStatus excludes free and go Codex accounts from eligibleLabels even with 98% room", () => {
  const state = {};
  ensureStateShape(state);
  const now = Date.parse("2026-12-11T22:00:00Z");
  for (const [label, plan] of [["illustrator", "go"], ["cfo", "free"], ["ads", "promax"]]) {
    state.accounts[label] = {
      label,
      provider: "openai-codex",
      plan,
      pool: { enabled: true },
    };
    state.credentials["openai-codex"][label] = {
      accountId: `acct-${label}`,
      access: `tok-${label}`,
      refresh: `ref-${label}`,
      expiresAt: new Date(now + 3600_000).toISOString(),
    };
  }
  const usageByLabel = {
    illustrator: { ok: true, plan: "go", windows: [{ usedPercent: 1, limitWindowSeconds: 604800 }] },
    cfo: { ok: true, plan: "free", windows: [{ usedPercent: 2, limitWindowSeconds: 604800 }] },
    ads: { ok: true, plan: "promax", windows: [{ usedPercent: 40, limitWindowSeconds: 604800 }] },
  };
  const pool = collectCodexPoolStatus({ state, homeDir: "/tmp/nonexistent-aimgr-home", usageByLabel, now });
  assert.deepEqual(pool.eligibleLabels, ["ads"]);
  assert.equal(pool.byLabel.illustrator.eligible, false);
  assert.equal(pool.byLabel.illustrator.usageReason, "unsupported_plan");
  assert.equal(pool.byLabel.cfo.eligible, false);
  assert.equal(pool.byLabel.cfo.usageReason, "unsupported_plan");
  assert.equal(pool.byLabel.ads.eligible, true);
  assert.equal(pool.byLabel.ads.usageReason, null);
});
