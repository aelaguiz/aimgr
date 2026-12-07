import { maintainLocalClaudeCredential } from "../../credentials/claude-local-maintenance.js";
import { readClaudeAccountMetadata } from "../../coordination/claude-metadata.js";
import { readClaudeEnvironment } from "../../privacy/claude-environment.js";
import { buildCoordinationView } from "../../coordination/snapshot.js";
import { ANTHROPIC_PROVIDER, DISABLED_BY_OPERATOR_BLOCKED_REASON, OAUTH_REAUTH_REQUIRED_BLOCKED_REASON,
  OPENAI_CODEX_PROVIDER, SUPPORTED_OAUTH_PROVIDERS, XAI_PROVIDER } from "../../core/constants.js";
import { getBlockedReason } from "../../core/account-block.js";
import { getRedisConfig } from "../../config/aimgr-config.js";
import { readLocalAccountBlock, setRedisAccountBlock, writeLocalAccountBlock } from "../../coordination/account-block.js";
import {
  closeRedisRuntime,
  isRedisConfigured,
  loadRedisRuntime,
} from "../../coordination/runtime.js";
import { closeRedisStore, connectRedisStore, REDIS_CONNECTION_POLICY_LEASED } from "../../coordination/redis-store.js";
import { isObject, normalizeLabel, normalizeProviderId } from "../../core/normalize.js";
import { loadAimgrStateFromJsonValue } from "../../state/schema.js";
import { readJsonFile } from "../../io/json-store.js";
import { parseExpiresAtToMs } from "../../core/time.js";
import { maintainLocalCodexCredential, readLocalCodexCredential } from "../../credentials/codex-local.js";
import { readCodexAccountMetadata } from "../../coordination/codex-metadata.js";
import { readCodexEnvironment } from "../../privacy/codex-environment.js";
import { hasXaiRefreshMaterial, maintainRedisXaiCredential } from "../../credentials/xai-login.js";

import { sanitizeForStatus } from "../../core/sanitize.js";
import { writeHermesAuthFromState } from "../../targets/hermes-auth.js";

const SHARED_DUE_WINDOW_MS = 5 * 60_000;
const MAINTAINED_PROVIDERS = new Set([XAI_PROVIDER]);

function hasLoadedCredential(record) {
  return isObject(record?.credential) && Object.keys(record.credential).length > 0;
}

function recordExpiryMs(record) {
  return parseExpiresAtToMs(record?.credential?.expiresAt);
}

function isDue(record, nowMs) {
  const expiresAtMs = recordExpiryMs(record);
  const credential = record?.credential;
  const access = typeof credential?.access === "string" ? credential.access.trim() : "";
  return !access || expiresAtMs === null || expiresAtMs <= nowMs + SHARED_DUE_WINDOW_MS;
}

function maintenanceBlockReason(record) {
  const reason = getBlockedReason(record?.policy?.reauth);
  return reason === OAUTH_REAUTH_REQUIRED_BLOCKED_REASON ? "reauth_already_required" : reason;
}

// Single-line, bounded rendering of a failure message for per-label log lines;
// the maintenance messages are state names and guard reasons, not tokens.
function maintenanceFailureDetail(error) {
  const detail = String(error?.message ?? "").replace(/["\s]+/g, " ").trim().slice(0, 160);
  return detail || null;
}

function sortedMaintenanceRecords(snapshot) {
  return (snapshot?.credentials ?? [])
    .filter((record) => MAINTAINED_PROVIDERS.has(record.provider))
    .toSorted((left, right) => {
      const leftExpiry = recordExpiryMs(left) ?? Number.NEGATIVE_INFINITY;
      const rightExpiry = recordExpiryMs(right) ?? Number.NEGATIVE_INFINITY;
      return leftExpiry - rightExpiry
        || `${left.provider}:${left.label}`.localeCompare(`${right.provider}:${right.label}`);
    });
}

async function handleOAuthMaintain(context) {
  const {
    homeDir,
    stdout,
    connectRedisStoreImpl,
    fetchJsonWithTimeoutImpl,
    nowMs,
  } = context;
  if (!isRedisConfigured({ homeDir })) {
    throw new Error("`aim auth maintain` requires Redis.");
  }
  // Native admission/refresh can outlive a one-shot connection's idle timeout.
  // Keep the existing leased connection policy until publication/release, or
  // successfully refreshed tokens cannot be committed and later accounts fail.
  // This does not relax ownership: each publication still checks the live lease,
  // and leased connections disable offline command queueing on a disconnect.
  const runtime = await loadRedisRuntime({ homeDir, connectRedisStoreImpl,
    connectionPolicy: REDIS_CONNECTION_POLICY_LEASED, excludeCodexGrants: true, excludeClaudeGrants: true });
  const counts = {
    refreshed: 0,
    unchanged: 0,
    reauth_required: 0,
    retryable: 0,
    skipped: 0,
  };
  try {
    for (const record of sortedMaintenanceRecords(runtime.snapshot)) {
      let maintenanceResult = null;
      const blocked = maintenanceBlockReason(record);
      if (
        !hasLoadedCredential(record)
        || blocked
        || (hasXaiRefreshMaterial(record.credential) && !isDue(record, nowMs))
      ) {
        maintenanceResult = {
          outcome: "skipped",
          reason: blocked || (!hasLoadedCredential(record) ? "credential_missing" : "not_due"),
        };
      } else {
        try {
          let outcome;
          let reason = null;
          if (record.provider === XAI_PROVIDER) {
            const result = await maintainRedisXaiCredential({
              runtime,
              record,
              fetchImpl: context.fetchImpl ?? globalThis.fetch.bind(globalThis),
            });
            outcome = result.outcome;
            reason = result.reason;
          }
          maintenanceResult = {
            outcome: Object.hasOwn(counts, outcome) ? outcome : "retryable",
            reason: reason
              ?? (outcome === "refreshed"
                ? "credential_rotated"
                : outcome === "reauth_required"
                  ? "refresh_rejected"
                  : outcome === "unchanged"
                    ? "tokens_unchanged"
                    : "not_actionable"),
          };
        } catch (error) {
          maintenanceResult = {
            outcome: "retryable",
            reason: "maintenance_failed",
            ...(maintenanceFailureDetail(error) ? { detail: maintenanceFailureDetail(error) } : {}),
          };
        }
      }

      counts[maintenanceResult.outcome] += 1;
      stdout.write(
        `provider=${record.provider} label=${record.label} `
          + `outcome=${maintenanceResult.outcome} reason=${maintenanceResult.reason}`
          + (maintenanceResult.detail ? ` detail="${maintenanceResult.detail}"` : "")
          + `\n`,
      );
    }
    let claudeEnvironment;
    try { claudeEnvironment = (context.readClaudeEnvironmentImpl ?? readClaudeEnvironment)(); } catch {}
    if (claudeEnvironment) {
      const metadata = await readClaudeAccountMetadata(runtime.store);
      const state = buildCoordinationView({credentials:metadata}, {localState:runtime.localState,provider:ANTHROPIC_PROVIDER});
      for (const item of metadata) {
        const result = await maintainLocalClaudeCredential(context, {metadata:item,environment:claudeEnvironment,state,store:runtime.store});
        counts[result.outcome] += 1;
        if (result.outcome === 'skipped' && result.reason === 'login_required') continue;
        stdout.write(`provider=${ANTHROPIC_PROVIDER} authority=environment-local label=${item.label} outcome=${result.outcome} reason=${result.reason}\n`);
      }
    }
    // Codex maintenance uses only this environment's independently authorized
    // grant. Redis supplies account metadata, never legacy primary credentials.
    let environment = null;
    try { environment = (context.readCodexEnvironmentImpl ?? readCodexEnvironment)(); } catch { /* No local runtime/grants to maintain. */ }
    if (environment) for (const item of await readCodexAccountMetadata(runtime.store)) {
      if (!item.accountId) continue;
      const options = { homeDir, env: context.env, environment, accountId: item.accountId };
      let outcome, reason;
      try {
        reason = maintenanceBlockReason(item);
        if (reason) {
          outcome = "skipped";
        } else {
          const before = readLocalCodexCredential(options);
          const after = await maintainLocalCodexCredential(options, { fetchJsonWithTimeoutImpl });
          outcome = after.status === "reauth_required" ? "reauth_required" : !after.credential ? "skipped"
            : before.generation !== after.generation ? "refreshed" : "unchanged";
          reason = after.status;
        }
      } catch { outcome = "retryable"; reason = "maintenance_failed"; }
      counts[outcome] += 1;
      stdout.write(`provider=${OPENAI_CODEX_PROVIDER} authority=environment-local label=${item.label} outcome=${outcome} reason=${reason}\n`);
    }
  } finally {
    await closeRedisRuntime(runtime);
  }
  stdout.write(
    `refreshed=${counts.refreshed} unchanged=${counts.unchanged} `
      + `reauth_required=${counts.reauth_required} retryable=${counts.retryable} skipped=${counts.skipped}\n`,
  );
  // Per-account retryables are reported, not fatal: the exit code is reserved
  // for the run itself failing (the thrown paths above).
  return counts;
}

async function handleAccountBlock(context, subcmd) {
  const { opts, positional, homeDir, statePath, stdout, connectRedisStoreImpl = connectRedisStore } = context;
  if (positional.length !== 3 || opts.afterDoubleDash?.length) {
    throw new Error(`Usage: aim auth ${subcmd} <label> [--provider <provider>]${subcmd === "disable" ? " [--reason <reason>]" : ""}`);
  }
  const label = normalizeLabel(positional[2]);
  let provider = normalizeProviderId(opts.provider);
  if (provider === "claude") provider = ANTHROPIC_PROVIDER;
  if (provider === "codex") provider = OPENAI_CODEX_PROVIDER;
  if (provider && !SUPPORTED_OAUTH_PROVIDERS.has(provider)) throw new Error(`Unsupported account provider: ${provider}.`);
  const reason = subcmd === "disable"
    ? (opts.reason ?? DISABLED_BY_OPERATOR_BLOCKED_REASON).trim().toLowerCase().replace(/[\s-]+/g, "_")
    : "";
  if (subcmd === "disable" && !/^[a-z0-9_]+$/.test(reason)) {
    throw new Error("--reason must contain letters, numbers, spaces, hyphens, or underscores.");
  }
  let block;
  const { redis } = getRedisConfig({ homeDir, requireConfigured: false });
  if (redis.url) {
    const store = await connectRedisStoreImpl(redis);
    try {
      block = await setRedisAccountBlock(store, {
        providers: provider ? [provider] : [...SUPPORTED_OAUTH_PROVIDERS.keys()], label, reason,
      });
      writeLocalAccountBlock({ homeDir, label, ...block });
    } finally {
      await closeRedisStore(store);
    }
  } else {
    const legacy = loadAimgrStateFromJsonValue(readJsonFile(statePath) ?? {});
    const candidates = (provider ? [provider] : [...SUPPORTED_OAUTH_PROVIDERS.keys()]).filter(id =>
      readLocalAccountBlock({ homeDir, provider: id, label })
      || Object.hasOwn(legacy.credentials?.[id] ?? {}, label)
      || normalizeProviderId(legacy.accounts?.[label]?.provider) === id);
    if (candidates.length > 1) throw new Error(`Account ${label} matches multiple providers. Specify --provider.`);
    if (!candidates.length) throw new Error(`Unknown account ${label}.`);
    block = { provider: candidates[0], reason };
    writeLocalAccountBlock({ homeDir, label, ...block });
  }
  stdout.write(reason ? `Disabled ${label} (${block.provider}): ${reason}\n` : `Enabled ${label} (${block.provider}).\n`);
}

export async function handleAuth(context) {
  const { opts, positional, homeDir, stdout, connectRedisStoreImpl } = context;
  const subcmd = String(positional[1] ?? "").trim().toLowerCase();
  if (!subcmd) {
    throw new Error("Missing auth subcommand. Supported: maintain, disable, enable, write.");
  }
  if (subcmd === "disable" || subcmd === "enable") return handleAccountBlock(context, subcmd);
  if (subcmd === "maintain") {
    if (positional.length > 2) {
      throw new Error("`aim auth maintain` does not accept positional arguments.");
    }
    await handleOAuthMaintain(context);
    return;
  }
  if (subcmd !== "write") {
    throw new Error(`Unsupported auth subcommand: ${subcmd} (supported: maintain, disable, enable, write).`);
  }
  const system = String(positional[2] ?? "").trim().toLowerCase();
  if (!system) {
    throw new Error("Missing auth target. Usage: aim auth write hermes <label> --auth-file <abs-path>");
  }
  if (system !== "hermes") {
    throw new Error(`Unsupported auth target: ${system} (supported: hermes).`);
  }
  const label = normalizeLabel(positional[3]);
  const runtime = await loadRedisRuntime({ homeDir, connectRedisStoreImpl });
  try {
    const written = writeHermesAuthFromState({ label, authPath: opts.authFile }, runtime.state);
    stdout.write(`${JSON.stringify(sanitizeForStatus({ ok: true, written }), null, 2)}\n`);
  } finally {
    await closeRedisRuntime(runtime);
  }
}
