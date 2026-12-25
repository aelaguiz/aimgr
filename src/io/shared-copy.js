import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const BLOCK_BYTES = 4096;

// Write a rewritten copy of a JSONL file row by row. With shareWith, the copy
// starts as an APFS clone of that file and only the blocks that differ are
// written, so the rest take no disk. Node refuses to clone on macOS (ENOSYS),
// but cp can. Across volumes cp -c would write a full copy first, so there, and
// where there is no cloning, the rows are written plainly. The bytes of the
// copy are the same either way.
export function openRowCopy(targetPath, { mode, shareWith = null }) {
  const cloned = Boolean(shareWith) && process.platform === "darwin"
    && fs.statSync(shareWith).dev === fs.statSync(path.dirname(targetPath)).dev
    && spawnSync("/bin/cp", ["-c", shareWith, targetPath], { stdio: "ignore" }).status === 0;
  if (cloned) fs.chmodSync(targetPath, 0o600);
  const fd = fs.openSync(targetPath, cloned ? "r+" : "wx", mode);
  if (cloned) fs.fchmodSync(fd, mode);
  let position = 0;
  let written = 0;
  let pending = Buffer.alloc(0);

  const writeAll = (bytes, offset) => {
    for (let done = 0; done < bytes.length;) {
      done += fs.writeSync(fd, bytes, done, bytes.length - done, offset + done);
    }
  };
  const writeChangedBlocks = (bytes) => {
    const current = Buffer.allocUnsafe(cloned ? bytes.length : 0);
    const currentLength = cloned ? fs.readSync(fd, current, 0, bytes.length, written) : 0;
    let from = 0;
    for (let start = 0; start < bytes.length; start += BLOCK_BYTES) {
      const end = Math.min(start + BLOCK_BYTES, bytes.length);
      if (end > currentLength || bytes.compare(current, start, end, start, end) !== 0) continue;
      writeAll(bytes.subarray(from, start), written + from);
      from = end;
    }
    writeAll(bytes.subarray(from), written + from);
    written += bytes.length;
  };

  return {
    // sourceEnd is where this newline-terminated row ends in the source. A
    // short row is padded with spaces up to it, so the next row starts at its
    // source offset and its unchanged blocks match. Returns the row as written.
    write(row, sourceEnd = 0) {
      const padding = Math.max(0, sourceEnd - (position + row.length));
      const padded = padding
        ? Buffer.concat([row.subarray(0, -1), Buffer.alloc(padding, " "), row.subarray(-1)])
        : row;
      position += padded.length;
      const bytes = pending.length ? Buffer.concat([pending, padded]) : padded;
      const whole = bytes.length - bytes.length % BLOCK_BYTES;
      writeChangedBlocks(bytes.subarray(0, whole));
      pending = bytes.subarray(whole);
      return padded;
    },
    finish() {
      writeChangedBlocks(pending);
      fs.ftruncateSync(fd, position);
    },
    close() {
      fs.closeSync(fd);
    },
  };
}
