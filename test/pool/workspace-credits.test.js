import test from "node:test";
import assert from "node:assert/strict";
import { rebalanceOpenclawPool } from "../../src/openclaw/rebalance.js";
import { rebalanceHermesPool } from "../../src/pool/hermes-rebalance.js";
import { collectCodexPoolStatus } from "../../src/pool/ranking.js";
import { createEmptyState } from "../../src/state/empty.js";
import { mkTempHome } from "../helpers/files.js";

test("Hermes and OpenClaw rebalancers do not pick an account on workspace credits", async () => {
  const homeDir = mkTempHome();
  const state = createEmptyState();
  state.accounts.team = { provider: "openai-codex", pool: { enabled: true } };
  state.credentials["openai-codex"].team = {
    access: "fixture-access",
    refresh: "fixture-refresh",
    accountId: "acct_team",
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  };
  const usageByLabel = {
    team: {
      ok: true,
      windows: [{ label: "5h", usedPercent: 100 }, { label: "Week", usedPercent: 10 }],
      credits: { hasCredits: true, balance: null },
    },
  };
  const usageByProvider = { "openai-codex": usageByLabel };
  const pool = collectCodexPoolStatus({ state, homeDir, usageByLabel, now: Date.now() });
  assert.deepEqual(pool.eligibleLabels, []);
  assert.deepEqual(pool.creditLabels, ["team"]);

  const hermes = await rebalanceHermesPool({ homeDir, usageByProvider }, state, {
    discoverHermesHomesImpl: () => [{ homeId: "default" }],
    readHermesHomeStatusImpl: () => ({
      homeId: "default",
      currentLabel: "team",
      activeCredentialPresent: true,
      activeAccountPresent: true,
      readback: { exists: true, ok: true, providerEntryPresent: true },
    }),
    refreshHermesHomeDemandLedgerImpl: () => ({ demandByHome: {} }),
    writeHermesAuthFromStateImpl: () => assert.fail("Hermes must not write an account on credits"),
  });
  const openclaw = await rebalanceOpenclawPool({ homeDir }, state, {
    probeUsageSnapshotsByProviderImpl: async () => usageByProvider,
    readOpenclawAgentsListFromConfigImpl: () => [{ id: "default" }],
    syncOpenclawFromStateImpl: () => assert.fail("OpenClaw must not apply an account on credits"),
  });
  for (const result of [hermes, openclaw]) {
    assert.equal(result.status, "blocked");
    assert.deepEqual(result.receipt.blockers, [{ reason: "no_eligible_pool_account" }]);
  }
});
