import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readFileLines } from "../io/file-lines.js";

const USAGE_ORIGIN_SUFFIX = ".usage-origin.json";

export function usageOriginPath(transcriptPath) {
  return transcriptPath + USAGE_ORIGIN_SUFFIX;
}

function usageFileIdentity(stat) {
  const birthtime = stat.birthtimeNs / 1_000_000_000n * 1_000_000_000n;
  return `${stat.dev}:${stat.ino}:${birthtime}`;
}

export function readUsageOriginSource(homeDir, sourcePath) {
  const stat = fs.lstatSync(sourcePath, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  const relative = path.relative(fs.realpathSync(homeDir), fs.realpathSync(sourcePath));
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) return null;
  return { source_path: relative.split(path.sep).join("/"), source_identity: usageFileIdentity(stat) };
}

function writeUsageOrigin(targetPath, receipt) {
  const temporaryPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporaryPath, "wx", 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(receipt)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(temporaryPath, targetPath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

// Publish the receipt before the JSONL filename becomes visible to collectors.
// Give the copy a temporary sibling on the same filesystem so its final path
// is created atomically and cannot replace another session's file.
export function publishClaudeUsageCopy({ targetPath, writeCopy, resolveOrigin }) {
  const temporaryPath = path.join(path.dirname(targetPath), `.aimgr-copy-${randomUUID()}.tmp`);
  const receiptPath = usageOriginPath(targetPath);
  let receiptCreated = false;
  try {
    const copy = writeCopy(temporaryPath);
    const origin = resolveOrigin(copy);
    if (copy.sourceOffset > 0 && copy.copiedOffset > 0) {
      const target_identity = usageFileIdentity(fs.lstatSync(temporaryPath, { bigint: true }));
      writeUsageOrigin(receiptPath, { version: 1, ...(origin ?? { status: "pending" }), target_identity });
      receiptCreated = true;
    }
    fs.linkSync(temporaryPath, targetPath);
    return copy;
  } catch (error) {
    if (receiptCreated) fs.unlinkSync(receiptPath);
    throw error;
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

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
    yield {
      offset,
      uuid: row.uuid,
      originUuid: row.forkedFrom?.messageUuid,
      originSession: row.forkedFrom?.sessionId ?? row.requestSessionId,
      session: row.sessionId,
      timestamp: Date.parse(row.timestamp),
      usage: JSON.stringify([row.requestId, row.message.id, row.message.model, row.message.usage]),
    };
  }
}

// Native Claude chooses the final session ID and can omit non-message rows.
// It preserves copied assistant UUIDs and provider usage. Only certify an
// ordered prefix whose assistant usage rows are a subsequence of the stage.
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
    const matching = stageByUuid.get(uuid)?.find((witness) => (
      witness.offset > stageOffset && witness.usage === row.usage
    ));
    linkedToStage ||= Boolean(matching) || row.originSession === stagedSessionId;
    if (matching && !freshUsage) {
      stageOffset = matching.offset;
      copiedOffset = row.offset;
      continue;
    }
    const hasOtherOrigin = row.originSession && row.originSession !== row.session;
    if (matching || stageByUuid.has(uuid) || hasOtherOrigin || !(row.timestamp > startedAtMs)) {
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
