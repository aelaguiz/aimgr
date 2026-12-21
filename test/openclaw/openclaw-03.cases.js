import test from "node:test";
import assert from "node:assert/strict";
import { planWeightedOpenclawRebalance } from "../../src/pool/weighted-planner.js";

test("planWeightedOpenclawRebalance is stable on immediate repeat when weekly headroom is unchanged", () => {
  const first = planWeightedOpenclawRebalance({
    configuredAgents: ["agent_heavy", "agent_medium", "agent_light", "agent_idle"],
    currentAssignments: {
      agent_heavy: "coder",
      agent_medium: "pro1",
      agent_light: "boss",
      agent_idle: "growth",
    },
    eligibleLabels: ["boss", "coder", "growth", "office", "pro1", "pro2"],
    usage: {
      boss: {
        ok: true,
        windows: [{ kind: "primary", usedPercent: 15 }, { kind: "secondary", usedPercent: 45 }],
      },
      coder: {
        ok: true,
        windows: [{ kind: "primary", usedPercent: 10 }, { kind: "secondary", usedPercent: 20 }],
      },
      growth: {
        ok: true,
        windows: [{ kind: "primary", usedPercent: 20 }, { kind: "secondary", usedPercent: 55 }],
      },
      office: {
        ok: true,
        windows: [{ kind: "primary", usedPercent: 0 }, { kind: "secondary", usedPercent: 0 }],
      },
      pro1: {
        ok: true,
        windows: [{ kind: "primary", usedPercent: 0 }, { kind: "secondary", usedPercent: 0 }],
      },
      pro2: {
        ok: true,
        windows: [{ kind: "primary", usedPercent: 0 }, { kind: "secondary", usedPercent: 0 }],
      },
    },
    agentDemand: {
      agent_heavy: { source: "openclaw-session-tokens", demandWeight: 150 },
      agent_medium: { source: "openclaw-session-tokens", demandWeight: 90 },
      agent_light: { source: "openclaw-session-tokens", demandWeight: 40 },
      agent_idle: { source: "openclaw-session-tokens", demandWeight: 20 },
    },
    now: Date.now(),
  });

  const second = planWeightedOpenclawRebalance({
    configuredAgents: ["agent_heavy", "agent_medium", "agent_light", "agent_idle"],
    currentAssignments: first.assignments,
    eligibleLabels: ["boss", "coder", "growth", "office", "pro1", "pro2"],
    usage: {
      boss: {
        ok: true,
        windows: [{ kind: "primary", usedPercent: 15 }, { kind: "secondary", usedPercent: 45 }],
      },
      coder: {
        ok: true,
        windows: [{ kind: "primary", usedPercent: 10 }, { kind: "secondary", usedPercent: 20 }],
      },
      growth: {
        ok: true,
        windows: [{ kind: "primary", usedPercent: 20 }, { kind: "secondary", usedPercent: 55 }],
      },
      office: {
        ok: true,
        windows: [{ kind: "primary", usedPercent: 0 }, { kind: "secondary", usedPercent: 0 }],
      },
      pro1: {
        ok: true,
        windows: [{ kind: "primary", usedPercent: 0 }, { kind: "secondary", usedPercent: 0 }],
      },
      pro2: {
        ok: true,
        windows: [{ kind: "primary", usedPercent: 0 }, { kind: "secondary", usedPercent: 0 }],
      },
    },
    agentDemand: {
      agent_heavy: { source: "openclaw-session-tokens", demandWeight: 150 },
      agent_medium: { source: "openclaw-session-tokens", demandWeight: 90 },
      agent_light: { source: "openclaw-session-tokens", demandWeight: 40 },
      agent_idle: { source: "openclaw-session-tokens", demandWeight: 20 },
    },
    now: Date.now(),
  });

  assert.equal(second.status, "noop");
  assert.deepEqual(second.assignments, first.assignments);
  assert.equal(second.moved.length, 0);
});
