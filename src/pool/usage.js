import os from "node:os";
import { readAimgrConfig } from "../config/aimgr-config.js";
import { createClaudeAccountTransport } from "../network/claude-transport.js";
import { ClaudeRouteError, resolveOptionalClaudeEgressProfile } from "../network/claude-egress-policy.js";
import { rememberClaudeProtection } from "../network/claude-offline-binding.js";
import { ANTHROPIC_PROVIDER, OPENAI_CODEX_PROVIDER, XAI_PROVIDER } from "../core/constants.js";
import { normalizeCodexPlan } from "../core/codex-plan.js";
import { getAnthropicCredentialView } from "../credentials/anthropic.js";
import { buildCodexCredentialFingerprint } from "../credentials/codex.js";
import { clampPercent } from "../core/numbers.js";
import { isObject } from "../core/normalize.js";
import { fetchJsonWithTimeout } from "../io/fetch.js";
import { ensureStateShape } from "../state/schema.js";
import {
  acquireRedisCacheLock,
  readCachedProviderUsage,
  releaseRedisCacheLock,
  writeCachedProviderUsage,
} from "../status/redis-cache.js";
import { findCodexSessionWindow, findCodexWeekWindow, hasCodexUsageObservation, projectClaudeExtraUsage, projectCodexUsageMoney } from "./money.js";

export async function fetchXaiUsageSnapshot({
  accessToken,
  timeoutMs,
  fetchJsonWithTimeoutImpl = fetchJsonWithTimeout,
}) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };
  const billingRes = await fetchJsonWithTimeoutImpl(
    "https://cli-chat-proxy.grok.com/v1/billing",
    { method: "GET", headers },
    timeoutMs,
  );
  if (!billingRes.ok) {
    return {
      provider: XAI_PROVIDER,
      ok: false,
      status: billingRes.status,
      tokenExpired: billingRes.status === 401 || billingRes.status === 403,
    };
  }
  const billing = await billingRes.json();
  const settingsRes = await fetchJsonWithTimeoutImpl(
    "https://cli-chat-proxy.grok.com/v1/settings",
    { method: "GET", headers },
    timeoutMs,
  );
  const settings = settingsRes.ok ? await settingsRes.json() : {};
  const used = Number(billing?.config?.used?.val);
  const limit = Number(billing?.config?.monthlyLimit?.val);
  return {
    provider: XAI_PROVIDER,
    ok: true,
    used: Number.isFinite(used) ? used : null,
    limit: Number.isFinite(limit) ? limit : null,
    remaining: Number.isFinite(used) && Number.isFinite(limit) ? Math.max(0, limit - used) : null,
    periodStart: typeof billing?.config?.billingPeriodStart === "string" ? billing.config.billingPeriodStart : null,
    periodEnd: typeof billing?.config?.billingPeriodEnd === "string" ? billing.config.billingPeriodEnd : null,
    allowAccess: settings?.allow_access === true,
    subscriptionTier: typeof settings?.subscription_tier_display === "string"
      ? settings.subscription_tier_display
      : null,
  };
}

export async function fetchCodexUsageSnapshot({
  accessToken,
  accountId,
  timeoutMs,
  fetchJsonWithTimeoutImpl = fetchJsonWithTimeout,
  managedSubscription = false,
}) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "User-Agent": "CodexBar",
    Accept: "application/json",
    ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
  };

  const res = await fetchJsonWithTimeoutImpl(
    "https://chatgpt.com/backend-api/wham/usage",
    { method: "GET", headers },
    timeoutMs,
  );

  if (!res.ok) {
    let error;
    let moneyFields = projectCodexUsageMoney(null);
    try {
      const data = await res.json();
      moneyFields = extractCodexUsageMoney(data);
      const rawError = data?.error?.message ?? data?.message ?? data?.detail;
      if (typeof rawError === "string" && rawError.trim()) {
        error = rawError.trim();
      }
    } catch {
      // ignore parse errors
    }
    return {
      provider: OPENAI_CODEX_PROVIDER,
      ok: false,
      status: res.status,
      tokenExpired: res.status === 401 || res.status === 403,
      ...(error ? { error } : {}),
      ...moneyFields,
    };
  }

  const data = await res.json();
  const resetCreditsAvailableRaw = data?.rate_limit_reset_credits?.available_count;
  const resetCreditsAvailable = Number.isInteger(resetCreditsAvailableRaw) && resetCreditsAvailableRaw >= 0
    ? resetCreditsAvailableRaw
    : null;
  const windows = [];

  const primary = data?.rate_limit?.primary_window;
  if (primary) {
    const windowHours = Math.round(((primary.limit_window_seconds || 10800) * 1.0) / 3600);
    windows.push({
      label: windowHours >= 168 ? "Week" : windowHours >= 24 ? "Day" : `${windowHours}h`,
      usedPercent: clampPercent(primary.used_percent || 0),
      resetAt: primary.reset_at ? primary.reset_at * 1000 : undefined,
    });
  }

  const secondary = data?.rate_limit?.secondary_window;
  if (secondary) {
    const windowHours = Math.round(((secondary.limit_window_seconds || 86400) * 1.0) / 3600);
    const label = windowHours >= 168 ? "Week" : windowHours >= 24 ? "Day" : `${windowHours}h`;
    windows.push({
      label,
      usedPercent: clampPercent(secondary.used_percent || 0),
      resetAt: secondary.reset_at ? secondary.reset_at * 1000 : undefined,
    });
  }

  // Managed work requires measured usage on the exact windows. Keep legacy
  // display estimates out of that admission decision.
  const measuredUsage = seconds => {
    const matching = [primary, secondary].filter(window => window?.limit_window_seconds === seconds);
    const used = matching.length === 1 ? matching[0].used_percent : null;
    return Number.isFinite(used) && used >= 0 && used <= 100 ? used : null;
  };

  return {
    provider: OPENAI_CODEX_PROVIDER,
    ok: true,
    windows,
    plan: normalizeCodexPlan(data?.plan_type),
    ...(managedSubscription ? {
      managedWindowUsage: {
        short: measuredUsage(18_000),
        week: measuredUsage(604_800),
        // A missing short reading is ambiguous. A sole full-week primary with an
        // explicit empty secondary is a different subscription contract.
        weekOnly: primary?.limit_window_seconds === 604_800 && secondary === null &&
          Number.isSafeInteger(primary.reset_at) && primary.reset_at * 1000 > Date.now() &&
          data.rate_limit.allowed === true && data.rate_limit.limit_reached === false &&
          (data.additional_rate_limits == null ||
            (Array.isArray(data.additional_rate_limits) && !data.additional_rate_limits.length)),
      },
      creditsExplicitlyOff: data?.credits?.has_credits === false && data.credits.unlimited === false,
    } : {}),
    ...(resetCreditsAvailable !== null ? { resetCreditsAvailable } : {}),
    ...extractCodexUsageMoney(data),
  };
}

function extractCodexUsageMoney(data) {
  return projectCodexUsageMoney({
    ...extractCodexRateLimitMetadata(data),
    credits: isObject(data?.credits) ? {
      hasCredits: data.credits.has_credits,
      unlimited: data.credits.unlimited,
      overageLimitReached: data.credits.overage_limit_reached,
      balance: data.credits.balance,
      balanceVisible: data.credits.balance_visible,
    } : null,
    spendControl: isObject(data?.spend_control) ? {
      reached: data.spend_control.reached,
      individualLimit: data.spend_control.individual_limit,
    } : null,
  });
}

export function extractCodexRateLimitMetadata(data) {
  const rateLimit = data?.rate_limit;
  const topLevelType = data?.rate_limit_reached_type;
  return {
    allowed: typeof rateLimit?.allowed === "boolean" ? rateLimit.allowed : data?.allowed,
    limitReached: rateLimit?.limit_reached === true || data?.limit_reached === true,
    rateLimitReachedType: typeof topLevelType === "string" && topLevelType.trim()
      ? topLevelType
      : rateLimit?.rate_limit_reached_type,
  };
}

const CLAUDE_LIMIT_KINDS = new Set(["session", "weekly_all", "weekly_scoped"]);
const CLAUDE_LIMIT_SEVERITIES = new Set(["normal", "warning", "critical", "exceeded", "blocked"]);

function normalizeClaudeUsageLabel(value, fallback) {
  const label = typeof value === "string" ? value.trim() : "";
  if (label && label.length <= 40 && /^[A-Za-z0-9][A-Za-z0-9 ._:/()-]*$/.test(label)) {
    return label;
  }
  return fallback;
}

function claudeLimitSortRank(window) {
  if (window?.kind === "session") return 0;
  if (window?.kind === "weekly_all") return 1;
  if (window?.kind === "weekly_scoped") return 2;
  return 3;
}

export function buildClaudeUsageWindows(data) {
  if (Array.isArray(data?.limits) && data.limits.length > 0) {
    const windows = data.limits
      .map((limit, sourceIndex) => {
        const usedPercent = limit?.percent;
        if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return null;
        const rawKind = typeof limit?.kind === "string" ? limit.kind.trim() : "";
        if (!CLAUDE_LIMIT_KINDS.has(rawKind)) return null;
        const kind = rawKind;
        const modelName = normalizeClaudeUsageLabel(limit?.scope?.model?.display_name, "");
        const surfaceName = normalizeClaudeUsageLabel(
          limit?.scope?.surface?.display_name ?? limit?.scope?.surface,
          "",
        );
        if (kind === "weekly_scoped" && !modelName && !surfaceName) return null;
        const label =
          kind === "session"
            ? "5h"
            : kind === "weekly_all"
              ? "Week"
              : modelName || surfaceName;
        const resetAt = limit?.resets_at ? new Date(limit.resets_at).getTime() : undefined;
        const rawSeverity = typeof limit?.severity === "string" ? limit.severity.trim().toLowerCase() : "";
        const severity = CLAUDE_LIMIT_SEVERITIES.has(rawSeverity) ? rawSeverity : "";
        return {
          label,
          usedPercent: clampPercent(usedPercent),
          ...(Number.isFinite(resetAt) ? { resetAt } : {}),
          ...(kind ? { kind } : {}),
          ...(severity ? { severity } : {}),
          ...(typeof limit?.is_active === "boolean" ? { active: limit.is_active } : {}),
          sourceIndex,
        };
      })
      .filter(Boolean)
      .sort((left, right) => claudeLimitSortRank(left) - claudeLimitSortRank(right) || left.sourceIndex - right.sourceIndex)
      .map(({ sourceIndex: _sourceIndex, ...window }) => window);
    if (windows.length > 0) {
      return windows;
    }
  }
  const windows = [];

  if (typeof data?.five_hour?.utilization === "number" && Number.isFinite(data.five_hour.utilization)) {
    windows.push({
      label: "5h",
      usedPercent: clampPercent(data.five_hour.utilization),
      resetAt: data.five_hour.resets_at ? new Date(data.five_hour.resets_at).getTime() : undefined,
    });
  }

  if (typeof data?.seven_day?.utilization === "number" && Number.isFinite(data.seven_day.utilization)) {
    windows.push({
      label: "Week",
      usedPercent: clampPercent(data.seven_day.utilization),
      resetAt: data.seven_day.resets_at ? new Date(data.seven_day.resets_at).getTime() : undefined,
    });
  }

  if (typeof data?.seven_day_sonnet?.utilization === "number" && Number.isFinite(data.seven_day_sonnet.utilization)) {
    windows.push({
      label: "Fable",
      usedPercent: clampPercent(data.seven_day_sonnet.utilization),
      resetAt: data.seven_day_sonnet.resets_at ? new Date(data.seven_day_sonnet.resets_at).getTime() : undefined,
    });
  }

  if (typeof data?.seven_day_opus?.utilization === "number" && Number.isFinite(data.seven_day_opus.utilization)) {
    windows.push({
      label: "Opus",
      usedPercent: clampPercent(data.seven_day_opus.utilization),
      resetAt: data.seven_day_opus.resets_at ? new Date(data.seven_day_opus.resets_at).getTime() : undefined,
    });
  }

  return windows;
}

export async function fetchClaudeUsageSnapshot({
  label,
  state,
  record,
  credential,
  homeDir = os.homedir(),
  profiles = readAimgrConfig({ homeDir }).config.claudeProxyProfiles,
  timeoutMs = 8000,
  fetchJsonWithTimeoutImpl = fetchJsonWithTimeout,
  createClaudeAccountTransportImpl = createClaudeAccountTransport,
}) {
  const operationState = record ? {
    accounts: { [record.label]: { provider: record.provider, egress: record.policy?.egress } },
    credentials: { anthropic: { [record.label]: credential ?? record.credential } },
  } : state?.accountsByProvider?.[ANTHROPIC_PROVIDER]?.[label] ? {
    ...state, accounts: { ...state.accounts, [label]: state.accountsByProvider[ANTHROPIC_PROVIDER][label] },
  } : state;
  const operationLabel = record?.label ?? label;
  // An unscoped legacy view can retain Claude credentials while another
  // provider overwrites the same account label. Never infer opt-out from it.
  if (operationState?.accounts?.[operationLabel]?.provider !== ANTHROPIC_PROVIDER) {
    throw new ClaudeRouteError("missing_proxy_assignment", { label: operationLabel });
  }
  const profile = resolveOptionalClaudeEgressProfile({ label: operationLabel,
    account: operationState?.accounts?.[operationLabel], profiles,
    previouslyProtected: rememberClaudeProtection(homeDir, operationLabel, operationState?.accounts?.[operationLabel]) !== null });
  if (!profile) {
    const credential = getAnthropicCredentialView(operationState?.credentials?.anthropic?.[operationLabel]);
    if (!credential?.access) throw new Error("Claude usage requires account credentials.");
    return fetchClaudeUsageWithTransport({ accessToken: credential.access, timeoutMs, fetchJsonWithTimeoutImpl });
  }
  const operation = createClaudeAccountTransportImpl({ label: operationLabel, state: operationState, profiles, timeoutMs });
  try {
    const credential = getAnthropicCredentialView(operation.credential);
    if (!credential?.access) throw new Error("Claude usage requires account credentials.");
    const result = await fetchClaudeUsageWithTransport({
      accessToken: credential.access,
      timeoutMs,
      fetchJsonWithTimeoutImpl: (url, init, timeout) => fetchJsonWithTimeoutImpl(url, init, timeout, { fetchImpl: operation.fetch }),
    });
    // JSON parsing also reports body-read errors. Preserve a terminal route
    // failure even when the usage parser classified that error as malformed.
    if (operation.failure) throw operation.failure;
    return result;
  } catch (error) {
    // The request's own deadline can expire while SOCKS admission or route
    // validation is still pending. Establish route health before classifying
    // that as an ordinary API timeout, so selection cannot hide a proxy outage.
    if (!operation.failure) await operation.check();
    throw operation.failure ?? error;
  } finally { await operation.close(); }
}

async function fetchClaudeUsageWithTransport({
  accessToken,
  timeoutMs,
  fetchJsonWithTimeoutImpl = fetchJsonWithTimeout,
}) {
  const res = await fetchJsonWithTimeoutImpl(
    "https://api.anthropic.com/api/oauth/usage",
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": "aimgr",
        Accept: "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "oauth-2025-04-20",
      },
    },
    timeoutMs,
  );

  if (!res.ok) {
    let message;
    try {
      const data = await res.json();
      const raw = data?.error?.message;
      if (typeof raw === "string" && raw.trim()) {
        message = raw.trim();
      }
    } catch (error) {
      if (error?.name === "AbortError" || error?.name === "TimeoutError" || error instanceof ClaudeRouteError) throw error;
      // ignore parse errors
    }

    const missingScope = res.status === 403 && message?.includes("scope requirement user:profile");
    return {
      provider: ANTHROPIC_PROVIDER,
      ok: false,
      status: res.status,
      ...(message ? { error: message } : {}),
      ...(missingScope ? { missingScope: true } : {}),
      ...(!missingScope && (res.status === 401 || res.status === 403) ? { tokenExpired: true } : {}),
    };
  }

  let data;
  try {
    data = await res.json();
  } catch (error) {
    if (error?.name === "AbortError" || error?.name === "TimeoutError" || error instanceof ClaudeRouteError) throw error;
    return {
      provider: ANTHROPIC_PROVIDER,
      ok: false,
      status: "malformed",
    };
  }
  const windows = buildClaudeUsageWindows(data);
  const extraUsage = projectClaudeExtraUsage(data);
  if (windows.length === 0) {
    return {
      provider: ANTHROPIC_PROVIDER,
      ok: false,
      status: "malformed",
      extraUsage,
    };
  }
  const opusUnavailable =
    Object.hasOwn(data ?? {}, "seven_day_opus") && (data?.seven_day_opus === null || data?.seven_day_opus === undefined);

  return {
    provider: ANTHROPIC_PROVIDER,
    ok: true,
    windows,
    extraUsage,
    ...(opusUnavailable ? { opusUnavailable: true } : {}),
  };
}

export function getCodexUsagePercents(snapshot) {
  if (!snapshot || snapshot.ok !== true) {
    return { primaryUsedPct: 100, secondaryUsedPct: 100 };
  }
  const windows = Array.isArray(snapshot.windows) ? snapshot.windows : [];
  const codex = !snapshot.provider || snapshot.provider === OPENAI_CODEX_PROVIDER;
  const week = codex ? findCodexWeekWindow(windows) : null;
  const session = codex ? findCodexSessionWindow(windows) : null;
  // Keep primary as the short window when there is one, regardless of WHAM order.
  const primary = session ?? (week && windows.length > 1 ? windows.find((window) => window !== week) : windows[0]);
  const secondary = week ?? (session ? windows.find((window) => window !== primary) : windows[1]);
  return {
    primaryUsedPct: clampPercent(primary?.usedPercent ?? 0),
    secondaryUsedPct: clampPercent(secondary === primary ? 0 : secondary?.usedPercent ?? 0),
  };
}

export async function probeUsageSnapshotsByProvider(state, { fetchJsonWithTimeoutImpl = fetchJsonWithTimeout, homeDir = os.homedir(), profiles } = {}) {
  ensureStateShape(state);
  const usageByProvider = {
    [OPENAI_CODEX_PROVIDER]: {},
    [ANTHROPIC_PROVIDER]: {},
  };
  const probes = [];

  for (const [label, cred] of Object.entries(state.credentials[OPENAI_CODEX_PROVIDER])) {
    if (!isObject(cred) || typeof cred.access !== "string") continue;
    probes.push(
      (async () => {
        const accountId = typeof cred.accountId === "string" ? cred.accountId.trim() : null;
        try {
          usageByProvider[OPENAI_CODEX_PROVIDER][label] = await fetchCodexUsageSnapshot({
            accessToken: cred.access,
            accountId,
            timeoutMs: 8000,
            fetchJsonWithTimeoutImpl,
          });
        } catch (err) {
          usageByProvider[OPENAI_CODEX_PROVIDER][label] = {
            provider: OPENAI_CODEX_PROVIDER,
            ok: false,
            status: "error",
            error: String(err?.message ?? err),
            ...(err instanceof ClaudeRouteError ? { routeError: { code: err.code, label: err.label, profileRef: err.profileRef } } : {}),
          };
        }
      })(),
    );
  }

  for (const [label, storedCredential] of Object.entries(state.credentials[ANTHROPIC_PROVIDER])) {
    const cred = getAnthropicCredentialView(storedCredential);
    if (!isObject(cred) || typeof cred.access !== "string") continue;
    probes.push(
      (async () => {
        try {
          usageByProvider[ANTHROPIC_PROVIDER][label] = await fetchClaudeUsageSnapshot({
            label, state, homeDir, profiles,
            timeoutMs: 8000,
            allowWebFallback: false,
            fetchJsonWithTimeoutImpl,
          });
        } catch (err) {
          usageByProvider[ANTHROPIC_PROVIDER][label] = {
            provider: ANTHROPIC_PROVIDER,
            ok: false,
            status: "error",
            error: String(err?.message ?? err),
            ...(err instanceof ClaudeRouteError ? { routeError: { code: err.code, label: err.label, profileRef: err.profileRef } } : {}),
          };
        }
      })(),
    );
  }

  await Promise.all(probes);
  return usageByProvider;
}

function codexUsageUnavailable() {
  return {
    provider: OPENAI_CODEX_PROVIDER,
    ok: false,
    status: "unavailable",
    source: "unavailable",
    stale: false,
  };
}

export const CODEX_USAGE_FRESH_MS = 5 * 60_000;
const FLEET_CODEX_USAGE_FRESH_MS = 90_000;

/**
 * Build the shared provider-usage snapshot consumed by status and automatic
 * Codex selection. Live values win. A cache entry is usable only for the exact
 * credential fingerprint that produced it, and its age stays visible.
 */
export async function collectCodexUsageSnapshots({
  state,
  homeDir,
  env = {},
  nowMs = Date.now(),
  refreshLabel,
  probeUsageSnapshotsByProviderImpl = probeUsageSnapshotsByProvider,
} = {}) {
  ensureStateShape(state);
  const canUseCache = typeof homeDir === "string" && homeDir.trim().length > 0;
  const cached = canUseCache
    ? readCachedProviderUsage({ homeDir, provider: OPENAI_CODEX_PROVIDER }).entries
    : {};
  const resolvedCodex = {};
  const nextCacheEntries = {};
  const credentialsToProbe = {};
  const credentialFacts = new Map();

  for (const [label, credential] of Object.entries(state.credentials[OPENAI_CODEX_PROVIDER])) {
    let identityBinding;
    try {
      identityBinding = buildCodexCredentialFingerprint(credential);
    } catch {
      resolvedCodex[label] = codexUsageUnavailable();
      continue;
    }
    const cachedEntry = cached[label];
    const cacheMatches = cachedEntry?.identityBinding === identityBinding && hasCodexUsageObservation(cachedEntry.usage);
    const lastAttemptAtMs = Number(cachedEntry?.lastAttemptAtMs);
    const attemptAgeMs = Number.isFinite(lastAttemptAtMs) ? nowMs - lastAttemptAtMs : null;
    const usageObservedAtMs = Number(cachedEntry?.usageObservedAtMs);
    const usageAgeMs = Number.isFinite(usageObservedAtMs) ? Math.max(0, nowMs - usageObservedAtMs) : null;
    const failedLatestAttempt = lastAttemptAtMs > usageObservedAtMs;
    const cacheLifetime = label === refreshLabel && !failedLatestAttempt
      ? FLEET_CODEX_USAGE_FRESH_MS : CODEX_USAGE_FRESH_MS;
    if (
      cacheMatches
      && Number.isFinite(attemptAgeMs)
      && attemptAgeMs >= 0
      && attemptAgeMs <= cacheLifetime
    ) {
      resolvedCodex[label] = {
        ...cachedEntry.usage,
        plan: normalizeCodexPlan(cachedEntry.subscriptionType),
        source: "cache",
        stale: failedLatestAttempt || usageAgeMs === null || usageAgeMs > cacheLifetime,
        observedAtMs: Number.isFinite(usageObservedAtMs) ? usageObservedAtMs : null,
        ageMs: usageAgeMs,
      };
      nextCacheEntries[label] = cachedEntry;
      continue;
    }
    credentialsToProbe[label] = credential;
    credentialFacts.set(label, { identityBinding, cachedEntry, cacheMatches });
  }

  let liveByProvider = {};
  if (Object.keys(credentialsToProbe).length > 0) {
    const reducedState = structuredClone(state);
    reducedState.credentials[OPENAI_CODEX_PROVIDER] = credentialsToProbe;
    reducedState.credentials[ANTHROPIC_PROVIDER] = {};
    try {
      liveByProvider = await probeUsageSnapshotsByProviderImpl(reducedState, { env });
    } catch {
      liveByProvider = {};
    }
  }
  const liveCodex = isObject(liveByProvider?.[OPENAI_CODEX_PROVIDER])
    ? liveByProvider[OPENAI_CODEX_PROVIDER]
    : {};

  for (const [label, { identityBinding, cachedEntry, cacheMatches }] of credentialFacts) {
    const live = liveCodex[label] ?? codexUsageUnavailable();
    // Do not let a cached credit reading override a fresh provider stop.
    if (hasCodexUsageObservation(live)) {
      const plan = normalizeCodexPlan(live.plan) ?? (cacheMatches ? normalizeCodexPlan(cachedEntry.subscriptionType) : null);
      resolvedCodex[label] = {
        ...live,
        ...projectCodexUsageMoney(live),
        plan,
        source: "live",
        stale: false,
        observedAtMs: nowMs,
        ageMs: 0,
      };
      nextCacheEntries[label] = {
        identityBinding,
        subscriptionType: plan,
        usageObservedAtMs: nowMs,
        lastAttemptAtMs: nowMs,
        usage: live,
      };
      continue;
    }
    if (cacheMatches) {
      const observedAtMs = Number(cachedEntry.usageObservedAtMs);
      resolvedCodex[label] = {
        ...cachedEntry.usage,
        plan: normalizeCodexPlan(cachedEntry.subscriptionType),
        source: "cache",
        stale: true,
        observedAtMs: Number.isFinite(observedAtMs) ? observedAtMs : null,
        ageMs: Number.isFinite(observedAtMs) ? Math.max(0, nowMs - observedAtMs) : null,
        liveStatus: live?.status ?? "unavailable",
      };
      nextCacheEntries[label] = {
        ...cachedEntry,
        lastAttemptAtMs: nowMs,
      };
      continue;
    }
    resolvedCodex[label] = {
      ...codexUsageUnavailable(),
      ...(typeof live?.status === "string" || Number.isFinite(Number(live?.status))
        ? { status: live.status }
        : {}),
      ...(live?.tokenExpired === true ? { tokenExpired: true } : {}),
      ...(live?.missingScope === true ? { missingScope: true } : {}),
    };
  }

  if (canUseCache) {
    const lock = acquireRedisCacheLock({ homeDir, nowMs });
    if (lock) {
      try {
        writeCachedProviderUsage({
          homeDir,
          provider: OPENAI_CODEX_PROVIDER,
          entries: nextCacheEntries,
        });
      } catch {
        // Selection/status remain usable when this non-authoritative cache is
        // missing, unsafe, or temporarily unwritable.
      } finally {
        releaseRedisCacheLock(lock);
      }
    }
  }

  return {
    [OPENAI_CODEX_PROVIDER]: resolvedCodex,
    [ANTHROPIC_PROVIDER]: {},
  };
}

// R6: route failures must stop automatic account selection, not look like an
// exhausted/unavailable account that silently rotates to another credential.
// Regression: test/network/claude-optional-privacy.test.js (mixed accounts).
export function assertNoClaudeRouteErrors(usageByLabel) {
  for (const entry of Object.values(usageByLabel ?? {})) {
    if (entry?.routeError) throw new ClaudeRouteError(entry.routeError.code, entry.routeError);
  }
}
