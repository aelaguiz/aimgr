import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { readFileLines } from "../io/file-lines.js";

import { usageFileIdentity, usageOriginPath, writeUsageOrigin } from "./usage-origin.js";

export { publishUsageCopy as publishClaudeUsageCopy, readUsageOriginSource, usageOriginPath } from "./usage-origin.js";

const NATIVE_FORK_ZEROED_USAGE = {
  input_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 0,
};

function* usageRows(transcriptPath, size) {
  let offset = 0;
  for (const line of readFileLines(transcriptPath, { end: size })) {
    offset += line.length;
    if (offset >= size) break; // The final record is only visible when newline-terminated.
    offset += 1;
    if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
    let row;
    try {
      row = JSON.parse(line.toString("utf8"));
    } catch {
      continue;
    }
    if (row?.type !== "assistant" || !row.message?.usage) continue;
    const request = [row.requestId, row.message.id, row.message.model];
    yield {
      offset,
      uuid: row.uuid,
      originUuid: row.forkedFrom?.messageUuid,
      originSession: row.forkedFrom?.sessionId ?? row.requestSessionId,
      requestSession: row.requestSessionId,
      session: row.sessionId,
      timestamp: row.timestamp,
      requestKey: JSON.stringify(request),
      hasRequestIdentity: request.every((value) => typeof value === "string" && value.length > 0),
      usage: row.message.usage,
      usageKey: JSON.stringify(row.message.usage),
    };
  }
}

function matchesZeroedUsage(row, witness) {
  return row.hasRequestIdentity
    && row.requestKey === witness.requestKey
    && typeof row.timestamp === "string"
    && Number.isFinite(Date.parse(row.timestamp))
    && row.timestamp === witness.timestamp
    && (row.usage.reasoning_tokens ?? 0) === 0
    && isDeepStrictEqual(row.usage, { ...witness.usage, ...NATIVE_FORK_ZEROED_USAGE });
}

// Native Claude chooses the final session ID and can omit non-message rows.
// It can also zero the copied token counters and replay those rows out of
// order. Allow that only with the staged request pointer and exact identity.
export function recordNativeClaudeUsageOrigin({
  stagedPath, targetPath, stagedSessionId, startedAtMs, origin, knownTarget, finished, stagedUsageCache,
}) {
  const receiptPath = usageOriginPath(targetPath);
  if (fs.existsSync(receiptPath)) return false;
  const stat = fs.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  if (!knownTarget && stat.birthtimeNs > 0n && Number(stat.birthtimeNs) / 1_000_000 < startedAtMs) return false;
  const target_identity = usageFileIdentity(stat);
  let stageByUuid = stagedUsageCache.get(stagedPath);
  if (!stageByUuid) {
    stageByUuid = new Map();
    for (const row of usageRows(stagedPath, fs.lstatSync(stagedPath).size)) {
      if (typeof row.uuid !== "string") continue;
      if (!stageByUuid.has(row.uuid)) stageByUuid.set(row.uuid, []);
      stageByUuid.get(row.uuid).push(row);
    }
    stagedUsageCache.set(stagedPath, stageByUuid);
  }
  let stageOffset = 0;
  let copiedOffset = 0;
  let freshUsage = false;
  let unresolved = false;
  let linkedToStage = false;
  for (const row of usageRows(targetPath, Number(stat.size))) {
    const uuid = row.originSession === stagedSessionId ? row.originUuid ?? row.uuid : row.uuid;
    const orderedMatch = stageByUuid.get(uuid)?.find((witness) => (
      witness.offset > stageOffset && witness.requestKey === row.requestKey && witness.usageKey === row.usageKey
    ));
    const matching = orderedMatch ?? (
      row.requestSession === stagedSessionId && row.originSession === stagedSessionId && uuid === row.uuid
        ? stageByUuid.get(row.uuid)?.find((witness) => matchesZeroedUsage(row, witness))
        : undefined
    );
    linkedToStage ||= Boolean(matching) || row.originSession === stagedSessionId;
    if (matching && !freshUsage) {
      stageOffset = Math.max(stageOffset, matching.offset);
      copiedOffset = row.offset;
      continue;
    }
    const hasOtherOrigin = row.originSession && row.originSession !== row.session;
    if (matching || stageByUuid.has(uuid) || hasOtherOrigin || !(Date.parse(row.timestamp) > startedAtMs)) {
      unresolved = true;
      break;
    }
    freshUsage = true;
  }
  if (!knownTarget && !linkedToStage) return false;
  if (!finished && (unresolved || !freshUsage)) return false;
  if (!copiedOffset && !unresolved) return false;
  if (usageFileIdentity(fs.lstatSync(targetPath, { bigint: true })) !== target_identity) return false;
  const receipt = !unresolved && origin ? { ...origin, copied_offset: copiedOffset } : { status: "pending" };
  writeUsageOrigin(receiptPath, { version: 1, ...receipt, target_identity });
  return true;
}
