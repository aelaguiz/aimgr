import { normalizeBrowserBindingMode, normalizeInteractiveOAuthMode } from "../browser/bindings.js";
import { ANTHROPIC_API_PROVIDER, GEMINI_API_PROVIDER, BROWSER_MODE_AGENT_BROWSER, BROWSER_MODE_AIM_PROFILE, BROWSER_MODE_CHROME_PROFILE, OPENAI_CODEX_PROVIDER, REAUTH_MODE_BROWSER_MANAGED, REAUTH_MODE_MANUAL_CALLBACK, REAUTH_MODE_NATIVE_CLAUDE } from "../core/constants.js";
import { normalizeLabel } from "../core/normalize.js";
import { formatDurationRough, parseExpiresAtToMs } from "../core/time.js";
import { GEMINI_CREDIT_TEXT } from "../pool/gemini-credit.js";
import { findCodexSessionWindow, findCodexWeekWindow, isCodexPlanLimitReached } from "../pool/money.js";
import { formatAccountNote } from "./account-notes.js";
import { AGY_GRANT_STATE_TEXT, AGY_STATUS_STALE_MS } from "./agy-view.js";
import { CLAUDE_PLANNING_MULTIPLIER, claudePlanningMultiplier, summarizePoolPaces } from "./pool-pace.js";

// Measured from fleet transcripts: Claude 2026-11-24 (Max 20x = 1, Team = 0.46), Codex promax/pro 2026-11-25,
// Codex team 2026-12-04 (M5 rollout 01a24281: 66,001 weighted tok/% across 7% week
// vs 1,701 Dec 3-4 fleet promax sessions at 735,383 weighted tok/% -> 0.090).
// psbrain: pods/executive/cfo/work/2026-11-25-aim-pool-capacity-view/
// Codex Business Premium (self_serve_business_prolite) is the $100 tier, one fifth of
// Pro Max, per Amir 2026-12-17 (#pod-leads). Not yet measured from transcripts.
export const CLAUDE_MEASURED_WEEK_WEIGHTS = Object.freeze({ max_20x: 1, team: 0.46 });

export const PLAN_WEEK_WEIGHTS = Object.freeze({
  claude: Object.freeze(Object.fromEntries(Object.entries(CLAUDE_MEASURED_WEEK_WEIGHTS)
    .map(([plan, weight]) => [plan, weight * CLAUDE_PLANNING_MULTIPLIER]))),
  codex: Object.freeze({ promax: 1, pro: 0.46, team: 0.09, self_serve_business_prolite: 0.2 }),
});

export function claudePlanWeekWeights(nowMs) {
  return claudePlanningMultiplier(nowMs) > 1 ? PLAN_WEEK_WEIGHTS.claude : CLAUDE_MEASURED_WEEK_WEIGHTS;
}

export function formatClaudePoolWeightNote(entries, nowMs) {
  const weights = claudePlanWeekWeights(nowMs);
  const hasPlan = (planKey) => entries.some((entry) => entry.planKey === planKey);
  if (claudePlanningMultiplier(nowMs) === 1) return hasPlan("team") ? `a team account counts ${weights.team}` : "";
  return [
    hasPlan("max_20x") && `Max 20x counts ${weights.max_20x}`,
    hasPlan("team") && `Team counts ${weights.team}`,
  ].filter(Boolean).join(", ");
}

const HOUR_MS = 3_600_000;
const RETURN_HORIZONS = [["6h", 6], ["12h", 12], ["24h", 24], ["2d", 48], ["3d", 72], ["5d", 120]];

export function formatInteractiveLoginSummary(login) {
  const mode = normalizeInteractiveOAuthMode(login?.mode);
  if (mode === REAUTH_MODE_NATIVE_CLAUDE) {
    return REAUTH_MODE_NATIVE_CLAUDE;
  }
  if (mode === REAUTH_MODE_MANUAL_CALLBACK) {
    return "manual-callback";
  }
  const bindingMode = normalizeBrowserBindingMode(login?.binding?.mode);
  if (bindingMode === BROWSER_MODE_AIM_PROFILE) {
    return "aim-profile";
  }
  if (bindingMode === BROWSER_MODE_CHROME_PROFILE) {
    return "chrome-profile";
  }
  if (bindingMode === BROWSER_MODE_AGENT_BROWSER) {
    const session = String(login?.binding?.agentBrowserSession ?? "").trim();
    return session ? `agent-browser:${session}` : "agent-browser";
  }
  if (mode === REAUTH_MODE_BROWSER_MANAGED) {
    return "browser-managed";
  }
  return null;
}

export function formatStatusAccountExpiryCell(expiresIn) {
  const raw = String(expiresIn ?? "").trim();
  if (!raw || raw === "unknown") return "--";
  const expiredMatch = raw.match(/^expired \((.+)\)$/i);
  if (expiredMatch?.[1]) {
    return expiredMatch[1].trim();
  }
  return raw;
}

function statusWindow(usage, selector) {
  if (usage?.ok !== true) return null;
  const windows = Array.isArray(usage.windows) ? usage.windows : [];
  return typeof selector === "function" ? selector(windows) : windows[selector];
}

export function readStatusAccountUsedPercent(usage, selector) {
  const reading = statusWindow(usage, selector)?.usedPercent;
  const usedPercent = reading == null ? Number.NaN : Number(reading);
  return Number.isFinite(usedPercent) ? usedPercent : null;
}

export function formatStatusAccountUsedCell(usage, index) {
  const usedPercent = readStatusAccountUsedPercent(usage, index);
  if (!Number.isFinite(usedPercent)) return "--";
  return `${Math.round(usedPercent)}%`;
}

export function readStatusAccountResetCredits(usage) {
  const count = usage?.resetCreditsAvailable;
  return Number.isInteger(count) && count >= 0 ? count : null;
}

export function formatStatusDeltaMsCell(deltaMs) {
  if (!Number.isFinite(deltaMs)) return "--";
  const deltaHours = deltaMs / 3600000;
  if (deltaHours <= 0) return "0h";
  if (deltaHours >= 48) {
    return `${(deltaHours / 24).toFixed(1)}d`;
  }
  return `${deltaHours.toFixed(1)}h`;
}

export function readStatusAccountResetDeltaMs(usage, selector, now = Date.now()) {
  const resetAt = statusWindow(usage, selector)?.resetAt;
  if (resetAt == null) return null;
  const ms = typeof resetAt === "number" ? resetAt : Number(resetAt);
  if (!Number.isFinite(ms)) return null;
  return ms - now;
}

export function readStatusAccountExpiryDeltaMs(credentials, now = Date.now()) {
  const expiresAt = typeof credentials?.expiresAt === "string" ? credentials.expiresAt.trim() : "";
  const ms = parseExpiresAtToMs(expiresAt);
  if (!Number.isFinite(ms)) return null;
  return ms - now;
}

export function formatStatusAccountResetCell(usage, index, now = Date.now()) {
  return formatStatusDeltaMsCell(readStatusAccountResetDeltaMs(usage, index, now));
}

export function averageStatusNumbers(values, weights) {
  let total = 0;
  let totalWeight = 0;
  for (const [index, value] of values.entries()) {
    if (!Number.isFinite(value)) continue;
    const weight = weights?.[index] ?? 1;
    total += weight * value;
    totalWeight += weight;
  }
  return totalWeight > 0 ? total / totalWeight : null;
}

export function buildStatusPoolAccountTableRow(accounts, entries, summary, now) {
  const averageExpiryDeltaMs = averageStatusNumbers(
    accounts.map((account) => readStatusAccountExpiryDeltaMs(account?.credentials, now)),
  );
  const sessionUsedPercent = averageStatusNumbers(
    entries.map((entry) => entry.countsTowardPool === false ? null : entry.session?.usedPercent),
    entries.map((entry) => entry.sessionWeight ?? entry.weight),
  );

  return [
    "pool",
    "--",
    "--",
    "--",
    "--",
    Number.isFinite(averageExpiryDeltaMs) ? formatDurationRough(averageExpiryDeltaMs) : "--",
    Number.isFinite(sessionUsedPercent) ? `${Math.round(sessionUsedPercent)}%` : "--",
    "--",
    summary.measured > 0 ? `${Math.round(100 * summary.used / summary.capacity)}%` : "--",
    formatStatusDeltaMsCell(summary.halfBackMs),
    "--",
    "all",
    "--",
    "-",
  ];
}

export function summarizePoolCapacity(entries, now) {
  let measured = 0;
  let capacity = 0;
  let used = 0;
  let nearlyFull = 0;
  let held = 0;
  let open = 0;
  let nextOpenMs = null;
  let stale = 0;
  let awaitingResetReading = 0;
  let oldestAgeMs = 0;
  const unknownPlans = new Set();
  const resets = [];

  for (const { weight, planKey, knownPlan, week, session, observedAtMs, countsTowardPool } of entries) {
    if (countsTowardPool === false) continue;
    if (!knownPlan && planKey) unknownPlans.add(planKey);
    if (!Number.isFinite(week?.usedPercent) || !Number.isFinite(weight)) continue;
    measured += 1;
    capacity += weight;

    const resetInMs = Number.isFinite(week.resetAt) ? week.resetAt - now : null;
    // A scheduled refill is a projection. Keep the last observed balance
    // until the provider supplies a reading in the new period.
    const usedPercent = week.usedPercent;
    const expired = resetInMs !== null && resetInMs <= 0;
    if (expired) awaitingResetReading += 1;
    const accountUsed = weight * (usedPercent / 100);
    const accountLeft = weight - accountUsed;
    used += accountUsed;
    if (resetInMs > 0 && accountUsed > 0) {
      resets.push({ resetInMs, accountUsed });
    }

    if (usedPercent >= 95 && !expired) {
      nearlyFull += accountLeft;
    } else if (!expired && session?.usedPercent >= 100 && session.resetAt > now) {
      held += accountLeft;
      const opensInMs = session.resetAt - now;
      nextOpenMs = nextOpenMs === null ? opensInMs : Math.min(nextOpenMs, opensInMs);
    } else if (!expired) {
      open += accountLeft;
    }

    if (Number.isFinite(observedAtMs) && now - observedAtMs > HOUR_MS) {
      stale += 1;
      oldestAgeMs = Math.max(oldestAgeMs, now - observedAtMs);
    }
  }

  const returns = Object.fromEntries(RETURN_HORIZONS.map(([label, hours]) => [
    label,
    resets.reduce((total, { resetInMs, accountUsed }) => (
      resetInMs <= hours * HOUR_MS ? total + accountUsed : total
    ), 0),
  ]));
  let returned = 0;
  let halfBackMs = null;
  for (const { resetInMs, accountUsed } of resets.sort((a, b) => a.resetInMs - b.resetInMs)) {
    returned += accountUsed;
    if (returned >= used / 2) {
      halfBackMs = resetInMs;
      break;
    }
  }

  return {
    accounts: entries.length,
    measured,
    capacity,
    used,
    left: capacity - used,
    nearlyFull,
    held,
    open,
    nextOpenMs,
    returns,
    halfBackMs,
    stale,
    oldestAgeMs,
    ...(awaitingResetReading ? { awaitingResetReading } : {}),
    unknownPlans: [...unknownPlans],
  };
}

export function buildPoolAccountRow({ weight, knownPlan, week, session, fable, observedAtMs }, {
  label, status, plan, freeAtMs = null, resetCredits = null,
}) {
  const numberOrNull = (value) => Number.isFinite(value) ? value : null;
  return {
    label,
    status,
    plan,
    weight,
    ...(knownPlan === false && Number.isFinite(week?.usedPercent) ? { estimatedWeight: true } : {}),
    weekUsedPercent: numberOrNull(week?.usedPercent),
    weekResetAt: numberOrNull(week?.resetAt),
    sessionUsedPercent: numberOrNull(session?.usedPercent),
    sessionResetAt: numberOrNull(session?.resetAt),
    fableUsedPercent: numberOrNull(fable?.usedPercent),
    fableResetAt: numberOrNull(fable?.resetAt),
    freeAtMs,
    observedAtMs: numberOrNull(observedAtMs),
    resetCredits,
  };
}

export function formatClaudeExtraUsageLines(accounts) {
  const seats = accounts.flatMap(({ label, money }) => {
    const extra = money?.extraUsage;
    return extra && (extra.enabled || extra.used) ? [`${label}: ${extra.line}`] : [];
  });
  return seats.length > 0 ? [`Paid extra usage: ${seats.join(" · ")}`] : [];
}

// A pool is only as true as the readings under it, and a machine can read usage
// only for accounts whose login is current there. So a pool built from one
// machine's status is that machine's view, never the fleet's: on November 25,
// 2026 the M5, where 41 logins had lapsed, reported half the Claude pool left
// while every machine together reported a fifth. `readings` says which it is, so
// a consumer of the JSON can tell: "this machine" here, "every machine" from
// `aim cluster status --json` (buildClusterPools). Anything that shows or acts on
// how much of the pool is left reads the cluster one; `stale` and `oldestAgeMs`
// count the readings older than an hour.
export function buildStatusPool(entries, accountRows, now, { unit, weightNote, counts, fable = null, resetCredits = null }) {
  const { unknownPlans, ...summary } = summarizePoolCapacity(entries, now);
  return {
    pool: summarizePoolPaces({ unit, readings: "this machine", ...summary, counts, fable, resetCredits, accountRows },
      accountRows.filter((row) => row.countsTowardPool !== false), [], now),
    poolOptions: { weightNote, unknownPlans, now },
  };
}

export function formatPoolCapacityLines(summary, {
  unit = summary.unit, weightNote, excluded, excludedAccountCount = 0, unknownPlans = summary.unknownPlans ?? [], now,
}) {
  if (summary.measured === 0) return ["Pool: no weekly usage readings", ...formatPoolPaceLines(summary, now)];
  const units = (count) => count.toFixed(1);
  const percent = (count) => Math.round(100 * count / summary.capacity);
  const left = [
    units(summary.open) !== "0.0" && `${units(summary.open)} open now`,
    units(summary.held) !== "0.0" && `${units(summary.held)} behind a 5-hour limit (next opens in ${formatStatusDeltaMsCell(summary.nextOpenMs)})`,
    units(summary.nearlyFull) !== "0.0" && `${units(summary.nearlyFull)} on accounts 95% or more used`,
  ].filter(Boolean);
  const returns = RETURN_HORIZONS.map(([label]) => `${units(summary.returns[label])} in ${label}`);
  if (summary.halfBackMs !== null) {
    returns.push(`half of what's used within ${formatStatusDeltaMsCell(summary.halfBackMs)}`);
  }
  const lines = [
    `Pool: ${units(summary.capacity)} ${unit}${weightNote ? ` (${weightNote})` : ""} · ${units(summary.used)} used (${percent(summary.used)}%) · ${units(summary.left)} left (${percent(summary.left)}%)`,
    `Left: ${left.join(" · ") || "nothing"}`,
    `Comes back: ${returns.join(" · ")}`,
  ];
  lines.push(...formatPoolPaceLines(summary, now));
  if (summary.awaitingResetReading) {
    lines.push(`Last balance shown pending a reading after reset on ${summary.awaitingResetReading} of ${summary.measured} accounts.`);
  }
  if (summary.stale > 0) {
    lines.push(`Readings: ${summary.stale} of ${summary.measured} are over an hour old (oldest ${formatStatusDeltaMsCell(summary.oldestAgeMs)}), so the pool is at least this used; aim cluster status reads every machine.`);
  }
  const unmeasured = summary.accounts - summary.measured - excludedAccountCount;
  const notCounted = [
    unmeasured > 0 && `${unmeasured} ${unmeasured === 1 ? "account" : "accounts"} without a reading`,
    excluded,
  ].filter(Boolean);
  if (notCounted.length > 0) lines.push(`Not counted: ${notCounted.join(", ")}`);
  if (unknownPlans.length > 0) {
    lines.push(`Plans with no measured size, counted as 1: ${unknownPlans.join(", ")}`);
  }
  return lines;
}

export function formatPoolPaceLines(summary, now) {
  const lines = [];
  const coverage = (pace) => [
    pace.outsideWindowAccounts > 0 && `last known · latest observation ${formatStatusDeltaMsCell(now - pace.newestObservedAtMs)} ago`,
    pace.partial && `incomplete (${pace.coveredAccounts}/${pace.totalAccounts} measured, ${pace.incompleteAccounts} incomplete)`,
    pace.joinedAccounts > 0 && `${pace.joinedAccounts} joined`,
    pace.resetGapAccounts > 0 && `${pace.resetGapAccounts} unobserved resets`,
    pace.shortAccounts > 0 && `${pace.shortAccounts} short`,
    pace.staleAccounts > 0 && `${pace.staleAccounts} stale (oldest ${formatStatusDeltaMsCell(now - pace.oldestStaleObservedAtMs)} ago)`,
    pace.estimatedWeights && "estimated plan weights",
  ].filter(Boolean).map(label => ` · ${label}`).join("");
  for (const [field, hours] of [["pace", 1], ["pace4h", 4], ["pace24h", 24]]) {
    const pace = summary[field];
    if (!pace) {
      const previous = summary.lastKnownPace?.[field];
      if (previous) lines.push(`${hours}h pace unavailable · last measured ${previous.perDay.toFixed(2)} a day ${formatStatusDeltaMsCell(now - previous.newestObservedAtMs)} ago`);
      continue;
    }
    lines.push(`${hours}h pace: ${pace.perDay.toFixed(2)} a day${coverage(pace)}`);
  }
  if (summary.historyStatus === "unavailable" || summary.historyStatus === "partial") {
    lines.push(`Pace history unavailable for ${summary.paceQuality.pace4h.historyFailedAccounts} accounts.`);
  }
  const forecast = (pace) => {
    if (!pace || pace.forecastComputed === false) return "unavailable";
    const date = pace.lastsUntilMs === null ? "at least 7 days"
      : `in ${formatStatusDeltaMsCell(pace.lastsUntilMs - now)} at the earliest`;
    return `${date}${pace.partial ? " at measured use" : ""}${coverage(pace)}`;
  };
  // Other window projections remain in JSON for compatibility. The forecast
  // shown in status always uses the unrounded four-hour rate.
  if (lines.length) lines.push(`Runs out at the 4-hour pace: ${forecast(summary.pace4h)}`);
  if (Number.isFinite(summary.pace4h?.daysWithoutRefills)) {
    lines.push(`Without refills at the same pace: ${summary.pace4h.daysWithoutRefills.toFixed(1)} days`);
  }
  for (const plan of summary.planPaces ?? []) {
    if (plan.pace4h) lines.push(`  ${plan.plan}: ${plan.left.toFixed(2)} plan weeks left · ${plan.pace4h.perDay.toFixed(2)} a day · ${forecast(plan.pace4h)}`);
  }
  return lines;
}

export function buildStatusAccountFlags(account) {
  const flags = [];
  const detailReason = String(account?.operator?.detailReason ?? "").trim();
  if (account?.authorityImport?.dirtyLocal === true) {
    flags.push("dirty_authority");
  }
  if (detailReason === "missing_browser" || detailReason === "binding_missing_for_future_reauth") {
    flags.push("missing_browser");
  } else if (detailReason && detailReason !== "manual_mode" && detailReason !== "native_claude") {
    flags.push(detailReason);
  }

  if (account?.usage?.ok === true) {
    const windows = Array.isArray(account.usage.windows) ? account.usage.windows : [];
    if (account?.provider === OPENAI_CODEX_PROVIDER) {
      if (isCodexPlanLimitReached(account.usage) && !isCodexPlanLimitReached(account.usage, 100)) flags.push("local_reserve");
      if (Number(findCodexSessionWindow(windows)?.usedPercent) >= 100) flags.push("5h_full");
      if (Number(findCodexWeekWindow(windows)?.usedPercent) >= 100) {
        flags.push("week_full");
      }
    } else {
      if (Number(windows[0]?.usedPercent) >= 100) {
        flags.push("5h_full");
      }
      if (Number(windows[1]?.usedPercent) >= 100) {
        flags.push("week_full");
      }
    }
  }

  return flags.length > 0 ? flags.join(",") : "-";
}

export function formatCodexStatus(status) {
  return status === "credits" ? "on credits" : status;
}

export function isCodexSignedIn(status) {
  return status === "ready" || status === "credits" || status === "limited";
}

// Keep the timestamp of hidden observations too. A later visible balance
// cannot establish a rate across a reading whose login did not show it.
export function readCodexCreditBalance(usage, observedAtMs = usage?.observedAtMs ?? usage?.usageObservedAtMs) {
  if (!Number.isFinite(observedAtMs) || observedAtMs <= 0) return null;
  const balance = usage?.credits?.balanceVisible === true ? usage.credits.balance : null;
  return { observedAtMs, balance: Number.isFinite(balance) ? balance : null };
}

export function previousCodexCreditBalance(current, candidates) {
  if (!current) return null;
  return candidates.reduce((best, reading) => (
    Number.isFinite(reading?.observedAtMs) && reading.observedAtMs > 0
      && reading.observedAtMs < current.observedAtMs
      && (!best || reading.observedAtMs > best.observedAtMs)
      ? { observedAtMs: reading.observedAtMs, balance: Number.isFinite(reading.balance) ? reading.balance : null }
      : best
  ), null);
}

export function withCodexCreditSpend(account) {
  const { usage, money, previousCreditBalance } = account;
  const latest = readCodexCreditBalance(usage);
  const previous = previousCodexCreditBalance(latest, [previousCreditBalance]);
  if (money?.kind !== "workspace_credits" || !Number.isFinite(latest?.balance)
      || !Number.isFinite(previous?.balance) || latest.balance >= previous.balance) return money;
  const hours = (latest.observedAtMs - previous.observedAtMs) / HOUR_MS;
  const spendPerDay = (previous.balance - latest.balance) * 24 / hours;
  if (!Number.isFinite(spendPerDay) || spendPerDay <= 0) return money;
  const daysLeft = latest.balance > 0 ? latest.balance / spendPerDay : 0;
  const runsOutAtMs = Math.round(latest.observedAtMs + daysLeft * 24 * HOUR_MS);
  return {
    ...money,
    credits: { ...money.credits, spendPerDay, spendObservedHours: hours, daysLeft, runsOutAtMs },
  };
}

export function formatCodexCreditsLine({ usage, money }) {
  const line = money?.credits?.line ?? (usage?.ok || usage?.observedAtMs > 0 ? "credits not reported" : null);
  const { spendPerDay, spendObservedHours } = money?.credits ?? {};
  return line && Number.isFinite(spendPerDay) && Number.isFinite(spendObservedHours)
    ? `${line} · ${Math.round(spendPerDay).toLocaleString("en-US")} credits/day over ${Number(spendObservedHours.toFixed(1))}h`
    : line;
}

export function formatStatusTable(rows) {
  const normalizedRows = Array.isArray(rows) ? rows : [];
  if (normalizedRows.length === 0) return [];
  const widths = normalizedRows[0].map((header, index) => (
    normalizedRows.reduce((max, row) => Math.max(max, String(row[index] ?? "").length), String(header ?? "").length)
  ));
  return normalizedRows.map((row) => (
    row
      .map((value, index) => String(value ?? "").padEnd(widths[index]))
      .join("  ")
      .trimEnd()
  ));
}

const API_PROVIDER_LABELS = {
  anthropic: "Claude API keys",
  gemini: "Gemini API keys",
  openai: "Codex API keys",
};

export function buildApiBudgetPool(accounts, readings, consoleBalance, geminiBalances) {
  const accountRows = accounts.filter(({ money }) => money?.kind === "api_budget").map((account) => {
    const { label, provider, scopeType, scopeId, keyHint, error, money } = account;
    const { dollars: budget, ...spend } = money.budget;
    return {
      label,
      provider,
      target: provider === ANTHROPIC_API_PROVIDER ? "claude" : provider === GEMINI_API_PROVIDER ? "agy" : "codex",
      status: money.state,
      operatorStatus: account.operator.status,
      budget,
      ...spend,
      ...(provider === GEMINI_API_PROVIDER ? { rotation: true, ...account.reading, provider,
        billingAccount: account.billingAccount, reading: structuredClone(account.reading), ...(account.credit ? { credit: account.credit } : {}) } : {}),
      scopeType,
      scopeId,
      keyHint,
      error,
      money: structuredClone(money),
    };
  });
  const gemini = Object.fromEntries(Object.entries(geminiBalances ?? {}).filter(([, reading]) => reading));
  const console = { ...(consoleBalance ? { anthropic: consoleBalance } : {}), ...(Object.keys(gemini).length ? { gemini } : {}) };
  function totals(accountRows, console) {
    const count = (state) => accountRows.filter(({ status }) => status === state).length;
    const sum = (field) => {
      const amounts = accountRows.map((row) => row[field]).filter(Number.isFinite);
      if (amounts.length === 0 && accountRows.length > 0) return null;
      return amounts.reduce((total, amount) => total + amount, 0);
    };
    return {
      unit: "USD",
      readings,
      accounts: accountRows.length,
      ready: count("ready"),
      budgetSpent: count("budget_spent"),
      unavailable: count("unavailable") + count("limited"),
      totalBudget: accountRows.length ? sum("budget") : null,
      totalSpent: sum("spent"),
      totalLeft: accountRows.length ? sum("left") : null,
      totalSpendPerDay: sum("spendPerDay"),
      totalSpentLast24h: accountRows.length ? sum("spentLast24h") : null,
      console,
    };
  }
  const providers = {};
  for (const [provider, label] of Object.entries(API_PROVIDER_LABELS)) {
    const rows = accountRows.filter(row => row.provider === `${provider}-api`);
    if (rows.length) providers[provider] = {
      ...totals(rows, console[provider] ? { [provider]: structuredClone(console[provider]) } : {}), label,
    };
  }
  return { ...totals(accountRows, console), accountRows, providers };
}

const API_BUDGET_DOLLARS = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function renderApiBudgetStatusLines(pool, now) {
  if (!pool) return [];
  return Object.entries(API_PROVIDER_LABELS).flatMap(([provider, label]) => {
    const accountRows = pool.accountRows.filter(row => row.provider === `${provider}-api`);
    const reading = pool.console?.[provider];
    if (!accountRows.length && (provider !== "anthropic" || !reading)) return [];
    return renderApiProviderLines({ accounts: accountRows.length, accountRows }, provider, label, reading, now);
  });
}

function renderApiProviderLines(pool, provider, label, consoleBalance, now) {
  if (!pool?.accounts && !consoleBalance) return [];
  const usd = (amount) => Number.isFinite(amount) ? API_BUDGET_DOLLARS.format(amount) : "--";
  const readTime = ({ readAt, readOn }) => `read ${formatDurationRough(Math.max(0, now - Date.parse(readAt)))} ago on ${readOn}`;
  const credit = provider === "anthropic" && consoleBalance
    ? `${usd(consoleBalance.balance)} left, ${readTime(consoleBalance)}` : "unread";
  const gemini = provider === "gemini" ? Object.entries(consoleBalance ?? {}) : [];
  const showProviderLimit = pool.accountRows.some((row) => Number.isFinite(row.providerLimit));
  const showMayGoPast = pool.accountRows.some((row) => row.mayGoPast);
  return [
    `${label.toUpperCase()} (${pool.accounts})`,
    ...(provider === "anthropic" ? [`Anthropic credit (Console): ${credit}`] : provider === "gemini" ? [
      ...(gemini.length ? gemini.map(([billingAccount, reading]) =>
        `Gemini (AI Studio, ${billingAccount}): ${usd(reading.eligibleCredits)} eligible GCP credits, ${usd(reading.monthSpent)} of ${usd(reading.tierCap)} monthly billing tier cap, ${readTime(reading)}`)
        : ["Gemini (AI Studio): spend and credits unread"]),
    ] : []),
    ...(pool.accounts ? formatStatusTable([
      ["account", "provider", "budget", "spent", "left", "spend/day", "last 24h",
        ...(showProviderLimit ? ["provider limit"] : []), ...(showMayGoPast ? ["may go past"] : []), "state", "updated"],
      ...pool.accountRows.map((row) => {
        const readAt = parseExpiresAtToMs(row.readAt);
        return [
          row.label,
          row.provider === ANTHROPIC_API_PROVIDER ? "Anthropic" : row.provider === GEMINI_API_PROVIDER ? "Gemini" : "OpenAI",
          row.budget === null ? "none" : usd(row.budget),
          row.provider === GEMINI_API_PROVIDER && !row.reading ? "spend unread" : usd(row.spent),
          usd(row.left),
          usd(row.spendPerDay),
          usd(row.spentLast24h),
          ...(showProviderLimit ? [usd(row.providerLimit) + (row.providerLimitWarning ? " (above remaining budget)" : "")] : []),
          ...(showMayGoPast ? [row.mayGoPast ? "yes" : "no"] : []),
          [row.operatorStatus, GEMINI_CREDIT_TEXT[row.credit?.state]].filter(Boolean).join(" · "),
          readAt === null ? "--" : `${formatDurationRough(Math.max(0, now - readAt))} ago`,
        ];
      }),
    ]) : []),
  ];
}

const AGY_AVAILABILITY_TEXT = {
  ...AGY_GRANT_STATE_TEXT,
  ready: "ready to launch",
  "in-use": "in use",
  limited: "limited",
  unsupported: "unsupported platform",
  "runtime-missing": "approved runtime missing",
  "route-error": "required route blocked",
};

export function formatAgyAvailability(connection, { actions = false } = {}) {
  if (!connection.availability) {
    return connection.status === "ready" ? "local grant only" : AGY_GRANT_STATE_TEXT[connection.status];
  }
  const text = [AGY_AVAILABILITY_TEXT[connection.availability]];
  if (GEMINI_CREDIT_TEXT[connection.credit?.state]) text.push(GEMINI_CREDIT_TEXT[connection.credit.state]);
  if (connection.route === "unverified") text.push("route unverified");
  if (actions) {
    if (connection.availability === "needs-sign-in" && connection.status === "needs-sign-in") text.push("managed renewal unavailable");
    if (connection.availability === "not-enrolled") text.push(`aim agy login ${connection.label}`);
    if (connection.availability === "runtime-missing") text.push("install the approved runtime");
    if (connection.availability === "route-error") text.push("check the assigned route");
  }
  return text.join(" · ");
}

const AGY_BUCKET_LABELS = {
  "gemini-weekly": "Gemini weekly",
  "gemini-5h": "Gemini 5h",
};

function formatAgyQuotaBucket(bucket, now) {
  if (!bucket) return "--";
  const { remainingFraction, remainingAmount } = bucket;
  const fraction = Number.isFinite(remainingFraction)
    ? (remainingFraction > 0 && remainingFraction < 0.01 ? "<1%" : `${Math.round(remainingFraction * 100)}%`)
    : null;
  const amount = Number.isFinite(remainingAmount) ? String(remainingAmount) : null;
  const remaining = fraction && amount ? `${fraction} left (${amount} remaining)`
    : fraction || amount ? `${fraction ?? amount} left` : "remaining unknown";
  const state = bucket.disabled ? "disabled" : remaining;
  if (!Number.isFinite(bucket.resetAtMs)) return state;
  const until = bucket.resetAtMs - now;
  return `${state} · ${until > 0 ? `resets in ${formatDurationRough(until)}` : "reset elapsed"}`;
}

function formatAgyObservationAge(observation, now) {
  if (!Number.isFinite(observation?.observedAtMs)) return "unobserved";
  const age = Math.max(0, now - observation.observedAtMs);
  return `${formatDurationRough(age)} ago${age >= AGY_STATUS_STALE_MS ? " · stale" : ""}`;
}

function agyPlanAge(observation, now) {
  const age = now - observation?.planObservedAtMs;
  return age >= AGY_STATUS_STALE_MS ? `${formatDurationRough(age)} ago` : null;
}

export function agyUsageColumns(connections, now) {
  const observedIds = new Set(connections.flatMap(({ observation }) => observation?.buckets?.map(({ id }) => id) ?? []));
  const ids = Object.keys(AGY_BUCKET_LABELS).filter((id) => observedIds.has(id));
  return {
    hasQuota: ids.length > 0,
    headers: ["plan", ...ids.map((id) => AGY_BUCKET_LABELS[id]), "observed"],
    values: ({ observation }) => {
      const age = agyPlanAge(observation, now);
      return [
        age ? `${observation.plan} (last seen ${age})` : observation?.plan ?? "--",
        ...ids.map((id) => formatAgyQuotaBucket(observation?.buckets?.find((bucket) => bucket.id === id), now)),
        formatAgyObservationAge(observation, now),
      ];
    },
  };
}

export function formatAgyKeyReading(connection, now) {
  return connection.reading ? `API key · ${connection.room.toFixed(2)}% room · read ${formatDurationRough(Math.max(0, now - Date.parse(connection.reading.readAt)))} ago on ${connection.reading.readOn}` : "API key · spend unread";
}

export function renderLocalAgyStatusLines({ runtime, runtimeInstalled, localState, connections }, now) {
  const quota = agyUsageColumns(connections, now);
  const installed = runtimeInstalled === true ? " · runtime installed"
    : runtimeInstalled === false ? " · runtime missing" : "";
  const lines = [`ANTIGRAVITY (${connections.length}) · runtime platform ${runtime}${installed}${quota.hasQuota ? "" : " · quota unavailable"}`];
  if (localState === "unavailable") lines.push("Local connection status unavailable.");
  else if (connections.length === 0) lines.push("No Antigravity connections.");
  if (connections.length > 0) {
    lines.push(...formatStatusTable([
      ["label", "local state", "availability", ...quota.headers],
      ...connections.map((connection) => [
        connection.label,
        connection.kind === "api-key" ? formatAgyKeyReading(connection, now) : AGY_GRANT_STATE_TEXT[connection.status],
        formatAgyAvailability(connection, { actions: true }),
        ...quota.values(connection),
      ]),
    ]));
  }
  return lines;
}

function renderCompactAgyStatus(agy, now) {
  if (!agy) return "";
  const hasQuota = agy.connections.some(({ observation }) => observation?.buckets?.some(({ id }) => Object.hasOwn(AGY_BUCKET_LABELS, id)));
  const heading = [
    `antigravity_runtime_platform=${agy.runtime}`,
    ...(typeof agy.runtimeInstalled === "boolean" ? [`runtime_installed=${agy.runtimeInstalled}`] : []),
    `local_state=${agy.localState}`,
    ...(hasQuota ? [] : ["quota=unavailable"]),
  ];
  const lines = agy.connections.map((connection) => {
    const { label, status, observation } = connection;
    const planAge = agyPlanAge(observation, now);
    return [
      `agy/${label}=${connection.kind === "api-key" ? JSON.stringify(formatAgyKeyReading(connection, now)) : AGY_GRANT_STATE_TEXT[status].replaceAll(" ", "-")}`,
      `availability=${JSON.stringify(formatAgyAvailability(connection, { actions: true }))}`,
      ...(observation?.plan ? [`plan=${JSON.stringify(observation.plan)}`] : []),
      ...(planAge ? [`plan_observed=${JSON.stringify(planAge)}`] : []),
      ...(observation?.buckets ?? []).filter(({ id }) => Object.hasOwn(AGY_BUCKET_LABELS, id)).map((bucket) => `${bucket.id}=${JSON.stringify(formatAgyQuotaBucket(bucket, now))}`),
      `observed=${JSON.stringify(formatAgyObservationAge(observation, now))}`,
    ].join("  ");
  });
  return `${[heading.join("  "), ...lines].join("\n")}\n`;
}

export function renderStatusCompactText(view) {
  const redis = typeof view?.redis?.status === "string" ? view.redis.status : "unknown";
  const codex = resolveCurrentConfiguredCodexLabel(view) || "none";
  const claude = typeof view?.claudeCli?.lastRunLabel === "string" && view.claudeCli.lastRunLabel.trim()
    ? view.claudeCli.lastRunLabel.trim()
    : typeof view?.claudeCli?.inferredLabel === "string" && view.claudeCli.inferredLabel.trim()
      ? view.claudeCli.inferredLabel.trim()
      : "none";
  const accounts = Array.isArray(view?.accounts) ? view.accounts.length : 0;
  const cacheAgeMs = Number(view?.redis?.cacheAgeMs);
  const noteLines = Array.isArray(view?.accountNotes)
    ? view.accountNotes.map((entry) => `note ${formatAccountNote(entry)}\n`).join("")
    : "account notes unavailable (Redis could not be read)\n";
  const now = Number.isFinite(view?.nowMs) ? view.nowMs : Date.now();
  const agyLines = renderCompactAgyStatus(view?.agy, now);
  return `redis=${redis}  accounts=${accounts}  codex=${codex}  claude_last=${claude}`
    + (Number.isFinite(cacheAgeMs) ? `  cache_age=${Math.floor(cacheAgeMs / 1000)}s` : "")
    + "\n" + agyLines + noteLines;
}

export function resolveCurrentConfiguredCodexLabel(view) {
  const inferredLabel = typeof view.codexCli?.inferredLabel === "string" ? normalizeLabel(view.codexCli.inferredLabel) : "";
  if (inferredLabel) return inferredLabel;
  const activeLabel = typeof view.codexCli?.activeLabel === "string" ? normalizeLabel(view.codexCli.activeLabel) : "";
  return activeLabel || "";
}

export function renderCurrentCodexUsageText(view, { now = view?.nowMs ?? Date.now() } = {}) {
  const label = resolveCurrentConfiguredCodexLabel(view) || "none";
  const account = Array.isArray(view.accounts) ? view.accounts.find((entry) => entry?.label === label && entry.provider === OPENAI_CODEX_PROVIDER) ?? null : null;
  return (
    `label=${label}` +
    `  wk_used=${formatStatusAccountUsedCell(account?.usage, findCodexWeekWindow)}` +
    `  wk_in=${formatStatusAccountResetCell(account?.usage, findCodexWeekWindow, now)}\n`
  );
}
