import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const USAGE_ORIGIN_SUFFIX = ".usage-origin.json";

export function usageOriginPath(transcriptPath) {
  return transcriptPath + USAGE_ORIGIN_SUFFIX;
}

export function usageFileIdentity(stat) {
  const birthtime = stat.birthtimeNs / 1_000_000_000n * 1_000_000_000n;
  return `${stat.dev}:${stat.ino}:${birthtime}`;
}

export function readUsageOriginSource(homeDir, sourcePath, fsImpl = fs) {
  const stat = fsImpl.lstatSync(sourcePath, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  const relative = path.relative(fsImpl.realpathSync(homeDir), fsImpl.realpathSync(sourcePath));
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) return null;
  return { source_path: relative.split(path.sep).join("/"), source_identity: usageFileIdentity(stat) };
}

export function writeUsageOrigin(targetPath, receipt, fsImpl = fs) {
  const temporaryPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    const fd = fsImpl.openSync(temporaryPath, "wx", 0o600);
    try {
      fsImpl.writeFileSync(fd, `${JSON.stringify(receipt)}\n`);
      fsImpl.fsyncSync(fd);
    } finally {
      fsImpl.closeSync(fd);
    }
    fsImpl.linkSync(temporaryPath, targetPath);
  } finally {
    fsImpl.rmSync(temporaryPath, { force: true });
  }
}

// Publish the receipt before the JSONL filename becomes visible to collectors.
// Give the copy a temporary sibling on the same filesystem so its final path
// is created atomically and cannot replace another session's file.
export function publishUsageCopy({ targetPath, writeCopy, resolveOrigin, fsImpl = fs }) {
  const temporaryPath = path.join(path.dirname(targetPath), `.aimgr-copy-${randomUUID()}.tmp`);
  const receiptPath = usageOriginPath(targetPath);
  let receiptCreated = false;
  try {
    const copy = writeCopy(temporaryPath);
    const origin = resolveOrigin(copy);
    if (copy.sourceOffset > 0 && copy.copiedOffset > 0) {
      const target_identity = usageFileIdentity(fsImpl.lstatSync(temporaryPath, { bigint: true }));
      writeUsageOrigin(receiptPath, { version: 1, ...(origin ?? { status: "pending" }), target_identity }, fsImpl);
      receiptCreated = true;
    }
    fsImpl.linkSync(temporaryPath, targetPath);
    return copy;
  } catch (error) {
    if (receiptCreated) fsImpl.unlinkSync(receiptPath);
    throw error;
  } finally {
    fsImpl.rmSync(temporaryPath, { force: true });
  }
}
