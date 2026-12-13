import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VALID_RUNTIMES = new Set(["claude", "codex", "agy"]);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{4,128}$/;
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const THIS_FILE = fileURLToPath(import.meta.url);

function clean(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

const PARENT_SESSION_ENV_VARS = [
  "PD_PARENT_SESSION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
];

export function resolveParentSessionId(env = process.env, { excludeSessionId = null } = {}) {
  const source = env && typeof env === "object" ? env : {};
  const excluded = clean(excludeSessionId);
  for (const key of PARENT_SESSION_ENV_VARS) {
    const candidate = clean(source[key]);
    if (candidate && (!excluded || candidate !== excluded)) return candidate;
  }
  return null;
}

export function resolveSessionOwner(env = process.env, { sessionId = null } = {}) {
  const source = env && typeof env === "object" ? env : {};
  let ownerPod = clean(source.PD_OWNER_POD);
  let ownerSeat = clean(source.PD_OWNER_SEAT);
  const ownerMember = clean(source.PD_OWNER_MEMBER);
  let launchKind = clean(source.PD_LAUNCH_KIND);
  const parentSessionId = resolveParentSessionId(source, { excludeSessionId: sessionId });

  if (!ownerSeat) {
    const tokenFile = clean(source.POD_DASHBOARD_AGENT_TOKEN_FILE);
    if (tokenFile) {
      const base = path.basename(tokenFile, path.extname(tokenFile));
      if (base && /^[A-Za-z0-9._-]+$/.test(base)) {
        ownerSeat = base;
        if (!ownerPod && base.includes("-")) {
          ownerPod = base.split("-")[0];
        }
        if (!launchKind) launchKind = "agent_token_fallback";
      }
    }
  }

  if (!ownerPod && !ownerSeat && !ownerMember) return null;
  return {
    owner_pod: ownerPod,
    owner_seat: ownerSeat,
    owner_member: ownerMember,
    launch_kind: launchKind,
    parent_session_id: parentSessionId,
  };
}

export function sessionOwnersDir(homeDir = os.homedir(), runtime) {
  if (!VALID_RUNTIMES.has(runtime)) throw new Error(`Unsupported session owner runtime: ${runtime}`);
  return path.join(homeDir, ".aimgr", "session-owners", runtime);
}

export function pruneOldSessionOwners(dir, { nowMs = Date.now(), ttlMs = DEFAULT_TTL_MS, force = false } = {}) {
  const stampFile = path.join(dir, ".last-prune");
  try {
    if (!force) {
      const st = fs.statSync(stampFile);
      if (nowMs - st.mtimeMs < PRUNE_INTERVAL_MS) return 0;
    }
  } catch {
    // No stamp yet; proceed with prune.
  }
  let removed = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const cutoff = nowMs - ttlMs;
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.mtimeMs < cutoff) {
        fs.unlinkSync(full);
        removed += 1;
      }
    } catch {
      // Ignore concurrent deletes.
    }
  }
  try {
    fs.writeFileSync(stampFile, `${new Date(nowMs).toISOString()}\n`, { mode: 0o600 });
  } catch {
    // Non-fatal.
  }
  return removed;
}

export function writeSessionOwner({
  homeDir = os.homedir(),
  runtime,
  sessionId,
  env = process.env,
  cwd = null,
  nowMs = Date.now(),
  ttlMs = DEFAULT_TTL_MS,
} = {}) {
  if (!VALID_RUNTIMES.has(runtime)) return null;
  const sid = clean(sessionId);
  if (!sid || !SAFE_SESSION_ID_RE.test(sid) || sid.includes("..")) return null;
  const owner = resolveSessionOwner(env, { sessionId: sid });
  if (!owner) return null;

  const dir = sessionOwnersDir(homeDir, runtime);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${sid}.json`);
  if (fs.existsSync(target)) {
    pruneOldSessionOwners(dir, { nowMs, ttlMs });
    return target;
  }
  const tmp = path.join(dir, `.${sid}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  const record = {
    session_id: sid,
    runtime,
    owner_pod: owner.owner_pod,
    owner_seat: owner.owner_seat,
    owner_member: owner.owner_member,
    launch_kind: owner.launch_kind,
    parent_session_id: owner.parent_session_id,
    cwd: clean(cwd),
    recorded_at: new Date(nowMs).toISOString(),
  };
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    try {
      // Atomic write-once: never overwrite an existing sidecar (preserves original parent_session_id & recorded_at
      // when a parent Codex session exits and snapshots child session IDs, or on codex resume).
      fs.linkSync(tmp, target);
    } catch (linkErr) {
      if (linkErr?.code !== "EEXIST") throw linkErr;
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
  pruneOldSessionOwners(dir, { nowMs, ttlMs });
  return target;
}

export function buildSessionStartHookCommand(runtime, { scriptPath = THIS_FILE } = {}) {
  const safeScript = JSON.stringify(scriptPath);
  const safeNode = JSON.stringify(process.execPath);
  return `${safeNode} ${safeScript} ${runtime}`;
}

// The settings this reads can come from another machine (a synced ~/.claude/settings.json), so an
// existing session-owner entry may name a Node or script path that does not exist here. Any entry
// for this runtime whose command is not this machine's exact command is replaced, and other hooks
// in the same entry are kept.
export function mergeSessionStartHook(existingHooks, runtime, { scriptPath = THIS_FILE } = {}) {
  const command = buildSessionStartHookCommand(runtime, { scriptPath });
  const hooks = existingHooks && typeof existingHooks === "object" && !Array.isArray(existingHooks)
    ? structuredClone(existingHooks)
    : {};
  const isOwnerHook = (h) =>
    typeof h?.command === "string" && h.command.includes("session-owner.js") && h.command.includes(runtime);
  let current = false;
  const list = [];
  for (const entry of Array.isArray(hooks.SessionStart) ? hooks.SessionStart : []) {
    if (!Array.isArray(entry?.hooks) || !entry.hooks.some(isOwnerHook)) {
      list.push(entry);
      continue;
    }
    const kept = entry.hooks.filter((h) => {
      if (!isOwnerHook(h)) return true;
      if (h.command === command && !current) {
        current = true;
        return true;
      }
      return false;
    });
    if (kept.length > 0) list.push({ ...entry, hooks: kept });
  }
  if (!current) {
    list.push({
      matcher: "*",
      hooks: [{ type: "command", command, timeout: 5 }],
    });
  }
  hooks.SessionStart = list;
  return hooks;
}

export function readCodexRolloutMeta(filePath) {
  const filenameMatch = path.basename(filePath).match(UUID_RE);
  let sessionId = filenameMatch ? filenameMatch[0].toLowerCase() : null;
  let parentThreadId = null;
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(262144);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead > 0) {
      const nl = buf.indexOf(0x0a, 0);
      const line = buf.subarray(0, nl >= 0 && nl < bytesRead ? nl : bytesRead).toString("utf8").trim();
      if (line.startsWith("{")) {
        const parsed = JSON.parse(line);
        const payload = parsed?.payload && typeof parsed.payload === "object" ? parsed.payload : {};
        const metaId = clean(payload.id);
        if (metaId && UUID_RE.test(metaId)) {
          sessionId = metaId.toLowerCase();
        }
        const ptid = clean(payload.source?.subagent?.thread_spawn?.parent_thread_id);
        if (ptid && UUID_RE.test(ptid)) {
          parentThreadId = ptid.toLowerCase();
        }
      }
    }
  } catch {
    // Non-fatal: fall back to filename UUID if line 1 is not flushed yet.
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  return { sessionId, parentThreadId };
}

function normalizeSessionsPrefixes(codexHome) {
  const raw = path.resolve(codexHome, "sessions");
  const prefixes = new Set([raw.endsWith(path.sep) ? raw : raw + path.sep]);
  try {
    const real = fs.realpathSync(raw);
    prefixes.add(real.endsWith(path.sep) ? real : real + path.sep);
  } catch {
    // sessions dir may not exist yet.
  }
  return [...prefixes];
}

function formatDateParts(date, utc) {
  const y = String(utc ? date.getUTCFullYear() : date.getFullYear());
  const m = String((utc ? date.getUTCMonth() : date.getMonth()) + 1).padStart(2, "0");
  const d = String(utc ? date.getUTCDate() : date.getDate()).padStart(2, "0");
  return [y, m, d];
}

export function codexSessionsDirSignature(codexHome, now = new Date()) {
  if (!codexHome) return null;
  const sessionsRoot = path.join(codexHome, "sessions");
  const [uy, um, ud] = formatDateParts(now, true);
  const [ly, lm, ld] = formatDateParts(now, false);
  const dirs = new Set([
    sessionsRoot,
    path.join(sessionsRoot, uy),
    path.join(sessionsRoot, uy, um),
    path.join(sessionsRoot, uy, um, ud),
    path.join(sessionsRoot, ly, lm, ld),
  ]);
  const parts = [];
  for (const dir of dirs) {
    try {
      const st = fs.statSync(dir);
      parts.push(`${dir}:${st.mtimeMs}:${st.ctimeMs}`);
    } catch {
      parts.push(`${dir}:-`);
    }
  }
  return parts.join("|");
}

export function discoverCodexProcessSessions(pid, codexHome) {
  if (!Number.isInteger(pid) || pid <= 0 || !codexHome) return [];
  const prefixes = normalizeSessionsPrefixes(codexHome);
  const openPaths = [];
  if (process.platform === "linux") {
    const fdDir = `/proc/${pid}/fd`;
    let entries;
    try { entries = fs.readdirSync(fdDir); } catch { return []; }
    for (const name of entries) {
      try {
        openPaths.push(fs.readlinkSync(path.join(fdDir, name)));
      } catch { /* fd closed concurrently */ }
    }
  } else {
    try {
      const out = execFileSync("lsof", ["-nP", "-a", "-p", String(pid), "-Fn"], {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of out.split("\n")) {
        if (line.startsWith("n/")) openPaths.push(line.slice(1));
      }
    } catch {
      return [];
    }
  }
  const byId = new Map();
  for (const filePath of openPaths) {
    if (!filePath.endsWith(".jsonl")) continue;
    if (!prefixes.some((prefix) => filePath.startsWith(prefix))) continue;
    const { sessionId, parentThreadId } = readCodexRolloutMeta(filePath);
    if (!sessionId || byId.has(sessionId)) continue;
    byId.set(sessionId, { sessionId, filePath, parentThreadId });
  }
  return [...byId.values()];
}

export function snapshotCodexSessionIds(codexHome) {
  const ids = new Set();
  if (!codexHome) return ids;
  const sessionsRoot = path.join(codexHome, "sessions");
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        const m = ent.name.match(UUID_RE);
        if (m) ids.add(m[0].toLowerCase());
      }
    }
  };
  walk(sessionsRoot, 0);
  return ids;
}

export function extractCodexResumeId(args = []) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "resume" && typeof args[i + 1] === "string") {
      const m = args[i + 1].match(UUID_RE);
      if (m) return m[0].toLowerCase();
    }
  }
  return null;
}

export function snapshotAgyConversationIds(accountHome) {
  const ids = new Set();
  if (!accountHome) return ids;
  const brainDir = path.join(accountHome, ".gemini", "antigravity-cli", "brain");
  let entries;
  try { entries = fs.readdirSync(brainDir, { withFileTypes: true }); } catch { return ids; }
  for (const ent of entries) {
    if (ent.isDirectory()) {
      const m = ent.name.match(UUID_RE);
      if (m) ids.add(m[0].toLowerCase());
    }
  }
  return ids;
}

async function main() {
  const runtime = process.argv[2];
  if (!VALID_RUNTIMES.has(runtime)) return;
  let input = "";
  try {
    for await (const chunk of process.stdin) {
      input += chunk;
      if (Buffer.byteLength(input) > 1024 * 1024) return;
    }
    const payload = input.trim() ? JSON.parse(input) : {};
    const sessionId = payload.session_id || payload.sessionId || payload.conversation_id || payload.thread_id;
    const cwd = payload.cwd || process.cwd();
    writeSessionOwner({ runtime, sessionId, cwd, env: process.env });
  } catch {
    // Observer only: never fail or block a session start.
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE) {
  await main();
}
