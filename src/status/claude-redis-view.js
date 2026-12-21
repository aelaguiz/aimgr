import { readClaudeAccountMetadata } from "../coordination/claude-metadata.js";
import { readClaudeEnvironment } from "../privacy/claude-environment.js";
import { readLocalClaudeCredential } from "../credentials/claude-local.js";
import { CLAUDE_ROUTE_ERROR_CODES, ClaudeRouteError } from "../network/claude-egress-policy.js";
import crypto from "node:crypto";
import { getRedisConfig, readAimgrConfig } from "../config/aimgr-config.js";
import {
  closeRedisStore,
  connectRedisStore,
  readCredentialRecordsByProvider,
  REDIS_CONNECTION_POLICY_OBSERVE,
} from "../coordination/redis-store.js";
import { readHeldRedisCredentialLeaseLabels } from "../coordination/redis-credential-lease.js";
import { buildStableIdentityForCredential } from "../coordination/login-publish.js";
import { ANTHROPIC_PROVIDER, isClaudeModelPreset } from "../core/constants.js";
import { isObject, normalizeLabel } from "../core/normalize.js";
import { parseExpiresAtToMs } from "../core/time.js";
import {
  hasCompleteClaudeNativeBundle,
  buildClaudeCredentialSummaryFromBundle,
} from "../credentials/claude-bundle.js";
import { getAnthropicCredentialView } from "../credentials/anthropic.js";
import { resolveAimgrRedisCachePath } from "../io/paths.js";
import { fetchClaudeUsageSnapshot } from "../pool/usage.js";
import { projectClaudeUsageMoney, resolveAccountMoney } from "../pool/money.js";
import { readClaudeSessionUsage } from "./claude-session-usage.js";
import { describeClaudeEgress, formatClaudeEgress, formatClaudeProxyHealth, claudeProxyHealthProblem, hasNoLocalClaudeRoute } from "./claude-egress.js";
import { readClaudeProxyHealth } from "./claude-proxy-health.js";
import { rememberClaudeProtection } from "../network/claude-offline-binding.js";
import { CLAUDE_ADMITTED_PLANS } from "../privacy/claude-provider-admission.js";
import {
  CLAUDE_MEASURED_WEEK_WEIGHTS,
  averageStatusNumbers,
  buildPoolAccountRow,
  buildStatusPool,
  claudePlanWeekWeights,
  formatClaudeExtraUsageLines,
  formatClaudePoolWeightNote,
  formatPoolCapacityLines,
  formatStatusDeltaMsCell,
  formatStatusTable,
  summarizePoolCapacity,
} from "./table.js";
import {
  acquireRedisCacheLock,
  readCachedProviderUsage,
  releaseRedisCacheLock,
  writeCachedProviderUsage,
} from "./redis-cache.js";

export const CLAUDE_REDIS_USAGE_FRESH_MS = 5 * 60_000;
// Usage inside a window only rises, and only through use, so a reading stays a
// true lower bound until that window resets. An idle account's access token
// expires and AIM no longer refreshes idle accounts, so its last reading is
// kept this long (the longest window is a week) instead of going blank.
export const CLAUDE_REDIS_USAGE_STALE_MAX_MS = 8 * 24 * 60 * 60_000;
export const CLAUDE_REDIS_USAGE_CONCURRENCY = 3;
export const CLAUDE_REDIS_READ_TIMEOUT_MS = 2_000;

const WINDOW_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._:/()-]{0,39}$/;
const IDENTITY_BINDING_PATTERN = /^sha256:[a-f0-9]{64}$/;
const WINDOW_KINDS = new Set(["session", "weekly_all", "weekly_scoped"]);
const WINDOW_SEVERITIES = new Set(["normal", "warning", "critical", "exceeded", "blocked"]);
const EVIDENCE_GRADES = new Set([
  "provider-current",
  "provider-recent",
  "historical-strong",
  "historical-weak",
  "contradictory",
]);
const EVIDENCE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CLAUDE_REDIS_ACCOUNTS = 256;
const MAX_CLAUDE_USAGE_WINDOWS = 16;
const HEALTHY_USAGE_STATES = new Set(["usage_readable", "usage_limited"]);
const HUMAN_ACTION_CREDENTIAL_STATES = new Set([
  "credential_candidate",
  "credential_incomplete",
  "identity_unverified",
  "identity_mismatch",
  "credential_generation_invalid",
  "scope_blocked",
  "duplicate_account",
]);
const CACHEABLE_AUTH_STATES = new Set([
  ...CLAUDE_ROUTE_ERROR_CODES,
  ...HEALTHY_USAGE_STATES,
  "scope_blocked",
  "stale_auth",
  "auth_invalid",
  "provider_throttled",
  "provider_error",
  "http_error",
  "malformed_response",
  "timeout",
  "network_error",
]);
const PLAN_TOKEN_MAP = new Map([
  ["max_20x", "max_20x"],
  ["claude_max_20x", "max_20x"],
  ["default_claude_max_20x", "max_20x"],
  ["oauth_claude_max_20x", "max_20x"],
  ["max", "max"],
  ["claude_max", "max"],
  ["oauth_claude_max", "max"],
  ["pro", "pro"],
  ["claude_pro", "pro"],
  ["oauth_claude_pro", "pro"],
  ["team", "team"],
  ["enterprise", "enterprise"],
  ["free", "free"],
]);

function emptyUsage() {
  return { provider: ANTHROPIC_PROVIDER, ok: false, windows: [], ...projectClaudeUsageMoney(null) };
}

function normalizePlan(value) {
  const plan = typeof value === "string" ? value.trim().toLowerCase() : "";
  return PLAN_TOKEN_MAP.get(plan) ?? null;
}

function normalizeBillingEvidence(record, nowMs) {
  const provenance = isObject(record?.provenance) ? record.provenance : {};
  const evidenceGrade = typeof provenance.evidenceGrade === "string"
    && EVIDENCE_GRADES.has(provenance.evidenceGrade.trim())
    ? provenance.evidenceGrade.trim()
    : null;
  const rawDate = typeof provenance.evidenceAsOf === "string" ? provenance.evidenceAsOf.trim() : "";
  const parsedDate = EVIDENCE_DATE_PATTERN.test(rawDate) ? new Date(`${rawDate}T00:00:00.000Z`) : null;
  const now = new Date(nowMs);
  const today = Number.isFinite(now.getTime()) ? now.toISOString().slice(0, 10) : null;
  const evidenceAsOf = parsedDate
    && today
    && Number.isFinite(parsedDate.getTime())
    && parsedDate.toISOString().slice(0, 10) === rawDate
    && rawDate <= today
    ? rawDate
    : null;
  return evidenceGrade && evidenceAsOf
    ? { evidenceGrade, evidenceAsOf }
    : { evidenceGrade: null, evidenceAsOf: null };
}

function numericWindowValue(value) {
  return typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;
}

function normalizeUsageWindow(value) {
  if (!isObject(value)) return null;
  const label = typeof value.label === "string" ? value.label.trim() : "";
  const usedPercent = numericWindowValue(value.usedPercent);
  if (!WINDOW_LABEL_PATTERN.test(label) || !Number.isFinite(usedPercent)) return null;
  const resetAt = numericWindowValue(value.resetAt);
  const observedAtMs = normalizeTimestamp(value.observedAtMs, Number.MAX_SAFE_INTEGER);
  const kind = typeof value.kind === "string" && WINDOW_KINDS.has(value.kind.trim())
    ? value.kind.trim()
    : null;
  const severity = typeof value.severity === "string" && WINDOW_SEVERITIES.has(value.severity.trim().toLowerCase())
    ? value.severity.trim().toLowerCase()
    : null;
  return {
    label,
    usedPercent: Math.max(0, Math.min(100, usedPercent)),
    ...(Number.isFinite(resetAt) ? { resetAt } : {}),
    ...(observedAtMs === null ? {} : { observedAtMs }),
    ...(kind ? { kind } : {}),
    ...(severity ? { severity } : {}),
    ...(typeof value.active === "boolean" ? { active: value.active } : {}),
  };
}

function normalizeUsage(value) {
  const windows = Array.isArray(value?.windows)
    ? value.windows.slice(0, MAX_CLAUDE_USAGE_WINDOWS).map(normalizeUsageWindow).filter(Boolean)
    : [];
  return {
    provider: ANTHROPIC_PROVIDER,
    ok: windows.length > 0,
    windows,
    ...projectClaudeUsageMoney(value),
  };
}

function filterUnexpiredUsage(value, nowMs) {
  const normalized = normalizeUsage(value);
  const windows = normalized.windows.filter((window) => {
    const resetAt = Number(window.resetAt);
    return !Number.isFinite(resetAt) || resetAt > nowMs;
  });
  return { ...normalized, ok: windows.length > 0, windows };
}

// Expiry releases a local hold. Only another observation can establish
// what is left after reset. Keep the dated meter for display and history.
function projectLastKnownUsage(value, nowMs) {
  const normalized = normalizeUsage(value);
  const windows = normalized.windows.map((window) => {
    const resetAt = Number(window.resetAt);
    if (!Number.isFinite(resetAt) || resetAt > nowMs) return window;
    return { ...window, active: false, expired: true };
  });
  return { ...normalized, ok: windows.length > 0, windows };
}

function hasExpiredActiveWindow(entry, nowMs) {
  return Array.isArray(entry?.usage?.windows) && entry.usage.windows.some((window) => {
    const resetAt = Number(window?.resetAt);
    return window?.active !== false && Number.isFinite(resetAt) && resetAt <= nowMs;
  });
}

function hasExhaustedActiveWindow(usage) {
  return Array.isArray(usage?.windows) && usage.windows.some((window) => {
    if (window?.active === false) return false;
    return Number(window?.usedPercent) >= 100 || ["exceeded", "blocked"].includes(window?.severity);
  });
}

function normalizeTimestamp(value, nowMs) {
  const timestamp = Number(value);
  return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= nowMs ? timestamp : null;
}

function ageFrom(nowMs, timestamp) {
  const normalized = normalizeTimestamp(timestamp, nowMs);
  return normalized === null ? Number.POSITIVE_INFINITY : nowMs - normalized;
}

// A live session can update allowance windows, but only this machine's
// provider reading can update the spend timestamp. Use the latter even if
// those windows have expired or have been replaced in the meantime.
export function recentClaudeUsageMoney(usage, nowMs) {
  const projected = projectClaudeUsageMoney(usage);
  return projected.extraUsageObservedAtMs !== null
    && nowMs - projected.extraUsageObservedAtMs <= CLAUDE_REDIS_USAGE_STALE_MAX_MS
    ? projected : projectClaudeUsageMoney(null);
}

function normalizeCachedEntry(label, value, nowMs) {
  if (!isCanonicalLabel(label) || !isObject(value)) return null;
  const identityBinding = typeof value.identityBinding === "string" && IDENTITY_BINDING_PATTERN.test(value.identityBinding)
    ? value.identityBinding
    : null;
  const lastAttemptAtMs = normalizeTimestamp(value.lastAttemptAtMs, nowMs);
  if (!identityBinding || lastAttemptAtMs === null) return null;
  const usageObservedAtMs = normalizeTimestamp(value.usageObservedAtMs, nowMs);
  const usage = usageObservedAtMs === null ? emptyUsage() : normalizeUsage(value.usage);
  Object.assign(usage, recentClaudeUsageMoney(value.usage, nowMs));
  const opus = findWindow(usage, ["Opus"]);
  if (opus && opus.observedAtMs === undefined && value.origin !== "session") {
    opus.observedAtMs = usageObservedAtMs;
  }
  const rawAuthState = typeof value.authState === "string" ? value.authState.trim() : "";
  const authState = CACHEABLE_AUTH_STATES.has(rawAuthState)
    ? rawAuthState
    : usage.ok
      ? hasExhaustedActiveWindow(usage) ? "usage_limited" : "usage_readable"
      : "status_unavailable";
  const rawErrorKind = typeof value.errorKind === "string" ? value.errorKind.trim() : "";
  return {
    identityBinding,
    subscriptionType: normalizePlan(value.subscriptionType),
    rateLimitTier: normalizePlan(value.rateLimitTier),
    authState,
    errorKind: CACHEABLE_AUTH_STATES.has(rawErrorKind) && !HEALTHY_USAGE_STATES.has(rawErrorKind)
      ? rawErrorKind
      : null,
    usageObservedAtMs: usage.ok ? usageObservedAtMs : null,
    lastAttemptAtMs,
    usage,
    ...(value.origin === "session" ? { origin: "session" } : {}),
  };
}

function normalizeCacheEntries(rawEntries, nowMs) {
  const entries = new Map();
  for (const [label, value] of Object.entries(isObject(rawEntries) ? rawEntries : {}).slice(0, MAX_CLAUDE_REDIS_ACCOUNTS)) {
    const normalized = normalizeCachedEntry(label, value, nowMs);
    if (normalized) entries.set(label, normalized);
  }
  return entries;
}

function serializeCacheEntries(entries) {
  return Object.fromEntries(
    [...entries.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, MAX_CLAUDE_REDIS_ACCOUNTS)
      .map(([label, entry]) => [label, {
        identityBinding: entry.identityBinding,
        subscriptionType: normalizePlan(entry.subscriptionType),
        rateLimitTier: normalizePlan(entry.rateLimitTier),
        authState: CACHEABLE_AUTH_STATES.has(entry.authState) ? entry.authState : "status_unavailable",
        errorKind: CACHEABLE_AUTH_STATES.has(entry.errorKind) && !HEALTHY_USAGE_STATES.has(entry.errorKind)
          ? entry.errorKind
          : null,
        usageObservedAtMs: normalizeTimestamp(entry.usageObservedAtMs, Number.MAX_SAFE_INTEGER),
        lastAttemptAtMs: normalizeTimestamp(entry.lastAttemptAtMs, Number.MAX_SAFE_INTEGER),
        usage: normalizeUsage(entry.usage),
        ...(entry.origin === "session" ? { origin: "session" } : {}),
      }]),
  );
}

function isCanonicalLabel(value) {
  if (typeof value !== "string" || value.length > 256) return false;
  try {
    return normalizeLabel(value) === value;
  } catch {
    return false;
  }
}

function compactIdentity(value) {
  if (!isObject(value)) return {};
  const fields = ["accountUuid", "emailAddress", "organizationUuid"];
  return Object.fromEntries(
    fields
      .map((field) => [field, typeof value[field] === "string" ? value[field].trim().toLowerCase() : ""])
      .filter(([, fieldValue]) => fieldValue),
  );
}

function identitiesAgree(storedIdentity, derivedIdentity) {
  const stored = compactIdentity(storedIdentity);
  const derived = compactIdentity(derivedIdentity);
  const required = ["accountUuid", "emailAddress", "organizationUuid"];
  return required.every((key) => stored[key] && derived[key] && derived[key] === stored[key]);
}

function identityMaterialIsComplete(value) {
  const identity = compactIdentity(value);
  return ["accountUuid", "emailAddress", "organizationUuid"].every((key) => Boolean(identity[key]));
}

function buildAccountIdentityKey(record, derivedIdentity) {
  const identity = compactIdentity(record?.identity);
  if (Object.keys(identity).length === 0 || !identitiesAgree(identity, derivedIdentity)) return null;
  const canonical = Object.fromEntries(Object.entries(identity).sort(([left], [right]) => left.localeCompare(right)));
  const digest = crypto
    .createHash("sha256")
    .update(`${ANTHROPIC_PROVIDER}\u0000${JSON.stringify(canonical)}`)
    .digest("hex");
  return `sha256:${digest}`;
}

function buildIdentityBinding(record, accountIdentityKey, credentialGeneration) {
  if (!accountIdentityKey || !credentialGeneration) return null;
  const digest = crypto
    .createHash("sha256")
    .update(`${ANTHROPIC_PROVIDER}\u0000${record.label}\u0000${credentialGeneration}\u0000${accountIdentityKey}`)
    .digest("hex");
  return `sha256:${digest}`;
}

function buildCredentialFacts(record, nowMs, { homeDir, environment, legacyAuthority = false } = {}) {
  let local;
  if (!legacyAuthority) {
    try { local = environment ? readLocalClaudeCredential({homeDir,label:record.label,metadata:record,environment}) : null; }
    catch { local = { status: "local_auth_unavailable" }; }
  }
  const storedCredential = legacyAuthority ? (isObject(record?.credential) ? record.credential : {}) : (local?.credential ?? {});
  const credential = getAnthropicCredentialView(storedCredential);
  const candidateRecord = legacyAuthority && record?.health?.status === "candidate";
  const summary = buildClaudeCredentialSummaryFromBundle(credential);
  const derivedIdentity = buildStableIdentityForCredential(ANTHROPIC_PROVIDER, credential);
  const storedIdentityComplete = identityMaterialIsComplete(record?.identity);
  const derivedIdentityComplete = identityMaterialIsComplete(derivedIdentity);
  const identityMismatch = storedIdentityComplete
    && derivedIdentityComplete
    && !identitiesAgree(record.identity, derivedIdentity);
  const accountIdentityKey = buildAccountIdentityKey(record, derivedIdentity);
  // Duplicate primary labels are a metadata conflict even on a machine where
  // only one label has signed in. Local bearer availability cannot hide it.
  const metadataIdentity = compactIdentity(record?.identity);
  const duplicateIdentityKey = !legacyAuthority && metadataIdentity.accountUuid && metadataIdentity.organizationUuid
    ? crypto.createHash("sha256").update(JSON.stringify([metadataIdentity.accountUuid, metadataIdentity.organizationUuid])).digest("hex")
    : accountIdentityKey;
  const credentialGeneration = legacyAuthority ? (Number.isSafeInteger(record?.version) && record.version > 0 ? record.version : null) : local?.owner?.grant?.id;
  const identityBinding = buildIdentityBinding(record, accountIdentityKey, credentialGeneration);
  const expectedEmail = typeof record?.policy?.expect?.email === "string"
    ? record.policy.expect.email.trim().toLowerCase()
    : "";
  const actualEmail = typeof summary?.emailAddress === "string" ? summary.emailAddress.trim().toLowerCase() : "";
  const expiresMs = parseExpiresAtToMs(summary?.expiresAt);
  const subscriptionType = normalizePlan(summary?.subscriptionType);
  const rateLimitTier = normalizePlan(summary?.rateLimitTier);
  const evidence = normalizeBillingEvidence(record, nowMs);
  const reauthRequired = legacyAuthority ? record?.policy?.reauth?.blockedReason === "oauth_reauth_required" : local?.status === "reauth_required";
  const scopes = Array.isArray(summary?.scopes) ? summary.scopes : [];

  let state;
  if (reauthRequired) {
    state = "reauth_required";
  } else if (local?.status === "identity_mismatch") {
    state = "identity_mismatch";
  } else if (local?.status === "local_auth_unavailable") {
    state = "credential_incomplete";
  } else if (Object.keys(storedCredential).length === 0) {
    state = "credential_missing";
  } else if (candidateRecord) {
    state = "credential_candidate";
  } else if (!credential || !hasCompleteClaudeNativeBundle(credential)) {
    state = "credential_incomplete";
  } else if (!expectedEmail) {
    state = "identity_unverified";
  } else if (expectedEmail !== actualEmail || identityMismatch) {
    state = "identity_mismatch";
  } else if (expiresMs === null || expiresMs <= nowMs) {
    state = "credential_expired";
  } else if (!accountIdentityKey) {
    state = "identity_unverified";
  } else if (credentialGeneration === null) {
    state = "credential_generation_invalid";
  } else if (!scopes.includes("user:profile")) {
    state = "scope_blocked";
  } else {
    state = "credential_ready";
  }

  return {
    record,
    credential,
    accessToken: state === "credential_ready" ? summary.access : null,
    state,
    credentialReady: state === "credential_ready",
    identityPolicyMatched: Boolean(accountIdentityKey && expectedEmail && expectedEmail === actualEmail),
    duplicateEligible: legacyAuthority ? Boolean(accountIdentityKey && expectedEmail && expectedEmail === actualEmail) : Boolean(duplicateIdentityKey),
    duplicateIdentityKey,
    accountIdentityKey,
    credentialGeneration,
    grantStartedAtMs: Date.parse(local?.owner?.grant?.grantedAt),
    identityBinding,
    subscriptionType,
    rateLimitTier,
    expiresAt: typeof summary?.expiresAt === "string" ? summary.expiresAt : null,
    evidenceGrade: evidence.evidenceGrade,
    evidenceAsOf: evidence.evidenceAsOf,
  };
}

function normalizeSelectedLabels(values) {
  if (!Array.isArray(values)) {
    throw new Error("Invalid Claude account label selection.");
  }
  const labels = [];
  for (const value of values) {
    let label;
    try {
      label = typeof value === "string" ? normalizeLabel(value) : null;
    } catch {
      label = null;
    }
    if (!label || label.length > 256) {
      throw new Error("Invalid Claude account label.");
    }
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

async function readAnthropicRedisData({
  homeDir,
  includeLeaseState = false,
  legacyAuthority = false,
  connectRedisStoreImpl = connectRedisStore,
  readCredentialRecordsByProviderImpl = readCredentialRecordsByProvider,
  readHeldRedisCredentialLeaseLabelsImpl = readHeldRedisCredentialLeaseLabels,
} = {}) {
  let store = null;
  try {
    const { redis } = getRedisConfig({ homeDir });
    store = await connectRedisStoreImpl({
      ...redis,
      connectionPolicy: REDIS_CONNECTION_POLICY_OBSERVE,
      initialConnectTimeoutMs: CLAUDE_REDIS_READ_TIMEOUT_MS,
    });
    const records = legacyAuthority ? await readCredentialRecordsByProviderImpl(store, ANTHROPIC_PROVIDER) : await readClaudeAccountMetadata(store);
    let lockedLabels = new Set();
    let lockSource = includeLeaseState ? "redis" : "not-requested";
    if (includeLeaseState && legacyAuthority) {
      try {
        lockedLabels = await readHeldRedisCredentialLeaseLabelsImpl(store, {
          provider: ANTHROPIC_PROVIDER,
          labels: records.map((record) => record.label),
        });
      } catch {
        lockSource = "unavailable";
      }
    }
    return { records, lockedLabels, lockSource };
  } catch {
    throw new Error("Claude Redis account inventory is unavailable.");
  } finally {
    try {
      await closeRedisStore(store);
    } catch {
      // Status reads report one fixed value-free availability error.
    }
  }
}

// The maintainer's Phase 1 escalation facts, surfaced additively from the
// reauth policy fact: the failure streak and any terminal blockedReason.
function buildMaintenanceDiagnostics(record) {
  const reauth = record?.policy?.reauth;
  const streak = isObject(reauth?.maintenance) ? reauth.maintenance : null;
  const firstFailedAt = typeof streak?.firstFailedAt === "string"
    && Number.isFinite(Date.parse(streak.firstFailedAt))
    ? streak.firstFailedAt
    : null;
  const reason = typeof streak?.reason === "string" && streak.reason.trim()
    ? streak.reason.trim()
    : null;
  const blockedReason = typeof reauth?.blockedReason === "string" && reauth.blockedReason.trim()
    ? reauth.blockedReason.trim()
    : null;
  if ((!firstFailedAt || !reason) && !blockedReason) return {};
  return {
    maintenance: {
      ...(firstFailedAt && reason
        ? {
            firstFailedAt,
            reason,
            count: Number.isSafeInteger(streak.count) && streak.count >= 1 ? streak.count : 1,
          }
        : {}),
      ...(blockedReason ? { blockedReason } : {}),
    },
  };
}

function selectFacts(records, selectedLabels, nowMs, localOptions) {
  const normalizedLabels = normalizeSelectedLabels(selectedLabels);
  const allFacts = records
    .filter((record) => record.provider === ANTHROPIC_PROVIDER)
    .map((record) => buildCredentialFacts(record, nowMs, localOptions));
  if (allFacts.length > MAX_CLAUDE_REDIS_ACCOUNTS) {
    throw new Error("Claude Redis account inventory exceeds the safe account limit.");
  }
  const identityCounts = new Map();
  for (const facts of allFacts) {
    if (!facts.duplicateEligible || !facts.duplicateIdentityKey) continue;
    identityCounts.set(facts.duplicateIdentityKey, (identityCounts.get(facts.duplicateIdentityKey) ?? 0) + 1);
  }
  const factsByLabel = new Map(allFacts.map((facts) => {
    if ((identityCounts.get(facts.duplicateIdentityKey) ?? 0) <= 1) {
      return [facts.record.label, facts];
    }
    return [facts.record.label, {
      ...facts,
      accessToken: null,
      state: "duplicate_account",
      credentialReady: false,
      identityBinding: null,
    }];
  }));
  if (normalizedLabels.some((label) => !factsByLabel.has(label))) {
    throw new Error("Unknown Claude account label.");
  }
  const labels = normalizedLabels.length > 0 ? normalizedLabels : [...factsByLabel.keys()].sort();
  return labels.map((label) => factsByLabel.get(label));
}

function cacheEntryForFacts(cacheEntries, facts) {
  const entry = cacheEntries.get(facts.record.label) ?? null;
  return entry && facts.identityBinding && entry.identityBinding === facts.identityBinding ? entry : null;
}

function windowSlot(window) {
  const label = String(window?.label ?? "").toLowerCase();
  if (window?.kind === "session" || label === "5h" || label === "session") return "session";
  if (window?.kind === "weekly_all" || label === "week" || label === "weekly") return "weekly_all";
  return `scoped:${label}`;
}

// A running session's own reading (see claude-session-usage.js) replaces an
// older cached one: it is at least as new and cost no provider request.
// Windows the session does not report, such as per-model weekly limits, keep
// their last-known values.
function foldSessionUsage(cacheEntries, facts, sessionUsage) {
  for (const entry of facts) {
    const reading = sessionUsage.get(entry.record.label);
    if (!reading || !entry.identityBinding) continue;
    if (reading.observedAtMs < entry.grantStartedAtMs) continue;
    if (!entry.credentialReady && entry.state !== "credential_expired") continue;
    const cached = cacheEntryForFacts(cacheEntries, entry);
    if (cached?.usage?.ok && Number(cached.usageObservedAtMs) > reading.observedAtMs) continue;
    if (cached?.errorKind && cached.lastAttemptAtMs >= reading.observedAtMs) continue;
    const reported = new Set(reading.windows.map(windowSlot));
    const usage = normalizeUsage({
      ...projectClaudeUsageMoney(cached?.usage),
      windows: [
        ...reading.windows,
        ...(cached?.usage?.windows ?? []).filter((window) => !reported.has(windowSlot(window))),
      ],
    });
    cacheEntries.set(entry.record.label, {
      identityBinding: entry.identityBinding,
      subscriptionType: cached?.subscriptionType ?? entry.subscriptionType,
      rateLimitTier: cached?.rateLimitTier ?? entry.rateLimitTier,
      authState: hasExhaustedActiveWindow(usage) ? "usage_limited" : "usage_readable",
      errorKind: null,
      usageObservedAtMs: reading.observedAtMs,
      lastAttemptAtMs: Math.max(reading.observedAtMs, Number(cached?.lastAttemptAtMs) || 0),
      usage,
      origin: "session",
    });
  }
}

function shouldUseCachedEntry(entry, { fresh, nowMs }) {
  if (fresh || !entry) return false;
  if (HEALTHY_USAGE_STATES.has(entry.authState) && hasExpiredActiveWindow(entry, nowMs)) return false;
  return ageFrom(nowMs, entry.lastAttemptAtMs) <= CLAUDE_REDIS_USAGE_FRESH_MS;
}

function usableStaleUsage(entry, nowMs) {
  const money = recentClaudeUsageMoney(entry?.usage, nowMs);
  if (entry?.usage?.ok !== true || ageFrom(nowMs, entry.usageObservedAtMs) > CLAUDE_REDIS_USAGE_STALE_MAX_MS) {
    return { usage: { ...emptyUsage(), ...money }, observedAtMs: null };
  }
  return { usage: { ...projectLastKnownUsage(entry.usage, nowMs), ...money }, observedAtMs: entry.usageObservedAtMs };
}

function buildStaticAccount(facts, state = facts.state) {
  return {
    label: facts.record.label,
    subscriptionType: facts.subscriptionType,
    rateLimitTier: facts.rateLimitTier,
    authState: state,
    errorKind: state,
    usageObservedAtMs: null,
    lastAttemptAtMs: null,
    usage: emptyUsage(),
    stale: false,
    source: "redis",
    ageMs: null,
  };
}

function buildCachedAccount(facts, entry, nowMs) {
  const staleUsage = usableStaleUsage(entry, nowMs);
  const usageAgeMs = staleUsage.observedAtMs === null ? null : ageFrom(nowMs, staleUsage.observedAtMs);
  let authState = entry.authState;
  if (HEALTHY_USAGE_STATES.has(authState)) {
    authState = staleUsage.usage.ok
      ? hasExhaustedActiveWindow(staleUsage.usage) ? "usage_limited" : "usage_readable"
      : "status_unavailable";
  }
  const stale = staleUsage.usage.ok && (!HEALTHY_USAGE_STATES.has(authState) || usageAgeMs > CLAUDE_REDIS_USAGE_FRESH_MS);
  return {
    label: facts.record.label,
    subscriptionType: entry.subscriptionType ?? facts.subscriptionType,
    rateLimitTier: entry.rateLimitTier ?? facts.rateLimitTier,
    authState,
    errorKind: entry.errorKind,
    usageObservedAtMs: staleUsage.observedAtMs,
    lastAttemptAtMs: entry.lastAttemptAtMs,
    usage: staleUsage.usage,
    stale,
    source: stale ? "stale-cache" : entry.origin === "session" ? "session" : "cache",
    ageMs: Number.isFinite(usageAgeMs) ? usageAgeMs : null,
  };
}

function classifyUsageFailure(snapshot) {
  if (snapshot?.routeError) return snapshot.routeError;
  const status = Number(snapshot?.status);
  if (snapshot?.ok === true) return "malformed_response";
  if (snapshot?.status === "malformed") return "malformed_response";
  if (snapshot?.status === "timeout") return "timeout";
  if (status === 401) return "stale_auth";
  if (status === 403 && snapshot?.missingScope === true) return "scope_blocked";
  if (status === 403) return "auth_invalid";
  if (status === 429) return "provider_throttled";
  if (status >= 500 && status <= 599) return "provider_error";
  if (status >= 400 && status <= 499) return "http_error";
  return "network_error";
}

function buildLiveAccount(facts, snapshot, cachedEntry, nowMs, { forAccountSwitch = false } = {}) {
  const normalizedSnapshot = normalizeUsage({ ...snapshot, extraUsageObservedAtMs: nowMs });
  if (snapshot?.ok === true) {
    const opus = findWindow(normalizedSnapshot, ["Opus"]);
    if (opus) opus.observedAtMs = nowMs;
    // The recovery picker checks each window against the requested model and
    // the clock. Keep the reset timestamp so it can distinguish an elapsed
    // applicable window from one that never applied to this switch.
    const usage = forAccountSwitch
      ? normalizedSnapshot
      : hasExpiredActiveWindow({ usage: normalizedSnapshot }, nowMs)
        ? emptyUsage()
        : filterUnexpiredUsage(normalizedSnapshot, nowMs);
    if (usage.ok) {
      return {
        label: facts.record.label,
        subscriptionType: facts.subscriptionType,
        rateLimitTier: facts.rateLimitTier,
        authState: hasExhaustedActiveWindow(usage) ? "usage_limited" : "usage_readable",
        errorKind: null,
        usageObservedAtMs: nowMs,
        lastAttemptAtMs: nowMs,
        usage,
        stale: false,
        source: "live",
        ageMs: 0,
      };
    }
  }

  const errorKind = classifyUsageFailure(snapshot);
  const staleUsage = usableStaleUsage(cachedEntry, nowMs);
  return {
    label: facts.record.label,
    subscriptionType: facts.subscriptionType,
    rateLimitTier: facts.rateLimitTier,
    authState: errorKind,
    errorKind,
    usageObservedAtMs: staleUsage.observedAtMs,
    lastAttemptAtMs: nowMs,
    usage: normalizedSnapshot.extraUsage === null
      ? staleUsage.usage
      : { ...staleUsage.usage, ...projectClaudeUsageMoney(normalizedSnapshot) },
    stale: staleUsage.usage.ok,
    source: staleUsage.usage.ok ? "stale-cache" : "live",
    ageMs: staleUsage.observedAtMs === null ? null : ageFrom(nowMs, staleUsage.observedAtMs),
  };
}

function buildRefreshInProgressAccount(facts, cachedEntry, nowMs) {
  const staleUsage = usableStaleUsage(cachedEntry, nowMs);
  return {
    label: facts.record.label,
    subscriptionType: cachedEntry?.subscriptionType ?? facts.subscriptionType,
    rateLimitTier: cachedEntry?.rateLimitTier ?? facts.rateLimitTier,
    authState: "refresh_in_progress",
    errorKind: "refresh_in_progress",
    usageObservedAtMs: staleUsage.observedAtMs,
    lastAttemptAtMs: cachedEntry?.lastAttemptAtMs ?? null,
    usage: staleUsage.usage,
    stale: staleUsage.usage.ok,
    source: staleUsage.usage.ok ? "stale-cache" : "redis",
    ageMs: staleUsage.observedAtMs === null ? null : ageFrom(nowMs, staleUsage.observedAtMs),
  };
}

function toCacheEntry(account, facts) {
  return {
    identityBinding: facts.identityBinding,
    subscriptionType: account.subscriptionType,
    rateLimitTier: account.rateLimitTier,
    authState: account.authState,
    errorKind: account.errorKind,
    usageObservedAtMs: account.usageObservedAtMs,
    lastAttemptAtMs: account.lastAttemptAtMs,
    usage: account.usage,
  };
}

async function mapWithConcurrency(items, concurrency, worker) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

async function settleWithin(promise, timeoutMs, protectedAccount = false) {
  let timeout;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          const error = new Error("Provider request timed out.");
          error.name = "TimeoutError";
          reject(protectedAccount ? new ClaudeRouteError("proxy_unavailable", { cause: error }) : error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function buildStatusResult({
  accounts,
  nowMs,
  requestCount,
  fresh,
  refreshInProgress = false,
  cacheWriteFailed = false,
  cacheState = "ready",
}) {
  const missingAccounts = accounts
    .filter((account) => !HEALTHY_USAGE_STATES.has(account.authState))
    .map((account) => account.label);
  return {
    ok: accounts.length > 0 && accounts.every((account) => HEALTHY_USAGE_STATES.has(account.authState)),
    checkedAtMs: nowMs,
    source: "redis",
    cacheTtlSeconds: CLAUDE_REDIS_USAGE_FRESH_MS / 1000,
    staleMaxSeconds: CLAUDE_REDIS_USAGE_STALE_MAX_MS / 1000,
    requestCount,
    freshRequested: fresh === true,
    refreshInProgress: refreshInProgress === true,
    cacheWriteFailed: cacheWriteFailed === true,
    cacheState,
    missingAccounts,
    accounts: accounts.map((account) => ({
      ...account,
      money: resolveAccountMoney(null, { ...account.usage, status: account.authState }),
    })),
  };
}

export async function collectClaudeRedisAccountInventory({
  homeDir,
  environment, readClaudeEnvironmentImpl = readClaudeEnvironment,
  nowMs = Date.now(),
  cachePath = resolveAimgrRedisCachePath({ homeDir }),
  connectRedisStoreImpl = connectRedisStore,
  readCredentialRecordsByProviderImpl = readCredentialRecordsByProvider,
  readClaudeSessionUsageImpl = readClaudeSessionUsage,
} = {}) {
  const { records } = await readAnthropicRedisData({
    homeDir,
    connectRedisStoreImpl,
    readCredentialRecordsByProviderImpl,
  });
  try { environment ??= readClaudeEnvironmentImpl(); } catch {}
  const facts = selectFacts(records, [], nowMs, {homeDir,environment});
  const cached = readCachedProviderUsage({ homeDir, cachePath, provider: ANTHROPIC_PROVIDER });
  const cacheEntries = normalizeCacheEntries(cached.entries, nowMs);
  foldSessionUsage(cacheEntries, facts, readClaudeSessionUsageImpl({
    homeDir,
    labels: facts.map((entry) => entry.record.label),
    nowMs,
  }));
  const accounts = facts.map((entry) => {
    const cachedEntry = entry.credentialReady || entry.state === "credential_expired"
      ? cacheEntryForFacts(cacheEntries, entry)
      : null;
    const staleUsage = cachedEntry ? usableStaleUsage(cachedEntry, nowMs) : { usage: emptyUsage(), observedAtMs: null };
    const ageMs = staleUsage.observedAtMs === null ? null : ageFrom(nowMs, staleUsage.observedAtMs);
    return {
      label: entry.record.label,
      evidenceGrade: entry.evidenceGrade,
      evidenceAsOf: entry.evidenceAsOf,
      credentialReady: entry.credentialReady,
      identityPolicyMatched: entry.identityPolicyMatched,
      state: entry.credentialReady
        && cachedEntry
        && ageFrom(nowMs, cachedEntry.lastAttemptAtMs) <= CLAUDE_REDIS_USAGE_FRESH_MS
        ? cachedEntry.authState
        : entry.state,
      subscriptionType: entry.subscriptionType,
      rateLimitTier: entry.rateLimitTier,
      usageObservedAtMs: staleUsage.observedAtMs,
      usage: staleUsage.usage,
      stale: staleUsage.usage.ok && ageMs > CLAUDE_REDIS_USAGE_FRESH_MS,
      source: staleUsage.usage.ok ? ageMs > CLAUDE_REDIS_USAGE_FRESH_MS ? "stale-cache" : "cache" : "redis",
    };
  });
  const countState = (state) => accounts.filter((account) => account.state === state).length;
  const counts = {
    total: accounts.length,
    credentialReady: accounts.filter((account) => account.credentialReady).length,
    credentialMissing: countState("credential_missing"),
    credentialCandidate: countState("credential_candidate"),
    credentialIncomplete: countState("credential_incomplete"),
    credentialExpired: countState("credential_expired"),
    reauthRequired: countState("reauth_required"),
    identityUnverified: countState("identity_unverified"),
    identityMismatch: countState("identity_mismatch"),
    duplicateAccount: countState("duplicate_account"),
    credentialGenerationInvalid: countState("credential_generation_invalid"),
  };
  return {
    ok: counts.identityUnverified === 0
      && counts.identityMismatch === 0
      && counts.duplicateAccount === 0
      && counts.credentialGenerationInvalid === 0,
    complete: accounts.length > 0 && accounts.every((account) => account.credentialReady),
    checkedAtMs: nowMs,
    source: "redis",
    requestCount: 0,
    cacheState: cached.state,
    counts,
    accounts,
  };
}

export async function collectClaudeRedisAccountUsageStatus({
  homeDir,
  environment, readClaudeEnvironmentImpl = readClaudeEnvironment, legacyAuthority = false,
  records = null,
  redisStore = null,
  selectedLabels = [],
  fresh = false,
  forAccountSwitch = false,
  nowMs = Date.now(),
  cachePath = resolveAimgrRedisCachePath({ homeDir }),
  connectRedisStoreImpl = connectRedisStore,
  readCredentialRecordsByProviderImpl = readCredentialRecordsByProvider,
  readHeldRedisCredentialLeaseLabelsImpl = readHeldRedisCredentialLeaseLabels,
  fetchClaudeUsageSnapshotImpl = fetchClaudeUsageSnapshot,
  fetchJsonWithTimeoutImpl,
  acquireRedisCacheLockImpl = acquireRedisCacheLock,
  writeCachedProviderUsageImpl = writeCachedProviderUsage,
  readClaudeSessionUsageImpl = readClaudeSessionUsage,
  readClaudeProxyHealthImpl = readClaudeProxyHealth,
} = {}) {
  const normalizedLabels = normalizeSelectedLabels(selectedLabels);
  let authoritativeRecords;
  let lockedLabels;
  let lockSource;
  if (Array.isArray(records)) {
    authoritativeRecords = records.filter((record) => record?.provider === ANTHROPIC_PROVIDER);
    lockedLabels = new Set();
    lockSource = redisStore ? "redis" : "unavailable";
    if (redisStore && legacyAuthority) {
      try {
        lockedLabels = await readHeldRedisCredentialLeaseLabelsImpl(redisStore, {
          provider: ANTHROPIC_PROVIDER,
          labels: authoritativeRecords.map((record) => record.label),
        });
      } catch {
        lockSource = "unavailable";
      }
    }
  } else {
    const redisData = await readAnthropicRedisData({
      homeDir,
      includeLeaseState: true,
      legacyAuthority,
      connectRedisStoreImpl,
      readCredentialRecordsByProviderImpl,
      readHeldRedisCredentialLeaseLabelsImpl,
    });
    authoritativeRecords = redisData.records;
    lockedLabels = redisData.lockedLabels;
    lockSource = redisData.lockSource;
  }
  try { environment ??= readClaudeEnvironmentImpl(); } catch {}
  // Pool-wide status and selection must not probe or display accounts removed
  // from the pool. An explicitly named account remains available to inspect.
  const selectedFacts = selectFacts(authoritativeRecords, normalizedLabels, nowMs, {homeDir,environment,legacyAuthority});
  const facts = forAccountSwitch || normalizedLabels.length === 0
    ? selectedFacts.filter(({ record }) => record?.policy?.pool?.enabled !== false)
    : selectedFacts;
  const factsByLabel = new Map(facts.map((entry) => [entry.record.label, entry]));
  const localProfiles = readAimgrConfig({ homeDir }).config.claudeProxyProfiles ?? {};
  const routing = new Map(facts.map(({ record }) => {
    // Retain protection even on cache-only/unsafe-cache returns below.
    const binding = rememberClaudeProtection(homeDir, record.label, record);
    return [record.label, describeClaudeEgress(record, localProfiles, { previouslyProtected: binding !== null })];
  }));
  const proxyHealth = await readClaudeProxyHealthImpl([...routing.values()]
    .filter(egress => egress.mode === "proxy" && egress.localStatus === "configured").map(egress => egress.profileRef));
  for (const egress of routing.values()) {
    if (egress.mode === "proxy" && egress.localStatus === "configured") egress.health = proxyHealth[egress.profileRef] ?? "unknown";
  }
  const buildResult = (options) => buildStatusResult({
    ...options,
    accounts: options.accounts.map((account) => {
      const accountFacts = factsByLabel.get(account.label);
      const egress = routing.get(account.label);
      // Local protection wins over every cache return, including unsafe cache
      // files. A missing assignment is a broken privacy policy, not permission
      // to choose another account; a missing local profile is the agreed skip.
      if (egress.mode === "missing_assignment") account = buildStaticAccount(accountFacts, "missing_proxy_assignment");
      else if (hasNoLocalClaudeRoute({ egress })) account = buildStaticAccount(accountFacts, "proxy_profile_unavailable");
      const locked = lockSource === "redis" ? lockedLabels.has(account.label) : null;
      return {
        ...account,
        egress,
        poolEnabled: accountFacts?.record?.policy?.pool?.enabled !== false,
        credentialReady: accountFacts?.credentialReady === true,
        credentialState: accountFacts?.state ?? "unknown",
        credentialExpiresAt: accountFacts?.expiresAt ?? null,
        locked,
        lock: {
          status: locked === null ? "unknown" : locked ? "held" : "free",
          source: lockSource,
        },
        ...buildMaintenanceDiagnostics(legacyAuthority ? accountFacts?.record : {}),
      };
    }),
  });
  let cacheRead = readCachedProviderUsage({ homeDir, cachePath, provider: ANTHROPIC_PROVIDER });
  let cacheEntries = normalizeCacheEntries(cacheRead.entries, nowMs);
  const authoritativeLabels = new Set(authoritativeRecords.map((record) => record.label));
  for (const label of cacheEntries.keys()) {
    if (!authoritativeLabels.has(label)) cacheEntries.delete(label);
  }
  const sessionUsage = readClaudeSessionUsageImpl({
    homeDir,
    labels: facts.map((entry) => entry.record.label),
    nowMs,
  });
  foldSessionUsage(cacheEntries, facts, sessionUsage);
  const accountsByLabel = new Map();
  let pending = [];

  if (cacheRead.state === "unsafe") {
    const accounts = facts.map((entry) => entry.credentialReady
      ? buildStaticAccount(entry, "cache_unsafe")
      : buildStaticAccount(entry));
    return buildResult({ accounts, nowMs, requestCount: 0, fresh, cacheState: cacheRead.state });
  }

  for (const entry of facts) {
    if (routing.get(entry.record.label).mode === "missing_assignment") {
      accountsByLabel.set(entry.record.label, buildStaticAccount(entry, "missing_proxy_assignment"));
      continue;
    }
    // An account shared from another machine is not locally selectable until
    // its route is configured. Do not probe credentials or trust cached usage
    // in that case. Remember the opt-in so an old ordinary cache cannot turn
    // this absence into permission for a direct launch.
    // This is NOT outage recovery: a present but broken profile still produces
    // a fatal route error, and explicit launches retain their native checks.
    if (hasNoLocalClaudeRoute({ egress: routing.get(entry.record.label) })) {
      accountsByLabel.set(entry.record.label, buildStaticAccount(entry, "proxy_profile_unavailable"));
      continue;
    }
    if (!entry.credentialReady) {
      const cachedEntry = entry.state === "credential_expired"
        ? cacheEntryForFacts(cacheEntries, entry)
        : null;
      const cachedUsage = cachedEntry ? usableStaleUsage(cachedEntry, nowMs) : null;
      accountsByLabel.set(
        entry.record.label,
        (forAccountSwitch && cachedEntry) || cachedUsage?.usage?.ok === true || cachedUsage?.usage?.extraUsage
          ? buildCachedAccount(entry, cachedEntry, nowMs)
          : buildStaticAccount(entry),
      );
      continue;
    }
    const cachedEntry = cacheEntryForFacts(cacheEntries, entry);
    if (shouldUseCachedEntry(cachedEntry, { fresh, nowMs })) {
      accountsByLabel.set(entry.record.label, buildCachedAccount(entry, cachedEntry, nowMs));
      continue;
    }
    // Recovery verifies a shortlist of ordinary accounts after ranking. Keep
    // the normal route checks for configured accounts, including the source.
    if (forAccountSwitch && !fresh && routing.get(entry.record.label).mode === "direct") {
      accountsByLabel.set(entry.record.label, cachedEntry
        ? buildCachedAccount(entry, cachedEntry, nowMs)
        : buildStaticAccount(entry));
      continue;
    }
    pending.push({ facts: entry, cachedEntry });
  }

  if (pending.length === 0) {
    return buildResult({
      accounts: facts.map((entry) => accountsByLabel.get(entry.record.label)),
      nowMs,
      requestCount: 0,
      fresh,
      cacheState: cacheRead.state,
    });
  }

  const lock = acquireRedisCacheLockImpl({ homeDir, cachePath, nowMs });
  if (!lock) {
    for (const pendingEntry of pending) {
      accountsByLabel.set(
        pendingEntry.facts.record.label,
        buildRefreshInProgressAccount(pendingEntry.facts, pendingEntry.cachedEntry, nowMs),
      );
    }
    return buildResult({
      accounts: facts.map((entry) => accountsByLabel.get(entry.record.label)),
      nowMs,
      requestCount: 0,
      fresh,
      refreshInProgress: true,
      cacheState: cacheRead.state,
    });
  }

  let requestCount = 0;
  let cacheWriteFailed = false;
  try {
    cacheRead = readCachedProviderUsage({ homeDir, cachePath, provider: ANTHROPIC_PROVIDER });
    cacheEntries = normalizeCacheEntries(cacheRead.entries, nowMs);
    for (const label of cacheEntries.keys()) {
      if (!authoritativeLabels.has(label)) cacheEntries.delete(label);
    }
    foldSessionUsage(cacheEntries, facts, sessionUsage);
    if (cacheRead.state === "unsafe") {
      for (const pendingEntry of pending) {
        accountsByLabel.set(
          pendingEntry.facts.record.label,
          buildStaticAccount(pendingEntry.facts, "cache_unsafe"),
        );
      }
      return buildResult({
        accounts: facts.map((entry) => accountsByLabel.get(entry.record.label)),
        nowMs,
        requestCount: 0,
        fresh,
        cacheState: cacheRead.state,
      });
    }
    const afterLock = [];
    for (const pendingEntry of pending) {
      const newest = cacheEntryForFacts(cacheEntries, pendingEntry.facts);
      if (shouldUseCachedEntry(newest, { fresh, nowMs })) {
        accountsByLabel.set(
          pendingEntry.facts.record.label,
          buildCachedAccount(pendingEntry.facts, newest, nowMs),
        );
      } else {
        afterLock.push({ facts: pendingEntry.facts, cachedEntry: newest });
      }
    }

    const refreshed = await mapWithConcurrency(
      afterLock,
      CLAUDE_REDIS_USAGE_CONCURRENCY,
      async ({ facts: entry, cachedEntry }) => {
        requestCount += 1;
        let snapshot;
        try {
          snapshot = await settleWithin(
            fetchClaudeUsageSnapshotImpl({
              record: entry.record,
              credential: entry.credential,
              homeDir,
              timeoutMs: 5000,
              env: {},
              allowWebFallback: false,
              ...(fetchJsonWithTimeoutImpl ? { fetchJsonWithTimeoutImpl } : {}),
            }),
            // Allow the request deadline plus a bounded route-health check.
            // The outer guard is indeterminate routing, never a fallback hint.
            entry.record.policy?.egress === undefined ? 5000 : 11000,
            entry.record.policy?.egress !== undefined,
          );
        } catch (error) {
          snapshot = {
            provider: ANTHROPIC_PROVIDER,
            ok: false,
            status: error?.name === "AbortError" || error?.name === "TimeoutError" ? "timeout" : "error",
            ...(error instanceof ClaudeRouteError ? { routeError: error.code } : {}),
          };
        }
        return { facts: entry, account: buildLiveAccount(entry, snapshot, cachedEntry, nowMs, { forAccountSwitch }) };
      },
    );
    for (const { facts: entry, account } of refreshed) {
      accountsByLabel.set(entry.record.label, account);
      cacheEntries.set(entry.record.label, toCacheEntry(account, entry));
    }

    try {
      writeCachedProviderUsageImpl({
        homeDir,
        cachePath,
        provider: ANTHROPIC_PROVIDER,
        entries: serializeCacheEntries(cacheEntries),
      });
    } catch {
      // A cache failure must not hide a live provider result or trigger a retry.
      cacheWriteFailed = true;
    }
  } finally {
    releaseRedisCacheLock(lock);
  }

  return buildResult({
    accounts: facts.map((entry) => accountsByLabel.get(entry.record.label)),
    nowMs,
    requestCount,
    fresh,
    cacheWriteFailed,
    cacheState: cacheWriteFailed ? "write_failed" : "ready",
  });
}

function findWindow(usage, labels) {
  const wanted = new Set(labels.map((label) => label.toLowerCase()));
  return Array.isArray(usage?.windows)
    ? usage.windows.find((window) => wanted.has(String(window?.label ?? "").toLowerCase())) ?? null
    : null;
}

function findFiveHourWindow(usage) {
  return Array.isArray(usage?.windows)
    ? usage.windows.find((entry) => (
        entry?.kind === "session"
        || String(entry?.label ?? "").toLowerCase() === "5h"
      )) ?? null
    : null;
}

export function findOverallWeeklyWindow(usage) {
  return Array.isArray(usage?.windows)
    ? usage.windows.find((window) => window?.kind === "weekly_all")
      ?? findWindow(usage, ["Week", "Weekly"])
    : null;
}

export function assertClaudeUsageRoutes(result) {
  for (const account of result?.accounts ?? []) {
    if (account?.poolEnabled === false) continue;
    if (hasNoLocalClaudeRoute(account) && account?.errorKind === "proxy_profile_unavailable") continue;
    if (CLAUDE_ROUTE_ERROR_CODES.has(account?.errorKind)) {
      throw new ClaudeRouteError(account.errorKind, { label: account.label });
    }
  }
}

// Keep the existing launch preference for elapsed windows separate from
// the last balance reported by the provider.
function selectionUsed(window) {
  return window?.expired ? 0 : window?.usedPercent;
}

export function selectLeastUsedUnlockedClaudeAccount(result, { preset, requireIndividualOAuth = false } = {}) {
  assertClaudeUsageRoutes(result);
  if (!isClaudeModelPreset(preset)) {
    throw new Error("Claude automatic selection requires the fable, opus, or sonnet preset.");
  }
  const candidates = (Array.isArray(result?.accounts) ? result.accounts : [])
    .filter((account) => (
      // Automatic sessions and scheduled jobs must choose an account the privacy
      // runtime supports. Readable usage (or a session already on this machine)
      // does not make an Enterprise or unknown plan an admitted one.
      // Admission still checks the reconciled credential at launch; keep the
      // route-error check above this filter so outages cannot trigger failover.
      account?.poolEnabled !== false
      && !hasNoLocalClaudeRoute(account)
      && (!requireIndividualOAuth || CLAUDE_ADMITTED_PLANS.includes(account?.subscriptionType))
      && account?.locked === false
      && (
        account?.authState === "usage_readable"
        || (
          (account?.credentialReady === true || account?.credentialState === "credential_expired")
          && account?.authState !== "usage_limited"
        )
      )
      && !hasExhaustedActiveWindow(account?.usage)
    ))
    .map((account) => {
      const fiveHourWindow = findFiveHourWindow(account?.usage);
      const fiveHourUsed = fiveHourWindow ? Number(selectionUsed(fiveHourWindow)) : Number.NaN;
      const weeklyUsedPercent = selectionUsed(findOverallWeeklyWindow(account?.usage));
      let label;
      try {
        label = normalizeLabel(account?.label);
      } catch {
        return null;
      }
      const knownFiveHour = Number.isFinite(fiveHourUsed) && fiveHourUsed >= 0;
      if (knownFiveHour && fiveHourUsed >= 100) return null;
      // An idle account's access token expires, so its usage cannot be read
      // until a launch refreshes it. Its saved login still launches, so it stays
      // a candidate with unknown usage and ranks after every account whose usage
      // is known.
      return {
        label,
        usedPercent: knownFiveHour ? fiveHourUsed : null,
        // Unknown weekly usage sorts after known usage when five-hour usage ties.
        weeklyUsedPercent: Number.isFinite(weeklyUsedPercent) && weeklyUsedPercent >= 0
          ? weeklyUsedPercent
          : Number.POSITIVE_INFINITY,
      };
    })
    .filter(Boolean)
    .sort((left, right) => (
      (left.usedPercent ?? Number.POSITIVE_INFINITY) - (right.usedPercent ?? Number.POSITIVE_INFINITY)
      || left.weeklyUsedPercent - right.weeklyUsedPercent
      || left.label.localeCompare(right.label)
    ));
  const selected = candidates[0];
  return selected
    ? { label: selected.label, usedPercent: selected.usedPercent }
    : null;
}

/**
 * Picks the account for a new `aim claude run` session. Sessions on one
 * machine share an account, so an account this machine already holds stays
 * selectable (`account.localSessions` > 0). Ranks by usage left per session:
 * the tighter of the five-hour and weekly windows, divided by the sessions
 * that would share it. Accounts whose usage is unknown come last.
 */
export function selectClaudeAccountForSession(result, { preset } = {}) {
  assertClaudeUsageRoutes(result);
  if (!isClaudeModelPreset(preset)) {
    throw new Error("Claude automatic selection requires the fable, opus, or sonnet preset.");
  }
  const candidates = (Array.isArray(result?.accounts) ? result.accounts : [])
    .map((account) => {
      const sessions = Number.isSafeInteger(account?.localSessions) && account.localSessions > 0
        ? account.localSessions
        : 0;
      if (account?.locked !== false && sessions === 0) return null;
      // Reuse the unlocked-account eligibility rules unchanged.
      const eligible = selectLeastUsedUnlockedClaudeAccount({
        accounts: [{ ...account, locked: false }],
      }, { preset, requireIndividualOAuth: true });
      if (!eligible) return null;
      const weeklyUsedPercent = Number(selectionUsed(findOverallWeeklyWindow(account?.usage)));
      const knownWeekly = Number.isFinite(weeklyUsedPercent) && weeklyUsedPercent >= 0;
      const remaining = Math.min(
        eligible.usedPercent === null ? 100 : 100 - eligible.usedPercent,
        knownWeekly ? 100 - weeklyUsedPercent : 100,
      );
      return {
        label: eligible.label,
        usedPercent: eligible.usedPercent,
        weeklyUsedPercent: knownWeekly ? weeklyUsedPercent : Number.POSITIVE_INFINITY,
        sessions,
        // Unknown usage ranks after every account whose usage is known.
        score: eligible.usedPercent === null ? -1 : remaining / (sessions + 1),
      };
    })
    .filter(Boolean)
    .sort((left, right) => (
      right.score - left.score
      || left.sessions - right.sessions
      || left.weeklyUsedPercent - right.weeklyUsedPercent
      || left.label.localeCompare(right.label)
    ));
  const selected = candidates[0];
  return selected
    ? { label: selected.label, usedPercent: selected.usedPercent }
    : null;
}

function formatPercent(window) {
  const value = Number(window?.usedPercent);
  return Number.isFinite(value) ? `${Math.round(value)}%` : "--";
}

function formatReset(window, nowMs) {
  const resetAt = Number(window?.resetAt);
  if (!Number.isFinite(resetAt)) return "--";
  const deltaMs = resetAt - nowMs;
  if (deltaMs <= 0) return "due";
  const hours = deltaMs / 3_600_000;
  return hours >= 48 ? `${(hours / 24).toFixed(1)}d` : `${hours.toFixed(1)}h`;
}

export function formatClaudePlan(entry) {
  const subscription = normalizePlan(entry?.subscriptionType);
  const tier = normalizePlan(entry?.rateLimitTier);
  if (subscription && tier && subscription !== tier) return `${subscription}/${tier}`;
  return subscription || tier || "--";
}

function formatCacheState(value) {
  return new Set(["ready", "missing", "invalid", "unsafe", "write_failed"])
    .has(typeof value === "string" ? value : "")
    ? value
    : "unknown";
}

export function usageColumns(accounts, nowMs) {
  const fixed = new Set(["5h", "session", "week", "weekly", "fable", "sonnet", "opus"]);
  const extra = [...new Set(
    accounts.flatMap((entry) => entry.usage.windows
      .filter((window) => window.kind === "weekly_scoped" && !fixed.has(window.label.toLowerCase()))
      .map((window) => window.label)),
  )].sort((left, right) => left.localeCompare(right));
  const windows = [
    { headers: ["5h", "5h_in"], labels: ["5h", "Session"] },
    { headers: ["week", "wk_in"], labels: ["Week", "Weekly"] },
    { headers: ["Fable", "Fb_in"], labels: ["Fable", "Sonnet"] },
    { headers: ["Opus", "Op_in"], labels: ["Opus"] },
    ...extra.map((label) => ({
      headers: [label, `${label}_in`],
      labels: [label],
    })),
  ];
  const headers = windows.flatMap((window) => window.headers);
  const weights = claudePlanWeekWeights(nowMs);
  const entries = accounts.map((account) => {
    const planKey = normalizePlan(account.rateLimitTier ?? account.subscriptionType);
    const knownPlan = Object.hasOwn(weights, planKey);
    return {
      weight: knownPlan ? weights[planKey] : 1,
      planKey,
      knownPlan,
      week: findOverallWeeklyWindow(account.usage),
      session: findWindow(account.usage, windows[0].labels),
      fable: findWindow(account.usage, windows[2].labels),
      observedAtMs: account.usageObservedAtMs,
      countsTowardPool: account.countsTowardPool,
    };
  });
  const poolOptions = {
    unit: "Max 20x weeks",
    weightNote: formatClaudePoolWeightNote(entries, nowMs),
  };
  const values = (entry) => {
    return windows.flatMap(({ labels }, index) => {
      const window = index === 1 ? findOverallWeeklyWindow(entry.usage) : findWindow(entry.usage, labels);
      return [formatPercent(window), formatReset(window, nowMs)];
    });
  };
  const accountWeights = entries.map(({ planKey, knownPlan }) => knownPlan ? CLAUDE_MEASURED_WEEK_WEIGHTS[planKey] : 1);
  const averagePercent = (values) => {
    const usedPercent = averageStatusNumbers(values, accountWeights);
    return usedPercent === null ? null : Math.round(usedPercent);
  };
  const fable = {
    usedPercent: averagePercent(entries.map((entry) => entry.fable?.usedPercent)),
    atLimit: entries.filter((entry) => entry.fable?.usedPercent === 100).length,
  };
  const poolValues = (summary) => (
    windows.flatMap(({ labels }, index) => {
      if (index === 1) {
        return [
          summary.measured > 0 ? `${Math.round(100 * summary.used / summary.capacity)}%` : "--",
          formatStatusDeltaMsCell(summary.halfBackMs),
        ];
      }
      const usedPercent = index === 2 ? fable.usedPercent : averagePercent(
        accounts.map((account) => findWindow(account.usage, labels)?.usedPercent),
      );
      return [usedPercent === null ? "--" : `${usedPercent}%`, "--"];
    })
  );
  return { headers, values, entries, poolOptions, poolValues, fable };
}

// When an account with a full window frees up: the latest reset among its
// full windows, or null when that reset time is unknown.
function limitedUntilMs(usage) {
  const full = (Array.isArray(usage?.windows) ? usage.windows : []).filter((window) => (
    window?.active !== false
    && (Number(window?.usedPercent) >= 100 || ["exceeded", "blocked"].includes(window?.severity))
  ));
  const resets = full.map((window) => Number(window.resetAt));
  return resets.length > 0 && resets.every(Number.isFinite) ? Math.max(...resets) : null;
}

export function describeClaudeOperatorState(account, nowMs) {
  const authState = typeof account?.authState === "string" ? account.authState : "";
  const credentialState = typeof account?.credentialState === "string" ? account.credentialState : "";
  const label = typeof account?.label === "string" ? account.label : "account";

  if (hasNoLocalClaudeRoute(account)) return { status: "NO ROUTE", next: "don't have a route to this account" };
  const proxyProblem = claudeProxyHealthProblem(account);
  if (proxyProblem) return proxyProblem;
  if (CLAUDE_ROUTE_ERROR_CODES.has(account?.errorKind)) return { status: "PROXY ERROR", next: "repair assigned proxy" };
  if (account?.locked === true) return { status: "IN USE", next: "session active" };
  if (
    authState === "reauth_required"
    || credentialState === "reauth_required"
    || authState === "auth_invalid"
    || authState === "scope_blocked"
    || HUMAN_ACTION_CREDENTIAL_STATES.has(credentialState)
  ) {
    return { status: "NEEDS YOU", next: `aim claude login ${label}` };
  }
  if (credentialState === "credential_missing") {
    return { status: "NOT SIGNED IN", next: `aim claude login ${label}` };
  }
  if (
    account?.locked === false
    && (
      account?.credentialReady === true
      || credentialState === "credential_expired"
    )
  ) {
    if (hasExhaustedActiveWindow(account?.usage)) {
      const untilMs = limitedUntilMs(account.usage);
      return {
        status: "LIMITED",
        next: untilMs === null ? "wait for reset" : `free in ${formatReset({ resetAt: untilMs }, nowMs)}`,
        freeAtMs: untilMs,
      };
    }
    return { status: "READY", next: "use now" };
  }
  return { status: "UNKNOWN", next: "retry status" };
}

function formatClaudeUsageAge(account) {
  if (account?.source === "live") return "now";
  if (account?.ageMs === null || account?.ageMs === undefined || account?.ageMs === "") return "--";
  const ageMs = Number(account?.ageMs);
  if (Number.isFinite(ageMs) && ageMs < 60_000) return "now";
  if (!Number.isFinite(ageMs) || ageMs < 0) return "--";
  if (ageMs < 3_600_000) return `${Math.max(1, Math.round(ageMs / 60_000))}m`;
  return formatStatusDeltaMsCell(ageMs);
}

function formatMaintenanceDiagnosticLine(account, nowMs) {
  const maintenance = account?.maintenance;
  if (!isObject(maintenance)) return null;
  const parts = [];
  if (typeof maintenance.reason === "string" && maintenance.reason) {
    parts.push(`reason=${maintenance.reason}`);
    parts.push(`count=${Number.isSafeInteger(maintenance.count) ? maintenance.count : 1}`);
    const firstFailedAtMs = Date.parse(maintenance.firstFailedAt ?? "");
    if (Number.isFinite(firstFailedAtMs)) {
      parts.push(`failing_for=${formatStatusDeltaMsCell(Math.max(0, nowMs - firstFailedAtMs))}`);
    }
  }
  if (typeof maintenance.blockedReason === "string" && maintenance.blockedReason) {
    parts.push(`blocked=${maintenance.blockedReason}`);
  }
  return parts.length > 0 ? `maintenance ${account.label} ${parts.join(" ")}` : null;
}

function renderVerboseClaudeRedisAccountUsageStatus(result) {
  const accounts = Array.isArray(result?.accounts) ? result.accounts : [];
  const nowMs = Number(result?.checkedAtMs) || Date.now();
  const columns = usageColumns(accounts, nowMs);
  const pool = summarizePoolCapacity(columns.entries, nowMs);
  const rows = [["account", "plan", "state", "lock", ...columns.headers, "proxy", "health", "source"]];
  for (const account of accounts) {
    rows.push([
      account.label,
      formatClaudePlan(account),
      account.authState,
      account.locked === null ? "unknown" : account.locked === true ? "yes" : "--",
      ...columns.values(account),
      formatClaudeEgress(account.egress),
      formatClaudeProxyHealth(account.egress),
      account.source,
    ]);
  }
  if (accounts.length > 0) {
    rows.push([
      "pool",
      "--",
      "--",
      "--",
      ...columns.poolValues(pool),
      "--",
      "--",
      "all",
    ]);
  }
  const lines = [
    `CLAUDE ACCOUNT USAGE (${accounts.length})`,
    ...formatStatusTable(rows),
    ...formatPoolCapacityLines(pool, columns.poolOptions),
    ...formatClaudeExtraUsageLines(accounts),
  ];
  lines.push(
    `requests=${Number(result?.requestCount ?? 0)}  cache_ttl=${Number(result?.cacheTtlSeconds ?? 0)}s  stale_max=${Number(result?.staleMaxSeconds ?? 0)}s`,
    `cache_state=${formatCacheState(result?.cacheState)}  cache_write=${result?.cacheWriteFailed === true ? "failed" : "ok"}`,
  );
  for (const account of accounts) {
    const diagnostic = formatMaintenanceDiagnosticLine(account, nowMs);
    if (diagnostic) lines.push(diagnostic);
  }
  if (Array.isArray(result?.missingAccounts) && result.missingAccounts.length > 0) {
    lines.push(`missing_accounts=${result.missingAccounts.join(",")}`);
  }
  return `${lines.join("\n")}\n`;
}

export function renderClaudeRedisAccountUsageStatus(result, { verbose = false } = {}) {
  if (verbose) return renderVerboseClaudeRedisAccountUsageStatus(result);
  return renderClaudeStatusAccountTable(buildClaudeStatusAccountTable(result));
}

export function buildClaudeStatusAccountTable(result) {
  const accounts = Array.isArray(result?.accounts) ? result.accounts : [];
  const nowMs = Number(result?.checkedAtMs) || Date.now();
  const columns = usageColumns(accounts, nowMs);
  const describedAccounts = accounts.map((account) => ({
    account,
    operator: describeClaudeOperatorState(account, nowMs),
  }));
  const countsByStatus = new Map();
  const accountRows = describedAccounts.map(({ account, operator }, index) => {
    countsByStatus.set(operator.status, (countsByStatus.get(operator.status) ?? 0) + 1);
    const entry = columns.entries[index];
    const balanceEligible = account.countsTowardPool !== false
      && (operator.status !== "NOT SIGNED IN" || Number.isFinite(entry.week?.usedPercent));
    const opus = findWindow(account.usage, ["Opus"]);
    // Both local and fleet account rows carry the selected observation's window.
    // A cached zero projected after a reset is not a new provider reading.
    const opusObservedAtMs = normalizeTimestamp(
      opus?.observedAtMs ?? (account.source === "live" ? account.usageObservedAtMs : null), nowMs,
    );
    const activeOpus = Number.isFinite(opus?.usedPercent) && opus.active !== false
      && !(opus.resetAt <= nowMs) && opusObservedAtMs !== null ? opus : null;
    return {
      ...buildPoolAccountRow(entry, {
        label: account.label,
        status: operator.status.toLowerCase(),
        plan: formatClaudePlan(account),
        freeAtMs: operator.freeAtMs,
      }),
      subscriptionVerified: CLAUDE_ADMITTED_PLANS.includes(account.subscriptionType),
      providerAllowed: null,
      exclusionReason: hasExhaustedActiveWindow(account.usage) ? "provider_limit" : null,
      opusUsedPercent: Number.isFinite(activeOpus?.usedPercent) ? activeOpus.usedPercent : null,
      opusResetAt: Number.isFinite(activeOpus?.resetAt) ? activeOpus.resetAt : null,
      opusObservedAtMs: activeOpus ? opusObservedAtMs : null,
      opusBlocked: activeOpus ? ["exceeded", "blocked"].includes(activeOpus.severity) : null,
      usage: projectClaudeUsageMoney(account.usage),
      money: resolveAccountMoney({ provider: ANTHROPIC_PROVIDER }, { ...account.usage, status: account.authState }),
      ...(!balanceEligible ? { countsTowardPool: false } : {}),
    };
  });
  const pool = buildStatusPool(columns.entries, accountRows, nowMs, {
    ...columns.poolOptions,
    fable: columns.fable,
    counts: {
      ready: countsByStatus.get("READY") ?? 0,
      limited: countsByStatus.get("LIMITED") ?? 0,
      needsLogin: countsByStatus.get("NEEDS YOU") ?? 0,
    },
  });
  return { ...pool, columns, describedAccounts, countsByStatus };
}

export function renderClaudeStatusAccountTable(
  { pool, poolOptions, columns, describedAccounts, countsByStatus },
  { extraUsageAccounts = pool.accountRows } = {},
) {
  const countStatus = (status) => countsByStatus.get(status) ?? 0;
  const rows = [["account", "status", "plan", ...columns.headers, "updated", "proxy", "health", "next"]];
  for (const [index, { account, operator }] of describedAccounts.entries()) {
    rows.push([
      account.label,
      operator.status,
      pool.accountRows[index].plan,
      ...columns.values(account),
      formatClaudeUsageAge(account),
      formatClaudeEgress(account.egress),
      formatClaudeProxyHealth(account.egress),
      operator.next,
    ]);
  }
  if (describedAccounts.length > 0) {
    rows.push([
      "pool",
      "--",
      "--",
      ...columns.poolValues(pool),
      "--",
      "--",
      "--",
      "--",
    ]);
  }
  const { ready, limited, needsLogin } = pool.counts;
  return `${[
    `CLAUDE: ${countStatus("NO ROUTE") ? `${countStatus("NO ROUTE")} without a local route · ` : ""}${["PROXY DOWN", "PROXY STARTING", "PROXY UNKNOWN", "PROXY ERROR"].filter(status => countStatus(status)).map(status => `${countStatus(status)} ${status.toLowerCase()} · `).join("")}${ready} ready · ${limited} limited · ${countStatus("IN USE")} in use · ${countStatus("NOT SIGNED IN") ? `${countStatus("NOT SIGNED IN")} not signed in · ` : ""}${needsLogin} needs you · ${countStatus("UNKNOWN")} unknown`,
    ...formatStatusTable(rows),
    ...formatPoolCapacityLines(pool, poolOptions),
    ...formatClaudeExtraUsageLines(extraUsageAccounts),
  ].join("\n")}\n`;
}

export function renderClaudeRedisAccountInventory(result) {
  const accounts = Array.isArray(result?.accounts) ? result.accounts : [];
  const nowMs = Number(result?.checkedAtMs) || Date.now();
  const columns = usageColumns(accounts, nowMs);
  const rows = [["account", "evidence", "as_of", "loaded", "state", "plan", ...columns.headers, "source"]];
  for (const account of accounts) {
    rows.push([
      account.label,
      account.evidenceGrade ?? "--",
      account.evidenceAsOf ?? "--",
      account.credentialReady ? "yes" : "no",
      account.state,
      formatClaudePlan(account),
      ...columns.values(account),
      account.source,
    ]);
  }
  const counts = result?.counts ?? {};
  return `${[
    `CLAUDE ACCOUNT INVENTORY (${Number(counts.total ?? accounts.length)})`,
    ...formatStatusTable(rows),
    `loaded=${Number(counts.credentialReady ?? 0)}/${Number(counts.total ?? accounts.length)}  missing=${Number(counts.credentialMissing ?? 0)}  candidate=${Number(counts.credentialCandidate ?? 0)}  incomplete=${Number(counts.credentialIncomplete ?? 0)}  expired=${Number(counts.credentialExpired ?? 0)}  requests=0  complete=${result?.complete === true ? "yes" : "no"}`,
  ].join("\n")}\n`;
}
