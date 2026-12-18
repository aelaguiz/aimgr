// Internal entry point for a Pod Base reservation. Only the host executor
// supplies the explicit label, Work scope and private one-shot receipt path.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isCodexWorkSubscriptionPlan } from "../../core/codex-plan.js";
import { normalizeLabel } from "../../core/normalize.js";
import { CODEX_LOCAL_AUTHORITY, maintainLocalCodexCredential, readLocalCodexCredential } from "../../credentials/codex-local.js";
import { getRedisConfig } from "../../config/aimgr-config.js";
import { readCodexAccountMetadata } from "../../coordination/codex-metadata.js";
import { closeRedisStore, connectRedisStore, REDIS_CONNECTION_POLICY_ONE_SHOT } from "../../coordination/redis-store.js";
import { claimWorkLaunch, releaseUnsubmittedWorkLaunch } from "../../coordination/work-launch.js";
import { prepareCodexAccountState } from "../../privacy/codex-account-state.js";
import { readCodexEnvironment } from "../../privacy/codex-environment.js";
import { fetchCodexUsageSnapshot } from "../../pool/usage.js";
import { runPodSkillsRenderer } from "./pod-skills.js";

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const RECEIPT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;
const EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
const SHA256 = /^[0-9a-f]{64}$/;
const START_CURRENT_LIMIT_MS = 3_000;
const EXPIRED = "WORK_RESERVATION_EXPIRED";

// A start that stops before the agent runs names its stage and a fixed reason
// in <nonce>.start-stage.json. Only these words and numbers go in that record.
function stopAt(stage, reason, message) {
  return Object.assign(new Error(message), { workStage: { stage, reason } });
}

export function workSubscription(items, label) {
  const matches = items.filter(item => item.label === label);
  const item = matches.length === 1 ? matches[0] : null;
  if (!item?.accountId || item.unbound || item.policy?.pool?.enabled === false) {
    throw stopAt("account", "no_subscription_account", "No explicit subscription account.");
  }
  return { accountId: item.accountId, memberBinding: item.memberBinding };
}

function subscriptionReauthRequired() {
  return stopAt("account", "reauth_required", "The reserved subscription requires a new Codex sign-in on this machine.");
}

async function prepareSubscription(context, label, env) {
  const { homeDir, connectRedisStoreImpl = connectRedisStore } = context;
  const environment = (context.readCodexEnvironmentImpl ?? readCodexEnvironment)();
  const { redis } = getRedisConfig({ homeDir });
  const store = await connectRedisStoreImpl({ ...redis, connectionPolicy: REDIS_CONNECTION_POLICY_ONE_SHOT });
  try {
    const { accountId, memberBinding } = workSubscription(await readCodexAccountMetadata(store), label);
    const binding = { homeDir, env, accountId, memberBinding, environment };
    const local = readLocalCodexCredential(binding);
    if (local.status === "reauth_required") throw subscriptionReauthRequired();
    if (local.status !== "ready" || local.credential?.authority !== CODEX_LOCAL_AUTHORITY) {
      throw stopAt("account", "no_oauth_grant", "The reserved subscription has no healthy local OAuth grant.");
    }
    const usage = await fetchCodexUsageSnapshot({
      accessToken: local.credential.access, accountId, timeoutMs: 5000, managedSubscription: true,
      fetchJsonWithTimeoutImpl: context.fetchJsonWithTimeoutImpl,
    });
    if (usage.status === 401) {
      const current = await maintainLocalCodexCredential(binding, {
        observedGrant: local, fetchJsonWithTimeoutImpl: context.fetchJsonWithTimeoutImpl, signal: context.signal,
      }).catch(() => null);
      if (current?.status === "reauth_required") throw subscriptionReauthRequired();
    }
    requireSubscriptionAllowance(usage);
    return prepareCodexAccountState({ ...binding, label, legacyMember: local.credential.legacyMember });
  } finally {
    await closeRedisStore(store);
  }
}

async function withWorkLaunchStore(context, operation) {
  const { homeDir, connectRedisStoreImpl = connectRedisStore } = context;
  const { redis } = getRedisConfig({ homeDir });
  const store = await connectRedisStoreImpl({ ...redis, connectionPolicy: REDIS_CONNECTION_POLICY_ONE_SHOT });
  try {
    return await operation(store);
  } finally {
    // The one-shot socket closes independently of the claim's result. A
    // failed Redis QUIT cannot make an accepted claim look unsubmitted.
    void closeRedisStore(store).catch(() => {});
  }
}

async function requireCurrentHostStart(raw, binding, env, fetchImpl, measured) {
  const check = JSON.parse(raw);
  const origin = new URL(check.origin);
  if (origin.protocol !== "https:" || origin.href !== origin.origin + "/" || origin.username || origin.password ||
      !path.isAbsolute(check.grant_file) || !["maker", "lead", "checker"].includes(check.duty)) {
    throw new Error("Invalid registered Work start check.");
  }
  let grant;
  const fd = fs.openSync(check.grant_file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 1025) {
      throw new Error("Invalid registered Work host grant.");
    }
    grant = fs.readFileSync(fd, "utf8").trim();
    if (!/^\S{32,1024}$/.test(grant)) throw new Error("Invalid registered Work host grant.");
  } finally { fs.closeSync(fd); }

  const { company, host, launch_key, account, revision, effect, snapshot_id, until_ms } = binding;
  const { PD_FOR: work, PD_OWNER_MEMBER: actor } = env;
  const assignment = { company, host, work, actor, duty: check.duty, launch_key, revision, effect, snapshot_id };
  const headers = { Authorization: `Bearer ${grant}`, "Content-Type": "application/json" };
  const request = { launch_key, account, revision, effect, snapshot_id, until_ms, work, actor, duty: check.duty };
  let result, status, failure;
  const started = performance.now();
  try {
    const response = await fetchImpl(new URL("/api/fleet/delivery/v2/jobs/start-current", origin), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(START_CURRENT_LIMIT_MS),
      headers,
      body: JSON.stringify({ company, binding: request }),
    });
    if (Number.isInteger(response.status)) status = response.status;
    if (response.ok) result = await response.json();
  } catch (error) {
    // The time limit covers the response body too.
    failure = error?.name === "TimeoutError" ? "timed_out" : status === undefined ? "unreachable" : "invalid_response";
  }
  // Only a verified allowed=false is "refused"; an unverified reply is "invalid_response".
  const verified = result?.company === company && result.host === host;
  const outcome = failure ?? (status !== undefined && result === undefined ? "http_error"
    : verified && result.allowed === true ? "confirmed"
    : verified && result.allowed === false ? "refused" : "invalid_response");
  measured({ outcome, elapsed_ms: Math.round(performance.now() - started), limit_ms: START_CURRENT_LIMIT_MS,
    ...(status === undefined ? {} : { http_status: status }) });
  if (failure) throw stopAt("start_current", failure, "The Work owner could not confirm the current reservation.");
  if (outcome !== "confirmed") {
    throw stopAt("start_current", outcome, "The Work owner did not confirm this reservation is current.");
  }
  return Object.freeze(assignment);
}

export function requireSubscriptionAllowance(usage) {
  if (usage.ok !== true) {
    throw stopAt("account", "usage_unread", "The reserved account lacks verified subscription allowance with credits off.");
  }
  const { short, week, weekOnly } = usage.managedWindowUsage ?? {};
  const shortOK = weekOnly === true
    ? short === null && usage.limitReached === false && usage.rateLimitReachedType == null
    : Number.isFinite(short) && short >= 0 && short < 100;
  if (usage.ok !== true || !isCodexWorkSubscriptionPlan(usage.plan) || usage.allowed !== true || usage.limitReached ||
      !shortOK || !Number.isFinite(week) || week < 0 || week >= 100 ||
      usage.creditsExplicitlyOff !== true) {
    throw stopAt("account", "no_allowance", "The reserved account lacks verified subscription allowance with credits off.");
  }
}

function roleMcpArguments(cwd, expectedHash) {
  if (expectedHash === undefined) return [];
  if (typeof expectedHash !== "string" || !SHA256.test(expectedHash)) {
    throw new Error("Invalid Work role tool configuration hash.");
  }
  // The reservation names this seat's project. Codex reads current local
  // settings there, including preferences it saved after the task was issued.
  // The native loader recognizes this exact project through the top-level
  // table override. Its settings and credentials stay in the private file.
  return ["-c", `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`];
}

export function workTaskArguments(taskFile, receiptFile, { work, actor, cwd, revision, variant, requireMcp = false }, expectedHash) {
  if (taskFile !== receiptFile.replace(/\.json$/, ".task.json")) {
    throw new Error("Use the task for this exact work receipt.");
  }
  const fd = fs.openSync(taskFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let task;
  let document_budget;
  let mcp_config_sha256;
  let codex_options = [];
  try {
    const file = fs.fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077) !== 0 || file.size > 1_900_000) {
      throw new Error("Use a private and bounded work task.");
    }
    const body = fs.readFileSync(fd);
    if (createHash("sha256").update(body).digest("hex") !== expectedHash) {
      throw new Error("The Work task does not match its reserved contents.");
    }
    ({ task, document_budget, mcp_config_sha256, codex_options = [] } = JSON.parse(body));
  } finally {
    fs.closeSync(fd);
  }
  const assignment = task?.assignment;
  if (!assignment || assignment.work !== work || assignment.seat !== actor ||
      typeof task.request?.words !== "string" || !Number.isSafeInteger(document_budget) || document_budget < 150_000) {
    throw new Error("Invalid owner-scoped work task.");
  }
  if (revision !== undefined) {
    const valid = assignment.duty === undefined
      ? typeof assignment.step === "string" && assignment.revision === revision
      : ["lead", "checker"].includes(assignment.duty) && assignment.lead_revision === revision && assignment.role === variant;
    if (!valid) throw new Error("The Work task revision or duty does not match its reservation.");
  }
  if (requireMcp !== (mcp_config_sha256 !== undefined)) {
    throw new Error("Work task tool settings do not match the reservation format.");
  }
  // The seat's ordinary profile, disabled features and directories. Model,
  // effort, login, tools and the prompt stay with this launcher.
  if (!Array.isArray(codex_options) || codex_options.length % 2 || codex_options.some((value, i) =>
    typeof value !== "string" || !value || value.includes("\0") ||
    (i % 2 ? value.startsWith("-") : !["-p", "--disable", "--add-dir"].includes(value)))) {
    throw new Error("Invalid Work seat options.");
  }
  const brief = assignment.terms?.brief;
  const prompt = typeof brief === "string" && brief.trim() && !brief.includes("\0") ? brief : task.request.words;
  if (prompt.includes("\0")) throw new Error("The Work request contains a NUL character.");
  // Reserved seats run unattended. This startup plugin expects an interactive operator.
  return [...codex_options, ...roleMcpArguments(cwd, mcp_config_sha256), "-c", "plugins.i-have-adhd@i-have-adhd.enabled=false",
    "-c", `project_doc_max_bytes=${document_budget}`, "--", prompt];
}

function ownerBinding(raw, { label, model, effort }) {
  const value = JSON.parse(raw ?? "null");
  if (!value || ![1, 2].includes(value.schema) || value.runtime !== "codex"
      || value.account !== label || value.model !== model || value.effort !== effort
      || ![value.company, value.host, value.launch_key, value.variant, value.model_approval]
        .every(field => typeof field === "string" && field.trim() && field.length <= 256)
      || ![value.revision, value.effect, value.snapshot_id, value.definition_revision]
        .every(number => Number.isSafeInteger(number) && number > 0)
      || !Number.isSafeInteger(value.until_ms)
      || !SHA256.test(value.core_sha256) || !SHA256.test(value.task_sha256)) {
    throw new Error("Managed terminal requires the active model approval and Work reservation.");
  }
  if (value.until_ms <= Date.now()) {
    throw Object.assign(new Error("Managed terminal requires the active model approval and Work reservation."),
      { code: EXPIRED });
  }
  return value;
}

// Managed seats bypass pod_cli's launch hook. Append the same dated event
// using the PID-bound native root's birth time, even if observation was late.
// Never substitute the current workspace or the time we noticed the file.
function recordWorkScope(home, session, work) {
  if (!home || !RECEIPT.test(session.sessionId + ".json") ||
      !Number.isSafeInteger(session.createdAtMs) || session.createdAtMs <= 0 ||
      !/^[A-Z]{1,20}-[0-9]{1,20}$/.test(work)) return;
  const event = { at: new Date(session.createdAtMs).toISOString(), work_thing: work,
    process_or_timer: null, source: "pod_launch", kind: "launch_receipt" };
  const directory = path.join(fs.realpathSync(home), ".aimgr", "session-scopes", "codex");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(directory) !== directory) return;
  const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = fs.constants;
  const fd = fs.openSync(path.join(directory, session.sessionId + ".jsonl"),
    O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_WRONLY, 0o600);
  try {
    const file = fs.fstatSync(fd);
    if (file.isFile() && file.uid === process.getuid() && file.nlink === 1) {
      fs.writeSync(fd, JSON.stringify(event) + "\n");
    }
  } finally { fs.closeSync(fd); }
}

function writeWorkReceipt(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data) + "\n", { mode: 0o600, flag: "wx", flush: true });
  try { fs.linkSync(tmp, file); }
  finally { fs.unlinkSync(tmp); }
}

export async function runCodexWork(context, { prepare = prepareSubscription } = {}) {
  const [, , label, file, model, effort] = context.positional;
  if (context.positional.length !== 6 || context.opts.afterDoubleDash?.length || context.opts.codexMember ||
      context.opts.modelOnly || normalizeLabel(label) !== label || !ID.test(model) || !EFFORTS.has(effort) ||
      !path.isAbsolute(file ?? "") || !RECEIPT.test(path.basename(file))) {
    throw new Error("Invalid managed Codex work launch.");
  }
  const dir = path.dirname(file);
  const receiptDir = fs.lstatSync(dir);
  if (fs.realpathSync(dir) !== dir || !receiptDir.isDirectory() || receiptDir.uid !== process.getuid() ||
      (receiptDir.mode & 0o077) !== 0 || fs.existsSync(file)) throw new Error("Use a private, unused work receipt.");
  const nonce = path.basename(file, ".json");
  // Each step names where a start that stops during it stopped. An error
  // tagged where it is made names its own reason instead.
  let step = { stage: "reservation", reason: "invalid_reservation" };
  let startCurrent;
  let stageRecorded = false;
  const recordStage = ({ stage, reason }) => {
    if (stageRecorded) return;
    stageRecorded = true;
    try {
      writeWorkReceipt(path.join(dir, `${nonce}.start-stage.json`), { nonce, stage, reason,
        at: new Date().toISOString(), ...(startCurrent ? { start_current: startCurrent } : {}) });
    } catch {
      process.stderr.write("[aim] Work start stage could not be retained.\n");
    }
  };
  try {
    await launchCodexWork();
  } catch (error) {
    recordStage(error?.code === EXPIRED ? { stage: "reservation", reason: "expired" }
      : error?.code === "WORK_LAUNCH_ALREADY_CLAIMED" ? { stage: "claim", reason: "already_claimed" }
      : error?.workStage ?? step);
    throw error;
  }

  async function launchCodexWork() {
    const env = { ...context.env };
    const cwd = fs.realpathSync(process.cwd());
    const taskFile = env.POD_WORK_TASK_FILE;
    const startCheck = env.POD_WORK_HOST_START_CHECK;
    const binding = ownerBinding(env.POD_WORK_OWNER_BINDING, { label, model, effort });
    if (!taskFile) throw new Error("Managed terminal requires its reserved Work task.");
    const taskArgs = workTaskArguments(taskFile, file, { work: env.PD_FOR, actor: env.PD_OWNER_MEMBER, cwd,
      revision: binding.revision, variant: binding.variant, requireMcp: binding.schema === 2 }, binding.task_sha256);
    env.PD_JOB_CONTEXT = taskFile;
    delete env.POD_WORK_TASK_FILE;
    delete env.POD_WORK_OWNER_BINDING;
    delete env.POD_WORK_HOST_START_CHECK;
    delete env.POD_WORK_EXPIRY_FD;
    if (!env.PD_FOR || !env.PD_OWNER_POD || !env.PD_OWNER_SEAT || !env.PD_OWNER_MEMBER ||
        env.PD_LAUNCH_KIND !== "pod_seat") throw new Error("Managed Codex work requires an assigned seat.");
    for (const name of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN",
      "CODEX_HOME", "CODEX_SQLITE_HOME", "CODEX_THREAD_ID", "PD_PARENT_SESSION_ID", "PD_PARENT_RUNTIME"]) delete env[name];
    const recordUnsubmitted = ({ reauthRequired = false } = {}) => {
      if (startCheck === undefined) return;
      try {
        const { duty } = JSON.parse(startCheck);
        if (duty !== "maker" && (!reauthRequired || !["lead", "checker"].includes(duty))) return;
        writeWorkReceipt(path.join(dir, `${nonce}.unsubmitted.json`), { nonce, owner_binding: binding });
      } catch {
        process.stderr.write("[aim] Work launch evidence could not be retained.\n");
      }
    };
    let prepared;
    let skills;
    try {
      // Show the seat's Pod Base skills, as an ordinary seat launch does. None of
      // the work-run's own settings use the keys the renderer returns. They
      // replace the older list of retired names, which set the same Codex key.
      step = { stage: "account", reason: "skills_failed" };
      skills = runPodSkillsRenderer({ homeDir: context.homeDir, cwd, runtime: "codex" }) ?? [];
      if (skills.length) delete env.POD_RETIRED_SKILLS;
      step = { stage: "account", reason: "account_failed" };
      prepared = await prepare(context, label, env);
      if (prepared.label !== label || typeof prepared.accountId !== "string" || !prepared.accountId.trim() ||
          prepared.accountId.startsWith("api-provider:") || prepared.keyBacked || prepared.budgetCreatedAt !== undefined) {
        throw stopAt("account", "wrong_account", "Managed Codex work requires the exact OAuth account.");
      }
      if (binding.until_ms <= Date.now()) {
        throw Object.assign(new Error("The Work reservation expired before native launch."), { code: EXPIRED });
      }
    } catch (error) {
      recordUnsubmitted({ reauthRequired: error?.workStage?.stage === "account" && error.workStage.reason === "reauth_required" });
      throw error;
    }
    // Poker Skill seats put follow-ups on their Pod Base records (ST-24874).
    const clockOptions = binding.company === "pokerskill"
      ? ["--disable", "in_app_local_automation", "-c", "apps.connector_openai_automations.enabled=false"]
      : [];
    const args = [...skills, ...clockOptions, "-m", model, "-c", `model_reasoning_effort="${effort}"`,
      "-c", 'service_tier="default"', "-c", 'model_provider="openai"',
      "-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"',
      "-c", 'chatgpt_base_url="https://chatgpt.com/backend-api/"', ...taskArgs];
    let claim;
    const invocation = {
      homeDir: context.homeDir, cwd, env, prepared, args,
      async beforeNativeSpawn() {
        step = { stage: "claim", reason: "claim_failed" };
        claim = await withWorkLaunchStore(context, store => claimWorkLaunch(store, binding));
        let assignment;
        if (startCheck !== undefined) {
          step = { stage: "start_current", reason: "invalid_check" };
          assignment = await requireCurrentHostStart(startCheck, binding, env, context.fetchWorkAuthorityImpl ?? fetch,
            measured => { startCurrent = measured; });
        }
        // Only a proved failed spawn reaches onNativeUnsubmitted.
        step = { stage: "native_spawn", reason: "spawn_uncertain" };
        return assignment;
      },
      nativeSpawnDeadlineMs: binding.until_ms,
      async onNativeUnsubmitted() {
        if (!claim) return;
        if (step.stage === "native_spawn") step = { stage: "native_spawn", reason: "spawn_failed" };
        recordUnsubmitted();
        try {
          await withWorkLaunchStore(context, store => releaseUnsubmittedWorkLaunch(store, claim));
        } catch {
          process.stderr.write("[aim] Work launch claim could not be released. It will expire at the reservation deadline.\n");
        }
      },
      onNativeSession(session) {
        if (session.cwd !== cwd) return false;
        const data = { nonce, session_id: session.sessionId,
          evidence: "codex_rollout_fd", account: label, model, effort, cwd, work: env.PD_FOR,
          actor: env.PD_OWNER_MEMBER, pod: env.PD_OWNER_POD, seat: env.PD_OWNER_SEAT,
          owner_binding: binding };
        writeWorkReceipt(file, data);
        recordStage({ stage: "submitted", reason: "agent_started" });
        // Accounting is best-effort and cannot turn a successful start into a retry.
        try { recordWorkScope(context.homeDir, session, data.work); }
        catch { process.stderr.write("[aim] Managed Work token scope unavailable.\n"); }
        return true;
      },
    };
    // Codex settings are prepared before the claim, inside the runner.
    step = { stage: "native_spawn", reason: "prepare_failed" };
    const result = await context.runCodexInteractiveImpl(invocation);
    if (result?.code !== 0) context.setExitCode(Number.isInteger(result?.code) ? result.code : 1);
  }
}
