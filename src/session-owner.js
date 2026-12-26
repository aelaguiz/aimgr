import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scopeIds } from "./launch-evidence.js";
import { learningNamesCommand, rolePageCommand } from "./learning-names.js";

const VALID_RUNTIMES = new Set(["claude", "codex", "agy"]);
const THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A native revert adds a second ID to the filename for an existing thread.
const CODEX_ROLLOUT_RE = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]{36})\.jsonl$/i;
const CODEX_REVERTED_ROLLOUT_RE = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]{36})_([0-9a-f-]{36})\.jsonl$/i;
const CODEX_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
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
  ["CLAUDE_CODE_SESSION_ID", "claude"],
  ["CLAUDE_SESSION_ID", "claude"],
  ["CODEX_THREAD_ID", "codex"],
  ["ANTIGRAVITY_CONVERSATION_ID", "agy"],
];

export function resolveParentSessionEnvironment(env = process.env, { excludeSessionId = null } = {}) {
  const source = env && typeof env === "object" ? env : {};
  const excluded = clean(excludeSessionId);
  const explicit = clean(source.PD_PARENT_SESSION_ID);
  const native = PARENT_SESSION_ENV_VARS.map(([key, runtime]) => [clean(source[key]), runtime]);
  const session = explicit && explicit !== excluded ? explicit : native.find(([id]) => id && id !== excluded)?.[0];
  if (!session) return {};
  const declared = explicit === session ? clean(source.PD_PARENT_RUNTIME) : null;
  const matches = new Set(native.filter(([id]) => id === session).map(([, runtime]) => runtime));
  const runtime = VALID_RUNTIMES.has(declared) && (matches.size === 0 || matches.has(declared))
    ? declared : !declared && matches.size === 1 ? [...matches][0] : null;
  return { PD_PARENT_SESSION_ID: session, ...(runtime ? { PD_PARENT_RUNTIME: runtime } : {}) };
}

export function resolveParentSessionId(env = process.env, options) {
  return resolveParentSessionEnvironment(env, options).PD_PARENT_SESSION_ID ?? null;
}

export function resolveSessionOwner(env = process.env, { sessionId = null } = {}) {
  const source = env && typeof env === "object" ? env : {};
  let ownerPod = clean(source.PD_OWNER_POD);
  let ownerSeat = clean(source.PD_OWNER_SEAT);
  const ownerMember = clean(source.PD_OWNER_MEMBER);
  let launchKind = clean(source.PD_LAUNCH_KIND);
  const declaredCompany = clean(source.PD_OWNER_COMPANY);
  const parent = resolveParentSessionEnvironment(source, { excludeSessionId: sessionId });
  const parentFields = {
    parent_session_id: parent.PD_PARENT_SESSION_ID ?? null,
    ...(parent.PD_PARENT_RUNTIME ? { parent_runtime: parent.PD_PARENT_RUNTIME } : {}),
  };
  if (launchKind === "approvals_cold_read" && (!declaredCompany || !ownerSeat || !(ownerPod || ownerMember))) {
    if (!declaredCompany && !parentFields.parent_session_id) return null;
    return {
      ...(declaredCompany ? { owner_company: declaredCompany } : {}),
      owner_pod: null, owner_seat: null, owner_member: null, launch_kind: launchKind, ...parentFields,
    };
  }
  const ownerCompany = ownerSeat && (ownerPod || ownerMember) && declaredCompany;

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
    ...(ownerCompany ? { owner_company: ownerCompany } : {}),
    owner_pod: ownerPod,
    owner_seat: ownerSeat,
    owner_member: ownerMember,
    launch_kind: launchKind,
    ...parentFields,
  };
}

const HELPER_KINDS = new Set(["helper", "helper_subprocess", "scheduled_job", "approvals_cold_read", "script"]);

// Capture before spawn. A later hook, descriptor poll or native subagent can
// observe a different task in the same process tree.
export function captureHelperLaunch(env, launchedAtMs) {
  if (!HELPER_KINDS.has(env?.PD_LAUNCH_KIND)) return null;
  const owner = resolveSessionOwner(env);
  if (!owner) return null;
  const { owner_company, owner_pod, owner_seat, owner_member, launch_kind } = owner;
  const hasOwner = clean(env.PD_OWNER_SEAT) && (owner_pod || (owner_company && owner_member));
  if (!hasOwner && !(launch_kind === "approvals_cold_read" && owner_company && !owner_seat)) return null;
  return Object.freeze({
    launchedAtMs, ...(owner_company ? { owner_company } : {}), owner_pod, owner_seat, owner_member, launch_kind,
    ...(hasOwner ? scopeIds(env.PD_FOR, env.PD_PROCESS, env.POD_DASHBOARD_APPROVAL_PREFIX) : {}),
  });
}

function launchFields(launch, owner, env, nowMs) {
  const hasOwner = launch?.owner_seat && (launch.owner_pod || (launch.owner_company && launch.owner_member));
  const companyOnly = launch?.launch_kind === "approvals_cold_read" && launch.owner_company &&
    !launch.owner_seat && !launch.owner_pod && !launch.owner_member;
  if (!launch || !HELPER_KINDS.has(launch.launch_kind) || !(hasOwner || companyOnly) ||
      !Number.isSafeInteger(launch.launchedAtMs) || launch.launchedAtMs <= 0 || launch.launchedAtMs > nowMs ||
      ["owner_company", "owner_pod", "owner_seat", "owner_member", "launch_kind"].some(key => launch[key] !== owner[key])) return {};
  return {
    launched_at: new Date(launch.launchedAtMs).toISOString(),
    ...(launch.owner_company ? { owner_company: launch.owner_company } : {}),
    ...(launch.owner_seat ? scopeIds(launch.work_thing, launch.process_or_timer, env.POD_DASHBOARD_APPROVAL_PREFIX) : {}),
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

// An atomic link can lose to another launch. A collision is idempotent only
// when all launch details agree. The observation time itself can differ.
function matchingAgyReceipt(target, expected) {
  let fd;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) return false;
    const found = JSON.parse(fs.readFileSync(fd, "utf8"));
    return typeof found?.recorded_at === "string" && Number.isFinite(Date.parse(found.recorded_at))
      && Object.keys(found).length === Object.keys(expected).length
      && Object.keys(expected).every(key => key === "recorded_at" || expected[key] === found[key]);
  } catch { return false; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function writeSessionOwner({
  homeDir = os.homedir(),
  runtime,
  sessionId,
  env = process.env,
  cwd = null,
  nowMs = Date.now(),
  ttlMs = DEFAULT_TTL_MS,
  helperLaunch = null,
  claudeStartup = false,
  bindingEvidence = null,
  rolloutStem = null,
  workAccount = null,
  workAssignment = null,
} = {}) {
  if (!VALID_RUNTIMES.has(runtime)) return null;
  const verifiedAgy = runtime === "agy" && ["agy_transcript_fd", "agy_acp_create"].includes(bindingEvidence);
  const verifiedCodex = runtime === "codex" && bindingEvidence === "codex_rollout_fd";
  if (bindingEvidence !== null && !verifiedCodex && !verifiedAgy) return null;
  const sid = clean(sessionId);
  if (!sid || !SAFE_SESSION_ID_RE.test(sid) || sid.includes("..")) return null;
  if (verifiedAgy && (sid !== sessionId || !THREAD_ID_RE.test(sid) || sid !== sid.toLowerCase() || rolloutStem !== null)) return null;
  if (verifiedCodex && (!codexThreadId(sid) || typeof rolloutStem !== "string"
      || codexThreadId((rolloutStem + ".jsonl").match(CODEX_ROLLOUT_RE)?.[1]) !== sid)) return null;
  const owner = resolveSessionOwner(env, { sessionId: sid });
  if (!owner) return null;
  // A resume can carry the current seat's environment into an older conversation.
  const directCompany = owner.owner_company && (
    (owner.launch_kind === "pod_seat" && (verifiedCodex || verifiedAgy || (runtime === "claude" && claudeStartup))) ||
    (owner.launch_kind === "approvals_cold_read" && runtime === "claude" && claudeStartup && !helperLaunch) ||
    (owner.launch_kind === "subagent" && verifiedCodex && owner.parent_session_id)
  );
  const assignedHelper = verifiedCodex && workAssignment && owner.launch_kind === "subagent" &&
    owner.parent_session_id && workAssignment.actor === owner.owner_member &&
    (!owner.owner_company || workAssignment.company === owner.owner_company);
  const accountBound = verifiedCodex && workAccount &&
    ((owner.launch_kind === "pod_seat" && !owner.parent_session_id) ||
      (assignedHelper && workAssignment.file_id === workAccount.fileId &&
        workAssignment.process_launch_id === workAccount.launchId)) &&
    /^[a-z0-9][a-z0-9_-]{0,127}$/.test(workAccount.label) &&
    Number.isSafeInteger(workAccount.createdAtMs) && workAccount.createdAtMs > 0 && workAccount.createdAtMs <= nowMs &&
    /^[0-9]+:[0-9]+$/.test(workAccount.fileId) && Number.isSafeInteger(workAccount.bytes) && workAccount.bytes > 0 &&
    THREAD_ID_RE.test(workAccount.launchId);
  const account = accountBound ? {
    label: workAccount.label,
    native_created_at: new Date(workAccount.createdAtMs).toISOString(),
    file_id: workAccount.fileId,
    launch_id: workAccount.launchId,
    observed_bytes: workAccount.bytes,
  } : null;

  const ownerDir = sessionOwnersDir(homeDir, runtime);
  // Prior Codex and Antigravity launchers scanned shared homes for new IDs.
  // A different namespace keeps their first write or rename from winning.
  const dir = bindingEvidence ? path.join(ownerDir, "verified") : ownerDir;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${sid}.json`);
  let previous;
  if (account && fs.existsSync(target)) {
    // The original verified writer may extend its observed prefix as more
    // bytes arrive. An observer of a resume or a different file cannot.
    let fd;
    try {
      fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const info = fs.fstatSync(fd);
      if (info.isFile() && info.uid === process.getuid() && (info.mode & 0o077) === 0 && info.size <= 4096) {
        const current = JSON.parse(fs.readFileSync(fd, "utf8"));
        const bound = current.work_account;
        if (current.parent_session_id === owner.parent_session_id && current.owner_company === owner.owner_company &&
            bound?.launch_id === account.launch_id && bound.file_id === account.file_id &&
            bound.label === account.label && bound.native_created_at === account.native_created_at &&
            bound.observed_bytes < account.observed_bytes) previous = current;
      }
    } catch { /* Preserve the existing receipt. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  if (!verifiedAgy && !previous && fs.existsSync(target)) {
    pruneOldSessionOwners(dir, { nowMs, ttlMs });
    return assignedHelper ? null : target;
  }
  const tmp = path.join(dir, `.${sid}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  const record = previous ? { ...previous, work_account: account } : {
    session_id: sid,
    runtime,
    ...(directCompany ? { owner_company: owner.owner_company } : {}),
    owner_pod: owner.owner_pod,
    owner_seat: owner.owner_seat,
    owner_member: owner.owner_member,
    launch_kind: owner.launch_kind,
    parent_session_id: owner.parent_session_id,
    ...((verifiedCodex || claudeStartup) && owner.parent_runtime ? { parent_runtime: owner.parent_runtime } : {}),
    cwd: clean(cwd),
    recorded_at: new Date(nowMs).toISOString(),
    ...launchFields(helperLaunch, owner, env, nowMs),
    ...(bindingEvidence ? { binding_evidence: bindingEvidence } : {}),
    ...(verifiedCodex ? { rollout_stem: rolloutStem } : {}),
    ...(account ? { work_account: account } : {}),
    ...(assignedHelper ? { work_thing: workAssignment.work, work_assignment: workAssignment } : {}),
  };
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    try {
      // Atomic write-once: competing observers cannot replace the first binding.
      if (previous) fs.renameSync(tmp, target);
      else fs.linkSync(tmp, target);
    } catch (linkErr) {
      if (linkErr?.code !== "EEXIST") throw linkErr;
      if (verifiedAgy) return matchingAgyReceipt(target, record) ? target : null;
      if (assignedHelper) return null;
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
// existing entry may name a Node or script path that does not exist here. Any entry for this runtime
// whose command is not this machine's exact command is replaced, and other hooks in the same entry are
// kept. The learning names and role page hooks are registered beside the session-owner hook.
export function mergeSessionStartHook(existingHooks, runtime, { scriptPath = THIS_FILE } = {}) {
  const hooks = existingHooks && typeof existingHooks === "object" && !Array.isArray(existingHooks)
    ? structuredClone(existingHooks)
    : {};
  for (const [script, args, command, timeout] of [
    ["session-owner.js", runtime, buildSessionStartHookCommand(runtime, { scriptPath }), 5],
    ["learning-names.js", runtime, learningNamesCommand(runtime), 10],
    ["learning-names.js", `${runtime} role page`, rolePageCommand(runtime), 10],
  ]) {
    const isOurs = (h) =>
      typeof h?.command === "string" && h.command.includes(script) && h.command.endsWith(` ${args}`);
    let current = false;
    const list = [];
    for (const entry of Array.isArray(hooks.SessionStart) ? hooks.SessionStart : []) {
      if (!Array.isArray(entry?.hooks) || !entry.hooks.some(isOurs)) {
        list.push(entry);
        continue;
      }
      const kept = entry.hooks.filter((h) => {
        if (!isOurs(h)) return true;
        if (h.command === command && !current) {
          current = true;
          return true;
        }
        return false;
      });
      if (kept.length > 0) list.push({ ...entry, hooks: kept });
    }
    if (!current) list.push({ matcher: "*", hooks: [{ type: "command", command, timeout }] });
    hooks.SessionStart = list;
  }
  return hooks;
}

function codexThreadId(value) {
  return typeof value === "string" && THREAD_ID_RE.test(value) ? value.toLowerCase() : null;
}

export function readCodexRolloutMeta(filePath, { readPath = filePath, device, inode, observedBytes,
  allowReverted = false } = {}) {
  const name = path.basename(filePath);
  const reverted = allowReverted ? name.match(CODEX_REVERTED_ROLLOUT_RE) : null;
  const filenameId = codexThreadId(name.match(CODEX_ROLLOUT_RE)?.[1] ?? (codexThreadId(reverted?.[2]) ? reverted[1] : null));
  if (!filenameId) return null;
  let fd;
  try {
    fd = fs.openSync(readPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return null;
    if (device !== undefined && (stat.dev !== device || stat.ino !== inode)) return null;
    const buf = Buffer.allocUnsafe(Math.min(Number(stat.size), 1024 * 1024));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const newline = buf.subarray(0, bytesRead).indexOf(0x0a);
    if (newline < 0) return null;
    const { type, payload } = JSON.parse(buf.subarray(0, newline).toString("utf8"));
    if (type !== "session_meta" || codexThreadId(payload?.id) !== filenameId) return null;
    const directParent = payload.parent_thread_id;
    const spawnParent = payload.source?.subagent?.thread_spawn?.parent_thread_id;
    const parentThreadId = codexThreadId(directParent ?? spawnParent);
    if ((directParent != null || spawnParent != null) && !parentThreadId) return null;
    if (parentThreadId === filenameId || (spawnParent != null && codexThreadId(spawnParent) !== parentThreadId)) return null;
    if (typeof payload.timestamp !== "string" || !CODEX_TIMESTAMP_RE.test(payload.timestamp)) return null;
    const createdAtMs = Date.parse(payload.timestamp);
    if (!Number.isFinite(createdAtMs)) return null;
    return { sessionId: filenameId, parentThreadId, createdAtMs, cwd: clean(payload.cwd),
      ...(Number.isSafeInteger(observedBytes) && observedBytes > 0 && observedBytes <= stat.size
        ? { nativeFile: { path: filePath, fileId: `${stat.dev}:${stat.ino}`, bytes: observedBytes } }
        : {}) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function normalizeSessionsPrefixes(codexHome, folder) {
  const raw = path.resolve(codexHome, folder);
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

// Current Antigravity keeps its new conversation's brain directory open, not
// its transcript. A directory proves only which conversation the child holds.
function childWritableJsonlDescriptors(pid, { directories = false } = {}) {
  const descriptors = [];
  if (process.platform === "linux") {
    const procDir = `/proc/${pid}`;
    const status = fs.readFileSync(path.join(procDir, "status"), "utf8");
    if (Number(status.match(/^PPid:\s+(\d+)$/m)?.[1]) !== process.pid) return descriptors;
    const fdDir = path.join(procDir, "fd");
    for (const fd of fs.readdirSync(fdDir)) {
      if (!/^\d+$/.test(fd)) continue;
      try {
        const readPath = path.join(fdDir, fd);
        const filePath = fs.readlinkSync(readPath);
        if (directories && !filePath.endsWith(".jsonl")) {
          const found = fs.statSync(readPath, { bigint: true });
          if (found.isDirectory()) descriptors.push({ filePath, device: found.dev, inode: found.ino, directory: true });
          continue;
        }
        if (!filePath.endsWith(".jsonl")) continue;
        const info = fs.readFileSync(path.join(procDir, "fdinfo", fd), "utf8");
        const flags = info.match(/^flags:\s+([0-7]+)$/m)?.[1];
        const inode = info.match(/^ino:\s+(\d+)$/m)?.[1];
        if (!flags || !inode || ![1, 2].includes(Number.parseInt(flags, 8) & 3)) continue;
        const found = fs.statSync(readPath, { bigint: true });
        if (found.ino !== BigInt(inode)) continue;
        // The proc fd names the same file object even if its pathname changes.
        descriptors.push({ filePath, readPath, device: found.dev, inode: found.ino, observedBytes: Number(found.size) });
      } catch { /* FD closed concurrently. */ }
    }
  } else if (process.platform === "darwin") {
    const out = execFileSync("/usr/sbin/lsof", ["-nPb", "-a", "-p", String(pid), "-F0pRfatDins"], {
      encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"],
    });
    const [processFields, ...files] = out.split("\0\n");
    const processInfo = processFields.split("\0");
    if (!processInfo.includes(`p${pid}`) || !processInfo.includes(`R${process.pid}`)) return descriptors;
    for (const fields of files) {
      const file = Object.fromEntries(fields.split("\0").filter(Boolean).map(field => [field[0], field.slice(1)]));
      if (directories && file.t === "DIR" && /^\d+$/.test(file.f) && file.n
          && /^0x[0-9a-f]+$/i.test(file.D) && /^\d+$/.test(file.i)) {
        descriptors.push({ filePath: file.n, device: BigInt(file.D), inode: BigInt(file.i), directory: true });
        continue;
      }
      if (!/^\d+$/.test(file.f) || !["w", "u"].includes(file.a) || !file.n?.endsWith(".jsonl")) continue;
      if (!/^0x[0-9a-f]+$/i.test(file.D) || !/^\d+$/.test(file.i)) continue;
      descriptors.push({ filePath: file.n, device: BigInt(file.D), inode: BigInt(file.i),
        observedBytes: file.s === undefined ? undefined : Number(file.s) });
    }
  }
  return descriptors;
}

export function discoverCodexProcessSessions(pid, codexHome, { resuming = false } = {}) {
  const sessions = [];
  if (!Number.isInteger(pid) || pid <= 0 || !codexHome) return { sessions, pending: false };
  const prefixes = normalizeSessionsPrefixes(codexHome, "sessions");
  if (resuming) prefixes.push(...normalizeSessionsPrefixes(codexHome, "archived_sessions"));
  let pending = false;
  try {
    for (const descriptor of childWritableJsonlDescriptors(pid)) {
      const { filePath } = descriptor;
      if (!prefixes.some(prefix => filePath.startsWith(prefix))) continue;
      const name = path.basename(filePath);
      if (!CODEX_ROLLOUT_RE.test(name) && !(resuming && CODEX_REVERTED_ROLLOUT_RE.test(name))) continue;
      const meta = readCodexRolloutMeta(filePath, { ...descriptor, allowReverted: resuming });
      if (meta) sessions.push({ ...meta, rolloutStem: path.basename(filePath, ".jsonl") });
      else pending = true;
    }
  } catch {
    // Enumeration can overlap with shutdown. A later poll can recover.
    pending = true;
  }
  return { sessions, pending };
}

export function discoverClaudeProcessSessions(pid, configDir, launchedAtMs, operation,
  descriptors = childWritableJsonlDescriptors) {
  if (!Number.isInteger(pid) || pid <= 0 || !configDir) return [];
  const projects = fs.realpathSync(path.join(configDir, "projects"));
  const sessions = [];
  for (const { filePath, readPath = filePath, device, inode } of descriptors(pid)) {
    const [project, name, ...extra] = path.relative(projects, filePath).split(path.sep);
    const sessionId = name?.endsWith(".jsonl") && name.slice(0, -6);
    if (!project || project === ".." || extra.length || !THREAD_ID_RE.test(sessionId || "")) continue;
    try {
      const info = fs.statSync(readPath, { bigint: true });
      const createdAtMs = Number(info.birthtimeNs / 1000000n);
      if (!info.isFile() || info.dev !== device || info.ino !== inode ||
          (operation !== "resume" && createdAtMs < launchedAtMs)) continue;
      sessions.push({ sessionId, fileId: `${info.dev}:${info.ino}`, createdAtMs });
    } catch { /* Append or close can race the descriptor read. */ }
  }
  return sessions;
}

export function readClaudeProcessSession(pid, configDir, launchedAtMs) {
  if (!Number.isInteger(pid) || pid <= 1 || !path.isAbsolute(configDir ?? "")) return null;
  let fd;
  try {
    fd = fs.openSync(path.join(configDir, "sessions", `${pid}.json`),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.size > 4096) return null;
    const { pid: nativePid, sessionId, startedAt } = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (nativePid !== pid || !Number.isSafeInteger(startedAt) || startedAt < launchedAtMs ||
        startedAt > Date.now() || !THREAD_ID_RE.test(sessionId ?? "")) return null;
    return { sessionId, pid, bindingEvidence: "claude_process_session" };
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Only a writable descriptor of our direct child proves which launch produced
// this conversation. Never inspect the text of an Antigravity conversation.
export function discoverAgyProcessSessions(pid, accountHome, launchedAtMs,
  descriptors = child => childWritableJsonlDescriptors(child, { directories: true }), resumeSessionId = null) {
  if (!Number.isInteger(pid) || pid <= 0 || !accountHome || !Number.isSafeInteger(launchedAtMs)) return [];
  const brain = path.join(accountHome, ".gemini", "antigravity-cli", "brain");
  const sessions = new Set();
  for (const { filePath, inode, device, directory } of descriptors(pid)) {
    const [sid, generated, logs, file, ...extra] = path.relative(brain, filePath).split(path.sep);
    if (!THREAD_ID_RE.test(sid) || extra.length || (directory ? generated !== undefined
      : generated !== ".system_generated" || logs !== "logs" || file !== "transcript.jsonl")) continue;
    try {
      const stat = fs.lstatSync(filePath, { bigint: true });
      if (!(directory ? stat.isDirectory() : stat.isFile()) || stat.ino !== inode || stat.dev !== device
          || fs.realpathSync(filePath) !== filePath) continue;
      // A terminal can also open old conversations. Only new conversations
      // created after this launch can acquire their original owner here.
      const created = fs.lstatSync(path.join(brain, sid), { bigint: true }).birthtimeNs;
      if (resumeSessionId ? sid === resumeSessionId : created > BigInt(launchedAtMs) * 1000000n) sessions.add(sid);
    } catch { /* The file disappeared or changed while inspecting its metadata. */ }
  }
  return [...sessions];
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
    let helperLaunch = null;
    const claudeStartup = runtime === "claude" && payload.source === "startup" && !payload.agent_id &&
      !payload.parent_session_id;
    if (claudeStartup && process.env.AIMGR_CLAUDE_LAUNCH_SCOPE) {
      try { helperLaunch = JSON.parse(process.env.AIMGR_CLAUDE_LAUNCH_SCOPE); }
      catch { /* A malformed launch marker must not interfere with the ordinary owner hook. */ }
    }
    writeSessionOwner({ runtime, sessionId, cwd, env: process.env, helperLaunch, claudeStartup });
  } catch {
    // Observer only: never fail or block a session start.
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE) {
  await main();
}
