import { rememberClaudeProtection, writeClaudeOfflineBinding } from "../network/claude-offline-binding.js";
import { acquireClaudeStateGuard } from "../privacy/claude-state-migration.js";
import { ClaudeRouteError } from "../network/claude-egress-policy.js";
import { resolveNativeAccountProfile } from "../network/claude-native-route.js";
import { ANTHROPIC_PROVIDER } from "../core/constants.js";
import { getBlockedReason } from "../core/account-block.js";
import { recordClaudeSubscriptionRefusal } from "../coordination/account-block.js";
import { isObject, normalizeLabel } from "../core/normalize.js";
import { parseExpiresAtToMs } from "../core/time.js";
import { acquireRedisCredentialLease } from "../coordination/redis-credential-lease.js";
import {
  refreshRedisRuntimeSnapshot,
  refreshRedisRuntimeState,
  writeRedisLocalStateFromView,
} from "../coordination/runtime.js";
import { buildLocalBrowserBinding } from "../coordination/browser-policy.js";
import { publishCredential } from "../coordination/redis-store.js";
import { getAnthropicCredentialView } from "./anthropic.js";
import { getClaudeNativeBundle, hasCompleteClaudeNativeBundle } from "./claude-bundle.js";
import { syncLiveClaudeRotationBackToLabelFromStorage } from "./claude-native.js";
import {
  resolveLegacyClaudeLabelHomeDir,
  resolveManagedClaudeDir,
} from "../io/paths.js";
import {
  currentRedisClaudeRecord,
  projectClaudeNativeBundleToManagedConfig,
  publishClaudeRotationIfNeeded,
} from "../targets/claude-cli.js";
import {
  classifyClaudePreRunFailure,
  runSharedClaudePreRunPreflight,
} from "../targets/claude-preflight.js";
import { runClaudeCliNoninteractive } from "../targets/claude-runner.js";

const MAINTENANCE_TIMEOUT_MS = 30_000;
const MAINTENANCE_LEASE_TTL_MS = 60_000;
const MAINTENANCE_DUE_WINDOW_MS = 5 * 60_000;
// Bounds how long an identical per-account failure may retry before the label
// escalates to reauth_required instead of being retried forever.
const MAINTENANCE_FAILURE_ESCALATE_AFTER_MS = 2 * 60 * 60 * 1000;
const MAINTENANCE_ARGS = Object.freeze([
  "--safe-mode",
  "--strict-mcp-config",
  "--no-session-persistence",
  "--print",
  "--output-format",
  "json",
  "/usage",
]);
const RETRY_REASONS = new Set([
  "proxy_unavailable",
  "client_failed",
  "client_signaled",
  "client_timeout",
  "client_unavailable",
  "coordination_unavailable",
  "lease_lost",
  "lease_release_failed",
  "local_state_conflict",
  "local_state_unreadable",
  "maintenance_failed",
  "publication_failed",
]);
// Per-account failure classes that can escalate past the escalation window;
// infrastructure-class reasons never do.
const ESCALATABLE_RETRY_REASONS = new Set([
  "client_failed",
  "client_signaled",
  "local_state_conflict",
  "local_state_unreadable",
]);

function maintenanceResult(outcome, reason, detail = null) {
  return Object.freeze({
    outcome,
    reason,
    ...(typeof detail === "string" && detail ? { detail } : {}),
  });
}

function maintenanceFailure(reason, cause) {
  const error = new Error("Claude credential maintenance could not complete safely.", { cause });
  error.code = "AIMGR_CLAUDE_MAINTENANCE_RETRY";
  error.maintenanceReason = RETRY_REASONS.has(reason) ? reason : "maintenance_failed";
  return error;
}

function classifyMaintenanceFailure(error) {
  if (error instanceof ClaudeRouteError) return "proxy_unavailable";
  return RETRY_REASONS.has(error?.maintenanceReason)
    ? error.maintenanceReason
    : "maintenance_failed";
}

// Single-line, bounded, secret-free rendering of the deepest cause message;
// the maintenance messages are state names and guard reasons, not tokens.
function maintenanceDetailFromError(error) {
  let message = "";
  let current = error;
  while (current && typeof current === "object") {
    const candidate = typeof current.message === "string" ? current.message.trim() : "";
    if (candidate && candidate !== "Claude credential maintenance could not complete safely.") {
      message = candidate;
    }
    current = current.cause;
  }
  const detail = message.replace(/["\s]+/g, " ").trim().slice(0, 160);
  return detail || null;
}

async function assertLeaseOwned(lease) {
  let renewed;
  try {
    renewed = await lease.renew();
  } catch (error) {
    throw maintenanceFailure("coordination_unavailable", error);
  }
  if (renewed !== true) throw maintenanceFailure("lease_lost");
}

async function publishMaintenanceCandidate(options) {
  try {
    return await publishClaudeRotationIfNeeded(options);
  } catch (error) {
    throw maintenanceFailure(classifyClaudePreRunFailure(error, "publication_failed"), error);
  }
}

function requireCredential(runtime, label) {
  const credential = runtime.state?.credentials?.[ANTHROPIC_PROVIDER]?.[label];
  if (!isObject(credential)) throw maintenanceFailure("local_state_conflict");
  return credential;
}

// The auth maintainer intentionally loads an unscoped coordination view. A
// same-label Codex record can therefore shadow the Anthropic account entry;
// rebuild only this pass's account from the provider-scoped Redis record. The
// overlay also keeps the shared rotation publisher from copying Codex policy
// onto the Anthropic record when Claude rotates its tokens.
function overlayClaudeAccountFromRecord(runtime, label, record, localBrowserBinding) {
  const policy = isObject(record?.policy) ? record.policy : {};
  const account = {
    provider: ANTHROPIC_PROVIDER,
    ...(isObject(policy.egress) ? { egress: structuredClone(policy.egress) } : {}),
    expect: structuredClone(isObject(policy.expect) ? policy.expect : {}),
    reauth: structuredClone(isObject(policy.reauth) ? policy.reauth : {}),
    browser: {
      ...structuredClone(isObject(policy.browser) ? policy.browser : {}),
      ...structuredClone(localBrowserBinding ?? {}),
    },
    pool: structuredClone(isObject(policy.pool) ? policy.pool : { enabled: true }),
  };
  runtime.state.accounts[label] = account;
  return account;
}

// Anthropic account normalization deliberately clears browser state. During a
// same-label collision, however, the local binding belongs to the shadowed
// Codex view and must survive writes made by this Claude-only pass.
function writeClaudeMaintenanceLocalState({
  homeDir,
  runtime,
  label,
  localBrowserBinding = null,
}) {
  if (!localBrowserBinding) {
    return writeRedisLocalStateFromView({
      homeDir,
      state: runtime.state,
      localState: runtime.localState,
    });
  }
  const account = isObject(runtime.state.accounts?.[label])
    ? runtime.state.accounts[label]
    : {};
  return writeRedisLocalStateFromView({
    homeDir,
    state: {
      ...runtime.state,
      accounts: {
        ...runtime.state.accounts,
        [label]: {
          ...account,
          browser: {
            ...(isObject(account.browser) ? account.browser : {}),
            ...localBrowserBinding,
          },
        },
      },
    },
    localState: runtime.localState,
  });
}

function requireExpectedEmail(record, label) {
  const expectedEmail = typeof record?.policy?.expect?.email === "string"
    ? record.policy.expect.email.trim().toLowerCase()
    : "";
  if (!expectedEmail) {
    throw maintenanceFailure(
      "local_state_conflict",
      new Error(`Claude label=${label} has no expected email in its Anthropic policy.`),
    );
  }
  return expectedEmail;
}

// Reauth is the only policy field maintenance changes. Publish it by CAS over
// the current Anthropic record so a same-label provider collision cannot
// redirect the write or replace the rest of the Anthropic policy.
async function publishClaudeReauthPolicy({ runtime, label, reauth, observedAt }) {
  const current = currentRedisClaudeRecord(runtime, label);
  if (!current) {
    throw new Error(`Cannot publish Claude reauth policy without anthropic:${label}.`);
  }
  const result = await publishCredential(runtime.store, {
    expectedVersion: current.version,
    updatedBy: runtime.updatedBy,
    observedAt,
    credentialRecord: {
      ...current,
      policy: {
        ...(isObject(current.policy) ? current.policy : {}),
        reauth: structuredClone(isObject(reauth) ? reauth : {}),
      },
    },
  });
  if (!result.ok) {
    throw new Error(
      `Redis stale_version while publishing Claude reauth policy for anthropic:${label}; reload and retry.`,
    );
  }
  await refreshRedisRuntimeSnapshot(runtime);
  return result.record;
}

/**
 * Time-bounds an identical per-account failure. The streak record lives on the
 * account's reauth state and round-trips through the existing reauth policy
 * fact; past the escalation window the label is published as reauth_required
 * (the status renderer's existing NEEDS YOU fact) instead of retrying forever.
 * Infrastructure-class results and skips never touch the streak.
 */
async function applyMaintenanceEscalation({
  runtime,
  label,
  homeDir,
  nowMs,
  lease,
  result,
  localBrowserBinding,
}) {
  const account = runtime.state.accounts?.[label];
  if (!isObject(account)) return result;
  const reauth = isObject(account.reauth) ? account.reauth : {};
  account.reauth = reauth;
  const streak = isObject(reauth.maintenance) ? reauth.maintenance : null;
  const observedAt = new Date(nowMs).toISOString();

  if (result.outcome === "refreshed" || result.outcome === "unchanged") {
    if (!streak) return result;
    delete reauth.maintenance;
    try {
      await assertLeaseOwned(lease);
      await publishClaudeReauthPolicy({
        runtime,
        label,
        reauth,
        observedAt,
      });
      writeClaudeMaintenanceLocalState({
        homeDir,
        runtime,
        label,
        localBrowserBinding,
      });
    } catch {
      // The pass already succeeded; clearing the stale streak is retried later.
    }
    return result;
  }

  if (result.outcome !== "retryable" || !ESCALATABLE_RETRY_REASONS.has(result.reason)) {
    return result;
  }
  const sameReason = streak?.reason === result.reason
    && Number.isFinite(Date.parse(streak?.firstFailedAt));
  const firstFailedAt = sameReason ? streak.firstFailedAt : observedAt;
  reauth.maintenance = {
    firstFailedAt,
    reason: result.reason,
    count: sameReason && Number.isSafeInteger(streak.count) ? streak.count + 1 : 1,
  };
  const escalated = nowMs - Date.parse(firstFailedAt) >= MAINTENANCE_FAILURE_ESCALATE_AFTER_MS;
  if (escalated) {
    reauth.blockedReason = "oauth_reauth_required";
  }
  try {
    await assertLeaseOwned(lease);
    await publishClaudeReauthPolicy({
      runtime,
      label,
      reauth,
      observedAt,
    });
  } catch {
    // Keep the original per-account result; the streak/escalation publish is
    // retried on the next pass.
    return result;
  }
  writeClaudeMaintenanceLocalState({
    homeDir,
    runtime,
    label,
    localBrowserBinding,
  });
  if (!escalated) return result;
  return maintenanceResult(
    "reauth_required",
    "escalated_persistent_failure",
    `persistent ${result.reason} since ${firstFailedAt}`,
  );
}

function throwIfMaintenanceAborted(signal, deadlineMs) {
  if (signal?.aborted || (Number.isFinite(deadlineMs) && deadlineMs <= Date.now())) {
    throw maintenanceFailure("client_timeout");
  }
}

function maintenanceTimeoutMs(deadlineMs) {
  if (!Number.isFinite(deadlineMs)) return MAINTENANCE_TIMEOUT_MS;
  return Math.max(1, Math.min(MAINTENANCE_TIMEOUT_MS, Math.floor(deadlineMs - Date.now())));
}

/**
 * Runs one due Claude OAuth refresh attempt inside an already-loaded, one-shot
 * Redis runtime. It does not resolve sessions, apply optional customization,
 * start the supervisor, or load another runtime.
 */
export async function maintainRedisClaudeCredential(context, {
  runtime,
  label,
  force = false,
  signal = context?.signal,
  deadlineMs = context?.deadlineMs,
}) {
  if (!runtime?.store || !runtime?.state || !runtime?.localState) {
    throw new Error("Claude credential maintenance requires an already-loaded Redis runtime.");
  }

  const normalizedLabel = normalizeLabel(label);
  throwIfMaintenanceAborted(signal, deadlineMs);
  const homeDir = context.homeDir;
  const nowMs = Number.isFinite(context.nowMs) ? context.nowMs : Date.now();
  const claudeHome = resolveLegacyClaudeLabelHomeDir({ homeDir, label: normalizedLabel });
  const configDir = resolveManagedClaudeDir({ homeDir: claudeHome });
  const maintenanceEnv = { ...(context.env ?? {}) };
  delete maintenanceEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
  const runNoninteractiveImpl = context.runClaudeCliNoninteractiveImpl
    ?? runClaudeCliNoninteractive;
  let lease = null;
  let record = null;
  let result = null;
  let shadowedAccount = null;
  let accountOverlayActive = false;
  let localBrowserBinding = null;
  let assignmentLock = null;

  try {
    try {
      lease = await acquireRedisCredentialLease(runtime.store, {
        provider: ANTHROPIC_PROVIDER,
        label: normalizedLabel,
        ttlMs: MAINTENANCE_LEASE_TTL_MS,
      });
    } catch (error) {
      throw maintenanceFailure("coordination_unavailable", error);
    }
    if (!lease) result = maintenanceResult("skipped", "lease_busy");

    if (!result) {
      try {
        throwIfMaintenanceAborted(signal, deadlineMs);
        await refreshRedisRuntimeState(runtime);
      } catch (error) {
        if (signal?.aborted || (Number.isFinite(deadlineMs) && deadlineMs <= Date.now())) {
          throw maintenanceFailure("client_timeout", error);
        }
        throw maintenanceFailure("coordination_unavailable", error);
      }
      await assertLeaseOwned(lease);
      record = currentRedisClaudeRecord(runtime, normalizedLabel);
      if (
        record
        && runtime.state.accounts?.[normalizedLabel]?.provider !== ANTHROPIC_PROVIDER
      ) {
        shadowedAccount = runtime.state.accounts?.[normalizedLabel] ?? null;
        localBrowserBinding = buildLocalBrowserBinding(
          runtime.localState?.browserBindings?.[normalizedLabel],
        );
        overlayClaudeAccountFromRecord(
          runtime,
          normalizedLabel,
          record,
          localBrowserBinding,
        );
        accountOverlayActive = true;
      }
      // R0/R6: observing opt-in immediately fences an old ordinary cache, even
      // when maintenance skips a blocked/incomplete account below. Keep this
      // before all early exits and before projecting managed credentials.
      // Regression: test/cli/auth-maintain-command.test.js (blocked opt-in).
      if (record) rememberClaudeProtection(homeDir, normalizedLabel, record);
      const credentialLoaded = isObject(record?.credential)
        && Object.keys(record.credential).length > 0;
      if (!record) {
        result = maintenanceResult("skipped", "record_missing");
      } else if (getBlockedReason(record.policy?.reauth)) {
        const reason = getBlockedReason(record.policy.reauth);
        result = maintenanceResult("skipped", reason === "oauth_reauth_required" ? "reauth_already_required" : reason);
      } else if (!credentialLoaded) {
        result = maintenanceResult("skipped", "credential_missing");
      } else if (!hasCompleteClaudeNativeBundle(record.credential)) {
        const account = runtime.state.accounts?.[normalizedLabel];
        if (!isObject(account)) {
          result = maintenanceResult("skipped", "record_missing");
        } else {
          account.reauth = {
            ...(isObject(account.reauth) ? account.reauth : {}),
            blockedReason: "oauth_reauth_required",
          };
          await assertLeaseOwned(lease);
          try {
            await publishClaudeReauthPolicy({
              runtime,
              label: normalizedLabel,
              reauth: account.reauth,
              observedAt: new Date(nowMs).toISOString(),
            });
          } catch (error) {
            throw maintenanceFailure("publication_failed", error);
          }
          writeClaudeMaintenanceLocalState({
            homeDir,
            runtime,
            label: normalizedLabel,
            localBrowserBinding,
          });
          result = maintenanceResult("reauth_required", "refresh_material_missing");
        }
      }
    }

    if (!result) {
      const egressProfile = resolveNativeAccountProfile({ homeDir, state: runtime.state, label: normalizedLabel });
      let preflight;
      try {
        preflight = await runSharedClaudePreRunPreflight({
          runtime,
          label: normalizedLabel,
          homeDir,
          configDir,
          expectedEmail: requireExpectedEmail(record, normalizedLabel),
          nowMs,
          resolveCommandImpl: context.resolveExecutableOnPathImpl,
          assertLeaseOwned: () => assertLeaseOwned(lease),
          beforeLocalState: async () => {
            assignmentLock = await acquireClaudeStateGuard({ homeDir, label: `.legacy-${normalizedLabel}`, configDir,
              command: context.resolveExecutableOnPathImpl?.("claude"), readBinding: async () => {
                await assertLeaseOwned(lease);
                const credential = requireCredential(runtime, normalizedLabel);
                const profile = resolveNativeAccountProfile({ homeDir, state: runtime.state, label: normalizedLabel });
                return { protected: Boolean(profile), accountUuid: getClaudeNativeBundle(credential)?.oauthAccount?.accountUuid,
                  profileRef: profile?.profileRef, credential, expectedEmail: requireExpectedEmail(record, normalizedLabel) };
              } });
          },
          stopBeforeReconciliation: () => {
            if (force) return false;
            const current = currentRedisClaudeRecord(runtime, normalizedLabel);
            const expiresAtMs = parseExpiresAtToMs(
              getAnthropicCredentialView(current?.credential)?.expiresAt,
            );
            return expiresAtMs !== null && expiresAtMs > nowMs + MAINTENANCE_DUE_WINDOW_MS;
          },
        });
      } catch (error) {
        if (error?.code === "AIMGR_CLAUDE_MAINTENANCE_RETRY") throw error;
        throw maintenanceFailure(classifyClaudePreRunFailure(error, "local_state_conflict"), error);
      }
      if (preflight.paused) {
        result = maintenanceResult("skipped", "not_due");
      } else {
        const { descriptor, command, observedAt } = preflight;
        throwIfMaintenanceAborted(signal, deadlineMs);

        const credential = requireCredential(runtime, normalizedLabel);
        const preRunCredentialComplete = hasCompleteClaudeNativeBundle(credential);
        await assertLeaseOwned(lease);
        // The adjacent fresh lease assertion is required: a stale owner must
        // never turn an invalidated binding back into a usable offline route.
        // Regression: test/cli/auth-maintain-command.test.js (lease loss).
        if (egressProfile) writeClaudeOfflineBinding(homeDir, normalizedLabel, {
          egress: { profileRef: egressProfile.profileRef }, identity: structuredClone(record.identity), version: record.version,
        });
        await projectClaudeNativeBundleToManagedConfig({ descriptor, credential, nowMs });
        const target = runtime.state.targets.claudeCli;
        target.lastRunLabel = normalizedLabel;
        delete target.claudeDir;
        delete target.credentialsPath;
        delete target.appStatePath;
        target.lastAppliedAt = observedAt;
        writeClaudeMaintenanceLocalState({
          homeDir,
          runtime,
          label: normalizedLabel,
          localBrowserBinding,
        });
        await assertLeaseOwned(lease);

        let launchResult = null;
        let launchError = null;
        try {
          launchResult = await runNoninteractiveImpl({
            assignmentLock,
            egressProfile,
            expectedIdentity: getClaudeNativeBundle(credential)?.oauthAccount,
            command,
            userHomeDir: homeDir,
            homeDir: claudeHome,
            configDir,
            cwd: context.cwd ?? process.cwd(),
            args: MAINTENANCE_ARGS,
            env: maintenanceEnv,
            timeoutMs: maintenanceTimeoutMs(deadlineMs),
            deadlineMs,
            signal,
            captureOutput: true,
          });
        } catch (error) {
          launchError = error;
        }
        if (signal?.aborted || (Number.isFinite(deadlineMs) && deadlineMs <= Date.now())) {
          throw maintenanceFailure("client_timeout", launchError);
        }

        const refusal = await recordClaudeSubscriptionRefusal({
          homeDir, label: normalizedLabel, store: runtime.store, state: runtime.state,
          text: `${launchResult?.stdout ?? ""} ${launchResult?.stderr ?? ""} ${launchResult?.error?.message ?? ""} ${launchError?.message ?? ""}`,
        });
        if (refusal) await refreshRedisRuntimeSnapshot(runtime);
        const postRunSync = refusal ? null : await syncLiveClaudeRotationBackToLabelFromStorage({
          state: runtime.state,
          label: normalizedLabel,
          descriptor,
          nowMs,
        });
        if (postRunSync?.status === "candidate") {
          await assertLeaseOwned(lease);
          await publishMaintenanceCandidate({
            runtime,
            reconciliation: postRunSync,
            label: normalizedLabel,
            observedAt,
          });
        }

        const launchRetryReason = launchError instanceof ClaudeRouteError || launchResult?.status === 125
          ? "proxy_unavailable"
          : launchError
            ? "client_failed"
          : launchResult?.timedOut === true
            ? "client_timeout"
            : typeof launchResult?.signal === "string"
              ? "client_signaled"
              : launchResult?.status !== 0
                ? "client_failed"
                : null;
        if (refusal) {
          result = maintenanceResult("skipped", refusal);
        } else if (launchRetryReason) {
          writeClaudeMaintenanceLocalState({
            homeDir,
            runtime,
            label: normalizedLabel,
            localBrowserBinding,
          });
          result = maintenanceResult(
            "retryable",
            launchRetryReason,
            launchError
              ? maintenanceDetailFromError(launchError)
              : launchResult?.timedOut === true
                ? `claude /usage timed out after ${MAINTENANCE_TIMEOUT_MS}ms`
                : typeof launchResult?.signal === "string"
                  ? `claude /usage exited on signal ${launchResult.signal}`
                  : `claude /usage exited with status ${launchResult?.status}`,
          );
        } else if (
          preRunCredentialComplete
          && postRunSync.status === "unchanged"
          && postRunSync.reason === "native_storage_empty"
        ) {
          runtime.state.accounts[normalizedLabel].reauth = {
            ...(isObject(runtime.state.accounts[normalizedLabel].reauth)
              ? runtime.state.accounts[normalizedLabel].reauth
              : {}),
            blockedReason: "oauth_reauth_required",
          };
          try {
            await assertLeaseOwned(lease);
            await publishClaudeReauthPolicy({
              runtime,
              label: normalizedLabel,
              reauth: runtime.state.accounts[normalizedLabel].reauth,
              observedAt,
            });
          } catch (error) {
            throw maintenanceFailure("publication_failed", error);
          }
          writeClaudeMaintenanceLocalState({
            homeDir,
            runtime,
            label: normalizedLabel,
            localBrowserBinding,
          });
          result = maintenanceResult("reauth_required", "native_session_expired");
        } else if (
          postRunSync.status === "candidate"
          || (postRunSync.status === "unchanged" && postRunSync.reason === "tokens_unchanged")
        ) {
          writeClaudeMaintenanceLocalState({
            homeDir,
            runtime,
            label: normalizedLabel,
            localBrowserBinding,
          });
          result = maintenanceResult(
            postRunSync.status === "candidate" ? "refreshed" : "unchanged",
            postRunSync.status === "candidate" ? "credential_rotated" : "tokens_unchanged",
          );
        } else {
          writeClaudeMaintenanceLocalState({
            homeDir,
            runtime,
            label: normalizedLabel,
            localBrowserBinding,
          });
          result = maintenanceResult(
            "retryable",
            postRunSync.status === "unreadable"
              ? "local_state_unreadable"
              : "local_state_conflict",
            `post-run storage sync reported ${postRunSync.status}:${postRunSync.reason}`,
          );
        }
      }
    }
  } catch (error) {
    try {
      writeClaudeMaintenanceLocalState({
        homeDir,
        runtime,
        label: normalizedLabel,
        localBrowserBinding,
      });
    } catch {
      // The bounded result is the caller-facing diagnostic.
    }
    result = maintenanceResult(
      "retryable",
      classifyMaintenanceFailure(error),
      maintenanceDetailFromError(error),
    );
  }

  result ??= maintenanceResult("retryable", "maintenance_failed");
  try {
    if (lease) {
      result = await applyMaintenanceEscalation({
        runtime,
        label: normalizedLabel,
        homeDir,
        nowMs,
        lease,
        result,
        localBrowserBinding,
      });
    }
  } finally {
    try { await assignmentLock?.release(); }
    catch { result = maintenanceResult("retryable", "local_state_conflict"); }
    if (lease) {
      const released = await lease.release().catch(() => false);
      if (released !== true) result = maintenanceResult("retryable", "lease_release_failed");
    }
    if (accountOverlayActive) {
      if (shadowedAccount) runtime.state.accounts[normalizedLabel] = shadowedAccount;
      else delete runtime.state.accounts[normalizedLabel];
    }
  }

  return result;
}
