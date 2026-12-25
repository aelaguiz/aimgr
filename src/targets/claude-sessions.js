import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileLines } from "../io/file-lines.js";
import { openRowCopy } from "../io/shared-copy.js";
import {
  rekeyClaudeTranscriptFile,
  replaceClaudeTranscriptIdentifiers,
  stripClaudeTranscriptThinkingBytes,
} from "./claude-transcript-rekey.js";
import {
  publishClaudeUsageCopy,
  readUsageOriginSource,
  recordNativeClaudeUsageOrigin,
  usageOriginPath,
  verifiedClaudeStagedReceipt,
} from "./claude-usage-origin.js";
import { normalizeLabel } from "../core/normalize.js";
import { formatDurationRough } from "../core/time.js";
import { resolveAimgrStateDir } from "../io/paths.js";
import { formatStatusTable } from "../status/table.js";

export const CLAUDE_RECENT_SESSION_LIMIT = 50;

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SESSION_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);
const STAGED_FORK_MARKER_SUFFIX = ".aimgr-staged-fork";
const RECENT_SESSION_CANDIDATE_MARGIN = 3;
// Search raw bytes first; only decode metadata hits or an untitled prompt preview.
// Every hit is still validated by parsing its complete containing JSONL record.
const SESSION_JSON_MARKERS = Object.freeze({
  cwd: Buffer.from('"cwd"'),
  timestamp: Buffer.from('"timestamp"'),
  customTitle: Buffer.from('"customTitle"'),
  aiTitle: Buffer.from('"aiTitle"'),
  effort: Buffer.from('"effort"'),
  message: Buffer.from('"message"'),
});

function readDirectory(directory, { missingIsEmpty = false } = {}) {
  try {
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (missingIsEmpty && error?.code === "ENOENT") return [];
    throw new Error("Could not read managed Claude sessions.");
  }
}

function normalizeThreadName(value) {
  const name = typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim()
    : "";
  return name || null;
}

function parseJsonLine(line) {
  try { return JSON.parse(line.toString("utf8")); } catch { return null; }
}

function firstUserPromptPreview(filePath) {
  for (const line of readFileLines(filePath)) {
    if (!line.includes(SESSION_JSON_MARKERS.message)) continue;
    const entry = parseJsonLine(line);
    if (entry?.type !== "user" || entry.isMeta || entry.isSidechain) continue;
    const contentValue = entry.message?.content;
    const text = typeof contentValue === "string" ? contentValue
      : Array.isArray(contentValue)
        ? contentValue.filter((block) => block?.type === "text").map((block) => block.text).join(" ")
        : "";
    const preview = normalizeThreadName(text);
    if (preview) return preview.length > 160 ? `${preview.slice(0, 159)}…` : preview;
  }
  return null;
}

function firstSessionCwd(filePath) {
  for (const line of readFileLines(filePath)) {
    if (!line.includes(SESSION_JSON_MARKERS.cwd)) continue;
    const entry = parseJsonLine(line);
    if (typeof entry?.cwd === "string" && path.isAbsolute(entry.cwd)) {
      return path.normalize(entry.cwd);
    }
  }
  return null;
}

function parseSessionFile({ filePath, account, threadId, fallbackTimestampMs }) {
  let lastUsedMs = null;
  let customTitle = null;
  let aiTitle = null;
  let runtime = null;
  try {
    const cwd = firstSessionCwd(filePath);
    if (!cwd) return null;
    for (const line of readFileLines(filePath, { reverse: true })) {
      if (!((lastUsedMs === null && line.includes(SESSION_JSON_MARKERS.timestamp))
        || (!customTitle && line.includes(SESSION_JSON_MARKERS.customTitle))
        || (!customTitle && !aiTitle && line.includes(SESSION_JSON_MARKERS.aiTitle))
        || (!runtime && line.includes(SESSION_JSON_MARKERS.effort)))) continue;
      const entry = parseJsonLine(line);
      if (lastUsedMs === null) {
        const timestamp = Date.parse(String(entry?.timestamp ?? ""));
        if (Number.isFinite(timestamp)) lastUsedMs = timestamp;
      }
      if (!customTitle && entry?.type === "custom-title") customTitle = normalizeThreadName(entry.customTitle);
      if (!aiTitle && entry?.type === "ai-title") aiTitle = normalizeThreadName(entry.aiTitle);
      if (!runtime && entry?.type === "assistant" && entry.isSidechain !== true) {
        const model = typeof entry.message?.model === "string" ? entry.message.model.trim() : "";
        const effort = typeof entry.effort === "string" ? entry.effort.trim().toLowerCase() : "";
        if (SESSION_MODEL_PATTERN.test(model) && SESSION_EFFORT_LEVELS.has(effort)) runtime = { model, effort };
      }
      if (lastUsedMs !== null && customTitle && runtime) break;
    }
    const observedAtMs = lastUsedMs ?? fallbackTimestampMs;
    if (!Number.isFinite(observedAtMs)) return null;
    const threadName = customTitle ?? aiTitle;
    const description = threadName ?? firstUserPromptPreview(filePath);
    return {
      account, threadId, threadName, description,
      thread: threadName ?? threadId,
      cwd,
      model: runtime?.model ?? null,
      effort: runtime?.effort ?? null,
      transcriptPath: filePath,
      lastUsedAt: new Date(observedAtMs).toISOString(),
      lastUsedMs: observedAtMs,
    };
  } catch {
    throw new Error("Could not read managed Claude sessions.");
  }
}

function compareSessions(left, right) {
  return right.lastUsedMs - left.lastUsedMs
    || left.threadId.localeCompare(right.threadId);
}

// A machine short of disk may move finished Claude logs to another drive, leaving each at its old path as a link
// to the same relative path under <drive>/aimgr-claude-logs (devcluster config's nightly logs-to-drive). Such a
// link is that log itself, so listing, resuming and forking read through it. Any other
// link (one into another account's home, a credential, a different log) is still refused.
const ARCHIVED_CLAUDE_LOGS_DIR = "aimgr-claude-logs";

function isArchivedClaudeLog(filePath) {
  const parts = path.resolve(filePath).split(path.sep);
  const homesIndex = parts.lastIndexOf("claude-homes");
  if (homesIndex < 0 || homesIndex === parts.length - 1) return false;
  const relative = parts.slice(homesIndex + 1).join(path.sep);
  try {
    if (!fs.lstatSync(filePath).isSymbolicLink()) return false;
    const target = fs.realpathSync(filePath);
    return fs.lstatSync(target).isFile()
      && target.endsWith(`${path.sep}${ARCHIVED_CLAUDE_LOGS_DIR}${path.sep}${relative}`);
  } catch {
    return false;
  }
}

// lstat, except that an archived log reads as the file it links to.
function lstatClaudeLog(filePath) {
  const stat = fs.lstatSync(filePath);
  return stat.isSymbolicLink() && isArchivedClaudeLog(filePath) ? fs.statSync(filePath) : stat;
}

function discoverManagedClaudeSessionCandidates({ homeDir, threadId: requestedId, account: requestedAccount }) {
  const homesRoot = path.join(resolveAimgrStateDir({ homeDir }), "claude-homes");
  const candidates = [];
  for (const labelEntry of readDirectory(homesRoot, { missingIsEmpty: true })) {
    if (!labelEntry.isDirectory() || labelEntry.isSymbolicLink()) continue;
    let account;
    try {
      account = normalizeLabel(labelEntry.name);
    } catch {
      continue;
    }
    if (requestedAccount !== undefined && account !== requestedAccount) continue;
    const projectsRoot = path.join(homesRoot, labelEntry.name, ".claude", "projects");
    for (const projectEntry of readDirectory(projectsRoot, { missingIsEmpty: true })) {
      if (!projectEntry.isDirectory() || projectEntry.isSymbolicLink()) continue;
      const projectDir = path.join(projectsRoot, projectEntry.name);
      for (const fileEntry of readDirectory(projectDir)) {
        if (!fileEntry.name.endsWith(".jsonl")) continue;
        if (!fileEntry.isFile() && !(fileEntry.isSymbolicLink()
          && isArchivedClaudeLog(path.join(projectDir, fileEntry.name)))) continue;
        const threadId = fileEntry.name.slice(0, -".jsonl".length);
        if (!SESSION_ID_PATTERN.test(threadId)) continue;
        if (requestedId !== undefined && threadId.toLowerCase() !== requestedId.toLowerCase()) continue;
        if (fs.existsSync(path.join(projectDir, `${threadId}${STAGED_FORK_MARKER_SUFFIX}`))) {
          continue;
        }
        const filePath = path.join(projectDir, fileEntry.name);
        let fallbackTimestampMs;
        try {
          fallbackTimestampMs = fs.statSync(filePath).mtimeMs;
        } catch {
          throw new Error("Could not read managed Claude sessions.");
        }
        candidates.push({
          filePath,
          account,
          threadId: threadId.toLowerCase(),
          fallbackTimestampMs,
        });
      }
    }
  }
  return candidates.sort((left, right) => (
    right.fallbackTimestampMs - left.fallbackTimestampMs
    || left.threadId.localeCompare(right.threadId)
  ));
}

function parseSessionCandidate(candidate) {
  return parseSessionFile(candidate);
}

function readRecentManagedClaudeSessions({ homeDir, limit }) {
  const candidates = discoverManagedClaudeSessionCandidates({ homeDir });
  const sessions = [];
  let cursor = 0;
  while (cursor < candidates.length) {
    const needed = Math.max(1, limit - sessions.length);
    const roundEnd = Math.min(
      candidates.length,
      cursor + needed + RECENT_SESSION_CANDIDATE_MARGIN,
    );
    for (; cursor < roundEnd; cursor += 1) {
      const session = parseSessionCandidate(candidates[cursor]);
      if (session) sessions.push(session);
    }
    sessions.sort(compareSessions);
    if (sessions.length < limit) continue;
    const nextCandidate = candidates[cursor];
    if (
      !nextCandidate
      || nextCandidate.fallbackTimestampMs < sessions[limit - 1].lastUsedMs
    ) {
      break;
    }
  }
  return sessions.slice(0, limit);
}

export function readManagedClaudeSessions({ homeDir, threadId, account }) {
  return discoverManagedClaudeSessionCandidates({ homeDir, threadId, account })
    .map(parseSessionCandidate)
    .filter(Boolean)
    .sort(compareSessions);
}

// Native --resume/--session-id already supplies the identity. Ownership lives
// in the managed directory and filename; inspecting conversation bodies adds
// no evidence. Fork staging validates the selected history before launching.
export function findManagedClaudeSessionFiles({ homeDir, threadId, account }) {
  if (!SESSION_ID_PATTERN.test(threadId ?? "")) return [];
  return discoverManagedClaudeSessionCandidates({ homeDir, threadId, account })
    .map(({ filePath, account: owner, threadId: id }) => ({
      transcriptPath: filePath, account: owner, threadId: id,
    }));
}

export function listRecentManagedClaudeSessions({
  homeDir,
  limit = CLAUDE_RECENT_SESSION_LIMIT,
}) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("Claude session list count must be a positive integer.");
  }
  return readRecentManagedClaudeSessions({ homeDir, limit })
    .map((session, index) => ({ ...session, rank: index + 1 }));
}

export function resolveManagedClaudeSession({ homeDir, selector, account }) {
  const value = String(selector ?? "").trim();
  if (!value) {
    throw new Error("Missing Claude session selector. Use a row number, thread ID, or exact name.");
  }
  let selected;
  if (/^\d+$/.test(value)) {
    const rank = Number(value);
    selected = Number.isSafeInteger(rank) && rank >= 1
      ? readRecentManagedClaudeSessions({ homeDir, limit: rank })[rank - 1]
      : null;
  } else if (SESSION_ID_PATTERN.test(value)) {
    const matches = readManagedClaudeSessions({ homeDir, threadId: value, account });
    if (matches.length > 1) {
      throw new Error(`Claude thread ID ${value} exists under more than one managed account.`);
    }
    selected = matches[0] ?? null;
  }
  if (!selected && !/^\d+$/.test(value) && !SESSION_ID_PATTERN.test(value)) {
    const sessions = readManagedClaudeSessions({ homeDir });
    const normalizedName = normalizeThreadName(value)?.toLowerCase();
    const matches = normalizedName
      ? sessions.filter((session) => session.threadName?.toLowerCase() === normalizedName)
      : [];
    if (matches.length > 1) {
      throw new Error(
        `Claude session name "${normalizeThreadName(value)}" is ambiguous; use a row number or thread ID.`,
      );
    }
    selected = matches[0] ?? null;
  }
  if (!selected) {
    throw new Error(`Claude session ${value} was not found in managed account homes.`);
  }
  let cwdStat;
  try {
    cwdStat = fs.statSync(selected.cwd);
  } catch {
    cwdStat = null;
  }
  if (!cwdStat?.isDirectory()) {
    throw new Error(`Claude session working directory is unavailable: ${selected.cwd}`);
  }
  return selected;
}

export function buildManagedClaudeSessionForkName(session) {
  const threadId = String(session?.threadId ?? "").toLowerCase();
  if (!SESSION_ID_PATTERN.test(threadId)) {
    throw new Error("Cannot fork an invalid managed Claude thread ID.");
  }
  const title = normalizeThreadName(session?.threadName)
    ?.replace(/^(?:\[fork from [^\]]+\]\s*)+/i, "")
    .trim();
  return title && title !== threadId ? title : "Continued session";
}

const COMPANION_TEXT_EXTENSIONS = new Set([
  ".csv", ".json", ".jsonl", ".log", ".md", ".txt", ".yaml", ".yml",
]);

function trimRowPadding(row) {
  let end = row.length;
  while (end > 0 && row[end - 1] === 0x20) end -= 1;
  return row.subarray(0, end);
}

// staging shares the source's unchanged disk blocks and pads short JSONL rows
// to do it. A copy made from a staged one drops that padding again.
function copyRekeyedClaudeCompanion(sourceDir, targetDir, mapping, receipts, { staging }) {
  fs.mkdirSync(targetDir, { mode: 0o700 });
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = path.join(sourceDir, entry.name);
    if (entry.name.endsWith(".jsonl.usage-origin.json")) continue;
    const targetPath = path.join(
      targetDir,
      replaceClaudeTranscriptIdentifiers(entry.name, mapping),
    );
    const stat = lstatClaudeLog(sourcePath);
    if (stat.isSymbolicLink()) {
      throw new Error("Managed Claude session companion contains a symbolic link.");
    }
    if (stat.isDirectory()) {
      copyRekeyedClaudeCompanion(sourcePath, targetPath, mapping, receipts, { staging });
    } else if (stat.isFile()) {
      const extension = path.extname(entry.name).toLowerCase();
      if (COMPANION_TEXT_EXTENSIONS.has(extension)) {
        const writeCopy = (outputPath, sourcePrefix) => {
          const shareBlocks = staging && extension === ".jsonl";
          const copy = openRowCopy(outputPath, { mode: stat.mode & 0o777, shareWith: shareBlocks ? sourcePath : null });
          let position = 0;
          let sourceOffset = 0;
          let copiedOffset = 0;
          let copiedPrefixOffset;
          const outputDigest = extension === ".jsonl" && createHash("sha256");
          const prefixDigest = sourcePrefix && createHash("sha256");
          try {
            for (const source of readFileLines(sourcePath, { end: stat.size })) {
              position += source.length;
              const newline = position < stat.size;
              if (newline) position += 1;
              const unpadded = extension === ".jsonl" && !staging ? trimRowPadding(source) : source;
              const original = extension === ".jsonl" ? stripClaudeTranscriptThinkingBytes(unpadded) : unpadded;
              // A Latin-1 byte view preserves captured tool output, including
              // invalid UTF-8. Identifier tokens cannot cross a line boundary.
              const rewritten = replaceClaudeTranscriptIdentifiers(original.toString("latin1"), mapping);
              const row = copy.write(
                Buffer.from(rewritten + (newline ? "\n" : ""), "latin1"),
                shareBlocks && newline ? position : 0,
              );
              if (newline) {
                sourceOffset = position;
                copiedOffset += row.length;
                if (outputDigest) outputDigest.update(row);
                if (prefixDigest && sourceOffset <= sourcePrefix.offset) {
                  prefixDigest.update(source).update("\n");
                  if (sourceOffset === sourcePrefix.offset && prefixDigest.digest("hex") === sourcePrefix.sha256) {
                    copiedPrefixOffset = copiedOffset;
                  }
                }
              }
            }
            copy.finish();
          } finally {
            copy.close();
          }
          return { sourceOffset, copiedOffset, copiedPrefixOffset, copiedSha256: outputDigest ? outputDigest.digest("hex") : undefined };
        };
        if (extension === ".jsonl") receipts({ sourcePath, targetPath, writeCopy });
        else writeCopy(targetPath);
      } else {
        fs.copyFileSync(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
      }
    } else {
      throw new Error("Managed Claude session companion contains an unsupported file.");
    }
  }
}

function launcherIsGone(markerPath) {
  try {
    const pid = fs.readFileSync(markerPath, "utf8");
    if (!/^[1-9][0-9]*$/.test(pid)) return false;
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

// A killed launch never reaches its cleanup, so the next one to stage a fork
// removes what it left. Anything that cannot be read or removed stays.
function clearAbandonedStagedForks(homesRoot) {
  const abandoned = [];
  for (const home of readDirectory(homesRoot, { missingIsEmpty: true })) {
    const projectsRoot = path.join(homesRoot, home.name, ".claude", "projects");
    try {
      for (const { name } of home.isDirectory() ? readDirectory(projectsRoot, { missingIsEmpty: true }) : []) {
        const stagedId = path.basename(name, STAGED_FORK_MARKER_SUFFIX);
        if (!name.endsWith(STAGED_FORK_MARKER_SUFFIX) || !SESSION_ID_PATTERN.test(stagedId)) continue;
        if (launcherIsGone(path.join(projectsRoot, name))) abandoned.push({ projectsRoot, stagedId });
      }
    } catch {}
  }
  if (!abandoned.length) return;
  // Claude can outlive its launcher and still be reading the staged copy.
  const commands = execFileSync("ps", ["-axww", "-o", "command="], {
    encoding: "utf8", maxBuffer: Infinity, stdio: ["ignore", "pipe", "ignore"],
  });
  for (const { projectsRoot, stagedId } of abandoned) {
    if (commands.includes(stagedId)) continue;
    const marker = `${stagedId}${STAGED_FORK_MARKER_SUFFIX}`;
    try {
      for (const project of readDirectory(projectsRoot)) {
        const projectDir = path.join(projectsRoot, project.name);
        if (!project.isDirectory() || !fs.existsSync(path.join(projectDir, marker))) continue;
        const transcriptPath = path.join(projectDir, `${stagedId}.jsonl`);
        fs.rmSync(path.join(projectDir, stagedId), { recursive: true, force: true });
        fs.rmSync(transcriptPath, { force: true });
        fs.rmSync(usageOriginPath(transcriptPath), { force: true });
        fs.rmSync(path.join(projectDir, marker), { force: true });
      }
      fs.rmSync(path.join(projectsRoot, marker), { force: true });
    } catch {}
  }
}

function discoverForkedSessionId({ scratchDir, projectName, stagedSessionId }) {
  if (typeof scratchDir !== "string" || !scratchDir) return null;
  let rootEntries;
  try {
    rootEntries = fs.readdirSync(scratchDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const found = new Set();
  for (const entry of rootEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !entry.name.startsWith("claude-")) continue;
    const projectDir = path.join(scratchDir, entry.name, projectName);
    let sessionEntries;
    try {
      sessionEntries = fs.readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sessionEntry of sessionEntries) {
      if (!sessionEntry.isDirectory() || sessionEntry.isSymbolicLink()) continue;
      if (!SESSION_ID_PATTERN.test(sessionEntry.name)) continue;
      const candidate = sessionEntry.name.toLowerCase();
      if (candidate !== stagedSessionId.toLowerCase()) found.add(candidate);
    }
  }
  return found.size === 1 ? [...found][0] : null;
}

export function stageManagedClaudeSessionFork({ session, targetConfigDir, homeDir }) {
  const sourcePath = typeof session?.transcriptPath === "string"
    ? path.resolve(session.transcriptPath)
    : null;
  const expectedSessionId = typeof session?.threadId === "string"
    ? session.threadId.toLowerCase()
    : null;
  const resolvedTargetConfigDir = typeof targetConfigDir === "string"
    ? path.resolve(targetConfigDir)
    : null;
  if (
    !sourcePath
    || !resolvedTargetConfigDir
    || path.extname(sourcePath) !== ".jsonl"
    || (expectedSessionId && !SESSION_ID_PATTERN.test(expectedSessionId))
  ) {
    throw new Error("Cannot stage an invalid managed Claude session fork.");
  }

  let sourceStat;
  try {
    sourceStat = lstatClaudeLog(sourcePath);
  } catch {
    throw new Error("Could not read the managed Claude source transcript.");
  }
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error("Managed Claude source transcript is not a safe regular file.");
  }
  const stagedSessionId = randomUUID();
  let sourceSessionId;

  const projectName = path.basename(path.dirname(sourcePath));
  if (!projectName || projectName === "." || projectName === path.sep) {
    throw new Error("Managed Claude source transcript has an invalid project directory.");
  }
  const targetProjectsRoot = path.join(resolvedTargetConfigDir, "projects");
  const targetProjectDir = path.join(targetProjectsRoot, projectName);
  const targetTranscriptPath = path.join(targetProjectDir, `${stagedSessionId}.jsonl`);
  const targetCompanionPath = path.join(targetProjectDir, stagedSessionId);
  const targetMarkerPath = path.join(
    targetProjectDir,
    `${stagedSessionId}${STAGED_FORK_MARKER_SUFFIX}`,
  );
  const projectsMarkerPath = path.join(targetProjectsRoot, path.basename(targetMarkerPath));
  const receiptHome = homeDir ?? path.resolve(resolvedTargetConfigDir, "../../../..");
  const stagedCopies = new Map();
  const publishStagedCopy = ({ sourcePath: originalPath, targetPath, writeCopy }) => {
    const source = readUsageOriginSource(receiptHome, originalPath);
    return publishClaudeUsageCopy({
      targetPath,
      writeCopy,
      resolveOrigin: ({ sourceOffset, copiedOffset, copiedSha256 }) => {
        const origin = source ? { ...source, source_offset: sourceOffset, copied_offset: copiedOffset } : null;
        stagedCopies.set(targetPath, { origin, stagedPrefix: { offset: copiedOffset, sha256: copiedSha256 } });
        return origin;
      },
    });
  };
  const publishMaterializedCopy = ({ sourcePath: stagedPath, targetPath, writeCopy }) => {
    const stagedCopy = stagedCopies.get(stagedPath);
    const proof = { stagedPath, ...stagedCopy };
    const before = verifiedClaudeStagedReceipt(proof);
    return publishClaudeUsageCopy({
      targetPath,
      writeCopy: (outputPath) => {
        const copy = writeCopy(outputPath, before ? stagedCopy.stagedPrefix : null);
        const after = before && verifiedClaudeStagedReceipt(proof);
        if (!after || before.dev !== after.dev || before.ino !== after.ino || before.birthtimeNs !== after.birthtimeNs) {
          return { ...copy, copiedPrefixOffset: undefined };
        }
        return copy;
      },
      resolveOrigin: ({ copiedPrefixOffset }) => {
        // The staged transcript is removed on exit. Point to the exact
        // persistent source that was read to create it.
        return copiedPrefixOffset ? { ...stagedCopy.origin, copied_offset: copiedPrefixOffset } : null;
      },
    });
  };
  if (
    fs.existsSync(targetTranscriptPath)
    || fs.existsSync(targetCompanionPath)
    || fs.existsSync(targetMarkerPath)
  ) {
    throw new Error(
      `Claude staging ID ${stagedSessionId} already exists in the selected destination account.`,
    );
  }

  try {
    clearAbandonedStagedForks(path.join(resolveAimgrStateDir({ homeDir: receiptHome }), "claude-homes"));
  } catch {
    // A leftover must never stop a session from starting.
  }

  let projectDirectoryCreated = false;
  let markerCreated = false;
  let projectsMarkerCreated = false;
  let transcriptCreated = false;
  let companionCreated = false;
  let startedAtMs;
  let usageWatcher;
  const observedNativeCopies = new Set();
  const stagedUsageCache = new Map();
  const cleanup = () => {
    let failed = false;
    usageWatcher?.close();
    try {
      if (companionCreated && fs.existsSync(targetCompanionPath)) {
        fs.rmSync(targetCompanionPath, { recursive: true });
      }
      companionCreated = false;
    } catch {
      failed = true;
    }
    try {
      if (transcriptCreated && fs.existsSync(targetTranscriptPath)) {
        fs.unlinkSync(targetTranscriptPath);
      }
      if (transcriptCreated) fs.rmSync(usageOriginPath(targetTranscriptPath), { force: true });
      transcriptCreated = false;
    } catch {
      failed = true;
    }
    try {
      if (markerCreated && fs.existsSync(targetMarkerPath)) {
        fs.unlinkSync(targetMarkerPath);
      }
      markerCreated = false;
    } catch {
      failed = true;
    }
    try {
      if (projectsMarkerCreated) fs.rmSync(projectsMarkerPath, { force: true });
      projectsMarkerCreated = false;
    } catch {
      failed = true;
    }
    if (projectDirectoryCreated) {
      try {
        fs.rmdirSync(targetProjectDir);
        projectDirectoryCreated = false;
      } catch (error) {
        if (error?.code !== "ENOTEMPTY") failed = true;
      }
    }
    if (failed) {
      throw new Error("Could not clean the staged Claude session fork.");
    }
  };

  try {
    if (!fs.existsSync(targetProjectDir)) {
      fs.mkdirSync(targetProjectDir, { recursive: true });
      projectDirectoryCreated = true;
    }
    fs.writeFileSync(targetMarkerPath, String(process.pid), { flag: "wx", mode: 0o600 });
    markerCreated = true;
    // Native Claude can use a different project directory when called from a
    // new working directory. Keep the pending marker visible to all projects.
    fs.writeFileSync(projectsMarkerPath, String(process.pid), { flag: "wx", mode: 0o600 });
    projectsMarkerCreated = true;
    startedAtMs = fs.lstatSync(projectsMarkerPath).mtimeMs;
    const rekeyed = publishStagedCopy({
      sourcePath, targetPath: targetTranscriptPath,
      writeCopy: (outputPath) => rekeyClaudeTranscriptFile({
        sourcePath, targetPath: outputPath, expectedSessionId, stagedSessionId, shareBlocks: true,
      }),
    });
    transcriptCreated = true;
    sourceSessionId = rekeyed.sourceSessionId;
    const sourceCompanionPath = path.join(path.dirname(sourcePath), sourceSessionId);

    if (fs.existsSync(sourceCompanionPath)) {
      const companionStat = fs.lstatSync(sourceCompanionPath);
      if (!companionStat.isDirectory() || companionStat.isSymbolicLink()) {
        throw new Error("Managed Claude session companion is not a safe directory.");
      }
      companionCreated = true;
      copyRekeyedClaudeCompanion(sourceCompanionPath, targetCompanionPath, rekeyed.mapping, publishStagedCopy, { staging: true });
    }

    const sourceStatAfter = lstatClaudeLog(sourcePath);
    if (
      !sourceStatAfter.isFile()
      || sourceStatAfter.isSymbolicLink()
      || sourceStatAfter.dev !== sourceStat.dev
      || sourceStatAfter.ino !== sourceStat.ino
      || sourceStatAfter.size !== sourceStat.size
      || sourceStatAfter.mtimeMs !== sourceStat.mtimeMs
    ) {
      throw new Error("Managed Claude source transcript changed while staging the fork.");
    }
  } catch (error) {
    try {
      cleanup();
    } catch {
      throw new Error("Claude session fork staging failed and could not be cleaned safely.");
    }
    if (error?.message?.startsWith("Managed Claude") || error?.message?.startsWith("Claude source transcript")) throw error;
    throw new Error("Could not stage the managed Claude session fork.");
  }

  const recordObservedNativeCopy = (forkedTranscriptPath, { knownTarget = false, finished = false } = {}) => {
    if (forkedTranscriptPath === targetTranscriptPath) return;
    const recorded = recordNativeClaudeUsageOrigin({
      stagedPath: targetTranscriptPath, targetPath: forkedTranscriptPath, stagedSessionId, startedAtMs,
      ...stagedCopies.get(targetTranscriptPath),
      knownTarget, finished, stagedUsageCache,
    });
    if (recorded) {
      observedNativeCopies.add(forkedTranscriptPath);
      if (!finished) usageWatcher?.close();
    }
    if (!finished || (!observedNativeCopies.has(forkedTranscriptPath) && !knownTarget)) return;
    const forkedCompanionPath = forkedTranscriptPath.slice(0, -".jsonl".length);
    for (const [stagedPath, stagedCopy] of stagedCopies) {
      if (stagedPath === targetTranscriptPath) continue;
      const targetPath = path.join(forkedCompanionPath, path.relative(targetCompanionPath, stagedPath));
      recordNativeClaudeUsageOrigin({
        stagedPath, targetPath, stagedSessionId, startedAtMs, ...stagedCopy, knownTarget: true, finished, stagedUsageCache,
      });
    }
  };

  const recordProjectNativeCopies = ({ finished }) => {
    for (const projectEntry of readDirectory(targetProjectsRoot)) {
      if (!projectEntry.isDirectory()) continue;
      const projectDir = path.join(targetProjectsRoot, projectEntry.name);
      const stat = fs.lstatSync(projectDir, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || stat.mtimeMs < startedAtMs) continue;
      for (const entry of readDirectory(projectDir, { missingIsEmpty: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        if (!SESSION_ID_PATTERN.test(entry.name.slice(0, -".jsonl".length))) continue;
        recordObservedNativeCopy(path.join(projectDir, entry.name), { finished });
      }
    }
  };

  const observeNativeUsage = () => {
    try {
      usageWatcher = fs.watch(targetProjectsRoot, { persistent: false, recursive: true }, (_event, name) => {
        if (!name || name.split(path.sep).length !== 2 || !name.endsWith(".jsonl")) return;
        if (!SESSION_ID_PATTERN.test(path.basename(name, ".jsonl"))) return;
        try { recordObservedNativeCopy(path.join(targetProjectsRoot, name)); } catch {}
      });
      usageWatcher.on("error", () => usageWatcher.close());
      recordProjectNativeCopies({ finished: false });
    } catch {
      // The exit path also checks for the native transcript.
    }
  };

  const materializeIfMissing = ({ scratchDir, onMaterialized } = {}) => {
    if (!transcriptCreated || !fs.existsSync(targetTranscriptPath)) return null;
    const forkedSessionId = discoverForkedSessionId({ scratchDir, projectName, stagedSessionId });
    if (!forkedSessionId) {
      // A native reply can be written without creating a scratch UUID folder.
      // Only match new transcripts with exact evidence of this staged history.
      recordProjectNativeCopies({ finished: true });
      return null;
    }
    const forkedTranscriptPath = path.join(targetProjectDir, `${forkedSessionId}.jsonl`);
    const forkedCompanionPath = path.join(targetProjectDir, forkedSessionId);
    if (fs.existsSync(forkedTranscriptPath)) {
      recordObservedNativeCopy(forkedTranscriptPath, { knownTarget: true, finished: true });
      return null;
    }
    const rekeyedFork = publishMaterializedCopy({
      sourcePath: targetTranscriptPath, targetPath: forkedTranscriptPath,
      writeCopy: (outputPath, sourcePrefix) => rekeyClaudeTranscriptFile({
        sourcePath: targetTranscriptPath, targetPath: outputPath,
        expectedSessionId: stagedSessionId, stagedSessionId: forkedSessionId, sourcePrefix,
      }),
    });
    // Publication completed with a translated copy boundary. The reader
    // checks this same physical generation against the usage origin receipt.
    if (onMaterialized && rekeyedFork.copiedPrefixOffset) {
      try {
        const stat = fs.lstatSync(forkedTranscriptPath, { bigint: true });
        if (stat.isFile()) onMaterialized({ sessionId: forkedSessionId, fileId: `${stat.dev}:${stat.ino}` });
      } catch { /* Evidence must not interrupt the native session copy. */ }
    }
    if (companionCreated && fs.existsSync(targetCompanionPath) && !fs.existsSync(forkedCompanionPath)) {
      copyRekeyedClaudeCompanion(targetCompanionPath, forkedCompanionPath, rekeyedFork.mapping, publishMaterializedCopy, { staging: false });
    }
    return forkedSessionId;
  };

  return Object.freeze({
    stagedSessionId,
    sourceSessionId,
    targetMarkerPath,
    targetTranscriptPath,
    targetCompanionPath: companionCreated ? targetCompanionPath : null,
    observeNativeUsage,
    materializeIfMissing,
    cleanup,
  });
}

function displayWorkingDirectory(cwd, homeDir) {
  if (cwd === homeDir) return "~";
  const prefix = `${homeDir}${path.sep}`;
  return cwd.startsWith(prefix) ? `~/${cwd.slice(prefix.length)}` : cwd;
}

export function renderRecentManagedClaudeSessions(sessions, {
  homeDir,
  nowMs = Date.now(),
} = {}) {
  if (!Array.isArray(sessions) || sessions.length === 0) {
    return "No managed Claude sessions found.\n";
  }
  const rows = [
    ["#", "last_used", "account", "thread", "working_directory"],
    ...sessions.map((session) => [
      session.rank,
      `${formatDurationRough(Math.max(0, nowMs - session.lastUsedMs))} ago`,
      session.account,
      session.thread,
      displayWorkingDirectory(session.cwd, homeDir),
    ]),
  ];
  return `${formatStatusTable(rows).join("\n")}\n`;
}
