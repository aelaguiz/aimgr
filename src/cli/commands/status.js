import { notesForAccounts, accountNoteFor } from "../../status/account-notes.js";
import { ANTHROPIC_PROVIDER } from "../../core/constants.js";
import { renderStatusText } from "../../status/render.js";
import { sanitizeForStatus } from "../../core/sanitize.js";
import { renderStatusCompactText } from "../../status/table.js";
import { buildRedisStatusView } from "../../status/redis-view.js";

export async function handleStatus(context) {
  const {
    opts,
    homeDir,
    env,
    stdout,
    probeUsageSnapshotsByProviderImpl,
    fetchJsonWithTimeoutImpl,
    fetchImpl,
    connectRedisStoreImpl,
    readCodexEnvironmentImpl,
    readClaudeEnvironmentImpl,
    runAgyNativeImpl,
    readLocalAgyStatusImpl,
    nowMs,
  } = context;
  if (opts.refreshCodex && (!opts.json || opts.refreshCodex.includes("/"))) {
    throw new Error("Usage: aim status --json --refresh-codex ACCOUNT");
  }
  const forCluster = opts.json && opts.allAccounts && ["read", "record"].includes(env?.AIM_CLUSTER_STATUS);
  const redisStatus = await buildRedisStatusView({
    forCluster, recordPace: forCluster && env.AIM_CLUSTER_STATUS === "record",
    homeDir,
    env,
    probeUsageSnapshotsByProviderImpl,
    fetchJsonWithTimeoutImpl,
    fetchImpl,
    connectRedisStoreImpl,
    readCodexEnvironmentImpl,
    readClaudeEnvironmentImpl,
    runAgyNativeImpl,
    readLocalAgyStatusImpl,
    nowMs,
    includeBlocked: opts.allAccounts === true,
    refreshCodexLabel: opts.refreshCodex,
  });
  const view = redisStatus.view;
  if (forCluster) {
    // Same unabridged, allowlisted collector response as `aim claude status`.
    // This includes model windows and local failures absent in view.accounts.
    const claude = redisStatus.claudeUsageStatus;
    if (claude) {
      const notes = notesForAccounts(view.accountNotes ?? null, ANTHROPIC_PROVIDER, claude.accounts);
      claude.accountNotes = notes;
      for (const account of claude.accounts) account.note = accountNoteFor(notes, ANTHROPIC_PROVIDER, account.label);
    }
    stdout.write(`${JSON.stringify({ view: sanitizeForStatus(view), claude: claude?.source === "unavailable" ? null : claude ?? null })}\n`);
    return;
  }
  if (opts.json) {
    stdout.write(`${JSON.stringify(sanitizeForStatus(view), null, 2)}\n`);
    return;
  }
  if (opts.compact) {
    stdout.write(renderStatusCompactText(view));
    return;
  }
  stdout.write(
    renderStatusText(view, {
      showAssignments: opts.assignments === true,
      ...(opts.accounts === true ? { showAccounts: true } : {}),
      claudeUsageStatus: redisStatus.claudeUsageStatus,
      includeBlocked: opts.allAccounts === true,
      tables: redisStatus.tables,
    }),
  );
}
