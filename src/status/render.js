import { isObject } from "../core/normalize.js";
import { renderAccountNotes } from "./account-notes.js";
import { ANTHROPIC_PROVIDER, OPENAI_CODEX_PROVIDER } from "../core/constants.js";
import { isCodexWorkSubscriptionPlan } from "../core/codex-plan.js";
import { isCodexPlanLimitReached, findCodexSessionWindow, findCodexWeekWindow, projectClaudeUsageMoney, resolveAccountMoney } from "../pool/money.js";
import { buildClaudeStatusAccountTable, renderClaudeStatusAccountTable } from "./claude-redis-view.js";
import { formatClaudeEgress, formatClaudeProxyHealth, hasNoLocalClaudeRoute } from "./claude-egress.js";
import {
  CLAUDE_MEASURED_WEEK_WEIGHTS,
  PLAN_WEEK_WEIGHTS,
  buildApiBudgetPool,
  buildPoolAccountRow,
  buildStatusAccountFlags,
  buildStatusPool,
  buildStatusPoolAccountTableRow,
  claudePlanWeekWeights,
  formatClaudeExtraUsageLines,
  formatClaudePoolWeightNote,
  formatCodexCreditsLine,
  formatCodexStatus,
  formatInteractiveLoginSummary,
  formatPoolCapacityLines,
  formatStatusAccountExpiryCell,
  formatStatusAccountResetCell,
  formatStatusAccountUsedCell,
  formatStatusTable,
  isCodexSignedIn,
  readStatusAccountResetCredits,
  renderApiBudgetStatusLines,
  renderCurrentCodexUsageText,
  renderLocalAgyStatusLines,
} from "./table.js";

export function buildStatusAccountTable(accounts, now, { codex = false } = {}) {
  const weights = codex ? PLAN_WEEK_WEIGHTS.codex : claudePlanWeekWeights(now);
  const money = accounts.map((account) => account.money ?? resolveAccountMoney(account, account.usage));
  const entries = accounts.map((account, index) => {
    const planKey = codex ? account.plan : account.plan?.split("/").at(-1);
    const knownPlan = Object.hasOwn(weights, planKey);
    const usage = account.usage;
    const windows = usage?.ok === true ? usage.windows : null;
    return {
      weight: knownPlan ? weights[planKey] : 1,
      ...(!codex && knownPlan ? { sessionWeight: CLAUDE_MEASURED_WEEK_WEIGHTS[planKey] } : {}),
      planKey: planKey === "--" ? null : planKey,
      knownPlan,
      week: codex ? findCodexWeekWindow(windows) : windows?.[1] ?? null,
      session: codex ? findCodexSessionWindow(windows) : windows?.[0] ?? null,
      observedAtMs: usage?.observedAtMs ?? usage?.usageObservedAtMs,
      ...(codex ? { countsTowardPool: isCodexSignedIn(account.operator?.status) && money[index].kind !== "workspace_credits" } : {}),
    };
  });
  function codexFreeAt({ week, session }) {
    // Both limits must clear. A policy or credit stop alone has no known reset.
    const limits = [week, session].filter(window => window?.usedPercent >= 100);
    return limits.length && limits.every(window => Number.isFinite(window.resetAt) && window.resetAt > now)
      ? Math.max(...limits.map(window => window.resetAt)) : null;
  }
  const accountRows = accounts.map((account, index) => ({
    ...buildPoolAccountRow(entries[index], {
      label: account.label,
      status: account.operator?.status || "unknown",
      plan: account.plan || "--",
      freeAtMs: codex && account.operator?.status === "limited" ? codexFreeAt(entries[index]) : null,
      resetCredits: codex && isCodexSignedIn(account.operator?.status) ? readStatusAccountResetCredits(account.usage) : null,
    }),
    ...(codex ? {
      ...(account.memberBinding ? { memberBound: true } : {}),
      subscriptionVerified: isCodexWorkSubscriptionPlan(account.plan),
      providerAllowed: typeof account.usage?.allowed === "boolean" ? account.usage.allowed : null,
      weeklyOnly: account.usage?.weeklyOnly === true,
      exclusionReason: isCodexPlanLimitReached(account.usage, 100) ? "provider_limit"
        : isCodexPlanLimitReached(account.usage) ? "local_reserve" : null,
    } : {
      subscriptionVerified: entries[index].knownPlan,
      providerAllowed: null,
      exclusionReason: money[index].state === "limited" ? "provider_limit" : null,
    }),
    money: structuredClone(money[index]),
    ...(!codex && account.provider === ANTHROPIC_PROVIDER ? { usage: projectClaudeUsageMoney(account.usage) } : {}),
    ...(entries[index].countsTowardPool === false ? { countsTowardPool: false } : {}),
  }));
  const count = (status) => accountRows.filter((row) => row.status === status).length;
  const pool = buildStatusPool(entries, accountRows, now, {
    unit: codex ? "Pro Max weeks" : "Max 20x weeks",
    weightNote: codex
      ? (entries.some((entry) => entry.planKey === "pro") ? `a pro account counts ${weights.pro}` : "")
      : formatClaudePoolWeightNote(entries, now),
    counts: {
      ready: count("ready"),
      limited: count("limited"),
      needsLogin: count("reauth"),
      ...(codex ? { credits: count("credits"), usable: count("ready") + count("credits"), blocked: count("blocked") } : {}),
    },
    fable: codex ? null : { usedPercent: null, atLimit: 0 },
    resetCredits: codex ? accountRows.reduce((total, row) => total + (row.resetCredits ?? 0), 0) : null,
  });
  if (codex) {
    pool.poolOptions.excludedAccountCount = accountRows.filter((row) => row.money.kind === "workspace_credits").length;
    if (pool.poolOptions.excludedAccountCount > 0) {
      const count = pool.poolOptions.excludedAccountCount;
      pool.poolOptions.excluded = `${count} ${count === 1 ? "account" : "accounts"} on workspace credits`;
    }
  }
  return { ...pool, accounts, entries };
}

export function buildStatusAccountTables(view, { claudeUsageStatus, includeBlocked = false } = {}) {
  const now = view?.nowMs ?? Date.now();
  const accounts = Array.isArray(view?.accounts) ? view.accounts : [];
  const visibleAccounts = accounts.filter((account) => includeBlocked || account?.operator?.status !== "blocked"
    || (account.provider === OPENAI_CODEX_PROVIDER && account.credentials?.status === "ok" && account.lock?.status === "held"));
  const codex = buildStatusAccountTable(
    visibleAccounts.filter((account) => account?.provider === OPENAI_CODEX_PROVIDER), now, { codex: true },
  );
  const claudeAccounts = visibleAccounts.filter((account) => account?.provider === ANTHROPIC_PROVIDER);
  const blockedClaudeLabels = new Set(accounts
    .filter((account) => !includeBlocked && account?.provider === ANTHROPIC_PROVIDER && account?.operator?.status === "blocked")
    .map((account) => account.label));
  const claude = claudeUsageStatus
    ? buildClaudeStatusAccountTable({
      ...claudeUsageStatus,
      accounts: claudeUsageStatus.accounts?.filter((account) => !blockedClaudeLabels.has(account.label)),
    })
    : buildStatusAccountTable(claudeAccounts, now);
  return { codex, claude };
}

function pushStatusAccountTable(lines, { heading, table, now, codex = false, includeBlocked = false }) {
  const { accounts, entries, pool, poolOptions } = table;
  const { ready, limited, credits, needsLogin } = pool.counts;
  lines.push(`${heading} (${accounts.length})` + (codex
    ? ` · ${ready} ready · ${credits} on credits · ${limited} at a limit · ${needsLogin} need sign-in again` : ""));
  const windowHeaders = ["5h_used", "5h_in", "wk_used", "wk_in"];
  const session = codex ? findCodexSessionWindow : 0;
  const week = codex ? findCodexWeekWindow : 1;
  const accountRows = [
    ["label", "st", "plan", "lock", "login", "exp", ...windowHeaders, "resets", "provider", "usage_src", "flags"],
    ...accounts.map((account, index) => [
      pool.accountRows[index].label,
      codex ? formatCodexStatus(pool.accountRows[index].status) : pool.accountRows[index].status,
      pool.accountRows[index].plan,
      account.lock?.status || "unknown",
      formatInteractiveLoginSummary(account.login) || "--",
      formatStatusAccountExpiryCell(account.credentials?.expiresIn),
      formatStatusAccountUsedCell(account.usage, session),
      formatStatusAccountResetCell(account.usage, session, now),
      formatStatusAccountUsedCell(account.usage, week),
      formatStatusAccountResetCell(account.usage, week, now),
      String(pool.accountRows[index].resetCredits ?? "--"),
      account.provider || "unknown",
      account.usage?.source || "unavailable",
      [buildStatusAccountFlags(account),
        ...(codex && !pool.accountRows[index].money.credits && (account.usage?.ok || account.usage?.observedAtMs > 0)
          ? ["credits not reported"] : []),
        ...(includeBlocked && account.operator?.status === "blocked" && account.credentials?.status
          ? [`auth=${account.credentials.status}`] : []),
        ...(account.provider === ANTHROPIC_PROVIDER ? [`proxy=${formatClaudeEgress(account.egress)}`] : []),
        ...(account.egress?.mode === "proxy" ? [`proxy_health=${formatClaudeProxyHealth(account.egress)}`] : []),
        ...(hasNoLocalClaudeRoute(account) ? ["don't have a route to this account"] : []),
      ].filter(Boolean).join(" "),
    ]),
  ];
  if (accounts.length > 0) accountRows.push(buildStatusPoolAccountTableRow(accounts, entries, pool, now));
  lines.push(...formatStatusTable(accountRows));
  lines.push(...formatPoolCapacityLines(pool, poolOptions));
  if (codex) {
    for (const [index, account] of accounts.entries()) {
      const money = pool.accountRows[index].money;
      const line = money.credits && formatCodexCreditsLine({ ...account, money });
      if (line) lines.push(`${account.label}: ${line}`);
    }
  }
}

export function renderStatusText(view, {
  showAssignments = false,
  showAccounts = true,
  claudeUsageStatus = null,
  includeBlocked = false,
  tables = null,
} = {}) {
  const lines = [];
  const now = Number.isFinite(Number(view?.nowMs)) ? Number(view.nowMs) : Date.now();

  const redisStatus = typeof view?.redis?.status === "string" ? view.redis.status : "unknown";
  const cacheAgeMs = Number(view?.redis?.cacheAgeMs);
  lines.push(
    `COORDINATION redis=${redisStatus}`
      + (Number.isFinite(cacheAgeMs) ? ` cache_age_seconds=${Math.floor(cacheAgeMs / 1000)}` : ""),
    "",
  );

  if (showAccounts) {
    const { codex, claude } = tables ?? buildStatusAccountTables(view, { claudeUsageStatus, includeBlocked });
    const extraUsageAccounts = (view.accounts ?? []).filter((account) => account.provider === ANTHROPIC_PROVIDER);
    pushStatusAccountTable(lines, { heading: "CODEX ACCOUNTS", table: codex, now, codex: true, includeBlocked });
    lines.push("");
    if (claudeUsageStatus) {
      lines.push(...renderClaudeStatusAccountTable(claude, { extraUsageAccounts }).trimEnd().split("\n"));
    } else {
      pushStatusAccountTable(lines, { heading: "CLAUDE ACCOUNTS", table: claude, now, includeBlocked });
      lines.push(...formatClaudeExtraUsageLines(extraUsageAccounts));
    }
    if (view.agy) lines.push("", ...renderLocalAgyStatusLines(view.agy, now));
    const apiKeys = view.pools?.apiKeys ?? buildApiBudgetPool(view.accounts ?? [], "this machine");
    const apiKeyLines = renderApiBudgetStatusLines(apiKeys, now);
    if (apiKeyLines.length) lines.push("", ...apiKeyLines);
    if (view.warnings?.some(({ kind }) => kind === "api_budget_status_unavailable")) {
      lines.push("", "API key budgets unavailable.");
    }
  }

  const notes = renderAccountNotes(view?.accountNotes);
  if (notes) lines.push("", ...notes.trimEnd().split("\n"));

  const assignments = isObject(view.openclaw?.assignments) ? view.openclaw.assignments : {};
  const assignmentEntries = Object.entries(assignments);
  if (showAssignments && assignmentEntries.length > 0) {
    lines.push("");
    lines.push("OpenClaw assignments");
    for (const [agentId, label] of assignmentEntries.toSorted((x, y) => x[0].localeCompare(y[0]))) {
      lines.push(`- ${agentId} -> ${label}`);
    }
  }

  const hermesHomes = Array.isArray(view.hermesFleet?.homes) ? view.hermesFleet.homes : [];
  if (showAssignments && hermesHomes.length > 0) {
    lines.push("");
    lines.push("Hermes homes");
    for (const home of hermesHomes.toSorted((a, b) => String(a?.homeId ?? "").localeCompare(String(b?.homeId ?? "")))) {
      lines.push(`- ${home.homeId} -> ${home.currentLabel || "unmapped"}`);
    }
  }

  lines.push("");
  lines.push("CODEX ACTIVE");
  lines.push(renderCurrentCodexUsageText(view, { now }).trimEnd());
  lines.push("");
  lines.push("CLAUDE LAST RUN");
  const lastRunClaudeLabel =
    typeof view?.claudeCli?.lastRunLabel === "string" && view.claudeCli.lastRunLabel.trim()
      ? view.claudeCli.lastRunLabel.trim()
      : typeof view?.claudeCli?.inferredLabel === "string" && view.claudeCli.inferredLabel.trim()
        ? view.claudeCli.inferredLabel.trim()
        : view?.claudeCli?.status === "unreadable"
          ? "unknown"
          : "none";
  lines.push(`label=${lastRunClaudeLabel}`);

  return `${lines.join("\n")}\n`;
}
