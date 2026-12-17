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
  claude: new Set(["claude_process_session", "claude_transcript_fd", "claude_json_result"]),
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

async function privateJson(file) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 4096) return null;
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

function environmentParents(env, host) {
  const ids = new Map();
  for (const [runtime, name] of PARENT_ENV) {
    const id = matching(env[name], UUID)?.toLowerCase();
    if (id) ids.set(`${runtime}:${id}`, { parent_session_id: id, parent_runtime: runtime,
      parent_host: host, parent_source: "launcher" });
  }
  const explicit = matching(env.PD_PARENT_SESSION_ID, UUID)?.toLowerCase();
  if (!ids.size && explicit && RUNTIMES.has(env.PD_PARENT_RUNTIME)) {
    ids.set("explicit", { parent_session_id: explicit, parent_runtime: env.PD_PARENT_RUNTIME,
      parent_host: host, parent_source: "launcher" });
  }
  return [...ids.values()];
}

// An env-free nested command remains a descendant of the native client.
// Read only process numbers and process birth dates. Never read argv or env.
async function processTable() {
  const { stdout } = await exec("/bin/ps", ["-A", "-o", "pid=,ppid=,lstart=,tty=,pgid=,tpgid=,comm="], {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 2000, maxBuffer: 1024 * 1024,
  });
  const rows = new Map();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)\s+(\d+)\s+(-?\d+)\s+(.+)$/.exec(line);
    if (match) rows.set(Number(match[1]), { pid: Number(match[1]), parentPid: Number(match[2]), started: match[3],
      tty: match[4], group: Number(match[5]), foregroundGroup: Number(match[6]), executable: match[7] });
  }
  return rows;
}

function ancestors(rows) {
  const processes = [];
  let pid = rows?.get(process.pid)?.parentPid;
  while (pid > 1 && rows.has(pid)) {
    const info = rows.get(pid);
    processes.push({ pid, ...info });
    pid = info.parentPid;
  }
  return processes;
}

function directTerminalApplication(current, parents) {
  if (!current || current.group <= 1 || current.group !== current.foregroundGroup) return false;
  // Terminal.app creates a login process and its shell on the same foreground
  // terminal. A child of a runtime, PTY program or multiplexer has a different
  // chain. Other terminals still carry the ordinary TTY evidence.
  const terminal = parents.findIndex(info => info.executable === "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal");
  if (terminal < 2) return false;
  const shell = parents[terminal - 2], login = parents[terminal - 1];
  return path.basename(login.executable) === "login" && shell.tty === current.tty && login.tty === current.tty
    && /^(?:-)?(?:zsh|bash|sh|fish)$/.test(path.basename(shell.executable))
    && parents.slice(0, terminal - 2).every(entry => path.basename(entry.executable) === "node" && entry.tty === current.tty);
}

function sshCommandScope(current, parents, connection) {
  if (!connection) return null;
  const sshd = parents.findIndex(info => /^(?:sshd|sshd-session)(?:: .+)?$/.test(path.basename(info.executable)));
  if (sshd < 0) return null;
  const command = parents[sshd - 1] ?? current;
  if (!command) return null;
  return createHash("sha256").update(JSON.stringify([connection, command.pid, command.started,
    parents[sshd].pid, parents[sshd].started])).digest("hex");
}

async function localProcessParent(home, processes, host) {
  for (const { pid, started } of processes) {
    try {
      const value = await privateJson(path.join(home, ...HOME_STATE, "local-process", `${pid}.json`));
      if (value?.started === started && value.host === host && UUID.test(value.session_id)
          && RUNTIMES.has(value.runtime)) {
        return { parent_session_id: value.session_id, parent_runtime: value.runtime,
          parent_host: host, parent_source: "local_process" };
      }
    } catch { /* This ancestor has no active native binding. */ }
  }
  return null;
}

async function registerLocalProcess(home, rows, pid, record) {
  const info = rows?.get(pid);
  if (!info) return;
  const file = path.join(home, ...HOME_STATE, "local-process", `${pid}.json`);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmp, JSON.stringify({ started: info.started, host: record.host,
      runtime: record.runtime, session_id: record.session_id }) + "\n", { mode: 0o600, flag: "wx" });
    await fs.rename(tmp, file);
  } finally { await fs.unlink(tmp).catch(() => {}); }
}

// Snapshot only the fields attribution may observe. The asynchronous reads and
// writes begin after spawn, and cannot affect the invocation or grant access.
export function captureLaunch({ runtime, env = process.env, homeDir = os.homedir(), terminal = false,
  mode, operation = "start", launchedAtMs = Date.now(), serviceName }) {
  const launchKind = matching(env.PD_LAUNCH_KIND, SLUG);
  const ownerCompany = matching(env.PD_OWNER_COMPANY, SLUG);
  const approvalPrefix = matching(env.POD_DASHBOARD_APPROVAL_PREFIX, /^[A-Z]{1,20}$/i);
  const scope = scopeIds(env.PD_FOR, env.PD_PROCESS, approvalPrefix);
  const sshConnection = typeof env.SSH_CONNECTION === "string" && /^\S+ \d+ \S+ \d+$/.test(env.SSH_CONNECTION);
  const isRemoteShell = Boolean(sshConnection || env.SSH_TTY || env[REMOTE_LAUNCH_CONTEXT]);
  const remote = remoteFields(env[REMOTE_LAUNCH_CONTEXT]);
  return {
    launchId: randomUUID(), runtime, homeDir, launchedAtMs, terminal: terminal === true,
    mode, operation, launchKind, ownerCompany, serviceName: matching(serviceName, SLUG),
    probeAttemptId: matching(env[PROBE_ATTEMPT_ID], UUID)?.toLowerCase(),
    ownerDeclared: Boolean(env.PD_OWNER_SEAT || env.PD_OWNER_MEMBER || env.PD_OWNER_POD || env.PD_OWNER_COMPANY
      || env.POD_DASHBOARD_AGENT_TOKEN_FILE || env.POD_DASHBOARD_AGENT_TOKEN || env.AGENT_ID),
    scope, approvalPrefix, isRemoteShell,
    sshConnection: sshConnection ? createHash("sha256").update(env.SSH_CONNECTION).digest("hex") : null,
    herdr: Boolean(env.HERDR_PANE_ID || env.HERDR_WORKSPACE_ID || env.HERDR_SESSION),
    podInteractive: env.POD_INTERACTIVE_OUTBOUND === "1",
    parentEnv: Object.fromEntries(["PD_PARENT_SESSION_ID", "PD_PARENT_RUNTIME", ...PARENT_ENV.map(([, name]) => name)]
      .flatMap(name => matching(env[name], name === "PD_PARENT_RUNTIME" ? /^(claude|codex|agy)$/ : UUID)
        ? [[name, env[name]]] : [])),
    remote: remote ? JSON.stringify(remote) : undefined,
  };
}

export function createLaunchObserver(context, { readProcesses = processTable } = {}) {
  const { launchId, runtime, homeDir, launchedAtMs, terminal, mode, operation, launchKind, ownerCompany,
    ownerDeclared, scope, approvalPrefix, isRemoteShell, sshConnection, herdr, podInteractive, parentEnv, remote,
    serviceName, probeAttemptId } = context;
  const pending = new Set();
  let hostEvidence, processEvidence, callerEvidence;
  const getCallerEvidence = () => callerEvidence ??= (async () => {
    const hosts = await (hostEvidence ??= localHost(homeDir));
    const rows = await (processEvidence ??= readProcesses().catch(() => null));
    const parents = ancestors(rows);
    const local = await localProcessParent(homeDir, parents, hosts.host);
    const candidates = environmentParents(parentEnv, hosts.host);
    const current = rows?.get(process.pid);
    return { ...hosts, local, candidates, inHerdr: herdr || parents.some(info => path.basename(info.executable) === "herdr"),
      directTerminal: directTerminalApplication(current, parents),
      sshScope: sshCommandScope(current, parents, matching(sshConnection, /^[0-9a-f]{64}$/)),
      remote: remoteClaim(remote, hosts.host, ownerCompany, sshConnection) };
  })();
  return function observe({ sessionId, bindingEvidence, parentThreadId, pid, fileId, rolloutStem,
    createdAtMs, operation: actualOperation = operation } = {}) {
    const id = matching(sessionId, UUID)?.toLowerCase();
    if (!id || !matching(launchId, UUID) || !BINDINGS[runtime]?.has(bindingEvidence) || !MODES.has(mode)
        || !OPERATIONS.has(actualOperation) || !Number.isSafeInteger(launchedAtMs) || launchedAtMs > Date.now()
        || pending.has(id)) return;
    pending.add(id);
    void (async () => {
      const { host, fleetHost, local, candidates, remote: forwarded, inHerdr, directTerminal, sshScope } = await getCallerEvidence();
      const nativeParent = matching(parentThreadId, UUID)?.toLowerCase();
      const directParent = nativeParent ? { parent_session_id: nativeParent, parent_runtime: runtime,
        parent_host: host, parent_source: "native" } : local;
      const localClaims = candidates.filter(entry => entry.parent_session_id !== id);
      const parentConflict = !directParent && (localClaims.length > 1 || Boolean(forwarded && localClaims.length));
      const verifiedLocal = directParent?.parent_session_id !== id ? directParent : null;
      let parent = parentConflict ? null : verifiedLocal || localClaims[0] || null;
      const nowMs = Date.now();
      if (!parent && !parentConflict && forwarded?.parent_session_id !== id && forwarded) {
        const claim = path.join(homeDir, ...HOME_STATE, "remote-caller", `${forwarded.remote_launch_id}.json`);
        // A transported shell can start independent siblings. Bind the
        // sender's nonce to the actual SSH command once. Each observed native
        // child then consumes the context under that invocation's own ID.
        if (forwarded.remote_transport === "ssh") {
          if (sshScope) {
            const binding = { host, ssh_scope: sshScope, ...forwarded };
            const claimed = await atomicJson(claim, binding);
            const previous = claimed ? null : await privateJson(claim).catch(() => null);
            if (claimed || Object.keys(binding).every(key => previous?.[key] === binding[key])) {
              parent = { ...forwarded, remote_request_id: forwarded.remote_request_id ?? forwarded.remote_launch_id,
                remote_launch_id: launchId };
            }
          }
        } else {
          const claimed = await atomicJson(claim, { launch_id: launchId, session_id: id, runtime, host,
            recorded_at: new Date(nowMs).toISOString(), ...forwarded });
          const previous = claimed ? null : await privateJson(claim).catch(() => null);
          if (claimed || (previous?.launch_id === launchId && previous.session_id === id && previous.runtime === runtime)) {
            parent = forwarded;
          }
        }
      }
      const record = {
        session_id: id, runtime, launch_id: launchId, host, fleet_host: fleetHost, binding_evidence: bindingEvidence,
        launched_at: new Date(nativeParent && Number.isSafeInteger(createdAtMs) ? createdAtMs : launchedAtMs).toISOString(),
        recorded_at: new Date(nowMs).toISOString(),
        launch_mode: nativeParent ? "native_subagent" : mode, operation: nativeParent ? "start" : actualOperation,
        terminal: !nativeParent && terminal, owner_declared: ownerDeclared,
        ...(terminal && !nativeParent
          ? { terminal_context: isRemoteShell ? "ssh" : inHerdr ? "herdr" : directTerminal ? "local_terminal" : "tty" } : {}),
        ...(podInteractive ? { pod_interactive: true } : {}),
        ...(isRemoteShell ? { remote_shell: true } : {}),
        ...(matching(launchKind, SLUG) ? { launch_kind: launchKind } : {}),
        ...(matching(ownerCompany, SLUG) ? { owner_company: ownerCompany } : {}),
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
        await registerLocalProcess(homeDir, await processEvidence, pid, record);
      }
    })().catch(() => { pending.delete(id); });
  };
}
