import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export const REMOTE_LAUNCH_CONTEXT = "AIMGR_REMOTE_LAUNCH_CONTEXT";
export const CLAUDE_LAUNCH_EVIDENCE = "AIMGR_CLAUDE_LAUNCH_EVIDENCE";
export const PROBE_ATTEMPT_ID = "AIMGR_PROBE_ATTEMPT_ID";
const exec = promisify(execFile);
const RUNTIMES = new Set(["claude", "codex", "agy"]);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const HOST = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,62}$/;
const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MODES = new Set(["interactive", "headless", "service", "native_subagent"]);
const OPERATIONS = new Set(["start", "resume", "fork", "resume_fresh"]);
const BINDINGS = {
  claude: new Set(["claude_process_session", "claude_transcript_fd", "claude_json_result", "claude_materialized_fork"]),
  codex: new Set(["codex_rollout_fd", "codex_app_server_response"]),
  agy: new Set(["agy_transcript_fd", "agy_acp_create", "agy_acp_resume"]),
};
const PARENT_ENV = [["claude", "CLAUDE_CODE_SESSION_ID"], ["claude", "CLAUDE_SESSION_ID"],
  ["codex", "CODEX_THREAD_ID"], ["agy", "ANTIGRAVITY_CONVERSATION_ID"]];
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|\+00:00)$/;
const HOME_STATE = [".aimgr", "session-owners"];
const WORK_PREFIXES = new Set([
  "A", "AD", "ADM", "ADSET", "AGT", "AP", "AT", "AUD", "B", "BM", "BRD", "C", "CG", "CM",
  "COL", "CON", "CR", "D", "DEF", "DEP", "DSN", "EXP", "F", "G", "I", "IDEA", "INC", "IS",
  "J", "LOG", "M", "MC", "MON", "MSG", "N", "PDT", "PER", "PG", "PL", "PM", "POD", "PR",
  "PROC", "PT", "PU", "Q", "QA", "R", "REL", "RES", "RM", "RQ", "RS", "RULE", "RUN", "S",
  "SCR", "SR", "SRC", "ST", "STEP", "TH", "TL", "TP", "U", "V", "W", "WU", "X",
]);
const PROCESS_PREFIXES = new Set(["PV", "P", "T", "TM"]);

// Match the caller's record ID grammar. A workspace's current task does not
// establish what launched a helper.
export function scopeIds(work, processId, approvalPrefix) {
  const prefix = id => typeof id === "string" && /^([A-Z]{1,20})-[0-9]{1,20}$/.exec(id)?.[1];
  const fields = {};
  const workPrefix = prefix(work);
  const approval = typeof approvalPrefix === "string" ? approvalPrefix.trim().toUpperCase() : null;
  if (workPrefix && !PROCESS_PREFIXES.has(workPrefix) && (WORK_PREFIXES.has(workPrefix) || workPrefix === approval)) {
    fields.work_thing = work;
  }
  if (PROCESS_PREFIXES.has(prefix(processId))) fields.process_or_timer = processId;
  return fields;
}

function matching(value, pattern) {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

async function privateJson(file, forbiddenMode = 0o077) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & forbiddenMode) || stat.size > 4096) return null;
    return JSON.parse(await handle.readFile("utf8"));
  } finally { await handle.close(); }
}

async function atomicJson(file, data) {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmp, JSON.stringify(data) + "\n", { mode: 0o600, flag: "wx" });
    await fs.link(tmp, file);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  } finally { await fs.unlink(tmp).catch(() => {}); }
}

async function localHost(home) {
  try {
    const name = (await fs.readFile(path.join(home, ".devcluster", "machine"), "utf8")).trim();
    if (HOST.test(name)) return { host: name, fleetHost: true };
  } catch { /* A launcher can run outside the fleet. */ }
  return { host: os.hostname(), fleetHost: false };
}

function remoteClaim(raw, host, company, sshConnection) {
  const value = remoteFields(raw);
  if (value) {
    const sent = Date.parse(value.sent_at);
    if ((value.host ? value.host !== host : !sshConnection) || value.parent_host === host
        || (company && value.owner_company && value.owner_company !== company) || !Number.isFinite(sent)) return null;
    return {
      parent_session_id: value.parent_session_id.toLowerCase(), parent_runtime: value.parent_runtime,
      parent_host: value.parent_host, parent_source: "remote",
      parent_requested_at: new Date(sent).toISOString(),
      ...(value.transport === "ssh" ? { remote_transport: "ssh" } : {}),
      remote_launch_id: value.launch_id.toLowerCase(),
      ...(value.owner_company ? { parent_company: value.owner_company } : {}),
      ...(matching(value.request_id, UUID) ? { remote_request_id: value.request_id.toLowerCase() } : {}),
    };
  }
  return null;
}

function remoteFields(raw) {
  if (typeof raw !== "string" || raw.length > 1024) return null;
  try {
    const { launch_id, request_id, host, parent_host, parent_session_id, parent_runtime, owner_company, sent_at, transport } =
      JSON.parse(raw);
    if (!(matching(host, HOST) || (host === undefined && transport === "ssh"))
        || !matching(parent_host, HOST) || !matching(launch_id, UUID)
        || !matching(parent_session_id, UUID) || !RUNTIMES.has(parent_runtime) || !matching(sent_at, DATETIME)
        || (owner_company !== undefined && !matching(owner_company, SLUG))) return null;
    return { launch_id, ...(matching(request_id, UUID) ? { request_id } : {}), host,
      ...(transport === "ssh" ? { transport } : {}), parent_host, parent_session_id,
      parent_runtime, ...(owner_company ? { owner_company } : {}), sent_at };
  } catch { return null; }
}

function environmentParents(env, host, includeExplicit = true) {
  const ids = new Map();
  for (const [runtime, name] of PARENT_ENV) {
    const id = matching(env[name], UUID)?.toLowerCase();
    if (id) ids.set(`${runtime}:${id}`, { parent_session_id: id, parent_runtime: runtime,
      parent_host: host, parent_source: "launcher" });
  }
  const explicit = matching(env.PD_PARENT_SESSION_ID, UUID)?.toLowerCase();
  if (includeExplicit && !ids.size && explicit && RUNTIMES.has(env.PD_PARENT_RUNTIME)) {
    ids.set("explicit", { parent_session_id: explicit, parent_runtime: env.PD_PARENT_RUNTIME,
      parent_host: host, parent_source: "launcher" });
  }
  return [...ids.values()];
}

// An env-free command remains a descendant of its native client or SSH server.
// Read process identities, birth dates and executable names without argv or env.
async function processTable() {
  const { stdout } = await exec("/bin/ps", ["-A", "-o", "pid=,ppid=,uid=,lstart=,comm="], {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 2000, maxBuffer: 1024 * 1024,
  });
  const rows = new Map();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(line);
    if (match) rows.set(Number(match[1]), { pid: Number(match[1]), parentPid: Number(match[2]), uid: Number(match[3]), started: match[4],
      executable: match[5] });
  }
  return rows;
}

function ancestors(rows, childPid = process.pid) {
  const processes = [];
  let pid = rows?.get(childPid)?.parentPid;
  while (pid > 1 && rows.has(pid)) {
    const info = rows.get(pid);
    processes.push({ pid, ...info });
    pid = info.parentPid;
  }
  return processes;
}

function sshCommandScope(current, parents, sshd, connection) {
  if (!connection || sshd < 0) return null;
  const command = parents[sshd - 1] ?? current;
  if (!command) return null;
  return createHash("sha256").update(JSON.stringify([connection, command.pid, command.started,
    parents[sshd].pid, parents[sshd].started])).digest("hex");
}

async function localProcessParent(home, processes, host, detached) {
  for (const { pid, started } of processes) {
    try {
      const value = await privateJson(path.join(home, ...HOME_STATE, "local-process", `${pid}.json`));
      if (value?.started === started && value.host === host && UUID.test(value.session_id)
          && RUNTIMES.has(value.runtime)) {
        // A detached shell can retain both Claude's ID and the Codex ID that
        // Claude inherited through its verified callers.
        const codexAncestor = value.runtime === "claude" ? matching(value.codex_parent, UUID) : undefined;
        if (detached && (value.runtime !== "claude" || value.session_id !== detached.claude
            || codexAncestor !== detached.codex)) continue;
        return { parent: { parent_session_id: value.session_id, parent_runtime: value.runtime,
          parent_host: host, parent_source: "local_process" }, codexAncestor };
      }
    } catch { /* This ancestor has no active native binding. */ }
  }
  return null;
}

async function localCaller(context, rows, parents, host, includeExplicit, allowDetached = true) {
  const { homeDir, parentEnv, remote, claudePid } = context;
  let local = await localProcessParent(homeDir, parents, host);
  const candidates = environmentParents(parentEnv, host, includeExplicit);
  if (allowDetached && !local && !remote && candidates.length === 2 && parentEnv.CLAUDE_CODE_SESSION_ID && parentEnv.CODEX_THREAD_ID) {
    const live = rows?.get(Number(claudePid));
    if (live) local = await localProcessParent(homeDir, [live], host, {
      claude: parentEnv.CLAUDE_CODE_SESSION_ID.toLowerCase(), codex: parentEnv.CODEX_THREAD_ID.toLowerCase(),
    });
  }
  return { local, candidates };
}

async function callerEvidenceForLaunch(context, hosts, rows, allowDetached = true) {
  const { isRemoteShell, sshConnection, remote, ownerCompany } = context;
  const parents = ancestors(rows);
  const { local, candidates } = await localCaller(context, rows, parents, hosts.host, true, allowDetached);
  const current = rows?.get(process.pid);
  const sshd = parents.findIndex(info => /(?:^|\/)sshd(?:-session)?(?:: .+)?$/.test(info.executable));
  return { ...hosts, local, candidates, remoteShell: isRemoteShell || sshd >= 0,
    sshScope: sshCommandScope(current, parents, sshd, matching(sshConnection, /^[0-9a-f]{64}$/)),
    remote: remoteClaim(remote, hosts.host, ownerCompany, sshConnection) };
}

// A transported shell can start independent siblings. Bind the sender's
// nonce to the actual SSH command once, then identify each dispatch separately.
async function claimSshCaller({ homeDir, host, launchId, sshScope, forwarded }) {
  if (!sshScope) return null;
  const claim = path.join(homeDir, ...HOME_STATE, "remote-caller", `${forwarded.remote_launch_id}.json`);
  const binding = { host, ssh_scope: sshScope, ...forwarded };
  const claimed = await atomicJson(claim, binding);
  const previous = claimed ? null : await privateJson(claim).catch(() => null);
  if (claimed || Object.keys(binding).every(key => previous?.[key] === binding[key])) {
    return { ...forwarded, remote_request_id: forwarded.remote_request_id ?? forwarded.remote_launch_id,
      remote_launch_id: launchId };
  }
  return null;
}

// Routine dispatch and its Herdr worker have different process ancestry.
// Capture the proven caller while the original command is still present.
export async function captureRoutineCaller({ homeDir, env, fireKey, readProcesses = processTable }) {
  const launchId = typeof fireKey === "string" && fireKey.split("--manual-").at(-1);
  if (!matching(launchId, UUID) || !fireKey.endsWith(`--manual-${launchId}`)) return null;
  try {
    const context = captureLaunch({ homeDir, env });
    const hosts = await localHost(homeDir);
    const evidence = await callerEvidenceForLaunch(context, hosts, await readProcesses(), false);
    const { host, fleetHost, local, candidates, remote: forwarded, sshScope } = evidence;
    let parent = local?.parent;
    if (!parent && fleetHost && !candidates.length && forwarded?.remote_transport === "ssh") {
      parent = await claimSshCaller({ homeDir, host, launchId, sshScope, forwarded });
    }
    if (!parent) return null;
    return { host, launch_id: launchId, fireKey,
      ...(context.ownerCompany ? { owner_company: context.ownerCompany } : {}), ...parent };
  } catch { return null; } // Attribution cannot block dispatch.
}

export async function sshLaunchContext({ targetHost, requestId = randomUUID(), env = process.env, homeDir = os.homedir(),
  readProcesses = processTable } = {}) {
  if (!matching(targetHost, HOST) || !matching(requestId, UUID)) return null;
  const { host, fleetHost } = await localHost(homeDir);
  if (!fleetHost || targetHost === host) return null;
  const context = captureLaunch({ env, homeDir });
  const rows = await readProcesses().catch(() => null);
  const { local, candidates } = await localCaller(context, rows, ancestors(rows), host, false);
  const parent = local?.parent || (!context.remote && candidates.length === 1 ? candidates[0] : null);
  if (!parent) return null;
  return { transport: "ssh", launch_id: requestId, request_id: requestId, host: targetHost,
    parent_host: host, parent_runtime: parent.parent_runtime, parent_session_id: parent.parent_session_id,
    ...(context.ownerCompany ? { owner_company: context.ownerCompany } : {}), sent_at: new Date().toISOString() };
}

async function registerLocalProcess(home, rows, pid, record, inheritedCodexAncestor) {
  const info = rows?.get(pid);
  if (!info) return;
  let codexAncestor;
  if (record.runtime === "claude") {
    codexAncestor = record.parent_runtime === "codex" && record.parent_host === record.host
      ? record.parent_session_id : inheritedCodexAncestor;
  }
  const file = path.join(home, ...HOME_STATE, "local-process", `${pid}.json`);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmp, JSON.stringify({ started: info.started, host: record.host,
      runtime: record.runtime, session_id: record.session_id,
      ...(codexAncestor ? { codex_parent: codexAncestor } : {}) }) + "\n", { mode: 0o600, flag: "wx" });
    await fs.rename(tmp, file);
  } finally { await fs.unlink(tmp).catch(() => {}); }
}

// bin/login-keeper writes its own PID, then execs aim. A stale file
// from a prior owner of this PID cannot identify this launch.
async function keeperClaim(home) {
  const file = path.join(home, ".cache", "aim-logins", "keeper.pid");
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o022) || stat.size > 20) return null;
    const pid = (await handle.readFile("utf8")).trim();
    return /^[1-9]\d{0,9}$/.test(pid) ? { pid: Number(pid), mtimeMs: stat.mtimeMs } : null;
  } finally { await handle.close(); }
}

async function keeperLaunch(home, launcher, launchedAtMs) {
  const started = Date.parse(launcher?.started);
  if (!Number.isFinite(started)) return false;
  const claim = await keeperClaim(home);
  return claim?.pid === launcher.pid && started <= claim.mtimeMs && claim.mtimeMs <= launchedAtMs;
}

// A recorded health sample can observe an old keeper even while its original
// immutable launcher remains alive. The observation cannot become a launch.
function processStart(processInfo) {
  return Date.parse(processInfo?.started);
}

function utcProcessStart(processInfo) {
  const [weekday, day, month, year, time] = new Date(processStart(processInfo)).toUTCString().split(" ");
  return `${weekday.slice(0, -1)} ${month} ${Number(day)} ${time} ${year}`;
}

async function absent(file) {
  try { await fs.lstat(file); return false; }
  catch (error) { if (error.code === "ENOENT") return true; throw error; }
}

async function keeperConfig(home, pid) {
  const leases = path.join(home, ".aimgr", "runtime", "claude-leases");
  const matches = [];
  for (const entry of await fs.readdir(leases)) {
    const label = /^local-([a-zA-Z0-9_-]+)\.json$/.exec(entry)?.[1];
    if (!label) continue;
    const lease = await privateJson(path.join(leases, entry)).catch(() => null);
    if (lease?.token === "environment-local" && Array.isArray(lease.members) && lease.members.includes(pid)) {
      matches.push(path.join(home, ".aimgr", "claude-homes", label, ".claude"));
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

async function keeperNativeProcess(rows, claim, runtimeRoot) {
  const uid = process.getuid();
  const keeper = rows.get(claim.pid);
  if (keeper?.uid !== uid || path.basename(keeper.executable) !== "node" ||
      !Number.isFinite(processStart(keeper)) || claim.mtimeMs < processStart(keeper)) return null;
  const children = pid => [...rows.values()].filter(entry => entry.parentPid === pid);
  const supervisors = children(keeper.pid);
  const supervisor = supervisors[0];
  if (supervisors.length !== 1 || supervisor.uid !== uid || path.basename(supervisor.executable) !== "node") return null;
  const native = children(supervisor.pid);
  const child = native[0];
  if (native.length !== 1 || child.uid !== uid) return null;
  const executable = process.platform === "linux" ? await fs.readlink(`/proc/${child.pid}/exe`) : child.executable;
  const relative = path.relative(path.join(runtimeRoot, "artifacts"), executable);
  if (!/^[a-f0-9]{64}\/claude$/.test(relative) ||
      !(processStart(keeper) <= processStart(supervisor) && processStart(supervisor) <= processStart(child))) return null;
  return { keeper, supervisor, child };
}

async function freshKeeperTranscript(config, registration, child, usageOriginPath) {
  const { sessionId, startedAt } = registration;
  const projects = path.join(config, "projects");
  const candidates = [];
  for (const project of await fs.readdir(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const file = path.join(projects, project.name, `${sessionId}.jsonl`);
    if (!await absent(file)) candidates.push(file);
  }
  if (candidates.length !== 1) return null;
  const file = candidates[0];
  if (!await absent(usageOriginPath(file)) || !await absent(path.join(path.dirname(file), `${sessionId}.aimgr-staged-fork`))) return null;
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    const birth = Number(stat.birthtimeNs / 1000000n);
    if (!stat.isFile() || stat.uid !== BigInt(process.getuid()) || stat.nlink !== 1n ||
        !(processStart(child) <= birth && birth <= Date.now())) return null;
    // Read only the bounded prefix needed to establish a new native root.
    // A copied/forked transcript can have a fresh inode and an old root.
    const buffer = Buffer.alloc(512 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const complete = buffer.subarray(0, bytesRead).toString("utf8").split("\n").slice(0, -1);
    for (const line of complete) {
      const row = JSON.parse(line);
      if ((row.sessionId && row.sessionId !== sessionId) || row.forkedFrom || row.isSidechain ||
          (row.requestSessionId && row.requestSessionId !== sessionId) || row.type === "assistant") return null;
      if (row.type !== "user") continue;
      if (row.sessionId !== sessionId || row.parentUuid !== null || row.isSidechain !== false || row.isMeta ||
          row.entrypoint !== "cli" || row.userType !== "external" || row.cwd !== registration.cwd ||
          !(startedAt <= Date.parse(row.timestamp) && Date.parse(row.timestamp) <= Date.now())) return null;
      return { file, fileId: `${stat.dev}:${stat.ino}`, birth };
    }
    return null;
  } finally { await handle.close(); }
}

export async function keeperRegistration(config, child) {
  const file = path.join(config, "sessions", `${child.pid}.json`);
  const registration = await privateJson(file, 0o022);
  if (registration?.pid !== child.pid || !UUID.test(registration.sessionId ?? "") ||
      registration.kind !== "interactive" || registration.entrypoint !== "cli" ||
      !Number.isSafeInteger(registration.startedAt) ||
      !(processStart(child) <= registration.startedAt && registration.startedAt <= Date.now()) ||
      typeof registration.cwd !== "string" || !path.isAbsolute(registration.cwd)) return null;
  if (process.platform === "linux") {
    const proc = `/proc/${child.pid}`;
    const namespace = await fs.readlink(`${proc}/ns/pid`);
    if (registration.pidDomain !== `linux::${namespace}`) return null;
    // Field 22 follows the last ')' because the process name can contain ')'.
    const stat = await fs.readFile(`${proc}/stat`, "utf8");
    const procStart = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
    if (!/^\d+$/.test(procStart ?? "") || registration.procStart !== procStart) return null;
  } else if (registration.pidDomain !== process.platform ||
      String(registration.procStart).replace(/\s+/g, " ") !== utcProcessStart(child)) return null;
  return registration;
}

async function noKeeperReceipt(home, id) {
  const directory = path.join(home, ...HOME_STATE, "claude");
  if (!await absent(path.join(directory, `${id}.json`)) ||
      !await absent(path.join(directory, "verified", `${id}.json`)) ||
      !await absent(path.join(directory, "parent-link", `${id}.jsonl`)) ||
      !await absent(path.join(home, ".aimgr", "session-scopes", "claude", `${id}.jsonl`))) return false;
  const folder = path.join(directory, "launch-evidence", id);
  try {
    const stat = await fs.lstat(folder);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) return false;
    // The atomic writer may have created the directory before a failed write.
    return !(await fs.readdir(folder)).some(name => name.endsWith(".json"));
  } catch (error) { if (error.code === "ENOENT") return true; throw error; }
}

export async function observeRunningClaudeKeeper({ homeDir, readProcesses = processTable, writeReceipt = atomicJson } = {}) {
  try {
    const claim = await keeperClaim(homeDir);
    if (!claim || claim.mtimeMs > Date.now()) return false;
    const { host, fleetHost } = await localHost(homeDir);
    if (!fleetHost) return false;
    const rows = await readProcesses();
    const { CLAUDE_RUNTIME_ROOT } = await import("./privacy/claude-artifacts.js");
    const chain = await keeperNativeProcess(rows, claim, CLAUDE_RUNTIME_ROOT);
    if (!chain) return false;
    const { keeper, supervisor, child } = chain;
    const parents = ancestors(rows, keeper.pid);
    if (parents.some(parent => /(?:^|\/)(?:claude|codex|antigravity)(?:$|[-.])/.test(parent.executable)) ||
        await localProcessParent(homeDir, parents, host)) return false;
    const config = await keeperConfig(homeDir, keeper.pid);
    if (!config) return false;
    const registration = await keeperRegistration(config, child);
    if (!registration || claim.mtimeMs > registration.startedAt || claim.mtimeMs >= processStart(child) + 1000 ||
        !await noKeeperReceipt(homeDir, registration.sessionId)) return false;
    const { usageOriginPath } = await import("./targets/usage-origin.js");
    const transcript = await freshKeeperTranscript(config, registration, child, usageOriginPath);
    if (!transcript) return false;
    // A concurrent launch receipt or session switch must not be replaced by
    // this observation. Recheck the live identities after reading the root.
    const after = await keeperClaim(homeDir);
    const confirmed = await keeperNativeProcess(await readProcesses(), after ?? {}, CLAUDE_RUNTIME_ROOT);
    if (!confirmed || after.pid !== claim.pid || after.mtimeMs !== claim.mtimeMs ||
        JSON.stringify(confirmed) !== JSON.stringify(chain) ||
        await keeperConfig(homeDir, keeper.pid) !== config) return false;
    const latest = await keeperRegistration(config, child);
    const stat = await fs.lstat(transcript.file, { bigint: true });
    if (!latest || latest.sessionId !== registration.sessionId || latest.startedAt !== registration.startedAt ||
        latest.cwd !== registration.cwd ||
        !stat.isFile() || stat.uid !== BigInt(process.getuid()) || stat.nlink !== 1n ||
        Number(stat.birthtimeNs / 1000000n) !== transcript.birth || `${stat.dev}:${stat.ino}` !== transcript.fileId ||
        !await absent(usageOriginPath(transcript.file)) ||
        !await noKeeperReceipt(homeDir, registration.sessionId)) return false;
    const sessionId = registration.sessionId;
    const hash = createHash("sha256").update(JSON.stringify([host, keeper.pid, keeper.started,
      supervisor.pid, supervisor.started, child.pid, child.started, sessionId, transcript.fileId])).digest("hex");
    const launchId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    const record = {
      session_id: sessionId, runtime: "claude", launch_id: launchId, host, fleet_host: true,
      binding_evidence: "claude_observed_service", operation: "observe",
      launched_at: new Date(processStart(keeper)).toISOString(), recorded_at: new Date().toISOString(),
      native_created_at: new Date(transcript.birth).toISOString(), native_started_at: new Date(registration.startedAt).toISOString(),
      launcher_pid: keeper.pid, native_pid: child.pid, native_process_started_at: new Date(processStart(child)).toISOString(),
      service_name: "aim-login-keeper",
      file_id: transcript.fileId,
    };
    return await writeReceipt(path.join(homeDir, ...HOME_STATE, "claude", "launch-evidence", sessionId, `${launchId}.json`), record);
  } catch { return false; } // Local observation must never make fleet health fail.
}

// Snapshot only the fields attribution may observe. The asynchronous reads and
// writes begin after spawn, and cannot affect the invocation or grant access.
export function captureLaunch({ runtime, env = process.env, parentEnv = env, homeDir = os.homedir(), terminal = false,
  mode, operation = "start", continuationOf, launchedAtMs = Date.now(), serviceName, launchKind = env.PD_LAUNCH_KIND }) {
  const ownerCompany = matching(env.PD_OWNER_COMPANY, SLUG);
  const approvalPrefix = matching(env.POD_DASHBOARD_APPROVAL_PREFIX, /^[A-Z]{1,20}$/i);
  const scope = scopeIds(env.PD_FOR, env.PD_PROCESS, approvalPrefix);
  const sshConnection = typeof env.SSH_CONNECTION === "string" && /^\S+ \d+ \S+ \d+$/.test(env.SSH_CONNECTION);
  const isRemoteShell = Boolean(sshConnection || env.SSH_TTY || env[REMOTE_LAUNCH_CONTEXT]);
  const remote = remoteFields(env[REMOTE_LAUNCH_CONTEXT]);
  return {
    launchId: randomUUID(), runtime, homeDir, launchedAtMs, terminal: terminal === true,
    ...(runtime === "claude" && mode === "interactive" ? { launcherPid: process.pid } : {}),
    mode, operation, continuationOf: matching(continuationOf, UUID), launchKind: matching(launchKind, SLUG), ownerCompany, serviceName: matching(serviceName, SLUG),
    probeAttemptId: matching(env[PROBE_ATTEMPT_ID], UUID)?.toLowerCase(),
    ownerDeclared: Boolean(env.PD_OWNER_SEAT || env.PD_OWNER_MEMBER || env.PD_OWNER_POD || env.PD_OWNER_COMPANY
      || env.POD_DASHBOARD_AGENT_TOKEN_FILE || env.POD_DASHBOARD_AGENT_TOKEN || env.AGENT_ID),
    scope, approvalPrefix, isRemoteShell,
    sshConnection: sshConnection ? createHash("sha256").update(env.SSH_CONNECTION).digest("hex") : null,
    runtimeDelivery: env.POD_RUNTIME_DELIVERY === runtime,
    podInteractive: env.POD_INTERACTIVE_OUTBOUND === "1",
    claudePid: matching(parentEnv.CLAUDE_PID, /^[1-9]\d{0,9}$/),
    parentEnv: Object.fromEntries(["PD_PARENT_SESSION_ID", "PD_PARENT_RUNTIME", ...PARENT_ENV.map(([, name]) => name)]
      .flatMap(name => matching(parentEnv[name], name === "PD_PARENT_RUNTIME" ? /^(claude|codex|agy)$/ : UUID)
        ? [[name, parentEnv[name]]] : [])),
    remote: remote ? JSON.stringify(remote) : undefined,
  };
}

export function createLaunchObserver(context, { readProcesses = processTable } = {}) {
  const { launchId, runtime, homeDir, launchedAtMs, terminal, mode, operation, launchKind, ownerCompany,
    ownerDeclared, scope, approvalPrefix, podInteractive,
    serviceName, probeAttemptId } = context;
  const pending = new Set();
  let hostEvidence, processEvidence, callerEvidence;
  const getHostEvidence = () => hostEvidence ??= localHost(homeDir);
  const getCallerEvidence = () => callerEvidence ??= (async () => {
    const hosts = await getHostEvidence();
    const rows = await (processEvidence ??= readProcesses().catch(() => null));
    return callerEvidenceForLaunch(context, hosts, rows);
  })();
  return function observe({ sessionId, bindingEvidence, parentThreadId, pid, fileId, rolloutStem,
    createdAtMs, operation: actualOperation = operation } = {}) {
    const id = matching(sessionId, UUID)?.toLowerCase();
    if (!id || !matching(launchId, UUID) || !BINDINGS[runtime]?.has(bindingEvidence) || !MODES.has(mode)
        || !OPERATIONS.has(actualOperation) || !Number.isSafeInteger(launchedAtMs) || launchedAtMs > Date.now()
        || pending.has(id)) return;
    pending.add(id);
    void (async () => {
      // A matched app-server response identifies the thread. The process
      // serving that request may have been started in a different session.
      const evidence = bindingEvidence === "codex_app_server_response"
        ? await getHostEvidence() : await getCallerEvidence();
      const { host, fleetHost, local, candidates = [], remote: forwarded, remoteShell, sshScope } = evidence;
      const nativeParent = matching(parentThreadId, UUID)?.toLowerCase();
      const directParent = nativeParent ? { parent_session_id: nativeParent, parent_runtime: runtime,
        parent_host: host, parent_source: "native" } : local?.parent;
      const localClaims = candidates.filter(entry => entry.parent_session_id !== id);
      const verifiedLocal = directParent?.parent_session_id !== id ? directParent : null;
      const parentConflict = !verifiedLocal && (localClaims.length > 1 || Boolean(forwarded && localClaims.length));
      let parent = parentConflict ? null : verifiedLocal || localClaims[0] || null;
      const nowMs = Date.now();
      if (!parent && !parentConflict && forwarded?.parent_session_id !== id && forwarded) {
        if (forwarded.remote_transport === "ssh") {
          parent = await claimSshCaller({ homeDir, host, launchId, sshScope, forwarded });
        } else {
          const claim = path.join(homeDir, ...HOME_STATE, "remote-caller", `${forwarded.remote_launch_id}.json`);
          const claimed = await atomicJson(claim, { launch_id: launchId, session_id: id, runtime, host,
            recorded_at: new Date(nowMs).toISOString(), ...forwarded });
          const previous = claimed ? null : await privateJson(claim).catch(() => null);
          if (claimed || (previous?.launch_id === launchId && previous.session_id === id && previous.runtime === runtime)) {
            parent = forwarded;
          }
        }
      }
      const keeper = runtime === "claude" && mode === "interactive" && actualOperation === "start"
        && terminal && !serviceName && !parent && !parentConflict && !nativeParent
        && (context.launcherPid === process.pid || context.launcherPid === process.ppid)
        && await keeperLaunch(homeDir, (await processEvidence)?.get(context.launcherPid), launchedAtMs).catch(() => false);
      // A staged transfer can still parse as a resume when the native
      // option list ends at --. Keep native discovery unchanged. The reader
      // also verifies the copied bytes against this exact source session.
      const donor = !nativeParent && runtime === "claude" && ["fork", "resume"].includes(actualOperation)
        ? matching(context.continuationOf, UUID)?.toLowerCase() : undefined;
      const transfer = donor && donor !== id;
      const record = {
        session_id: id, runtime, launch_id: launchId, host, fleet_host: fleetHost, binding_evidence: bindingEvidence,
        launched_at: new Date(nativeParent && Number.isSafeInteger(createdAtMs) ? createdAtMs : launchedAtMs).toISOString(),
        recorded_at: new Date(nowMs).toISOString(),
        launch_mode: nativeParent ? "native_subagent" : mode, operation: nativeParent ? "start" : transfer ? "fork" : actualOperation,
        terminal: !nativeParent && terminal, owner_declared: ownerDeclared,
        runtime_delivery: context.runtimeDelivery,
        ...(transfer ? { continuation_of: donor } : {}),
        ...(podInteractive ? { pod_interactive: true } : {}),
        ...(remoteShell ? { remote_shell: true } : {}),
        ...(matching(launchKind, SLUG) ? { launch_kind: launchKind } : {}),
        ...(matching(ownerCompany, SLUG) ? { owner_company: ownerCompany } : {}),
        ...(keeper ? { service_name: "aim-login-keeper" } : {}),
        ...(matching(serviceName, SLUG) ? { service_name: serviceName } : {}),
        ...(matching(probeAttemptId, UUID) && !nativeParent
          ? { dispatch_source: "aim-logins", dispatch_id: probeAttemptId } : {}),
        ...(!nativeParent ? scopeIds(scope?.work_thing, scope?.process_or_timer, approvalPrefix) : {}),
        ...(parentConflict ? { parent_conflict: true } : {}),
        ...parent,
        ...(matching(fileId, /^[0-9]+:[0-9]+$/) ? { file_id: fileId } : {}),
        ...(matching(rolloutStem, /^rollout-[0-9T:-]+[a-f0-9-]{36}(?:_[a-f0-9-]{36})?$/i) ? { rollout_stem: rolloutStem } : {}),
        ...(Number.isSafeInteger(createdAtMs) && createdAtMs > 0 && createdAtMs <= nowMs
          ? { native_created_at: new Date(createdAtMs).toISOString() } : {}),
      };
      await atomicJson(path.join(homeDir, ...HOME_STATE, runtime, "launch-evidence", id, `${launchId}.json`), record);
      if (Number.isInteger(pid) && pid > 1 && !nativeParent) {
        const codexAncestor = parent === local?.parent ? local.codexAncestor : undefined;
        await registerLocalProcess(homeDir, await processEvidence, pid, record, codexAncestor);
      }
    })().catch(() => { pending.delete(id); });
  };
}
