import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VALID_RUNTIMES = new Set(["claude", "codex", "agy"]);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const CODEX_ROLLOUT_RE = /(?:^|\/)rollout-[^/]*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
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

export function mergeSessionStartHook(existingHooks, runtime, { scriptPath = THIS_FILE } = {}) {
  const command = buildSessionStartHookCommand(runtime, { scriptPath });
  const hooks = existingHooks && typeof existingHooks === "object" && !Array.isArray(existingHooks)
    ? structuredClone(existingHooks)
    : {};
  const list = Array.isArray(hooks.SessionStart) ? [...hooks.SessionStart] : [];
  const already = list.some((entry) =>
    Array.isArray(entry?.hooks) && entry.hooks.some((h) =>
      typeof h?.command === "string" && h.command.includes("session-owner.js") && h.command.includes(runtime),
    ),
  );
  if (!already) {
    list.push({
      matcher: "*",
      hooks: [{ type: "command", command, timeout: 5 }],
    });
  }
  hooks.SessionStart = list;
  return hooks;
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

export function readProcessCodexSessionIds(
  pid,
  { platform = process.platform, execFileSyncImpl = execFileSync } = {},
) {
  const ids = new Set();
  if (!Number.isInteger(pid) || pid <= 0) return ids;
  if (platform === "linux") {
    const fdDir = `/proc/${pid}/fd`;
    let entries;
    try { entries = fs.readdirSync(fdDir); } catch { return ids; }
    for (const ent of entries) {
      try {
        const target = fs.readlinkSync(path.join(fdDir, ent));
        const m = target.match(CODEX_ROLLOUT_RE);
        if (m) ids.add(m[1].toLowerCase());
      } catch {
        // fd closed concurrently
      }
    }
    return ids;
  }
  try {
    const out = execFileSyncImpl("lsof", ["-Fn", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of String(out || "").split("\n")) {
      if (!line.startsWith("n")) continue;
      const m = line.slice(1).match(CODEX_ROLLOUT_RE);
      if (m) ids.add(m[1].toLowerCase());
    }
  } catch {
    // Process exited or lsof unavailable; never fall back to scanning shared CODEX_HOME.
  }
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
