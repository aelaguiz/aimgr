import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AIM_FLEET, CLAUDE_STATUS_SEPARATOR, parseRemoteStatus } from "../../src/cli/commands/cluster.js";
import { renderStatusText } from "../../src/status/render.js";
import { buildClusterPools, renderClusterStatusText } from "../../src/status/cluster-view.js";
import { withAgyConnection } from "../../src/credentials/agy-local.js";
import { AGY_STATUS_STALE_MS, readLocalAgyStatus } from "../../src/status/agy-view.js";
import { runCli, runCliWithExitCode } from "../helpers/cli-runner.js";
import { mkTempHome } from "../helpers/files.js";

const NOW = Date.parse("2026-11-10T18:00:00Z");
const DAY = 86_400_000;

function homeFor(machine) {
  const home = mkTempHome();
  fs.mkdirSync(path.join(home, ".devcluster"));
  fs.writeFileSync(path.join(home, ".devcluster", "machine"), `${machine}\n`);
  return home;
}

function signedIn(label, weekUsed, observedAtMs) {
  return {
    label, subscriptionType: "max", rateLimitTier: "max_20x", authState: "usage_readable", credentialState: "credential_ready",
    credentialReady: true, locked: false, egress: { mode: "direct" }, usageObservedAtMs: observedAtMs,
    usage: { ok: true, windows: [{ label: "Week", kind: "weekly_all", usedPercent: weekUsed, resetAt: NOW + 2 * DAY, active: true }] },
  };
}

function notSignedIn(label) {
  return {
    label, authState: "credential_missing", credentialState: "credential_missing", credentialReady: false, locked: false,
    egress: { mode: "direct" }, usage: { ok: false, windows: [] },
  };
}

function codex(label, status) {
  return {
    label, provider: "openai-codex", operator: { status }, plan: status === "ready" ? "pro" : null,
    usage: status === "ready" ? { ok: true, windows: [{ label: "Week", usedPercent: 30, resetAt: NOW + DAY }] } : { ok: false },
  };
}

function machineStatus({ alpha = null, codexReady = false } = {}) {
  return {
    view: { accounts: [codex("cx", codexReady ? "ready" : "blocked")] },
    claude: { ok: false, accounts: [alpha ?? notSignedIn("alpha"), notSignedIn("beta")] },
  };
}

function remoteText(status) {
  return `${JSON.stringify(status.view)}\n${CLAUDE_STATUS_SEPARATOR}\n${JSON.stringify(status.claude)}\n`;
}

function row(output, label) {
  const lines = output.split("\n");
  const index = lines.findIndex((line) => line.startsWith(`${label} `));
  const header = lines.slice(0, index).findLast((line) => line.startsWith("account ")).split(/\s{2,}/);
  const cells = lines[index].split(/\s{2,}/);
  return Object.fromEntries(header.map((name, index) => [name, cells[index]]));
}

// The per-machine grid above the account tables.
function gridRow(output, provider) {
  const lines = output.split("\n");
  const header = lines.find((line) => line.startsWith("signed in ")).split(/\s{2,}/);
  const cells = lines.find((line) => line.startsWith(`${provider} `)).split(/\s{2,}/);
  return Object.fromEntries(header.map((name, index) => [name, cells[index]]));
}

test("all-accounts keeps blocked Codex and Claude accounts visible in their usual tables", () => {
  const view = { redis: { status: "live" }, accounts: [
    { label: "codex-no-login", provider: "openai-codex", operator: { status: "blocked" }, credentials: { status: "login_required" } },
    { label: "claude-no-login", provider: "anthropic", operator: { status: "blocked" } },
  ] };
  const claudeUsageStatus = { accounts: [{ label: "claude-no-login", credentialState: "login_required", usage: { windows: [] } }] };
  const normal = renderStatusText(view, { claudeUsageStatus });
  const all = renderStatusText(view, { claudeUsageStatus, includeBlocked: true });
  assert.doesNotMatch(normal, /codex-no-login|claude-no-login/);
  assert.match(all, /codex-no-login\s+blocked.*auth=login_required/);
  assert.match(all, /claude-no-login/);
});

test("the fleet includes the old M1", () => {
  assert.deepEqual(AIM_FLEET.find((machine) => machine.name === "old-m1"),
    { name: "old-m1", target: "aelaguiz@amir-old-m1.fairy-salmon.ts.net" });
});

test("status --cluster is the same cluster status command", async () => {
  const home = homeFor("mini-3");
  const deps = {
    nowImpl: () => NOW,
    clusterLocalStatusImpl: async () => machineStatus(),
    clusterRemoteStatusImpl: async () => remoteText(machineStatus()),
  };
  for (const format of [[], ["--json"]]) {
    const normal = await runCliWithExitCode(["cluster", "status", "--home", home, ...format], deps);
    const alias = await runCliWithExitCode(["status", "--cluster", "--home", home, ...format], deps);
    assert.deepEqual(alias, normal);
  }
});

test("targeted Codex refresh is requested on just the selected fleet host", async () => {
  const home = homeFor("mini-3");
  const attempts = new Map();
  const recordPaceModes = [];
  const deps = {
    nowImpl: () => NOW,
    clusterLocalStatusImpl: async (label) => {
      attempts.set("local", label);
      return machineStatus();
    },
    clusterRemoteStatusImpl: async (target, label, recordPace) => {
      recordPaceModes.push(recordPace);
      attempts.set(target, label);
      return remoteText(machineStatus());
    },
  };
  const command = ["cluster", "status", "--home", home, "--json", "--refresh-codex"];
  const target = AIM_FLEET.find(({ name }) => name === "mini-5").target;
  await runCli([...command, "mini-5/test-seat"], deps);
  assert.equal(attempts.size, AIM_FLEET.length);
  assert.deepEqual([...attempts].filter(([, label]) => label !== undefined), [[target, "test-seat"]]);

  assert.ok(recordPaceModes.every(value => value === false));
  recordPaceModes.length = 0;
  attempts.clear();
  await runCli([...command, "mini-3/local-seat", "--record-pace"], deps);
  assert.ok(recordPaceModes.every(value => value === true));
  assert.deepEqual([...attempts].filter(([, label]) => label !== undefined), [["local", "local-seat"]]);
  await assert.rejects(runCli([...command, "unknown/test-seat"], deps), /HOST\/ACCOUNT/);
});

test("the fleet includes Minis 3 to 5", () => {
  for (const n of [3, 4, 5]) {
    assert.deepEqual(AIM_FLEET.find((machine) => machine.name === `mini-${n}`),
      { name: `mini-${n}`, target: `aelaguiz@amir-mini-${n}.fairy-salmon.ts.net` });
  }
});

test("cluster Codex weighs each displayed ready account once and hides accounts blocked everywhere", () => {
  const ready = (label, used, days, observedAt, resetCreditsAvailable) => ({
    ...codex(label, "ready"),
    plan: label === "first" ? "pro" : "promax",
    usageObservedAtMs: observedAt,
    usage: { ok: true, windows: [{ label: "Week", usedPercent: used, resetAt: NOW + days * DAY }], resetCreditsAvailable },
  });
  const machines = [
    { name: "m5", view: { accounts: [
      ready("first", 90, 1, NOW - DAY, 9), ready("second", 70, 3, NOW, 3),
      codex("blocked", "blocked"),
      { ...codex("reauth", "reauth"), usage: { ok: false, resetCreditsAvailable: 10 } },
      codex("unknown", "blocked"),
      { ...codex("unmeasured", "ready"), usage: { ok: false } },
    ] }, claude: { accounts: [] } },
    { name: "home", view: { accounts: [
      ready("first", 10, 1, NOW, 0), codex("second", "blocked"), codex("blocked", "blocked"),
      codex("unknown", "unknown"),
    ] }, claude: { accounts: [] } },
  ];
  const text = renderClusterStatusText(machines, { nowMs: NOW });
  assert.doesNotMatch(text, /^blocked\s/m);
  assert.match(text, /CODEX: 5 accounts · 3 ready · 0 on credits · 0 at a limit · 2 not signed in anywhere/);
  assert.equal(row(text, "first").wk_used, "10%");
  assert.equal(row(text, "second").wk_used, "70%");
  assert.equal(row(text, "unknown").st, "unknown");
  const codexText = text.slice(text.indexOf("CODEX:"));
  assert.equal(row(codexText, "pool").wk_used, "51%");
  assert.equal(row(codexText, "pool").wk_in, "3.0d");
  assert.match(codexText, /Pool: 1\.5 Pro Max weeks \(a pro account counts 0\.46\) · 0\.7 used \(51%\) · 0\.7 left \(49%\)/);
  assert.match(codexText, /Not counted: 3 accounts without a reading\nReset credits unused: 3 on 1 account\n$/);
  assert.equal(gridRow(text, "codex left").m5, "0.7");
  assert.equal(gridRow(text, "codex left").home, "0.4");
});

test("cluster Codex uses the freshest usage timestamp in the reading", () => {
  const hour = 3_600_000;
  const machine = (name, usedPercent, observedAtMs) => ({
    name,
    view: { accounts: [{
      ...codex("shared", "ready"),
      usage: { ok: true, observedAtMs, windows: [{ label: "Week", usedPercent, resetAt: NOW + DAY }] },
    }] },
  });
  const text = renderClusterStatusText([
    machine("m5", 20, NOW - DAY),
    machine("home", 80, NOW - 2 * hour),
  ], { nowMs: NOW });
  assert.equal(row(text, "shared").wk_used, "80%");
  assert.match(text, /Readings: 1 of 1 are over an hour old \(oldest 2\.0h\)/);
});

test("cluster uses the newest Codex money and windows, independently of each machine's local grant and lock", () => {
  const hour = 3_600_000;
  const teamReading = (observedAtMs, balance, week, extra = {}) => ({
    ok: true, observedAtMs, limitReached: true, allowed: false,
    credits: { hasCredits: true, balanceVisible: balance !== null, balance },
    windows: [
      { label: "5h", usedPercent: 100, resetAt: NOW + hour },
      { label: "Week", usedPercent: week, resetAt: NOW + 2 * DAY },
    ],
    ...extra,
  });
  const team = (usage, status, eligible, lock = "free") => ({
    label: "cratejoy", provider: "openai-codex", plan: "team", usage,
    operator: { status, eligible }, lock: { status: lock },
  });
  const signedIn = team(teamReading(NOW - 4 * hour, 16, 32), "credits", true);
  const signedOut = team(teamReading(NOW - 2 * hour, 12, 57), "blocked", false);
  const locked = team(teamReading(NOW - 3 * hour, 14, 40), "blocked", false, "held");
  locked.credentials = { status: "ok" };
  const knownBlocked = { ...codex("signed-out", "blocked"), usage: {
    ok: true, observedAtMs: NOW, windows: [{ label: "Week", usedPercent: 20 }],
  } };
  const reports = [
    { name: "signed-in", view: { accounts: [signedIn, codex("pro", "ready"), knownBlocked] } },
    { name: "signed-out", view: { accounts: [signedOut] } },
    { name: "locked", view: { accounts: [locked] } },
  ];
  const pool = () => buildClusterPools(reports, { nowMs: NOW }).codex;
  const text = () => renderClusterStatusText(reports, { nowMs: NOW });
  const selected = () => pool().accountRows.find(({ label }) => label === "cratejoy");
  assert.equal(pool().capacity, 0.46, "credits and blocked-only accounts don't count toward weeks");
  assert.equal(pool().counts.credits, 1);
  assert.equal(pool().counts.blocked, 1);
  assert.equal(selected().status, "credits");
  assert.equal(selected().usage.observedAtMs, NOW - 2 * hour);
  assert.equal(selected().weekUsedPercent, 57);
  assert.equal(selected().sessionUsedPercent, 100);
  assert.equal(selected().money.credits.balance, 12);
  assert.equal(selected().money.credits.spendPerDay, 48);
  assert.deepEqual(selected().machines, {
    "signed-in": { status: "credits", eligible: true, lock: "free" },
    "signed-out": { status: "blocked", eligible: false, lock: "free" },
    locked: { status: "blocked", eligible: false, lock: "held" },
  });
  assert.equal(row(text(), "cratejoy").st, "on credits");
  assert.equal(row(text(), "cratejoy").on, "2/3");
  assert.equal(row(text(), "cratejoy").wk_used, "57%");
  assert.equal(row(text(), "cratejoy")["5h_used"], "100%");
  assert.equal(row(text(), "cratejoy").flags, "5h_full");
  assert.match(text(), /cratejoy: 12 workspace credits · 48 credits\/day over 1h/);
  assert.doesNotMatch(text(), /^signed-out\s+blocked/m);

  signedOut.usage = teamReading(NOW - 2 * hour, null, 58);
  assert.equal(selected().money.credits.balanceVisible, true);
  assert.equal(selected().money.credits.balance, 14);
  assert.match(text(), /cratejoy: 14 workspace credits/);

  signedOut.usage = { ok: false, status: 429, observedAtMs: NOW - hour, allowed: false, rateLimitReachedType: "workspace_limit" };
  assert.equal(selected().usage.status, 429);
  assert.equal(selected().usage.rateLimitReachedType, "workspace_limit");
  assert.equal(selected().status, "limited");
  assert.equal(selected().money.kind, "none");
  assert.equal(pool().counts.limited, 1);
  assert.equal(pool().counts.credits, 0);
  assert.match(text(), /CODEX: 2 accounts · 1 ready · 0 on credits · 1 at a limit · 0 not signed in anywhere/);
});

test("cluster Codex shows no pool row when every account is blocked", () => {
  const text = renderClusterStatusText([
    { name: "m5", view: { accounts: [codex("blocked", "blocked")] }, claude: { accounts: [] } },
  ], { nowMs: NOW });
  const codexText = text.slice(text.indexOf("CODEX:"));
  assert.match(codexText, /CODEX: 0 accounts/);
  assert.doesNotMatch(codexText, /^blocked\s|^pool\s/m);
  assert.match(codexText, /Pool: no weekly usage readings\n$/);
});

test("cluster text shows a workspace credit reading even when every local login is blocked", () => {
  const account = {
    ...codex("cratejoy", "blocked"),
    usage: {
      ok: true, observedAtMs: NOW, limitReached: true,
      credits: { hasCredits: true, balanceVisible: false },
    },
    operator: { status: "blocked", eligible: false },
  };
  const reports = [{ name: "m5", view: { accounts: [account] } }];
  const text = renderClusterStatusText(reports, { nowMs: NOW });
  assert.match(text, /cratejoy\s+blocked\s+0\/1.*last reading on credits/);
  assert.match(text, /cratejoy: unknown credits/);
  assert.match(text, /0 on credits · 0 at a limit · 1 not signed in anywhere/);
  assert.match(text, /Pool: no weekly usage readings/);
});

test("cluster status combines every machine into one row per account with one machines cell", async () => {
  const home = homeFor("mini-2");
  const targets = [];
  let localCalls = 0;
  const result = await runCliWithExitCode(["cluster", "status", "--home", home], {
    nowImpl: () => NOW,
    clusterLocalStatusImpl: async () => { localCalls++; return machineStatus({ alpha: signedIn("alpha", 40, NOW - 60_000) }); },
    clusterRemoteStatusImpl: async (target) => {
      targets.push(target);
      if (target.includes("amir-m5")) return remoteText(machineStatus({ alpha: signedIn("alpha", 55, NOW), codexReady: true }));
      return remoteText(machineStatus());
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(localCalls, 1);
  assert.equal(targets.length, AIM_FLEET.length - 1);
  assert.ok(!targets.includes(AIM_FLEET.find((m) => m.name === "mini-2").target));
  assert.match(result.stdout, new RegExp(`AIM CLUSTER: ${AIM_FLEET.length} of ${AIM_FLEET.length} machines answered`));
  assert.doesNotMatch(result.stdout, /===/);
  assert.equal(result.stdout.match(/^CLAUDE: /gm).length, 1);
  assert.equal(result.stdout.match(/^CODEX: /gm).length, 1);

  const alpha = row(result.stdout, "alpha");
  assert.equal(alpha.status, "READY");
  assert.equal(alpha.on, `2/${AIM_FLEET.length}`);
  assert.equal(alpha.week, "55%", "usage comes from the freshest machine with a login");
  assert.equal(alpha.machines, "m5, mini-2", "a minority login lists where it is signed in");
  for (const machine of AIM_FLEET) assert.equal(alpha[machine.name], undefined, "no column per machine");
  const beta = row(result.stdout, "beta");
  assert.equal(beta.status, "NOT SIGNED IN");
  assert.equal(beta.on, `0/${AIM_FLEET.length}`);
  assert.equal(beta.machines, "none");
  assert.match(result.stdout, /CLAUDE: 2 accounts · 1 ready · 0 limited · 0 in use · 1 not signed in anywhere/);
  assert.match(result.stdout, new RegExp(`Signed in on all ${AIM_FLEET.length} machines: 0 · on some: 1 · on none: 1`));

  const cx = row(result.stdout, "cx");
  assert.equal(cx.on, `1/${AIM_FLEET.length}`);
  assert.equal(cx.machines, "m5");

  const grid = gridRow(result.stdout, "claude");
  assert.equal(grid.m5, "1");
  assert.equal(grid["mini-2"], "1");
  assert.equal(grid.studio, "0");
  assert.equal(gridRow(result.stdout, "codex").m5, "1");
  assert.equal(gridRow(result.stdout, "claude left").m5, "0.4");
  assert.equal(gridRow(result.stdout, "claude left")["mini-2"], "0.4");
  assert.equal(gridRow(result.stdout, "claude left").studio, "0.0");
  assert.ok(result.stdout.split("\n").every((line) => line.length <= 140), "the report stays one screen wide");
});

test("cluster status takes Claude spend from any machine without replacing the allowance reading", async (t) => {
  const home = homeFor("mini-2");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hour = 3_600_000;
  const local = signedIn("alpha", 20, NOW);
  Object.assign(local.usage, {
    extraUsage: { enabled: true, used: 99, limit: 100 },
    extraUsageObservedAtMs: NOW - 3 * hour,
  });
  const signedOut = notSignedIn("alpha");
  Object.assign(signedOut.usage, {
    extraUsage: { enabled: true, used: 42.5, limit: 100 },
    extraUsageObservedAtMs: NOW - 2 * hour,
  });
  const cached = {
    label: "alpha", provider: "anthropic", operator: { status: "blocked", eligible: false },
    usage: {
      windows: [{ label: "Week", usedPercent: 97 }], observedAtMs: NOW - hour,
      extraUsage: { enabled: true, used: 11, limit: null }, extraUsageObservedAtMs: NOW - hour,
    },
  };
  const offlineOnly = {
    ...cached, label: "offline-only",
    usage: {
      ...cached.usage, extraUsage: { enabled: false, used: 3, limit: 100, disabledReason: "membership_paused" },
    },
  };
  const deps = {
    nowImpl: () => NOW,
    clusterLocalStatusImpl: async () => machineStatus({ alpha: local }),
    clusterRemoteStatusImpl: async (target) => {
      if (target === AIM_FLEET.find(({ name }) => name === "m5").target) return remoteText(machineStatus({ alpha: signedOut }));
      if (target === AIM_FLEET.find(({ name }) => name === "mini-3").target) {
        return remoteText({ view: { accounts: [cached, offlineOnly] }, claude: null });
      }
      return remoteText(machineStatus());
    },
  };
  const args = ["cluster", "status", "--home", home];
  const json = async () => JSON.parse((await runCliWithExitCode([...args, "--json"], deps)).stdout).pools.claude;
  const before = await json();
  const [alpha, beta, fallback] = before.accountRows;
  assert.equal(before.readings, "every machine");
  assert.equal(before.capacity, 1);
  assert.equal(before.used, 0.2);
  assert.equal(alpha.status, "ready");
  assert.equal(alpha.weekUsedPercent, 20);
  assert.equal(alpha.observedAtMs, NOW);
  assert.equal(alpha.usage.extraUsageObservedAtMs, NOW - hour);
  assert.deepEqual(alpha.usage.extraUsage, alpha.money.extraUsage);
  assert.equal(alpha.money.extraUsage.used, 11);
  assert.equal(beta.usage.extraUsage, null);
  assert.equal(beta.money.extraUsage, null);
  assert.equal(fallback.status, "unknown");
  assert.equal(fallback.weekUsedPercent, null);
  assert.equal(fallback.countsTowardPool, false);
  assert.equal(fallback.money.extraUsage.disabledReason, "membership_paused");
  const text = await runCliWithExitCode(args, deps);
  assert.equal(text.exitCode, 1, "a spend fallback does not hide the unavailable Claude report");
  assert.match(text.stdout, /Paid extra usage: alpha: \$11\.00 extra usage \(no limit\) · offline-only: \$3\.00 \/ \$100\.00 extra usage, now off/);

  cached.usage.extraUsage = { enabled: false, disabledReason: "membership_paused" };
  offlineOnly.usage.extraUsageObservedAtMs = NOW - 9 * DAY;
  const after = await json();
  assert.equal(after.accountRows[0].money.extraUsage.enabled, false, "a newer off reading replaces older enabled spend");
  assert.equal(after.accountRows[0].money.extraUsage.disabledReason, "membership_paused");
  assert.equal(after.accountRows.length, 2, "an expired offline-only observation is omitted");
  assert.doesNotMatch((await runCliWithExitCode(args, deps)).stdout, /Paid extra usage:/);
});

test("cluster status names machines that did not answer, marks them in the machine grid and returns failure", async () => {
  const home = homeFor("m5");
  const result = await runCliWithExitCode(["cluster", "status", "--home", home], {
    nowImpl: () => NOW,
    clusterLocalStatusImpl: async () => machineStatus({ alpha: signedIn("alpha", 10, NOW) }),
    clusterRemoteStatusImpl: async (target) => {
      if (target.includes("mini-1")) throw Object.assign(new Error("secret stderr"), { killed: true });
      if (target.includes("mini-2")) throw new Error("secret stderr");
      if (target.includes("old-m1")) return "not json at all";
      return remoteText(machineStatus());
    },
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, new RegExp(
    `AIM CLUSTER: ${AIM_FLEET.length - 3} of ${AIM_FLEET.length} machines answered · mini-1: timed out · mini-2: status unavailable · old-m1: status unavailable`,
  ));
  const alpha = row(result.stdout, "alpha");
  assert.equal(alpha.on, `1/${AIM_FLEET.length - 3}`);
  assert.equal(alpha.machines, "m5", "machines that did not answer are left out");
  const grid = gridRow(result.stdout, "claude");
  assert.equal(grid["mini-1"], "x");
  assert.equal(grid["old-m1"], "x");
  assert.equal(grid.studio, "0");
  assert.equal(gridRow(result.stdout, "claude left")["mini-1"], "x");
  assert.equal(gridRow(result.stdout, "codex left")["old-m1"], "x");
  assert.doesNotMatch(result.stdout, /secret stderr/);
});

test("cluster counts known Antigravity grant states from local and mixed-version remote status", async (t) => {
  const home = homeFor("mini-3");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const connection = path.join(home, ".aimgr", "agy", "workspace");
  const grantDir = path.join(connection, "home", ".gemini", "antigravity-cli");
  fs.mkdirSync(grantDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(connection, "connection.json"), '{"version":1,"label":"workspace"}', { mode: 0o600 });
  fs.writeFileSync(path.join(grantDir, "antigravity-oauth-token"), "synthetic-secret", { mode: 0o600 });
  const localDeps = {
    readLocalAgyStatusImpl: (homeDir, options) => readLocalAgyStatus(homeDir, {
      ...options, runtimeRoot: path.join(home, "missing-runtime"),
    }),
  };
  const local = JSON.parse(await runCli(["status", "--json", "--home", home], localDeps));
  assert.deepEqual(local.agy.connections.map(({ label, status }) => ({ label, status })), [{ label: "workspace", status: "ready" }]);

  const report = (connections, runtime = "supported", localState = "available") => ({ runtime, localState, connections });
  const result = await runCliWithExitCode(["cluster", "status", "--home", home], {
    ...localDeps,
    nowImpl: () => NOW,
    clusterRemoteStatusImpl: async (target) => {
      const { name } = AIM_FLEET.find((machine) => machine.target === target);
      const status = machineStatus({ codexReady: name === "m3-max" });
      if (name === "m3-36gb") throw Object.assign(new Error("synthetic-secret"), { code: 255 });
      if (name === "m5") status.view.agy = report([]);
      if (name === "home") status.view.agy = report([], "unsupported");
      if (name === "mini-2") status.view.agy = report([{ label: "workspace", status: "needs-sign-in" }]);
      if (name === "mini-4") status.view.agy = report([{ label: "workspace", status: "invalid-state" }]);
      if (name === "m3-max") status.view.agy = report([{ label: "synthetic-secret@example.test", status: "ready" }]);
      if (name === "studio") status.view.agy = report([{ label: "workspace", status: "unknown" }], "supported", "unavailable");
      if (name === "old-m1") {
        status.view.agy = report([{ label: "workspace", status: "not-enrolled", accountHome: "/synthetic-secret" }]);
        return `${JSON.stringify(status.view)}\n${CLAUDE_STATUS_SEPARATOR}\n`;
      }
      return remoteText(status);
    },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(row(result.stdout, "workspace")["local grants"], "1/5");
  assert.equal(row(result.stdout, "workspace")["grant on"], "mini-3");
  assert.match(row(result.stdout, "workspace")["availability by machine"], /unsupported platform home.*sign-in required mini-2.*invalid local state mini-4/);
  const agy = gridRow(result.stdout, "agy grants");
  assert.equal(agy["mini-3"], local.agy.runtime === "supported" ? "1" : "1*");
  assert.equal(agy["mini-5"], "old");
  assert.equal(agy["m3-max"], "?");
  assert.equal(agy["m3-36gb"], "x");
  assert.equal(agy.studio, "?");
  assert.equal(agy.home, "0*");
  assert.equal(agy["mini-4"], "0+?");
  assert.equal(gridRow(result.stdout, "codex")["m3-max"], "1");
  assert.equal(gridRow(result.stdout, "claude left")["old-m1"], "x");
  assert.match(result.stdout, /Claude status unavailable: mini-3, old-m1/);
  assert.match(result.stdout, /m3-36gb: SSH connection failed/);
  assert.doesNotMatch(result.stdout, /synthetic-secret/);
});

test("ordinary and cluster status refresh Antigravity quota on demand with a shared cache", async (t) => {
  const home = homeFor("mini-3");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const runtimeRoot = path.join(home, "runtime");
  const artifactSet = "a".repeat(64);
  const bundle = path.join(runtimeRoot, "artifacts", artifactSet);
  fs.mkdirSync(bundle, { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, "active.json"), JSON.stringify({ schema: 1, artifactSet }));
  fs.writeFileSync(path.join(bundle, "approval.json"), JSON.stringify({ privacyAbi: "agy-privacy-v7" }));
  for (const name of ["agy", "launcher", "policy.json"]) fs.writeFileSync(path.join(bundle, name), "");
  const macBundle = path.join(home, ".local/share/aimgr/runtime-bundles/reviewed");
  fs.mkdirSync(macBundle, { recursive: true });
  fs.writeFileSync(path.join(macBundle, "agy"), "synthetic", { mode: 0o755 });
  fs.writeFileSync(path.join(macBundle, "approval.json"), JSON.stringify({ platform: "darwin", arch: "arm64", version: "1.5.18", entrypoint: "agy",
    files: { agy: { size: 9, sha256: "0".repeat(64) } }, approval: { kind: "normal-use", approvedAt: "2026-12-01T00:00:00Z" } }));

  const connection = path.join(home, ".aimgr", "agy", "workspace");
  const accountHome = path.join(connection, "home");
  const grantDir = path.join(accountHome, ".gemini", "antigravity-cli");
  fs.mkdirSync(grantDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(connection, "connection.json"), '{"version":1,"label":"workspace"}', { mode: 0o600 });
  fs.writeFileSync(path.join(grantDir, "antigravity-oauth-token"), "synthetic-secret", { mode: 0o600 });
  let now = NOW;
  let remaining = 0.82;
  let reset = NOW + 60_000;
  let failed = false;
  const calls = [];
  const deps = {
    nowImpl: () => now,
    readLocalAgyStatusImpl: (homeDir, options) => readLocalAgyStatus(homeDir, { ...options, platform: "darwin", arch: "arm64", runtimeRoot }),
    clusterRemoteStatusImpl: async () => remoteText(machineStatus()),
    runAgyNativeImpl(invocation) {
      calls.push({ operation: invocation.operation, label: invocation.label, home: invocation.accountHome });
      const { operation } = invocation;
      if (failed) return { exitCode: 1 };
      const data = operation === "usage" ? { groups: [{ name: "Gemini Models", buckets: [
        { window: "weekly", remaining_fraction: remaining, reset_time: new Date(reset).toISOString() },
      ] }] } : { plan_name: "Google AI Pro" };
      return { exitCode: 0, statusReport: JSON.stringify({ status: "SUCCESS", num_turns: 0, conversation_id: "", command: { name: operation, data } }) };
    },
  };
  const status = (...args) => runCliWithExitCode(["status", "--home", home, ...args], deps);
  const operations = () => calls.map(({ operation }) => operation);
  const initial = await status();
  assert.match(initial.stdout, /workspace.*82% left/);
  assert.deepEqual(calls, ["usage", "credits"].map((operation) => ({ operation, label: "workspace", home: fs.realpathSync(accountHome) })));
  const localJson = JSON.parse((await status("--json")).stdout);
  assert.deepEqual(localJson.pools.agy.accountRows[0].observation, localJson.agy.connections[0].observation);
  assert.equal(localJson.pools.agy.accountRows[0].observation.buckets[0].remainingFraction, 0.82);
  assert.match((await status("--cluster")).stdout, /workspace.*82% left/);
  assert.equal(calls.length, 2);
  const cache = () => JSON.parse(fs.readFileSync(path.join(connection, "status.json")));
  assert.equal(cache().weeklySamples, undefined);
  await runCliWithExitCode(["cluster", "status", "--json", "--record-pace", "--home", home], deps);
  assert.deepEqual(cache().weeklySamples, [[NOW, .82, reset]]);
  assert.equal(calls.length, 2, "the schedule samples a fresh cached meter without a second provider probe");

  now = reset;
  reset = now + DAY;
  remaining = 1;
  assert.match((await status("--cluster")).stdout, /workspace.*100% left/);
  assert.deepEqual(operations(), ["usage", "credits", "usage", "credits"]);
  assert.deepEqual(cache().weeklySamples, [[NOW, .82, NOW + 60_000]], "ordinary cluster reads cannot advance history");

  now += AGY_STATUS_STALE_MS;
  await withAgyConnection(home, "workspace", async () => {
    // Another quota check holds the account. Status keeps the last reading and the account stays launchable.
    assert.match((await status()).stdout, /workspace.*ready to launch.*100% left/);
    assert.equal(calls.length, 4);
  });
  failed = true;
  const fallback = await status();
  assert.match(fallback.stdout, /workspace.*100% left.*stale/);
  assert.deepEqual(operations(), ["usage", "credits", "usage", "credits", "usage"]);
  await status("--cluster");
  assert.equal(calls.length, 5);
  now += AGY_STATUS_STALE_MS;
  remaining = 0.77;
  failed = false;
  assert.match((await status()).stdout, /workspace.*77% left/);
  assert.deepEqual(operations().slice(-2), ["usage", "credits"]);
});

test("the machines cell names the minority and keeps attention marks", () => {
  const names = ["a", "b", "c", "d", "e"];
  const statuses = {
    everywhere: ["ready", "ready", "ready", "ready", "ready"],
    wide: ["ready", "ready", "ready", "blocked", "reauth"],
    narrow: ["ready", "reauth", "unknown", "blocked", "blocked"],
  };
  const machines = names.map((name, index) => ({
    name, claude: { accounts: [] },
    view: { accounts: Object.entries(statuses).map(([label, list]) => codex(label, list[index])) },
  }));
  machines.push({ name: "f", error: "timed out" });
  const text = renderClusterStatusText(machines, { nowMs: NOW });
  assert.equal(row(text, "everywhere").machines, "all", "a machine that did not answer does not count against all");
  assert.equal(row(text, "wide").machines, "all but d, e!");
  assert.equal(row(text, "narrow").machines, "a, b!, c?");
  assert.equal(gridRow(text, "codex").f, "x");
});

test("cluster Claude drops usage columns no account has a reading for", () => {
  const opus = { ...signedIn("opus-user", 20, NOW), usage: { ok: true, windows: [
    { label: "Week", kind: "weekly_all", usedPercent: 20, resetAt: NOW + DAY, active: true },
    { label: "Opus", kind: "weekly_scoped", usedPercent: 5, resetAt: NOW + DAY, active: true },
  ] } };
  const render = (accounts) => renderClusterStatusText([{ name: "m5", view: { accounts: [] }, claude: { accounts } }], { nowMs: NOW });
  const header = (text) => text.split("\n").find((line) => line.startsWith("account ")).split(/\s{2,}/);
  assert.deepEqual(header(render([signedIn("alpha", 40, NOW)])), ["account", "status", "on", "plan", "week", "wk_in", "machines"]);
  assert.ok(header(render([signedIn("alpha", 40, NOW), opus])).includes("Opus"));
});

test("cluster Claude JSON carries the selected account's active Opus allowance", () => {
  const account = (label, observedAt, window) => {
    const reading = { ...signedIn(label, 20, observedAt), source: "live" };
    if (window) {
      reading.usage.windows.push({ label: "Opus", kind: "weekly_scoped", ...window });
    }
    return reading;
  };
  const machine = (name, ...accounts) => ({ name, view: { accounts: [] }, claude: { accounts } });
  const resetAt = NOW + DAY;
  const pools = buildClusterPools([
    machine("first",
      account("shared", NOW - 1000, { usedPercent: 90, resetAt }),
      account("missing", NOW - 1000, { usedPercent: 5, resetAt }),
    ),
    machine("second",
      account("shared", NOW, { usedPercent: 0, resetAt }),
      account("missing", NOW),
      account("projected", NOW, { usedPercent: 0, active: false }),
      account("expired", NOW, { usedPercent: 12, resetAt: NOW }),
      account("unread", NOW, { usedPercent: null, resetAt }),
      account("limited", NOW, { usedPercent: 80, resetAt, severity: "blocked" }),
      { ...account("session", NOW, { usedPercent: 0, resetAt, observedAtMs: NOW - 2 * DAY }), source: "session" },
      { ...account("legacy-session", NOW, { usedPercent: 0, resetAt }), source: "session" },
    ),
  ], { nowMs: NOW });
  const rows = new Map(pools.claude.accountRows.map((row) => [row.label, row]));
  assert.equal(pools.claude.readings, "every machine");
  assert.equal(rows.size, 8);
  assert.equal(rows.get("shared").opusUsedPercent, 0);
  assert.equal(rows.get("shared").opusResetAt, resetAt);
  assert.equal(rows.get("shared").opusObservedAtMs, NOW);
  assert.equal(rows.get("shared").opusBlocked, false);
  assert.equal(rows.get("session").opusObservedAtMs, NOW - 2 * DAY);
  assert.equal(rows.get("shared").observedAtMs, NOW);
  assert.equal(rows.get("limited").opusUsedPercent, 80);
  assert.equal(rows.get("limited").opusBlocked, true);
  for (const label of ["missing", "projected", "expired", "unread", "legacy-session"]) {
    assert.equal(rows.get(label).opusUsedPercent, null);
  }
  for (const label of ["missing", "projected", "expired", "unread", "legacy-session"]) {
    assert.equal(rows.get(label).opusResetAt, null);
    assert.equal(rows.get(label).opusBlocked, null);
    assert.equal(rows.get(label).opusObservedAtMs, null);
  }
});

test("remote status parsing keeps general status if the Claude report is invalid", () => {
  const status = machineStatus();
  assert.deepEqual(parseRemoteStatus(remoteText(status)), status);
  assert.deepEqual(parseRemoteStatus(`${JSON.stringify(status.view)}\n${CLAUDE_STATUS_SEPARATOR}\n`), {
    ...status, claude: null,
  });
  assert.throws(() => parseRemoteStatus(JSON.stringify(status.view)));
});

test("cluster status rejects missing machine identity and unsupported arguments", async () => {
  const home = mkTempHome();
  await assert.rejects(runCli(["cluster", "status", "--home", home]), /Cannot identify this machine/);
  await assert.rejects(runCli(["cluster", "status", "--compact", "--home", home]), /Usage: aim cluster status/);
});

test("cluster status --json gives one pool from every machine's freshest reading", async () => {
  const home = homeFor("m5");
  const stale = signedIn("alpha", 0, NOW - 5 * DAY);
  const agy = (observedAtMs, remainingFraction, availability = "ready") => ({
    runtime: "supported", localState: "available", connections: [{
      label: "workspace", status: "ready", availability, accountHome: "route-secret-marker",
      observation: { observedAtMs, plan: "Ultra", tier: "Ultra 20x", buckets: [{ id: "gemini-weekly", remainingFraction, resetAtMs: NOW + DAY / 2 }] },
    }],
  });
  const result = await runCliWithExitCode(["cluster", "status", "--json", "--home", home], {
    nowImpl: () => NOW,
    // This machine's own reading is days old and says the account is unused.
    clusterLocalStatusImpl: async () => {
      const status = machineStatus({ alpha: stale });
      status.view.agy = agy(NOW - DAY, 0);
      return status;
    },
    clusterRemoteStatusImpl: async (target) => {
      if (target.includes("mini-1")) {
        const status = machineStatus({ alpha: signedIn("alpha", 100, NOW), codexReady: true });
        status.view.agy = agy(NOW, 0.8, "in-use");
        return remoteText(status);
      }
      if (target.includes("mini-2")) throw new Error("secret stderr");
      if (target.includes("old-m1")) {
        const status = machineStatus();
        status.view.agy = { runtime: "unsupported", localState: "available", connections: [] };
        return remoteText({ ...status, claude: null });
      }
      return remoteText(machineStatus());
    },
  });
  assert.equal(result.exitCode, 1, "a machine that did not answer still fails the command");
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.machines.find((machine) => machine.name === "mini-2"), { name: "mini-2", error: "status unavailable" });
  assert.deepEqual(report.machines.find((machine) => machine.name === "mini-1"), { name: "mini-1" });
  assert.deepEqual(report.machines.find((machine) => machine.name === "old-m1"), {
    name: "old-m1", claudeError: "status unavailable",
  });
  const { claude, codex } = report.pools;
  assert.equal(claude.unit, "Max 20x weeks");
  assert.equal(claude.readings, "every machine");
  assert.equal(codex.readings, "every machine");
  assert.equal(claude.capacity, 1);
  assert.equal(claude.left, 0, "the fresh reading from another machine wins over this machine's stale one");
  assert.deepEqual(claude.counts, { ready: 0, limited: 1, needsLogin: 0 });
  assert.equal(claude.accountRows.find((row) => row.label === "alpha").weekUsedPercent, 100);
  assert.equal(claude.accountRows.find((row) => row.label === "beta").countsTowardPool, false);
  assert.equal(claude.paceQuality.pace4h.totalAccounts, 1);
  assert.equal(codex.unit, "Pro Max weeks");
  assert.equal(codex.counts.ready, 1);
  // Antigravity's capacity, what comes back and pace use the Claude and Codex calculation.
  const { accountRows: agyAccounts, ...agyPool } = report.pools.agy;
  assert.equal(agyPool.readings, "every machine");
  assert.equal(agyPool.unit, "Ultra weeks");
  assert.equal(agyPool.capacity, 1);
  assert.ok(Math.abs(agyPool.left - 0.8) < 1e-9);
  assert.ok(Math.abs(agyPool.returns["24h"] - 0.2) < 1e-9, "the week that resets in 12 hours comes back within 24");
  assert.equal(agyPool.halfBackMs, DAY / 2);
  assert.deepEqual({ accountRows: agyAccounts }, {
    accountRows: [{
      label: "workspace", plan: "Ultra 20x", weight: 1, observedAtMs: NOW,
      providerAllowed: null, subscriptionVerified: true, exclusionReason: null,
      weekUsedPercent: (1 - 0.8) * 100, weekResetAt: NOW + DAY / 2,
      sessionUsedPercent: null, sessionResetAt: null,
      money: { kind: "none", state: "unavailable", credits: null },
      observation: { observedAtMs: NOW, plan: "Ultra", tier: "Ultra 20x", buckets: [{ id: "gemini-weekly", remainingFraction: 0.8, resetAtMs: NOW + DAY / 2 }] },
      machines: {
        m5: { status: "ready", availability: "ready" },
        "mini-1": { status: "ready", availability: "in-use" },
        "old-m1": { status: "not-enrolled", availability: "unsupported" },
      },
    }],
  });
  assert.doesNotMatch(result.stdout, /secret stderr|route-secret-marker/);
});

test("fleet pace uses an observation collected after start and ignores one after the snapshot cutoff", async () => {
  const home = homeFor("m5");
  const cutoff = NOW + 3_000;
  const result = await runCliWithExitCode(["cluster", "status", "--json", "--home", home], {
    nowImpl: (() => {
      let call = 0;
      return () => call++ === 0 ? NOW : cutoff;
    })(),
    clusterLocalStatusImpl: async () => machineStatus({ alpha: signedIn("alpha", 25, NOW) }),
    clusterRemoteStatusImpl: async (target) => {
      if (target.includes("mini-1")) return remoteText(machineStatus({ alpha: signedIn("alpha", 50, NOW + 2_000) }));
      if (target.includes("mini-2")) return remoteText(machineStatus({ alpha: signedIn("alpha", 100, NOW + 4_000) }));
      return remoteText(machineStatus());
    },
  });
  const { checkedAtMs, pools } = JSON.parse(result.stdout);
  assert.equal(checkedAtMs, cutoff);
  assert.equal(pools.claude.accountRows.find((row) => row.label === "alpha").weekUsedPercent, 50);
  assert.equal(pools.claude.paceQuality.pace4h.totalAccounts, 1);
  assert.equal(pools.claude.paceQuality.pace4h.windowEndMs, cutoff);
});


test("cluster Codex preserves freshest visible workspace credit balance and reports usable count", () => {
  const mkAccount = ({ observedAtMs, balanceVisible, balance }) => ({
    label: "amir_cratejoy_team_codex",
    provider: "openai-codex",
    plan: "team",
    operator: { status: "credits", eligible: true },
    lock: { status: "free" },
    usage: {
      ok: true,
      observedAtMs,
      plan: "team",
      limitReached: true,
      windows: [{ label: "5h", usedPercent: 100 }, { label: "week", usedPercent: 100 }],
      credits: { hasCredits: true, unlimited: false, balanceVisible, balance },
    },
  });
  const machines = [
    { name: "mini-4", view: { accounts: [mkAccount({ observedAtMs: NOW - 60_000, balanceVisible: true, balance: 458823.44 })] } },
    { name: "mini-1", view: { accounts: [mkAccount({ observedAtMs: NOW, balanceVisible: false, balance: null })] } },
  ];
  const pools = buildClusterPools(machines, NOW);
  const row = pools.codex.accountRows.find((r) => r.label === "amir_cratejoy_team_codex");
  assert.equal(row.status, "credits");
  assert.equal(row.money.kind, "workspace_credits");
  assert.equal(row.money.credits.balanceVisible, true);
  assert.equal(row.money.credits.balance, 458823.44);
  assert.match(row.money.credits.line, /458,823\.44 workspace credits/);
  assert.equal(pools.codex.counts.ready, 0);
  assert.equal(pools.codex.counts.credits, 1);
  assert.equal(pools.codex.counts.usable, 1);
});

test("Business seats reject a newer workspace-only reading during a rolling upgrade", () => {
  const machines = ["old", "first", "second"].map((name, i) => ({
    name, view: { accounts: [1, 2].map(seat => ({
      ...codex("seat" + seat, i === 0 || i === seat ? "ready" : "blocked"),
      ...(i ? { memberBinding: String(seat).repeat(64) } : {}),
      plan: "self_serve_business_prolite",
      usage: i && i !== seat ? { ok: false } : {
        ok: true, observedAtMs: NOW - i * 1000,
        windows: [{ label: "Week", usedPercent: i ? i * 10 : 99, resetAt: NOW + seat * DAY }],
      },
    })) },
  }));
  const { codex: pool } = buildClusterPools(machines, { nowMs: NOW });
  assert.deepEqual(pool.accountRows.map(r => r.weekUsedPercent), [10, 20]);
  // Business Premium counts 0.2 Pro Max weeks.
  assert.ok(Math.abs(pool.returns["24h"] - 0.02) < 1e-10);
  assert.ok(pool.accountRows.every(r => r.memberBound));
});

test("scheduled fleet capture writes one newest sample. A failed history keeps the prior dated rate, never the grants", async t => {
  const { FakeRedisClient } = await import("../helpers/fake-redis.js");
  const { connectRedisStore } = await import("../../src/coordination/redis-store.js");
  const { writeAimgrConfig } = await import("../../src/config/aimgr-config.js");
  const home = homeFor("mini-4");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const keyPrefix = "aimgr:cluster-pace";
  writeAimgrConfig({ homeDir: home, config: { redis: { url: "redis://fixture", keyPrefix } } });
  const client = new FakeRedisClient({ nowMs: NOW });
  const store = await connectRedisStore({ client, keyPrefix });
  const key = store.keys.poolUsage({ pool: "claude", label: "alpha" });
  const baseline = [{ observedAtMs: NOW - 4 * 3_600_000, weekResetAt: NOW + 2 * DAY, weekUsedPercent: 10 }];
  await client.set(key, JSON.stringify(baseline));
  let now = NOW, historyDown = false, hostDown = false;
  const deps = {
    nowImpl: () => now,
    connectRedisStoreImpl: async () => {
      if (historyDown) throw new Error("History offline");
      return store;
    },
    clusterLocalStatusImpl: async () => hostDown
      ? { view: { accounts: [] }, claude: { accounts: [] } }
      : machineStatus({ alpha: signedIn("alpha", 20, NOW - 2000) }),
    clusterRemoteStatusImpl: async target => {
      if (hostDown) throw new Error("No response");
      return JSON.stringify(machineStatus({ alpha: signedIn("alpha", 50, NOW - (target.includes("mini-1") ? 0 : 1000)) }));
    },
  };
  const command = ["cluster", "status", "--json", "--home", home];
  const output = async (...args) => JSON.parse((await runCliWithExitCode([...command, ...args], deps)).stdout).pools.claude;
  const first = await output();
  assert.ok(Math.abs(first.pace4h.perDay - 2.4) < 1e-9);
  assert.equal(first.historyStatus, "ok");
  assert.deepEqual(JSON.parse(await client.get(key)), baseline);
  const saved = await output("--record-pace");
  await output("--record-pace");
  const samples = JSON.parse(await client.get(key));
  assert.equal(samples.length, 2);
  assert.equal(samples[1].weekUsedPercent, 50);
  assert.equal(samples[1].observedAtMs, NOW);
  now += 600_000;
  await output();
  await output();
  assert.deepEqual(JSON.parse(await client.get(key)), samples);
  historyDown = true;
  const failed = await output("--record-pace");
  assert.equal(failed.historyStatus, "unavailable");
  assert.equal(failed.left, .5);
  assert.equal(failed.pace4h, null);
  assert.deepEqual(failed.lastKnownPace.pace4h, saved.pace4h);
  hostDown = true;
  const missed = await output();
  const meter = missed.accountRows.find(row => row.label === "alpha");
  assert.equal(meter.lastKnown, true);
  assert.equal(meter.observedAtMs, NOW);
  assert.equal(meter.weekUsedPercent, 50);
  assert.equal(meter.countsTowardPool, false);
  assert.deepEqual(meter.machines, {});
  assert.equal(missed.lastKnownPace.pace4h.windowEndMs, NOW);
  await assert.rejects(runCli(["cluster", "status", "--record-pace", "--home", home], deps), /--json --record-pace/);
});

test("the provider decision and the 95% local Codex reserve remain independent", () => {
  const seats = [94, 95, 98, 100].map(usedPercent => ({
    ...codex(String(usedPercent), "ready"),
    usage: { ok: true, allowed: true, observedAtMs: NOW, windows: [{ label: "Week", usedPercent, resetAt: NOW + DAY }] },
  }));
  seats.push({ ...seats[0], label: "denied", usage: { ...seats[0].usage, allowed: false } });
  const pool = buildClusterPools([{ name: "m5", view: { accounts: seats } }], { nowMs: NOW }).codex;
  const account = label => pool.accountRows.find(row => row.label === label);
  assert.equal(account("94").exclusionReason, null);
  for (const label of ["95", "98"]) {
    assert.equal(account(label).status, "limited");
    assert.equal(account(label).providerAllowed, true);
    assert.equal(account(label).exclusionReason, "local_reserve");
  }
  assert.equal(account("100").exclusionReason, "provider_limit");
  assert.equal(account("denied").exclusionReason, "provider_limit");
  assert.equal(account("denied").providerAllowed, false);
  assert.equal(account("94").weeklyOnly, false);
});
