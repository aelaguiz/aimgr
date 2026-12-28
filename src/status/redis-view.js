import { readClaudeAccountMetadata } from "../coordination/claude-metadata.js";
import { readAgyAccountMetadata } from "../coordination/agy-metadata.js";
import { readCachedClaudeAccountMetadata } from "../coordination/claude-runtime.js";
import { readLocalClaudeCredential } from "../credentials/claude-local.js";
import { readClaudeEnvironment } from "../privacy/claude-environment.js";
import { redactRedisEndpoint } from "../core/sanitize.js";
import { readAimgrConfig } from "../config/aimgr-config.js";
import { ANTHROPIC_API_PROVIDER, ANTHROPIC_PROVIDER, API_BUDGET_PROVIDERS, GEMINI_API_PROVIDER, OPENAI_CODEX_PROVIDER } from "../core/constants.js";
import { isCodexPoolSupportedPlan, normalizeCodexPlan } from "../core/codex-plan.js";
import { isObject } from "../core/normalize.js";
import { parseExpiresAtToMs, formatExpiresIn } from "../core/time.js";
import { buildCoordinationView } from "../coordination/snapshot.js";
import { localCodexRecords, updateLocalCodexRecord } from "../coordination/codex-runtime.js";
import { readCodexEnvironment } from "../privacy/codex-environment.js";
import { maintainLocalCodexCredential, readReferencedLocalCodexCredential } from "../credentials/codex-local.js";
import { readHeldRedisCredentialLeaseLabels } from "../coordination/redis-credential-lease.js";
import {
  closeRedisStore,
  connectRedisStore,
  readApiBudgetMetadata,
  readSnapshot,
  readAccountNotes,
  REDIS_CONNECTION_POLICY_OBSERVE,
} from "../coordination/redis-store.js";
import { buildClaudeCredentialSummaryFromBundle } from "../credentials/claude-bundle.js";
import { getAnthropicCredentialView } from "../credentials/anthropic.js";
import { decodeJwtPayload } from "../credentials/jwt.js";
import { resolveAimgrRedisCachePath } from "../io/paths.js";
import { readAnthropicBudgetSpend, readOpenAiBudgetSpend } from "../pool/budget-spend.js";
import { projectConsoleBalance, projectGeminiBalances, projectGeminiReading, readConsoleBalance, readGeminiConsoleBalances } from "../pool/console-balance.js";
import { getCodexUsageRejectionStatus, projectClaudeUsageMoney, projectCodexUsageMoney, projectCodexWindowUsage, resolveAccountMoney, resolveBudgetMoney } from "../pool/money.js";
import { collectCodexUsageSnapshots, probeUsageSnapshotsByProvider } from "../pool/usage.js";
import { loadLocalState } from "../state/local-state.js";
import { readClaudeCliTargetStatus } from "../targets/claude-status.js";
import { readCodexCliTargetStatus } from "../targets/codex-cli.js";
import { collectClaudeRedisAccountUsageStatus, formatClaudePlan, recentClaudeUsageMoney } from "./claude-redis-view.js";
import { describeClaudeEgress, projectClaudeEgress, claudeProxyHealthProblem, hasNoLocalClaudeRoute } from "./claude-egress.js";
import { projectGeminiCredit, readGeminiCredits } from "../pool/gemini-credit.js";
import { includeAgyKeys, includeAgyRoster, geminiKeyAvailability, parseAgyStatusReport } from "./agy-view.js";
import { collectAgyUsageStatus } from "./agy-usage.js";
import { supportsAgyPlatform } from "../privacy/agy-artifacts.js";
import { readClaudeProxyHealth } from "./claude-proxy-health.js";
import { claudeBindingRequiresProxy, readClaudeOfflineBinding } from "../network/claude-offline-binding.js";
import { CLAUDE_ROUTE_ERROR_CODES } from "../network/claude-egress-policy.js";
import { readStatusPoolPace } from "./pool-pace.js";
import { withAgyPoolSummary } from "./agy-pool.js";
import { buildStatusAccountTables } from "./render.js";
import { observeRunningClaudeKeeper } from "../launch-evidence.js";
import { buildApiBudgetPool, isCodexSignedIn, previousCodexCreditBalance, readCodexCreditBalance, withCodexCreditSpend } from "./table.js";
import {
  AIMGR_REDIS_STATUS_CACHE_KIND,
  acquireRedisCacheLock,
  readCachedRedisStatusView,
  releaseRedisCacheLock,
  writeCachedRedisStatusView,
} from "./redis-cache.js";

export { AIMGR_REDIS_STATUS_CACHE_KIND };

const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SAFE_TEXT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.:/%+<>=~-]{0,127}$/;
function codexCredentialPlan(credential) {
  for (const token of [credential?.access, credential?.idToken]) {
    const claims = decodeJwtPayload(token);
    const plan = normalizeCodexPlan(claims?.["https://api.openai.com/auth"]?.chatgpt_plan_type);
    if (plan) return plan;
  }
  return null;
}

function safeToken(value) {
  const token = typeof value === "string" ? value.trim() : "";
  return SAFE_TOKEN_PATTERN.test(token) ? token : null;
}

function safeText(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return SAFE_TEXT_PATTERN.test(text) ? text : null;
}

function safeTimestamp(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function projectUsage(value, provider) {
  const codex = provider === OPENAI_CODEX_PROVIDER;
  const windows = Array.isArray(value?.windows)
    ? value.windows.slice(0, 16).map((window) => {
        const rawLabel = safeText(window?.label ?? window?.name);
        const label = codex && rawLabel === "168h" ? "Week" : rawLabel;
        const usedPercent = Number(window?.usedPercent);
        if (!label || (!codex && !Number.isFinite(usedPercent))) return null;
        const resetAt = window?.resetAt == null ? Number.NaN : Number(window.resetAt);
        return {
          label,
          ...(codex ? projectCodexWindowUsage(window) : { usedPercent: Math.max(0, Math.min(100, usedPercent)) }),
          ...(Number.isFinite(resetAt) ? { resetAt } : {}),
          ...(safeToken(window?.kind) ? { kind: safeToken(window.kind) } : {}),
          ...(safeToken(window?.severity) ? { severity: safeToken(window.severity) } : {}),
          ...(typeof window?.active === "boolean" ? { active: window.active } : {}),
        };
      }).filter(Boolean)
    : [];
  const ageMs = Number(value?.ageMs);
  const observedAtMs = Number(value?.observedAtMs ?? value?.usageObservedAtMs);
  const resetCreditsAvailable = value?.resetCreditsAvailable;
  return {
    provider: safeToken(value?.provider) ?? provider,
    ok: value?.ok === true && (codex || windows.length > 0),
    status: (codex ? getCodexUsageRejectionStatus(value) : null) ?? safeToken(value?.status) ?? "unavailable",
    windows,
    source: safeToken(value?.source) ?? "unavailable",
    stale: value?.stale === true,
    ...(codex ? projectCodexUsageMoney(value) : {}),
    ...(provider === ANTHROPIC_PROVIDER ? projectClaudeUsageMoney(value) : {}),
    ...(Number.isInteger(resetCreditsAvailable) && resetCreditsAvailable >= 0
      ? { resetCreditsAvailable }
      : {}),
    ...(Number.isFinite(ageMs) && ageMs >= 0 ? { ageMs } : {}),
    ...(Number.isFinite(observedAtMs) && observedAtMs > 0 ? { observedAtMs } : {}),
  };
}

// The same allowlist handles Redis metadata, the diagnostic cache and remote
// machine reports. Recompute state and derived amounts from the reading.
export function projectApiBudgetAccount(value, { spendReading = value?.budget?.spend, error = null } = {}) {
  const { provider } = value ?? {};
  const label = safeToken(value?.label);
  if (!label || !API_BUDGET_PROVIDERS.includes(provider)) return null;

  if (provider === GEMINI_API_PROVIDER) {
    const reading = projectGeminiReading(value.reading);
    const credit = projectGeminiCredit(value.credit);
    const project = value.projectSpend ?? value.money?.budget;
    const amount = value => Number.isFinite(value) && value >= 0 ? value : null;
    const state = geminiKeyAvailability(reading, credit);
    // A rate counts only with the hours it was measured over.
    const spendObservedHours = amount(project?.spendObservedHours);
    const { money } = resolveBudgetMoney({ budget: { dollars: null } }, {
      spendReading: reading ? { spent: amount(project?.spent), spendPerDay: spendObservedHours === null ? null : amount(project?.spendPerDay),
        spentLast24h: amount(project?.spentLast24h), currency: reading.currency, readAt: reading.readAt, readOn: reading.readOn } : null,
    });
    money.state = state;
    money.budget.spendObservedHours = reading ? spendObservedHours : null;
    return {
      label, provider, rotation: true, target: "agy", reading, ...(credit ? { credit } : {}),
      billingAccount: safeToken(value.gemini?.billingAccount ?? value.billingAccount),
      scopeType: "project", scopeId: safeToken(value.gemini?.project ?? value.scopeId),
      keyHint: typeof value.keyHint === "string" && /^\*{3}[a-zA-Z0-9_-]{4}$/.test(value.keyHint) ? value.keyHint : null,
      error: null, operator: { status: state }, money,
    };
  }
  const reportedBudget = value.money?.kind === "api_budget" ? value.money.budget : null;
  const budget = value.budget ?? reportedBudget;
  if (!isObject(budget)) return null;
  const reading = reportedBudget ?? spendReading;
  const readAt = safeTimestamp(reading?.readAt);
  const startDate = typeof budget.startDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(budget.startDate)
    ? budget.startDate : null;
  const { money, operatorStatus } = resolveBudgetMoney({
    budget: {
      dollars: budget.dollars,
      startDate,
      providerLimit: budget.providerLimit,
      mayGoPast: budget.mayGoPast,
    },
  }, {
    spendReading: readAt ? {
      spent: reading.spent,
      currency: reading.currency,
      spendPerDay: reading.spendPerDay,
      spentLast24h: provider === ANTHROPIC_API_PROVIDER ? reading.spentLast24h : null,
      readAt,
      readOn: safeToken(reading.readOn),
    } : null,
    error,
  });
  const scopeType = budget.scopeType ?? value.scopeType;
  return {
    label,
    provider,
    scopeType: scopeType === "workspace" || scopeType === "project" ? scopeType : null,
    scopeId: safeToken(budget.scopeId ?? value.scopeId),
    keyHint: typeof value.keyHint === "string" && /^\*{3}[a-zA-Z0-9_-]{4}$/.test(value.keyHint) ? value.keyHint : null,
    error: money.state !== "unavailable" ? null
      : provider === ANTHROPIC_API_PROVIDER ? "spend_unavailable" : "openai_spend_unavailable",
    operator: { status: operatorStatus },
    money,
  };
}

function projectStatusAccount(value) {
  const label = safeToken(value?.label);
  const provider = safeToken(value?.provider);
  if (!label || !provider) return null;
  if (API_BUDGET_PROVIDERS.includes(provider)) return projectApiBudgetAccount(value);
  const expiresAt = safeTimestamp(value?.credentials?.expiresAt);
  const account = {
    label,
    provider,
    ...(provider === OPENAI_CODEX_PROVIDER && /^[a-f0-9]{64}$/.test(value?.memberBinding ?? "") ? { memberBinding: value.memberBinding } : {}),
    ...(provider === OPENAI_CODEX_PROVIDER && /^[a-f0-9]{64}$/.test(value?.localAccountKey ?? "") ? { localAccountKey: value.localAccountKey } : {}),
    plan: typeof value?.plan === "string" && /^[a-z0-9_]+(?:\/[a-z0-9_]+)?$/.test(value.plan) ? value.plan : null,
    ...(provider === ANTHROPIC_PROVIDER ? { egress: projectClaudeEgress(value?.egress) } : {}),
    operator: {
      status: safeToken(value?.operator?.status) ?? "unknown",
      eligible: value?.operator?.eligible === true,
    },
    credentials: {
      status: safeToken(value?.credentials?.status) ?? "unknown",
      source: safeToken(value?.credentials?.source) ?? "redis",
      ...(expiresAt ? { expiresAt } : {}),
      ...(safeText(value?.credentials?.expiresIn) ? { expiresIn: safeText(value.credentials.expiresIn) } : {}),
    },
    usage: projectUsage(value?.usage, provider),
    lock: {
      status: safeToken(value?.lock?.status) ?? "unknown",
      source: safeToken(value?.lock?.source) ?? "unavailable",
    },
  };
  account.money = resolveAccountMoney(account, account.usage);
  if (provider === OPENAI_CODEX_PROVIDER) {
    if (isCodexSignedIn(account.operator.status)) {
      account.operator = codexOperatorState(account.money, {
        authorized: true, lockStatus: account.lock.status, eligible: account.operator.eligible,
      });
    }
    if (account.usage.credits?.balanceVisible) {
      const previous = previousCodexCreditBalance(readCodexCreditBalance(account.usage), [value.previousCreditBalance]);
      if (previous) account.previousCreditBalance = previous;
      account.money = withCodexCreditSpend(account);
    }
  }
  return account;
}

function projectTarget(value, kind) {
  if (kind === "claude") {
    return {
      lastRunLabel: safeToken(value?.lastRunLabel),
      inferredLabel: safeToken(value?.inferredLabel),
      status: safeToken(value?.status) ?? "local",
    };
  }
  return {
    activeLabel: safeToken(value?.activeLabel),
    inferredLabel: safeToken(value?.inferredLabel),
    status: safeToken(value?.status) ?? "local",
  };
}

function projectRedisSummary(value) {
  const credentialCount = Number(value?.credentialCount);
  const cacheAgeMs = Number(value?.cacheAgeMs);
  return {
    status: safeToken(value?.status) ?? "unavailable",
    url: redactRedisEndpoint(value?.url),
    ...(safeText(value?.keyPrefix) ? { keyPrefix: safeText(value.keyPrefix) } : {}),
    ...(safeToken(value?.primaryHost) ? { primaryHost: safeToken(value.primaryHost) } : {}),
    ...(safeToken(value?.transport) ? { transport: safeToken(value.transport) } : {}),
    ...(safeTimestamp(value?.observedAt) ? { observedAt: safeTimestamp(value.observedAt) } : {}),
    credentialCount: Number.isFinite(credentialCount) ? Math.max(0, Math.round(credentialCount)) : 0,
    ...(Number.isFinite(cacheAgeMs) && cacheAgeMs >= 0 ? { cacheAgeMs } : {}),
    ...(safeToken(value?.error) ? { error: safeToken(value.error) } : {}),
  };
}

function projectRedisCredential(value) {
  const provider = safeToken(value?.provider);
  const label = safeToken(value?.label);
  if (!provider || !label) return null;
  return {
    provider,
    label,
    status: safeToken(value?.status) ?? "unknown",
    ...(safeTimestamp(value?.updatedAt) ? { updatedAt: safeTimestamp(value.updatedAt) } : {}),
    ...(safeTimestamp(value?.expiresAt) ? { expiresAt: safeTimestamp(value.expiresAt) } : {}),
  };
}

export function buildRedisDiagnosticCacheView(view) {
  const generatedAt = safeTimestamp(view?.generatedAt);
  const nowMs = Number(view?.nowMs);
  const geminiBalances = projectGeminiBalances(view?.geminiBalances);
  return {
    kind: AIMGR_REDIS_STATUS_CACHE_KIND,
    generatedAt,
    nowMs: Number.isFinite(nowMs) ? nowMs : generatedAt ? Date.parse(generatedAt) : null,
    statePath: safeText(view?.statePath) ?? "redis:unavailable",
    accounts: (Array.isArray(view?.accounts) ? view.accounts : []).slice(0, 512)
      .map(account => projectStatusAccount(account?.provider === GEMINI_API_PROVIDER
        ? { ...account, reading: geminiBalances[account.billingAccount] } : account)).filter(Boolean),
    consoleBalance: projectConsoleBalance(view?.consoleBalance),
    geminiBalances,
    codexCli: projectTarget(view?.codexCli, "codex"),
    claudeCli: projectTarget(view?.claudeCli, "claude"),
    redis: projectRedisSummary(view?.redis),
    redisCredentials: (Array.isArray(view?.redisCredentials) ? view.redisCredentials : [])
      .slice(0, 512)
      .map(projectRedisCredential)
      .filter(Boolean),
    warnings: (Array.isArray(view?.warnings) ? view.warnings : []).slice(0, 32).flatMap((warning) => {
      const kind = safeToken(warning?.kind);
      return kind ? [{ kind }] : [];
    }),
  };
}

function buildRedisCredentials(snapshot) {
  return (snapshot?.credentials ?? []).map((record) => {
    let expiresAt = null;
    if (record.provider === ANTHROPIC_PROVIDER) {
      const view = getAnthropicCredentialView(record.credential);
      expiresAt = buildClaudeCredentialSummaryFromBundle(view)?.expiresAt ?? null;
    } else if (typeof record.credential?.expiresAt === "string") {
      expiresAt = record.credential.expiresAt;
    }
    return {
      provider: record.provider,
      label: record.label,
      status: record.health?.status ?? "unknown",
      updatedAt: record.updatedAt ?? null,
      expiresAt,
    };
  }).sort((left, right) => `${left.provider}:${left.label}`.localeCompare(`${right.provider}:${right.label}`));
}

function buildRedisSummary({ configRead, snapshot, cachePath, status = "live", error = null, cacheAgeMs = null }) {
  return {
    status,
    ...(error ? { error } : {}),
    url: redactRedisEndpoint(configRead.config.redis.url),
    keyPrefix: snapshot?.keyPrefix ?? configRead.config.redis.keyPrefix,
    primaryHost: configRead.config.redis.primaryHost,
    transport: configRead.config.redis.transport,
    cachePath,
    observedAt: snapshot?.observedAt ?? null,
    credentialCount: snapshot?.credentials?.length ?? 0,
    ...(Number.isFinite(cacheAgeMs) ? { cacheAgeMs: Math.max(0, cacheAgeMs) } : {}),
  };
}

function readLocalTargetFacts({ state, homeDir, env }) {
  let codexCli;
  let claudeCli;
  try {
    codexCli = readCodexCliTargetStatus({ state, homeDir, env });
  } catch {
    codexCli = {
      status: "unreadable",
      activeLabel: state?.targets?.codexCli?.activeLabel ?? null,
      inferredLabel: null,
    };
  }
  try {
    claudeCli = readClaudeCliTargetStatus({ state, homeDir, env });
  } catch {
    claudeCli = {
      status: "unreadable",
      lastRunLabel: state?.targets?.claudeCli?.lastRunLabel ?? null,
      inferredLabel: null,
    };
  }
  return { codexCli, claudeCli };
}

function credentialStatusForCodex(record, nowMs) {
  const credential = record?.credential ?? {};
  const expiresAtMs = parseExpiresAtToMs(credential.expiresAt);
  const ready = record?.health?.status !== "candidate"
    && typeof credential.access === "string" && credential.access.trim()
    && typeof credential.refresh === "string" && credential.refresh.trim()
    && typeof credential.accountId === "string" && credential.accountId.trim()
    && expiresAtMs !== null && expiresAtMs > nowMs;
  if (["login_required", "reauth_required", "runtime_required", "expired", "local_auth_unavailable"].includes(record?.health?.reason)) {
    return { status: record.health.reason, ready: false };
  }
  if (expiresAtMs !== null && expiresAtMs <= nowMs) return { status: "expired", ready: false };
  return { status: ready ? "ok" : "missing", ready: Boolean(ready) };
}

function codexOperatorState({ state }, { authorized, lockStatus, credentialStatus, eligible = true }) {
  if (!authorized || lockStatus === "held") {
    return { status: credentialStatus === "reauth_required" ? "reauth" : "blocked", eligible: false };
  }
  return {
    status: state === "credits" || state === "limited" ? state : "ready",
    eligible: eligible && state !== "limited",
  };
}

function buildCodexAccounts({ snapshot, usageByLabel, lockedLabels, lockSource, nowMs, previousAccounts }) {
  return (snapshot?.credentials ?? []).filter((record) => record.provider === OPENAI_CODEX_PROVIDER).map((record) => {
    const credentials = credentialStatusForCodex(record, nowMs);
    let usage = usageByLabel?.[record.label] ?? {
      provider: OPENAI_CODEX_PROVIDER,
      ok: false,
      status: "unavailable",
      source: "unavailable",
      stale: false,
      windows: [],
    };
    const lockStatus = lockSource === "redis"
      ? lockedLabels.has(record.label) ? "held" : "free"
      : "unknown";
    const previous = previousAccounts.get(record.label);
    const priorAccount = record.localAccountKey && previous?.localAccountKey === record.localAccountKey && previous?.memberBinding === record.identity?.memberBinding
      ? projectStatusAccount(previous) : null;
    const priorObservedAtMs = priorAccount?.usage.observedAtMs;
    // Usage is an account-wide observation, not proof of a current local login.
    // Keep it when this machine signs out, bound to the same opaque account.
    if (!credentials.ready && priorObservedAtMs > (usage.observedAtMs ?? 0)) {
      usage = { ...priorAccount.usage, source: "cache", stale: true, ageMs: Math.max(0, nowMs - priorObservedAtMs) };
    }
    const account = {
      label: record.label,
      provider: OPENAI_CODEX_PROVIDER,
      localAccountKey: record.localAccountKey ?? null,
      ...(record.identity?.memberBinding ? { memberBinding: record.identity.memberBinding } : {}),
      plan: normalizeCodexPlan(usage.plan) ?? codexCredentialPlan(record.credential) ?? priorAccount?.plan ?? null,
      credentials: {
        status: credentials.status,
        source: "environment-local",
        ...(typeof record.credential?.expiresAt === "string" ? {
          expiresAt: record.credential.expiresAt,
          expiresIn: formatExpiresIn(record.credential.expiresAt, nowMs),
        } : {}),
      },
      usage: {
        ...usage,
        provider: OPENAI_CODEX_PROVIDER,
        source: usage.source ?? "unavailable",
        stale: usage.stale === true,
      },
      lock: { status: lockStatus, source: lockSource },
    };
    account.money = resolveAccountMoney(account, account.usage);
    account.operator = !isCodexPoolSupportedPlan(account.usage?.plan ?? account.plan)
      ? { status: "unsupported_plan", eligible: false }
      : codexOperatorState(account.money, {
          authorized: credentials.ready && record.policy?.pool?.enabled !== false,
          credentialStatus: credentials.status,
          lockStatus,
        });
    if (account.usage.credits?.balanceVisible) {
      const priorBalance = previousCodexCreditBalance(readCodexCreditBalance(account.usage), [
        readCodexCreditBalance(priorAccount?.usage), priorAccount?.previousCreditBalance,
      ]);
      if (priorBalance) account.previousCreditBalance = priorBalance;
      account.money = withCodexCreditSpend(account);
    }
    return account;
  });
}

function buildClaudeAccounts(claudeStatus) {
  return (claudeStatus?.accounts ?? []).map((account) => {
    const proxyProblem = claudeProxyHealthProblem(account);
    const launchable = !CLAUDE_ROUTE_ERROR_CODES.has(account.errorKind)
      && (account.credentialReady === true || account.credentialState === "credential_expired");
    const row = {
      label: account.label,
      provider: ANTHROPIC_PROVIDER,
      plan: formatClaudePlan(account),
      egress: projectClaudeEgress(account.egress),
      operator: {
        status: hasNoLocalClaudeRoute(account) ? "no_route" : proxyProblem ? proxyProblem.status.toLowerCase().replaceAll(" ", "_") : launchable ? "ready" : account.credentialState === "reauth_required" ? "reauth" : "blocked",
        eligible: !hasNoLocalClaudeRoute(account) && !proxyProblem && launchable && account.locked === false,
      },
      credentials: {
        status: account.credentialState ?? "unknown",
        source: "environment-local",
        ...(typeof account.credentialExpiresAt === "string" ? {
          expiresAt: account.credentialExpiresAt,
          expiresIn: formatExpiresIn(account.credentialExpiresAt, claudeStatus.checkedAtMs),
        } : {}),
      },
      usage: {
        ...account.usage,
        provider: ANTHROPIC_PROVIDER,
        status: account.authState,
        source: account.source,
        stale: account.stale === true,
        ageMs: account.ageMs,
        usageObservedAtMs: account.usageObservedAtMs,
      },
      lock: account.lock,
    };
    return { ...row, money: resolveAccountMoney(row, row.usage) };
  });
}

function buildLocalOnlyView({ configRead, homeDir, env, nowMs, cachePath, status, error = null, agy }) {
  const localState = loadLocalState({ homeDir });
  const state = buildCoordinationView({ credentials: [], keyPrefix: configRead.config.redis.keyPrefix }, { localState });
  const targets = readLocalTargetFacts({ state, homeDir, env });
  return {
    generatedAt: new Date(nowMs).toISOString(),
    nowMs,
    statePath: "local-state",
    accounts: [],
    accountNotes: null,
    agy,
    ...targets,
    redis: buildRedisSummary({ configRead, snapshot: null, cachePath, status, error }),
    redisCredentials: [],
    warnings: status === "unconfigured" ? [] : [{ kind: "redis_status_unavailable" }],
  };
}

export async function buildRedisStatusView({
  homeDir,
  env = {},
  probeUsageSnapshotsByProviderImpl = probeUsageSnapshotsByProvider,
  fetchJsonWithTimeoutImpl,
  fetchImpl,
  nowMs = Date.now(),
  connectRedisStoreImpl = connectRedisStore,
  readHeldRedisCredentialLeaseLabelsImpl = readHeldRedisCredentialLeaseLabels,
  readClaudeProxyHealthImpl = readClaudeProxyHealth,
  readCodexEnvironmentImpl = readCodexEnvironment,
  readClaudeEnvironmentImpl,
  includeBlocked = false,
  forCluster = false,
  recordPace = false,
  refreshCodexLabel,
  runAgyNativeImpl,
  readLocalAgyStatusImpl,
  observeRunningClaudeKeeperImpl = observeRunningClaudeKeeper,
} = {}) {
  const keeperObservation = forCluster && recordPace ? observeRunningClaudeKeeperImpl({ homeDir }).catch(() => {}) : null;
  const configRead = readAimgrConfig({ homeDir });
  let agyStatus;
  const localAgyStatus = roster => agyStatus ??= collectAgyUsageStatus({
    roster, recordPace,
    homeDir, config: configRead.config, env, nowMs, runAgyNativeImpl, readLocalAgyStatusImpl,
  }).catch(() => ({
    runtime: supportsAgyPlatform() ? "supported" : "unsupported",
    localState: "unavailable",
    connections: [],
  }));
  const redisConfig = configRead.config.redis;
  const cachePath = resolveAimgrRedisCachePath({ homeDir });
  // These pools hold this machine's own readings only (see buildStatusPool).
  // The whole pool is `aim cluster status --json`.
  const withPools = (view, claudeUsageStatus) => {
    const { consoleBalance, geminiBalances, ...statusView } = view;
    const tables = buildStatusAccountTables(view, { claudeUsageStatus, includeBlocked });
    const agy = parseAgyStatusReport(view.agy);
    const pools = {
      claude: tables.claude.pool,
      codex: tables.codex.pool,
      // API key spend, including the last 24 hours, and Console credit can come from shared Redis readings.
      // Each reading's readOn identifies the machine that took it.
      apiKeys: buildApiBudgetPool(view.accounts, "this machine", consoleBalance, geminiBalances),
      agy: {
        readings: "this machine",
        ...withAgyPoolSummary(agy?.connections.map(({ observation, ...connection }) => ({
          ...connection, observation: observation ?? null, money: resolveAccountMoney(connection, null),
        })) ?? [], nowMs),
      },
    };
    if (view.redis?.status !== "live") {
      for (const pool of [pools.claude, pools.codex]) {
        pool.historyStatus = "unavailable";
        for (const quality of Object.values(pool.paceQuality)) {
          quality.historyFailedAccounts = quality.totalAccounts;
          quality.missingBaselineAccounts = 0;
        }
      }
    }
    return { used: true, view: { ...statusView, pools }, claudeUsageStatus, tables };
  };
  if (!redisConfig.url) {
    const status = withPools(
      buildLocalOnlyView({ configRead, homeDir, env, nowMs, cachePath, status: "unconfigured", agy: await localAgyStatus() }),
      null,
    );
    if (keeperObservation) await keeperObservation;
    return status;
  }

  let store = null;
  try {
    store = await connectRedisStoreImpl({
      url: redisConfig.url,
      keyPrefix: redisConfig.keyPrefix,
      connectionPolicy: REDIS_CONNECTION_POLICY_OBSERVE,
    });
    const snapshot = await readSnapshot(store, { excludeCodexGrants: true, excludeClaudeGrants: true });
    let environment = null;
    try { environment = readCodexEnvironmentImpl(); } catch { /* Codex setup cannot hide other providers. */ }
    const localGrants = new Map();
    snapshot.credentials.push(...await localCodexRecords({ store, homeDir, env, environment, localGrants }));
    snapshot.credentials.push(...await readClaudeAccountMetadata(store));
    const agyRoster = await readAgyAccountMetadata(store).catch(() => []);
    localAgyStatus(agyRoster);
    const notes = await readAccountNotes(store).catch(() => null);
    const localState = loadLocalState({ homeDir });
    const state = buildCoordinationView(snapshot, { localState });
    state.codexEnvironment = environment;

    let claudeUsageStatus;
    try {
      claudeUsageStatus = await collectClaudeRedisAccountUsageStatus({
        homeDir,
        records: snapshot.credentials,
        redisStore: store,
        fresh: false,
        nowMs,
        fetchJsonWithTimeoutImpl,
        readHeldRedisCredentialLeaseLabelsImpl,
        readClaudeProxyHealthImpl,
        readClaudeEnvironmentImpl,
      });
    } catch {
      claudeUsageStatus = {
        ok: false,
        checkedAtMs: nowMs,
        source: "unavailable",
        requestCount: 0,
        cacheState: "unavailable",
        accounts: [],
      };
    }

    const stateWithoutAnthropicProbe = {
      ...state,
      credentials: { ...state.credentials, [ANTHROPIC_PROVIDER]: {} },
    };
    let usageByProvider;
    try {
      usageByProvider = await collectCodexUsageSnapshots({
        state: stateWithoutAnthropicProbe,
        homeDir,
        env,
        nowMs,
        refreshLabel: refreshCodexLabel,
        probeUsageSnapshotsByProviderImpl,
      });
    } catch {
      usageByProvider = { [OPENAI_CODEX_PROVIDER]: {} };
    }
    const codexUsageByLabel = usageByProvider?.[OPENAI_CODEX_PROVIDER] ?? {};
    await Promise.all([...localGrants].map(async ([record, { options, local }]) => {
      const usage = codexUsageByLabel[record.label];
      const refused = usage?.liveStatus === 401 || (usage?.source !== "cache" && usage?.status === 401);
      if (!refused) return;
      try {
        const current = await maintainLocalCodexCredential(options, { observedGrant: local, fetchJsonWithTimeoutImpl });
        updateLocalCodexRecord(record, current);
      } catch {
        // A failed confirmation leaves this login and the usage observation as they were.
      }
    }));
    const targets = readLocalTargetFacts({ state, homeDir, env });

    const codexLabels = snapshot.credentials
      .filter((record) => record.provider === OPENAI_CODEX_PROVIDER)
      .map((record) => record.label);
    let lockedCodexLabels = new Set();
    let codexLockSource = "redis";
    try {
      lockedCodexLabels = await readHeldRedisCredentialLeaseLabelsImpl(store, {
        provider: OPENAI_CODEX_PROVIDER,
        labels: codexLabels,
      });
    } catch {
      codexLockSource = "unavailable";
    }

    const cachedAccounts = readCachedRedisStatusView({ homeDir, cachePath }).view?.accounts;
    const [apiBudgetMetadata, consoleBalance] = await Promise.all([
      readApiBudgetMetadata(store).catch(() => null),
      readConsoleBalance(store).catch(() => null),
    ]);
    const geminiBalances = await readGeminiConsoleBalances(store, apiBudgetMetadata ?? []);
    const geminiCredits = await readGeminiCredits(store, (apiBudgetMetadata ?? []).filter(record => record.provider === GEMINI_API_PROVIDER));
    for (const record of apiBudgetMetadata ?? []) {
      if (record.provider !== GEMINI_API_PROVIDER) continue;
      record.reading = geminiBalances[record.gemini.billingAccount];
      record.credit = geminiCredits[record.label];
    }
    const apiBudgetAccounts = await Promise.all((apiBudgetMetadata ?? []).map(async (record) => {
      if (record.provider === GEMINI_API_PROVIDER) return projectApiBudgetAccount(record);
      const readSpend = record.provider === ANTHROPIC_API_PROVIDER ? readAnthropicBudgetSpend : readOpenAiBudgetSpend;
      try {
        const spendReading = await readSpend(store, record, { fetchImpl, nowMs });
        return projectApiBudgetAccount(record, { spendReading });
      } catch {
        return projectApiBudgetAccount(record, { error: "spend_unavailable" });
      }
    }));
    const accounts = [
      ...buildCodexAccounts({
        snapshot,
        usageByLabel: codexUsageByLabel,
        lockedLabels: lockedCodexLabels,
        lockSource: codexLockSource,
        nowMs,
        previousAccounts: new Map((Array.isArray(cachedAccounts) ? cachedAccounts : [])
          .filter((account) => account?.provider === OPENAI_CODEX_PROVIDER)
          .map((account) => [account.label, account])),
      }),
      ...buildClaudeAccounts(claudeUsageStatus),
      ...apiBudgetAccounts.filter(Boolean),
    ].sort((left, right) => left.label.localeCompare(right.label));
    const agy = includeAgyKeys(includeAgyRoster(await localAgyStatus(), agyRoster), apiBudgetMetadata ?? [], homeDir);
    const knownAccounts = new Set(snapshot.credentials.map((record) => `${record.provider}:${record.label}`));
    for (const { label } of agy.connections) knownAccounts.add(`antigravity:${label}`);
    const accountNotes = notes?.filter((record) => knownAccounts.has(`${record.provider}:${record.label}`))
      .map(({ provider, label, note }) => ({ provider, label, note })) ?? null;
    const view = {
      generatedAt: new Date(nowMs).toISOString(),
      nowMs,
      statePath: `redis:${snapshot.keyPrefix}`,
      accounts,
      consoleBalance,
      geminiBalances,
      accountNotes,
      agy,
      ...targets,
      redis: buildRedisSummary({ configRead, snapshot, cachePath }),
      redisCredentials: buildRedisCredentials(snapshot),
      warnings: [
        ...(claudeUsageStatus.source === "unavailable" ? [{ kind: "claude_status_unavailable" }] : []),
        ...(codexLockSource === "unavailable" ? [{ kind: "codex_lock_status_unavailable" }] : []),
        ...(apiBudgetMetadata === null ? [{ kind: "api_budget_status_unavailable" }] : []),
      ],
    };

    const cacheLock = acquireRedisCacheLock({ homeDir, cachePath, nowMs });
    if (cacheLock) {
      try {
        writeCachedRedisStatusView({ homeDir, cachePath, view: buildRedisDiagnosticCacheView(view) });
      } catch {
        // Live status remains authoritative when its optional redacted cache fails.
      } finally {
        releaseRedisCacheLock(cacheLock);
      }
    }
    const status = withPools(view, claudeUsageStatus);
    const { claude, codex } = status.view.pools;
    if (!forCluster) await readStatusPoolPace(store, { claude, codex }, nowMs);
    return status;
  } catch {
    const localFallback = buildLocalOnlyView({
      configRead,
      homeDir,
      env,
      nowMs,
      cachePath,
      status: "unavailable",
      error: "unavailable",
      agy: await localAgyStatus(),
    });
    const cachedRaw = readCachedRedisStatusView({ homeDir, cachePath }).view;
    const cached = cachedRaw ? buildRedisDiagnosticCacheView(cachedRaw) : null;
    if (!cached) return withPools(localFallback, null);
    cached.accountNotes = null;
    cached.agy = localFallback.agy;

    // Cached pool metadata is not evidence of a current local authorization.
    // In particular, logout or copying this cache cannot resurrect a grant.
    let environment = null;
    try { environment = readCodexEnvironmentImpl(); } catch { /* report local setup below */ }
    for (const account of cached.accounts) {
      if (account.provider !== OPENAI_CODEX_PROVIDER) continue;
      let local = { status: environment ? "login_required" : "runtime_required", credential: null };
      if (environment && account.localAccountKey) {
        try { local = readReferencedLocalCodexCredential({ homeDir, env, environment, accountKey: account.localAccountKey, memberBinding: account.memberBinding }); }
        catch { local.status = "local_auth_unavailable"; }
      }
      account.credentials = { status: local.status === "ready" ? "ok" : local.status, source: "environment-local",
        ...(local.credential?.expiresAt ? { expiresAt: local.credential.expiresAt, expiresIn: formatExpiresIn(local.credential.expiresAt, nowMs) } : {}) };
      if (local.status !== "ready") account.operator = { status: local.status === "reauth_required" ? "reauth" : "blocked", eligible: false };
      else if (!isCodexPoolSupportedPlan(account.usage?.plan ?? account.plan)) account.operator = { status: "unsupported_plan", eligible: false };
    }

    // Shared status is only a historical observation. Check this machine's
    // current owner against safe cached metadata before reporting availability.
    let claudeEnvironment = null;
    let claudeMetadata = [];
    try {
      claudeEnvironment = (readClaudeEnvironmentImpl ?? readClaudeEnvironment)();
      claudeMetadata = readCachedClaudeAccountMetadata({ homeDir, environment: claudeEnvironment });
    } catch { /* Missing local setup or metadata cannot establish readiness. */ }
    for (const account of cached.accounts) {
      if (account.provider !== ANTHROPIC_PROVIDER) continue;
      // Offline status retains this machine's last spend observation, not a
      // fresh one. A diagnostic cache read cannot extend its lifetime.
      Object.assign(account.usage, recentClaudeUsageMoney(account.usage, nowMs));
      account.money = resolveAccountMoney(account, account.usage);
      let local = { status: claudeEnvironment ? "login_required" : "runtime_required" };
      const metadata = claudeMetadata.find(record => record.label === account.label);
      if (claudeEnvironment && metadata) {
        try { local = readLocalClaudeCredential({ homeDir, label: account.label, metadata, environment: claudeEnvironment }); }
        catch { local = { status: "local_auth_unavailable" }; }
      }
      const launchable = local.status === "ready" || local.status === "expired";
      const expiry = getAnthropicCredentialView(local.credential)?.expiresAt;
      account.credentials = { status: local.status === "ready" ? "credential_ready" : local.status === "expired" ? "credential_expired" : local.status,
        source: "environment-local", ...(expiry ? { expiresAt: expiry, expiresIn: formatExpiresIn(expiry, nowMs) } : {}) };
      if (!launchable) account.operator = { status: local.status === "reauth_required" ? "reauth" : "blocked", eligible: false };
    }

    // The assignment is cached provider data; local route availability is a
    // current machine fact. Recheck it even while Redis is unreachable. A newly
    // installed route does not establish fresh account readiness while offline.
    for (const account of cached.accounts) {
      if (account.provider !== ANTHROPIC_PROVIDER) continue;
      const binding = readClaudeOfflineBinding(homeDir, account.label);
      if (binding?.invalidated) account.operator = { status: "blocked", eligible: false };
      if (account.egress?.mode !== "proxy") {
        if (claudeBindingRequiresProxy(binding) && ["direct", "unknown"].includes(account.egress?.mode)) {
          account.egress = { mode: "missing_assignment" };
          account.operator = { status: "blocked", eligible: false };
        }
        continue;
      }
      account.egress = describeClaudeEgress({ egress: account.egress }, configRead.config.claudeProxyProfiles ?? {});
      if (hasNoLocalClaudeRoute(account)) account.operator = { status: "no_route", eligible: false };
      else if (account.operator.status === "no_route" || account.operator.status.startsWith("proxy_")) account.operator = { status: "unknown", eligible: false };
    }
    const proxyHealth = await readClaudeProxyHealthImpl(cached.accounts
      .filter(account => account.egress?.mode === "proxy" && account.egress.localStatus === "configured")
      .map(account => account.egress.profileRef));
    for (const account of cached.accounts) {
      if (account.egress?.mode !== "proxy" || account.egress.localStatus !== "configured") continue;
      account.egress.health = proxyHealth[account.egress.profileRef] ?? "unknown";
      const problem = claudeProxyHealthProblem(account);
      if (problem) account.operator = { status: problem.status.toLowerCase().replaceAll(" ", "_"), eligible: false };
    }

    const observedAtMs = Number(cached.nowMs);
    const cacheAgeMs = Number.isFinite(observedAtMs) ? Math.max(0, nowMs - observedAtMs) : null;
    cached.generatedAt = new Date(nowMs).toISOString();
    cached.nowMs = nowMs;
    cached.codexCli = localFallback.codexCli;
    cached.claudeCli = localFallback.claudeCli;
    cached.redis = buildRedisSummary({
      configRead,
      snapshot: {
        keyPrefix: cached.redis?.keyPrefix ?? redisConfig.keyPrefix,
        observedAt: cached.redis?.observedAt ?? null,
        credentials: cached.redisCredentials ?? [],
      },
      cachePath,
      status: "cache",
      error: "unavailable",
      cacheAgeMs,
    });
    cached.warnings = [
      ...(Array.isArray(cached.warnings) ? cached.warnings : []),
      { kind: "redis_status_cache_used" },
    ];
    return withPools(cached, null);
  } finally {
    try {
      await closeRedisStore(store);
    } catch {
      // Close failures do not replace the independently sourced view.
    }
    if (keeperObservation) await keeperObservation;
  }
}
