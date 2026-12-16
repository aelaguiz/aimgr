import { AGY_PACE_FIELDS, weeklyWindow } from "./agy-pace.js";
import { withAgyPoolSummary } from "./agy-pool.js";
import { ANTHROPIC_PROVIDER, GEMINI_API_PROVIDER, OPENAI_CODEX_PROVIDER } from "../core/constants.js";
import { normalizeCodexPlan } from "../core/codex-plan.js";
import { projectConsoleBalance, projectGeminiBalances } from "../pool/console-balance.js";
import { findCodexSessionWindow, findCodexWeekWindow, hasCodexUsageObservation, projectClaudeUsageMoney, resolveAccountMoney } from "../pool/money.js";
import { formatAccountNote } from "./account-notes.js";
import { AGY_STATUS_STALE_MS, parseAgyStatusReport } from "./agy-view.js";
import { buildClaudeStatusAccountTable, findOverallWeeklyWindow, describeClaudeOperatorState, formatClaudePlan, recentClaudeUsageMoney, usageColumns } from "./claude-redis-view.js";
import { buildStatusAccountTable } from "./render.js";
import { projectApiBudgetAccount, projectUsage } from "./redis-view.js";
import { HOUR_MS, PACE_MAX_AGE_MS } from "./pool-pace.js";
import {
  agyUsageColumns,
  buildApiBudgetPool,
  buildStatusAccountFlags,
  formatAgyAvailability,
  formatAgyKeyReading,
  formatClaudeExtraUsageLines,
  formatCodexCreditsLine,
  formatCodexStatus,
  formatPoolCapacityLines,
  formatPoolPaceLines,
  formatStatusAccountResetCell,
  formatStatusAccountUsedCell,
  formatStatusDeltaMsCell,
  formatStatusTable,
  isCodexSignedIn,
  previousCodexCreditBalance,
  readCodexCreditBalance,
  renderApiBudgetStatusLines,
  summarizePoolCapacity,
  withCodexCreditSpend,
} from "./table.js";

// One table per provider for the whole cluster: a row per account, its usage
// (an account-wide fact, read from the freshest observation on any machine),
// and one "machines" cell naming only the exceptions, so the table stays one
// screen wide however many machines join. A short grid above the tables gives
// each machine's own login counts and remaining weekly capacity.

const CLAUDE_SIGNED_IN = new Set(["READY", "LIMITED", "IN USE"]);
// When no machine has the account signed in, the most actionable state wins.
const CLAUDE_UNSIGNED_ORDER = [
  "NEEDS YOU", "PROXY DOWN", "PROXY STARTING", "PROXY UNKNOWN", "PROXY ERROR", "UNKNOWN", "NO ROUTE", "NOT SIGNED IN",
];
const NO_ANSWER = "x";

const LEGEND = "machines: where each account is signed in, counting machines that answered · name! needs sign-in again · name? unknown";

function claudeCell(status) {
  if (CLAUDE_SIGNED_IN.has(status)) return "✓";
  if (status === "NOT SIGNED IN") return "-";
  if (status === "NEEDS YOU") return "!";
  return "?";
}

function codexCell({ account, status }) {
  if (isCodexSignedIn(status) || account.credentials?.status === "ok") return "✓";
  if (status === "blocked") return "-";
  if (status === "reauth") return "!";
  return "?";
}

function observedAt(usage, account) {
  const value = Number(account?.usageObservedAtMs ?? usage?.usageObservedAtMs ?? usage?.observedAtMs);
  return Number.isFinite(value) ? value : -Infinity;
}

function freshest(entries, nowMs) {
  let best = null;
  let newest = -Infinity;
  for (const entry of entries) {
    const at = observedAt(entry.account.usage, entry.account);
    if (at <= nowMs && (best === null || at > newest)) {
      best = entry;
      newest = at;
    }
  }
  return best;
}

function withWindows(account) {
  const usage = account?.usage && typeof account.usage === "object" ? account.usage : {};
  return { ...account, usage: { ...usage, windows: Array.isArray(usage.windows) ? usage.windows : [] } };
}

// machines: [{ name, error?, claude?: <aim claude status --json>, view?: <aim status --json> }]
function collectByLabel(machines, accountsOf) {
  const byLabel = new Map();
  for (const machine of machines) {
    if (machine.error) continue;
    for (const account of accountsOf(machine)) {
      if (typeof account?.label !== "string" || !account.label) continue;
      if (!byLabel.has(account.label)) byLabel.set(account.label, new Map());
      byLabel.get(account.label).set(machine.name, account);
    }
  }
  return [...byLabel.entries()].sort(([left], [right]) => left.localeCompare(right));
}

function coverageLine(rows, answered) {
  const all = answered > 0 ? rows.filter((row) => row.on === answered).length : 0;
  const none = rows.filter((row) => row.on === 0).length;
  return `Signed in on all ${answered} machines: ${all} · on some: ${rows.length - all - none} · on none: ${none}`;
}

// Name the minority: "all", "all but mini-4, mini-5", or the few machines with
// a login. A machine whose login needs attention keeps its ! or ? mark.
function machinesCell(row, machines) {
  const answered = machines.filter((machine) => !machine.error).map((machine) => machine.name);
  const on = answered.filter((name) => row.cells[name] === "✓");
  const marked = (name) => (row.cells[name] === "-" ? name : `${name}${row.cells[name]}`);
  const off = answered.filter((name) => row.cells[name] !== "✓");
  const flagged = off.filter((name) => row.cells[name] !== "-").map(marked);
  if (answered.length === 0) return "--";
  if (off.length === 0) return "all";
  if (on.length > answered.length / 2) return `all but ${off.map(marked).join(", ")}`;
  if (on.length === 0 && flagged.length === 0) return "none";
  return [...on, ...flagged].join(", ");
}

const signedInCount = (rows, machine) => (
  machine.error ? NO_ANSWER : String(rows.filter((row) => row.cells[machine.name] === "✓").length)
);

function agyGrantCount(machine) {
  if (machine.error) return NO_ANSWER;
  if (!Object.hasOwn(machine.view ?? {}, "agy")) return "old";
  if (!machine.agy) return "?";
  const { runtime, localState, connections } = machine.agy;
  const present = connections.filter(({ status }) => status === "ready").length;
  const hasInvalid = connections.some(({ status }) => status === "invalid-state");
  const count = localState === "unavailable" ? "?" : `${present}${hasInvalid ? "+?" : ""}`;
  return `${count}${runtime === "unsupported" ? "*" : ""}`;
}

function machineGrid(machines, claude, codex, nowMs) {
  const left = ({ rows, entries }, machine) => {
    if (machine.error) return NO_ANSWER;
    const signedIn = entries.filter((_, index) => rows[index].cells[machine.name] === "✓");
    return summarizePoolCapacity(signedIn, nowMs).left.toFixed(1);
  };
  return formatStatusTable([
    ["signed in", ...machines.map((machine) => machine.name)],
    ["claude", ...machines.map((machine) => machine.claude ? signedInCount(claude.rows, machine) : NO_ANSWER)],
    ["codex", ...machines.map((machine) => signedInCount(codex.rows, machine))],
    ["claude left", ...machines.map((machine) => machine.claude ? left(claude, machine) : NO_ANSWER)],
    ["codex left", ...machines.map((machine) => left(codex, machine))],
    ["agy grants", ...machines.map(agyGrantCount)],
  ]);
}

// Usage columns with no reading on any account (the Opus pair, today) only add width.
function dropEmptyColumns(table, from) {
  const keep = table[0].map((_, index) => index < from
    || table.slice(1).some((row) => row[index] !== undefined && row[index] !== "" && row[index] !== "--"));
  return table.map((row) => row.filter((_, index) => keep[index]));
}

// Spend is an account-wide observation from any machine. The general status
// can still have its cached reading when the dedicated Claude status failed.
function claudeExtraUsageByLabel(machines, nowMs) {
  const readings = new Map();
  for (const machine of machines) {
    if (machine.error) continue;
    const general = machine.view?.accounts?.filter((account) => account.provider === ANTHROPIC_PROVIDER) ?? [];
    for (const account of [...(machine.claude?.accounts ?? []), ...general]) {
      const usage = recentClaudeUsageMoney({
        ...account.usage,
        extraUsageObservedAtMs: account.usage?.extraUsageObservedAtMs ?? observedAt(account.usage, account),
      }, nowMs);
      if (account.label && usage.extraUsage && usage.extraUsageObservedAtMs > (readings.get(account.label)?.extraUsageObservedAtMs ?? 0)) {
        readings.set(account.label, usage);
      }
    }
  }
  return readings;
}

function claudeRows(machines, nowMs) {
  const extraUsageByLabel = claudeExtraUsageByLabel(machines, nowMs);
  const labels = new Map(collectByLabel(machines, (machine) => machine.claude?.accounts ?? []));
  for (const label of extraUsageByLabel.keys()) {
    if (!labels.has(label)) labels.set(label, new Map());
  }
  return [...labels.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([label, byMachine]) => {
    const entries = [...byMachine.entries()].map(([machine, account]) => ({
      machine,
      account: withWindows(account),
      status: describeClaudeOperatorState(account, nowMs).status,
    }));
    const signedIn = entries.filter((entry) => CLAUDE_SIGNED_IN.has(entry.status));
    const local = freshest(signedIn, nowMs);
    // Provider balances can be newer on a Mac whose local login lapsed.
    // Keep login state and measurement independent, including across failures.
    const readings = entries.filter(({ account }) => account.usage.ok === true);
    const best = freshest(readings.filter(({ account }) =>
      Number.isFinite(findOverallWeeklyWindow(account.usage)?.usedPercent)), nowMs)
      ?? freshest(readings, nowMs) ?? local ?? entries[0];
    const status = signedIn.length > 0
      ? describeClaudeOperatorState(local?.account ?? signedIn[0].account, nowMs).status
      : CLAUDE_UNSIGNED_ORDER.find((candidate) => entries.some((entry) => entry.status === candidate)) ?? "UNKNOWN";
    const cells = Object.fromEntries(machines.map((machine) => [
      machine.name,
      machine.error ? NO_ANSWER : byMachine.has(machine.name) ? claudeCell(entries.find((entry) => entry.machine === machine.name).status) : "-",
    ]));
    const unread = { provider: ANTHROPIC_PROVIDER, ok: false, windows: [] };
    const account = best?.account ?? { label, countsTowardPool: false, usage: unread };
    const future = observedAt(account.usage, account) > nowMs;
    return {
      label, status, on: signedIn.length, cells,
      account: {
        ...(local?.account ?? account),
        subscriptionType: account.subscriptionType, rateLimitTier: account.rateLimitTier,
        usageObservedAtMs: future ? null : account.usageObservedAtMs,
        source: account.source,
        usage: { ...(future ? unread : account.usage), ...(extraUsageByLabel.get(label) ?? projectClaudeUsageMoney(null)) },
      },
    };
  });
}

function renderClaude(machines, rows, answered, nowMs, columns, pool) {
  pool ??= summarizePoolCapacity(columns.entries, nowMs);
  const count = (status) => rows.filter((row) => row.status === status).length;
  const unsigned = count("NOT SIGNED IN");
  const table = [
    ["account", "status", "on", "plan", ...columns.headers, "machines"],
    ...rows.map((row) => [
      row.label,
      row.status,
      `${row.on}/${answered}`,
      formatClaudePlan(row.account),
      ...columns.values(row.account),
      machinesCell(row, machines),
    ]),
  ];
  if (rows.length > 0) table.push(["pool", "--", "--", "--", ...columns.poolValues(pool), ""]);
  const otherStates = ["NO ROUTE", "PROXY DOWN", "PROXY STARTING", "PROXY UNKNOWN", "PROXY ERROR"]
    .filter((status) => count(status)).map((status) => `${count(status)} ${status.toLowerCase()} · `).join("");
  return [
    `CLAUDE: ${rows.length} accounts · ${otherStates}${count("READY")} ready · ${count("LIMITED")} limited · ${count("IN USE")} in use · `
      + `${unsigned ? `${unsigned} not signed in anywhere · ` : ""}${count("NEEDS YOU")} needs you · ${count("UNKNOWN")} unknown`,
    coverageLine(rows, answered),
    ...formatStatusTable(dropEmptyColumns(table, 4)),
    ...formatPoolCapacityLines(pool, { ...columns.poolOptions, now: nowMs }),
    ...formatClaudeExtraUsageLines(rows.map(({ account }) => ({
      label: account.label,
      money: resolveAccountMoney({ provider: ANTHROPIC_PROVIDER }, account.usage),
    }))),
  ];
}

function codexRows(machines, nowMs) {
  const codexAccounts = (machine) => (Array.isArray(machine.view?.accounts) ? machine.view.accounts : [])
    .filter((account) => account?.provider === OPENAI_CODEX_PROVIDER);
  return collectByLabel(machines, codexAccounts).map(([label, byMachine]) => {
    // Do not mix a legacy workspace-only observation into a bound seat
    // during a rolling fleet upgrade.
    const memberBinding = [...byMachine.values()].find(a => a.memberBinding)?.memberBinding;
    if (memberBinding) for (const [machine, account] of byMachine) {
      if (account.memberBinding !== memberBinding) byMachine.delete(machine);
    }
    const entries = [...byMachine.entries()].map(([machine, account]) => ({
      machine,
      account,
      status: typeof account?.operator?.status === "string" ? account.operator.status : "unknown",
    }));
    const signedIn = entries.filter((entry) => isCodexSignedIn(entry.status));
    const readings = entries.filter(({ account }) => hasCodexUsageObservation(account.usage));
    const best = freshest(readings, nowMs) ?? signedIn[0] ?? entries[0];
    const usage = projectUsage(observedAt(best.account.usage, best.account) > nowMs ? null : {
      ...best.account.usage,
      observedAtMs: observedAt(best.account.usage, best.account),
    }, OPENAI_CODEX_PROVIDER);
    if (usage?.credits?.hasCredits === true && !usage.credits.balanceVisible) {
      const visible = freshest(
        readings.filter(({ account }) => account.usage?.credits?.balanceVisible === true
          && Number.isFinite(Number(account.usage.credits.balance))),
        nowMs,
      );
      if (visible) {
        usage.credits = {
          ...usage.credits,
          balance: visible.account.usage.credits.balance,
          balanceVisible: true,
        };
      }
    }
    const account = {
      label,
      provider: OPENAI_CODEX_PROVIDER,
      plan: normalizeCodexPlan(best.account.plan),
      ...(memberBinding ? { memberBinding } : {}),
      usage,
    };
    const latest = readCodexCreditBalance(usage);
    const previousCreditBalance = previousCodexCreditBalance(latest, readings.flatMap(({ account }) => [
      readCodexCreditBalance(account.usage, observedAt(account.usage, account)),
      account.previousCreditBalance,
    ]));
    const money = resolveAccountMoney(account, usage);
    account.money = withCodexCreditSpend({ usage, money, previousCreditBalance });
    const state = money.state;
    const readyStatus = state === "credits" || state === "limited" ? state : "ready";
    const status = signedIn.length > 0 ? readyStatus
      : entries.some((entry) => entry.status === "reauth") ? "reauth"
        : entries.find((entry) => entry.status !== "blocked")?.status ?? "blocked";
    account.operator = { status };
    const cells = Object.fromEntries(machines.map((machine) => [
      machine.name,
      machine.error ? NO_ANSWER : byMachine.has(machine.name) ? codexCell(entries.find((entry) => entry.machine === machine.name)) : "-",
    ]));
    const operators = Object.fromEntries(entries.map(({ machine, account, status }) => [
      machine, { status, eligible: account.operator?.eligible === true, lock: account.lock?.status ?? "unknown" },
    ]));
    return { label, status, on: Object.values(cells).filter((cell) => cell === "✓").length, account, cells, operators };
  });
}

function renderCodex(machines, { rows, pool, poolOptions }, answered, nowMs) {
  const table = [
    ["account", "st", "on", "plan", "5h_used", "5h_in", "wk_used", "wk_in", "flags", "machines"],
    ...rows.map((row) => [
      row.label,
      formatCodexStatus(row.status),
      `${row.on}/${answered}`,
      row.account.plan || "--",
      formatStatusAccountUsedCell(row.account.usage, findCodexSessionWindow),
      formatStatusAccountResetCell(row.account.usage, findCodexSessionWindow, nowMs),
      formatStatusAccountUsedCell(row.account.usage, findCodexWeekWindow),
      formatStatusAccountResetCell(row.account.usage, findCodexWeekWindow, nowMs),
      [buildStatusAccountFlags(row.account),
        ...(!isCodexSignedIn(row.status) && row.account.money.state === "credits" ? ["last reading on credits"] : []),
        ...(!isCodexSignedIn(row.status) && row.account.money.state === "limited" ? ["last reading at a limit"] : []),
        ...(!row.account.money.credits && (row.account.usage.ok || row.account.usage.observedAtMs > 0)
          ? ["credits not reported"] : []),
      ].join(" "),
      machinesCell(row, machines),
    ]),
  ];
  if (rows.length > 0) {
    const week = pool.measured > 0 ? `${Math.round(100 * pool.used / pool.capacity)}%` : "--";
    table.push(["pool", "--", "--", "--", "--", "--", week, formatStatusDeltaMsCell(pool.halfBackMs), "--", ""]);
  }
  const resetCredits = rows.filter((row) => row.on > 0).map((row) => row.account.usage.resetCreditsAvailable)
    .filter((count) => Number.isInteger(count) && count >= 0);
  const withResetCredits = resetCredits.filter((count) => count > 0).length;
  const { ready, limited, credits } = pool.counts;
  return [
    `CODEX: ${rows.length} accounts · ${ready} ready · ${credits} on credits · ${limited} at a limit · ${rows.filter((row) => row.on === 0).length} not signed in anywhere`,
    coverageLine(rows, answered),
    ...formatStatusTable(table),
    ...formatPoolCapacityLines(pool, poolOptions),
    ...(resetCredits.length > 0 ? [
      `Reset credits unused: ${resetCredits.reduce((sum, count) => sum + count, 0)} on ${withResetCredits} ${withResetCredits === 1 ? "account" : "accounts"}`,
    ] : []),
    ...rows.flatMap(({ account }) => account.money.credits ? [`${account.label}: ${formatCodexCreditsLine(account)}`] : []),
  ];
}

function parseAgyMachines(reports) {
  return reports.map((machine) => ({ ...machine, agy: parseAgyStatusReport(machine.view?.agy) }));
}

function agyRows(machines, nowMs) {
  return collectByLabel(machines, (machine) => machine.agy?.connections ?? []).map(([label, byMachine]) => {
    const key = [...byMachine.values()].filter(connection => connection.kind === "api-key")
      .sort((a, b) => (b.reading?.readAt ?? "").localeCompare(a.reading?.readAt ?? ""))[0];
    if (key) return { label, byMachine, observation: null, kind: key.kind, provider: key.provider, reading: key.reading, room: key.room };
    const readings = [...byMachine.values()].map(({ observation }) => observation)
      .filter((observation) => observation?.observedAtMs <= nowMs)
      .sort((a, b) => b.observedAtMs - a.observedAtMs);
    const latest = readings[0];
    // An older client or a temporarily unavailable plan source can still
    // supply the freshest quota. Keep a verified plan from the same window.
    const planTime = r => r.planObservedAtMs ?? r.observedAtMs;
    const best = readings.filter(r => r.plan).sort((a, b) => planTime(b) - planTime(a))[0];
    let observation = latest ?? null;
    if (best && (latest.plan || latest.observedAtMs - planTime(best) < AGY_STATUS_STALE_MS)) {
      const { planObservedAtMs, tier: _previousTier, ...quota } = latest;
      const at = planTime(best);
      const tier = best.plan === "Ultra" ? best.tier ?? readings.find(r => r.plan === "Ultra" && r.tier)?.tier : null;
      observation = { ...quota, plan: best.plan, ...(tier ? { tier } : {}), ...(at < latest.observedAtMs ? { planObservedAtMs: at } : {}) };
    }
    if (observation && observation.plan) {
      const weekly = weeklyWindow(observation);
      const compatible = readings.filter(r => (r.tier ?? r.plan) === (observation.tier ?? observation.plan)
        && weeklyWindow(r)?.resetAtMs === weekly?.resetAtMs && weekly?.resetAtMs > observation.observedAtMs
        && !weekly.disabled && Number.isFinite(weekly.remainingFraction));
      // Choose independently for each window. A fresh partial rate with
      // minutes of history must not displace one that measured most of it.
      for (const [field, { windowMs }] of Object.entries(AGY_PACE_FIELDS)) {
        const windowStart = nowMs - windowMs;
        const inWindow = (pace) => pace.observedAtMs > windowStart;
        const fresh = (pace) => nowMs - pace.observedAtMs <= PACE_MAX_AGE_MS;
        const partialHours = (pace) => fresh(pace) && pace.complete !== true
          ? Math.min(pace.hours, Math.max(0, (pace.observedAtMs - windowStart) / HOUR_MS)) : 0;
        const candidates = compatible.map(r => r[field])
          .filter(Boolean)
          .sort((a, b) => Number(inWindow(b)) - Number(inWindow(a))
            || Number(fresh(b)) - Number(fresh(a))
            || Number(b.complete === true) - Number(a.complete === true)
            || partialHours(b) - partialHours(a)
            || b.observedAtMs - a.observedAtMs);
        if (candidates.length) observation[field] = candidates[0];
        else delete observation[field];
      }
    }
    const historyFailed = [...byMachine.values()].some(row => row.historyFailed)
      && !Object.keys(AGY_PACE_FIELDS).some(field => observation?.[field]);
    return { label, byMachine, observation, ...(historyFailed ? { historyFailed } : {}) };
  });
}

function agyMachineConnection({ name, agy }, byMachine) {
  const local = byMachine.get(name);
  const status = local?.status ?? (agy.localState === "available" ? "not-enrolled" : "unknown");
  const availability = local?.kind === "api-key" ? local.availability : agy.runtime === "unsupported" ? "unsupported"
    : local?.availability ?? (local ? undefined : status);
  return { status, ...(availability ? { availability } : {}), ...(local?.route ? { route: local.route } : {}) };
}

function clusterApiBudgetPool(machines) {
  // With equal spend timestamps, prefer live budget settings over an offline
  // copy of the same reading, then prefer the later report.
  const reporting = machines.filter(({ error }) => !error).toSorted((a, b) =>
    Number(b.view?.redis?.status === "live") - Number(a.view?.redis?.status === "live")
      || (b.view?.nowMs ?? 0) - (a.view?.nowMs ?? 0));
  const byAccount = new Map();
  let consoleBalance = null;
  const geminiBalances = Object.create(null);
  for (const { view } of reporting) {
    const reading = projectConsoleBalance(view?.pools?.apiKeys?.console?.anthropic);
    if (reading && (!consoleBalance || reading.readAt > consoleBalance.readAt)) consoleBalance = reading;
    for (const [billingAccount, gemini] of Object.entries(projectGeminiBalances(view?.pools?.apiKeys?.console?.gemini))) {
      if (!geminiBalances[billingAccount] || gemini.readAt > geminiBalances[billingAccount].readAt) geminiBalances[billingAccount] = gemini;
    }
    for (const value of view?.accounts ?? []) {
      const account = projectApiBudgetAccount(value);
      if (!account) continue;
      const id = `${account.provider}:${account.label}`;
      const previous = byAccount.get(id);
      const readAt = value => value.reading?.readAt ?? value.money.budget.readAt ?? "";
      if (!previous || readAt(account) > readAt(previous)) {
        byAccount.set(id, account);
      }
    }
  }
  const accounts = [...byAccount.values()].map(account => account.provider === GEMINI_API_PROVIDER
    ? projectApiBudgetAccount({ ...account, reading: geminiBalances[account.billingAccount] }) : account);
  return buildApiBudgetPool(accounts.sort((a, b) =>
    a.label.localeCompare(b.label) || a.provider.localeCompare(b.provider)), "every machine", consoleBalance, geminiBalances);
}

// The pools `aim status --json` reports for one machine, built here from every
// machine's freshest reading of each account. A machine whose own logins have
// lapsed cannot read usage and reports days-old figures as its pool, so this is
// the one to show or act on (see buildStatusPool). `readings` marks it.
export function buildClusterPools(machines, { nowMs = Date.now() } = {}) {
  const claudeAccounts = claudeRows(machines, nowMs).map((row) => row.account);
  const codex = codexRows(machines, nowMs);
  const claudePool = buildClaudeStatusAccountTable({ accounts: claudeAccounts, checkedAtMs: nowMs }).pool;
  const codexPool = buildStatusAccountTable(codex.map(({ account }) => account), nowMs, { codex: true }).pool;
  codexPool.accountRows.forEach((row, index) => {
    row.usage = codex[index].account.usage;
    row.machines = codex[index].operators;
  });
  const everyMachine = (pool) => ({ ...pool, readings: "every machine" });
  const reportingAgy = parseAgyMachines(machines).filter((machine) => !machine.error && machine.agy);
  return {
    claude: everyMachine(claudePool),
    codex: everyMachine(codexPool),
    apiKeys: clusterApiBudgetPool(machines),
    agy: everyMachine(withAgyPoolSummary(agyRows(reportingAgy, nowMs).map(({ byMachine, ...row }) => ({
      ...row,
      money: resolveAccountMoney(null, null),
      machines: Object.fromEntries(reportingAgy.map((machine) => (
        [machine.name, agyMachineConnection(machine, byMachine)]
      ))),
    })), nowMs)),
  };
}

const AGY_MACHINE_MARKS = { ready: "", "needs-sign-in": "!", "not-enrolled": "-", "invalid-state": "?" };

function agyMachineAvailability(machines, byMachine) {
  const groups = new Map();
  for (const machine of machines) {
    const availability = formatAgyAvailability(agyMachineConnection(machine, byMachine));
    if (!groups.has(availability)) groups.set(availability, []);
    groups.get(availability).push(machine.name);
  }
  return [...groups.entries()].map(([availability, names]) => `${availability} ${names.join(", ")}`).join(" · ") || "--";
}

function renderAgy(reportingAgy, nowMs) {
  const reporterMachines = reportingAgy.filter((machine) => machine.agy.localState === "available");
  const rows = agyRows(reportingAgy, nowMs);
  const hasAvailability = reportingAgy.some(({ agy }) => agy.connections.some((connection) => connection.availability));
  const quota = agyUsageColumns(rows, nowMs);
  const showUsage = hasAvailability || rows.some((row) => row.observation);
  const lines = [`ANTIGRAVITY: ${rows.length} ${rows.length === 1 ? "connection" : "connections"}${quota.hasQuota ? "" : " · quota unavailable"}`];
  if (rows.length === 0) return lines;
  const table = [
    ["account", "local grants", hasAvailability ? "grant on" : "machines",
      ...(showUsage ? quota.headers : []), ...(hasAvailability ? ["availability by machine"] : [])],
    ...rows.map(({ label, byMachine, observation, kind, room, reading }) => {
      const states = reporterMachines.map(({ name }) => [name, byMachine.get(name)?.status ?? "not-enrolled"]);
      const grants = states.filter(([, state]) => state === "ready").map(([name]) => name);
      const known = states.filter(([, state]) => state !== "invalid-state").length;
      const grantMachines = hasAvailability ? grants : states.map(([name, state]) => `${name}${AGY_MACHINE_MARKS[state]}`);
      return [label, kind === "api-key" ? "API key" : `${grants.length}/${known}`, kind === "api-key" ? formatAgyKeyReading({ room, reading }, nowMs) : grantMachines.join(", ") || "--",
        ...(showUsage ? quota.values({ observation }) : []),
        ...(hasAvailability ? [agyMachineAvailability(reportingAgy, byMachine)] : [])];
    }),
  ];
  lines.push("local grants: grant files present / machines with known grant state");
  if (!hasAvailability) lines.push("machines: name has a grant file · name! sign-in required · name- not enrolled · name? invalid local state");
  lines.push(...formatStatusTable(table));
  for (const { label } of rows) {
    for (const { view } of reportingAgy) {
      if (!Array.isArray(view.accountNotes)) continue;
      const record = view.accountNotes.find((entry) => entry?.provider === "antigravity" && entry.label === label && typeof entry.note === "string");
      if (!record) continue;
      lines.push(formatAccountNote(record));
      break;
    }
  }
  return lines;
}

export function renderClusterStatusText(reports, { nowMs = Date.now(), pools } = {}) {
  const machines = parseAgyMachines(reports);
  const answered = machines.filter((machine) => !machine.error);
  const failed = machines.filter((machine) => machine.error);
  const claudeMachines = answered.filter((machine) => machine.claude);
  const claudeUnavailable = answered.filter((machine) => !machine.claude);
  const reportingAgy = answered.filter((machine) => machine.agy);
  const claude = claudeRows(machines, nowMs);
  const codex = codexRows(machines, nowMs).filter(({ account, status }) =>
    status !== "blocked" || account.money.credits || account.money.state === "limited");
  const columns = usageColumns(claude.map((row) => row.account), nowMs);
  const claudePool = { rows: claude, entries: columns.entries };
  const codexPool = { rows: codex, ...buildStatusAccountTable(codex.map(({ account }) => account), nowMs, { codex: true }) };
  if (pools) codexPool.pool = pools.codex;
  const apiKeys = renderApiBudgetStatusLines(clusterApiBudgetPool(machines), nowMs);
  const lines = [
    `AIM CLUSTER: ${answered.length} of ${machines.length} machines answered`
      + (failed.length ? ` · ${failed.map((machine) => `${machine.name}: ${machine.error}`).join(" · ")}` : ""),
    ...machineGrid(machines, claudePool, codexPool, nowMs),
    LEGEND,
    "agy grants: local grant files · * unsupported platform · old older AIM · ? unknown · x no machine status",
    "",
    ...renderClaude(claudeMachines, claude, claudeMachines.length, nowMs, columns, pools?.claude),
    ...(claudeUnavailable.length ? [`Claude status unavailable: ${claudeUnavailable.map(({ name }) => name).join(", ")}`] : []),
    "",
    ...renderCodex(machines, codexPool, answered.length, nowMs),
    ...(reportingAgy.length ? ["", ...renderAgy(reportingAgy, nowMs), ...formatPoolPaceLines(pools?.agy ?? {}, nowMs)] : []),
    ...(apiKeys.length ? ["", ...apiKeys] : []),
  ];
  return `${lines.join("\n")}\n`;
}
