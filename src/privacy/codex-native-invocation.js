import fs from "node:fs";
import path from "node:path";
import { admitCodexArtifact } from "./codex-artifacts.js";
import { CODEX_BUDGET_THREAD_BOUNDARY, codexBudgetHomeLabel, prepareCodexAccountState, prepareCodexBudgetAccountState,
  prepareCodexBuildHome, superviseCodexBuildSkills, codexStateLink } from "./codex-account-state.js";
import { readCodexEnvironment } from "./codex-environment.js";
import { readLocalCodexCredential } from "../credentials/codex-local.js";
import { OPENAI_API_PROVIDER } from "../core/constants.js";
import { normalizeApiKey } from "../providers/api-budget.js";
import { codexArguments } from "./codex-arguments.js";
import { retiredSkillArgs } from "./codex-retired-skills.js";
import { CODEX_PROMPT_HOOK_ENV, CODEX_PROMPT_HOOK_MARKER, codexPromptHookArgs, codexSessionStartArgs } from "./codex-prompt-hook.js";
import { learningNamesCommand, rolePageCommand } from "../learning-names.js";
import { codexSettingsView, superviseCodexSettings } from "../io/codex-settings.js";
import { codexCanonicalPath, resolveCodexLaunchInputs, codexPrivacyEnvironment } from "./codex-launch-inputs.js";
import { codexManagedAllowsApprovalPolicy, inspectCodexManagedPolicy } from "./codex-managed-policy.js";
import {
  codexProfileDefinesApprovalPolicy,
  isExplicitCodexApprovalPolicyConfig,
  parseCodexProfileConfigOverride,
} from "./codex-profile-policy.js";
import { prepareCodexNativeInputs } from "./codex-native-inputs.js";
import { stageLaunchEnvironment } from "./launch-environment.js";
import { codexStateIO } from "../io/codex-state-io.js";
import { prepareCodexWorktree, codexWorktreeDatabases, finishCodexWorktree } from "./codex-worktree.js";

const MODEL_ONLY_CODEX_CONFIG = [
  'mcp_oauth_credentials_store = "file"',
  'web_search = "disabled"',
  "suppress_unstable_features_warning = true",
  "",
  "[agents]",
  "enabled = false",
  "",
  "[features]",
  "shell_tool = false",
  "unified_exec = false",
  "apps = false",
  "plugins = false",
  "hooks = false",
  "multi_agent_v2 = false",
  "view_image = false",
  "skill_search = false",
  "skip_host_skill_discovery = true",
  "",
].join("\n");

function modelOnlyCodexArgs(args) {
  const cleaned = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      cleaned.push(...args.slice(i));
      break;
    }
    if (arg === "-C" || arg === "--cd" || arg === "--add-dir") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--cd=") || arg.startsWith("--add-dir=")) continue;
    cleaned.push(arg);
  }
  const execIdx = cleaned.findIndex((arg) => arg === "exec" || arg === "e");
  const injected = [];
  if (execIdx !== -1) {
    if (!cleaned.includes("--skip-git-repo-check")) injected.push("--skip-git-repo-check");
    if (!cleaned.includes("--ignore-rules")) injected.push("--ignore-rules");
    if (!cleaned.includes("-s") && !cleaned.includes("--sandbox") && !cleaned.some((a) => a.startsWith("--sandbox="))) {
      injected.push("-s", "read-only");
    }
    return [...cleaned.slice(0, execIdx + 1), ...injected, ...cleaned.slice(execIdx + 1)];
  }
  if (!cleaned.includes("-s") && !cleaned.includes("--sandbox") && !cleaned.some((a) => a.startsWith("--sandbox="))) {
    injected.push("-s", "read-only");
  }
  return [...injected, ...cleaned];
}

/** One launch owner carries the exact selected account through admission,
 * settings supervision and spawn. No global selection is read after this. */
export async function prepareCodexNativeInvocation({ prepared, command, homeDir, cwd = process.cwd(), env = process.env,
  args = [], ownedAppServer = false, modelOnly = false,
  onWarning = () => {}, onError = () => {}, onNotice = () => {},
  admitArtifact = admitCodexArtifact, inspectManagedPolicy = inspectCodexManagedPolicy,
  environment = readCodexEnvironment(), resolveInputs = resolveCodexLaunchInputs,
  nativeInputs = prepareCodexNativeInputs,
  worktreeOperation,
} = {}) {
  let supervisor, skillsSupervisor, scratch, environmentFd, worktree, modelOnlyCodexHome, modelOnlySessions, releaseDeliverySkill;
  try {
    if (!prepared?.accountId || prepared.environmentId !== environment.binding) throw new Error("Codex needs the selected account's authorization from this environment.");
    const budget = prepared.budgetCreatedAt !== undefined;
    const account = budget
      ? prepareCodexBudgetAccountState({ homeDir, label: prepared.label, createdAt: prepared.budgetCreatedAt,
        environment, apiKey: normalizeApiKey(env.OPENAI_API_KEY, OPENAI_API_PROVIDER) })
      : prepareCodexAccountState({ homeDir, accountId: prepared.accountId, memberBinding: prepared.memberBinding, legacyMember: prepared.legacyMember, label: prepared.label,
        env: { ...env, CODEX_HOME: prepared.codexHome }, environment });
    if (account.codexHome !== prepared.codexHome || account.accountRoot !== prepared.accountRoot) throw new Error("Codex prepared account state changed before launch.");
    const local = budget || (prepared.keyBacked && prepared.accountId === "api-provider:deepseek") ? { status: "ready", credential: null }
      : readLocalCodexCredential({ homeDir, env: { CODEX_HOME: account.sharedHome }, accountId: account.accountId, memberBinding: account.memberBinding, environment });
    if (local.status !== "ready" || (account.memberBinding && local.paths.accountRoot !== account.accountRoot)) throw new Error(`Codex account ${account.label ?? "selected"} needs a healthy local login (${local.status}).`);
    // Only the unlinked environment descriptor is staged here. Native Codex
    // and ordinary tools retain the caller's TMPDIR, including after exit.
    scratch = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), `aim-codex-${process.getuid()}-`));
    fs.chmodSync(scratch, 0o700);
    let effectiveCwd = cwd;
    let effectiveAccount = account;
    let effectiveEnv = env;
    let launchArgs = args;
    if (modelOnly) {
      modelOnlyCodexHome = fs.mkdtempSync(path.join(account.accountRoot, "model-only-"));
      fs.chmodSync(modelOnlyCodexHome, 0o700);
      for (const name of ["auth.json", "auth.lock", "installation_id"]) {
        if (budget && name === "auth.lock") continue;
        codexStateLink(path.join(modelOnlyCodexHome, name), path.join(account.accountRoot, name));
      }
      // This home is deleted when the run ends. Its session file is kept with
      // the account's others, so the run's tokens are counted.
      modelOnlySessions = path.join(account.sharedHome, "sessions");
      fs.mkdirSync(modelOnlySessions, { recursive: true, mode: 0o700 });
      codexStateLink(path.join(modelOnlyCodexHome, "sessions"), modelOnlySessions);
      fs.writeFileSync(path.join(modelOnlyCodexHome, "config.toml"), MODEL_ONLY_CODEX_CONFIG, { mode: 0o600 });
      effectiveCwd = path.join(scratch, "cwd");
      fs.mkdirSync(effectiveCwd, { mode: 0o700 });
      effectiveAccount = Object.freeze({ ...account, codexHome: modelOnlyCodexHome });
      effectiveEnv = { ...env, CODEX_HOME: modelOnlyCodexHome };
      launchArgs = modelOnlyCodexArgs(args);
    }
    if (budget) {
      const requested = codexArguments(launchArgs, { cwd: effectiveCwd, ownedAppServer });
      if (requested.oss || ["login", "logout"].includes(requested.command) || requested.config.some(value =>
        /^\s*["']?(?:model_provider|openai_base_url|forced_login_method|sqlite_home|cli_auth_credentials_store)\b/.test(value))) {
        throw new Error("Codex budget launches require the OpenAI API provider, API-key auth and the account's own thread store.");
      }
      effectiveEnv = { ...effectiveEnv, CODEX_SQLITE_HOME: effectiveAccount.codexHome };
      delete effectiveEnv.OPENAI_BASE_URL;
      launchArgs = ["-c", 'model_provider="openai"', "-c", 'forced_login_method="api"',
        "-c", 'openai_base_url="https://api.openai.com/v1"', "-c", `sqlite_home=${JSON.stringify(effectiveAccount.codexHome)}`, ...launchArgs];
    }
    // AIM keeps Codex MCP OAuth tokens in Codex's file store, never the OS
    // keychain: a keychain item another program created makes macOS ask for
    // the login password on unattended machines. Every account home links the
    // shared .credentials.json (prepareCodexAccountState). AIM also defaults
    // approval_policy="never" (unless managed requirements forbid it) so tool
    // prompts never stall a session, while preserving sandbox, profiles and
    // later explicit CLI overrides.
    const baseDefaultArgs = ["-c", 'mcp_oauth_credentials_store="file"'];
    let parsedArgs = codexArguments([...baseDefaultArgs, ...launchArgs], { cwd: effectiveCwd, ownedAppServer });
    // Native Clap exits before reading configuration for these exact forms.
    // Do not use parsedArgs.inspection: passthrough child argv can contain help.
    const inspectionOnly = (args.length === 1 && ["--help", "-h", "--version", "-V"].includes(args[0]))
      || (args.length === 2 && parsedArgs.command === args[0] && ["--help", "-h"].includes(args[1]));
    const artifact = admitArtifact({ selectedCommand: command, pinnedArtifactSet: env.AIMGR_CODEX_ARTIFACT_SET });
    const policy = JSON.parse(fs.readFileSync(artifact.policy, "utf8"));
    if (policy.schema !== 1 || policy.version !== artifact.version || policy.platform !== process.platform || policy.arch !== process.arch
      || policy.settingsManifest !== 1 || !/^[a-f0-9]{40}$/.test(policy.sourceCommit ?? "")) throw new Error("Codex approved settings compatibility record is invalid.");
    if (!inspectionOnly && !modelOnly && !budget) {
      effectiveAccount = prepareCodexBuildHome({ account, homeDir, artifactSet: artifact.artifactSet });
      skillsSupervisor = superviseCodexBuildSkills({ account: effectiveAccount });
    }
    const managed = inspectManagedPolicy({ artifact, credential: local.credential });
    const settingsDir = modelOnly ? effectiveAccount.codexHome : (budget ? account.codexHome : account.sharedHome);
    const requestedProfiles = [];
    if (parsedArgs.profile !== null) requestedProfiles.push(parsedArgs.profile);
    for (const value of parsedArgs.config) {
      const override = parseCodexProfileConfigOverride(value);
      if (override.matched) requestedProfiles.push(override.profile);
    }
    const hasExplicitProfilePolicy = requestedProfiles.some(profile =>
      codexProfileDefinesApprovalPolicy({ settingsDir, profile }));
    const callerOverridesApprovalPolicy = parsedArgs.optionSpans.some(span => span.kind === "approval")
      || parsedArgs.config.some(value => isExplicitCodexApprovalPolicyConfig(value));
    const allowsNever = codexManagedAllowsApprovalPolicy(managed, "never");
    const shouldDefaultApprovalPolicy = allowsNever && !callerOverridesApprovalPolicy && !hasExplicitProfilePolicy;
    const defaultApprovalPolicy = shouldDefaultApprovalPolicy ? "never" : null;
    let defaultConfigArgs = shouldDefaultApprovalPolicy
      ? [...baseDefaultArgs, "-c", 'approval_policy="never"']
      : baseDefaultArgs;
    const retired = effectiveEnv.POD_RETIRED_SKILLS;
    // An empty value is the same as no hook.
    const promptHook = effectiveEnv[CODEX_PROMPT_HOOK_ENV] || undefined;
    // The delivery marker is true only when this launch installs the hook.
    effectiveEnv = { ...effectiveEnv };
    delete effectiveEnv.POD_RETIRED_SKILLS;
    delete effectiveEnv[CODEX_PROMPT_HOOK_ENV];
    delete effectiveEnv[CODEX_PROMPT_HOOK_MARKER];
    const sessionStartCommands = inspectionOnly || modelOnly ? [] : [learningNamesCommand("codex"), rolePageCommand("codex")];
    // A Pod Base seat's prompt hook brings them along; see below.
    if (sessionStartCommands.length && promptHook === undefined) {
      defaultConfigArgs = [...defaultConfigArgs,
        ...codexSessionStartArgs(sessionStartCommands, parsedArgs, { version: artifact.version })];
    }
    if ((retired !== undefined || promptHook !== undefined) && !inspectionOnly && !modelOnly) {
      // Native CLI skill exclusions merge with user preferences. Build-home
      // projection has finished, so selectors use the paths Codex sees.
      const override = retired === undefined ? [] : retiredSkillArgs(retired, {
        home: effectiveEnv.HOME || homeDir,
        codexHome: effectiveAccount.codexHome,
      });
      let nativeArgs = launchArgs;
      if (promptHook !== undefined) {
        const hook = codexPromptHookArgs(promptHook, launchArgs, { settingsHome: budget ? account.codexHome : account.sharedHome,
          codexHome: effectiveAccount.codexHome, cwd: effectiveCwd, version: artifact.version, managed: managed.documents ?? [], sessionStartCommands });
        nativeArgs = hook.args;
        releaseDeliverySkill = hook.releaseSkill;
        if (hook.skipped) onNotice(`Pod Base prompt hook not installed (${hook.skipped}); every hook stays off for this launch.`);
        else effectiveEnv[CODEX_PROMPT_HOOK_MARKER] = "codex";
      }
      parsedArgs = codexArguments([...defaultConfigArgs, ...override, ...nativeArgs],
        { cwd: effectiveCwd, ownedAppServer });
    } else if (defaultConfigArgs.length > baseDefaultArgs.length) {
      parsedArgs = codexArguments([...defaultConfigArgs, ...launchArgs],
        { cwd: effectiveCwd, ownedAppServer });
    }
    const entries = (inspectionOnly || modelOnly || budget ? [] : ["config.toml", ...(parsedArgs.profile ? [`${parsedArgs.profile}.config.toml`] : [])]).map(name => {
      const entry = codexSettingsView({ base: account.base, source: path.join(account.sharedHome, name), home: homeDir });
      codexStateLink(path.join(effectiveAccount.codexHome, name), entry.view, { settings: true, helperPath: artifact.stateIO });
      return entry;
    });
    if (entries.length) supervisor = await superviseCodexSettings(entries, { onWarning, onError,
      stateIO: request => codexStateIO(request, { helperPath: artifact.stateIO }) });
    const environmentValues = codexPrivacyEnvironment({ env: effectiveEnv, prepared: effectiveAccount, artifact });
    if (!inspectionOnly && !modelOnly) worktree = await prepareCodexWorktree({ parsedArgs, nativeInputs, artifact, prepared: effectiveAccount,
      env: environmentValues, managed, operate: worktreeOperation });
    if (worktree) parsedArgs = worktree.parsedArgs;
    const effectiveInputs = (inspectionOnly || modelOnly) ? null : await nativeInputs({ artifact, prepared: effectiveAccount, parsedArgs,
      env: environmentValues, managed, ownedAppServer });
    if (!inspectionOnly && !modelOnly && effectiveInputs.mcp_store !== "file") {
      throw new Error('AIM keeps Codex MCP credentials out of the OS keychain and requires mcp_oauth_credentials_store="file". Remove the conflicting command-line or administrator setting before starting Codex.');
    }
    if (!budget && effectiveInputs?.database_roots?.some(root => codexBudgetHomeLabel(homeDir, root) !== null)) {
      throw new Error(CODEX_BUDGET_THREAD_BOUNDARY);
    }
    const worktreeDatabases = worktree ? codexWorktreeDatabases(effectiveInputs) : null;
    const inputs = (inspectionOnly || modelOnly)
      ? { cwd: effectiveCwd, writes: modelOnlySessions ? [codexCanonicalPath(modelOnlySessions)] : [], reads: [], databases: [] }
      : resolveInputs({ prepared: effectiveAccount, parsedArgs, homeDir, env: environmentValues,
        managedFiles: managed.files, effectiveInputs });
    environmentFd = stageLaunchEnvironment(environmentValues, scratch);
    // Only the private view directory is admitted. Its ordinary permissions
    // mirror source replaceability and can recover within this session; an
    // initially read-only source must not leave a permanent native read grant.
    const writes = [...new Set([...inputs.writes, ...entries.map(entry => codexCanonicalPath(path.dirname(entry.view)))])];
    const reads = [...new Set([...inputs.reads, ...artifact.readPaths])];
    const databases = [...new Set(inputs.databases)];
    const denied = [...new Set([
      codexCanonicalPath(path.join(account.sharedHome, "secrets", "codex_auth.age")),
      codexCanonicalPath(path.join(account.codexHome, "secrets", "codex_auth.age")),
      codexCanonicalPath(path.join(effectiveAccount.codexHome, "secrets", "codex_auth.age")),
    ])];
    // Doctor reads the desktop installation ID outside CODEX_HOME. An explicit
    // project/import grant must not turn that automatic identity read back on.
    if (process.platform === "darwin") for (const root of new Set([homeDir, env.HOME || homeDir])) {
      denied.push(codexCanonicalPath(path.join(root, "Library/Application Support/com.openai.codex/production-appcast-bootstrap.json")));
    }
    const nativeArgs = ["v1", fs.realpathSync(effectiveAccount.accountRoot), fs.realpathSync(effectiveAccount.codexHome), scratch, "3",
      String(writes.length), ...writes, String(reads.length), ...reads, String(databases.length), ...databases,
      String(denied.length), ...denied, "--", ...parsedArgs.args];
    let closed = false, startedAt, endedAt;
    return { command: artifact.launcher, args: nativeArgs, artifact, prepared: effectiveAccount, entries, inputs, parsedArgs,
      defaultApprovalPolicy, environment: environmentValues, environmentFd,
      // A privileged entry receives only fixed bootstrap variables. All user
      // tool environment crosses the unlinked descriptor after policy entry.
      // Keep original process cwd for native argument semantics. A requested
      // worktree has already been created and receives absolute -C/add-dir.
      env: { PATH: "/usr/bin:/bin" }, cwd: modelOnly ? effectiveCwd : parsedArgs.processCwd,
      beforeSpawn() { startedAt = new Date().toISOString(); },
      childClosed() { endedAt = new Date().toISOString(); },
      flushSettings: async () => supervisor?.flush(),
      flushSkills: () => skillsSupervisor?.flush(),
      closeEnvironment() { if (environmentFd !== undefined) { fs.closeSync(environmentFd); environmentFd = undefined; } },
      async close() {
        if (closed) return; closed = true;
        releaseDeliverySkill?.();
        if (environmentFd !== undefined) { fs.closeSync(environmentFd); environmentFd = undefined; }
        if (worktree && startedAt && endedAt) await finishCodexWorktree({ worktree, nativeInputs, artifact,
          prepared: effectiveAccount, parsedArgs, env: environmentValues, managed, databases: worktreeDatabases,
          startedAt, endedAt, onNotice });
        else if (worktree) { try { onNotice(`Codex kept the worktree at ${worktree.checkout.root}.`); } catch {} }
        skillsSupervisor?.close();
        await supervisor?.close();
        if (modelOnlyCodexHome) fs.rmSync(modelOnlyCodexHome, { recursive: true, force: true });
        if (modelOnly) {
          fs.rmSync(scratch, { recursive: true, force: true });
        } else {
          // Environment staging is independent of native/tool temporary files.
          try { fs.rmdirSync(scratch); } catch (error) { if (!["ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
        }
      },
    };
  } catch (error) {
    releaseDeliverySkill?.();
    if (environmentFd !== undefined) fs.closeSync(environmentFd);
    skillsSupervisor?.close();
    if (supervisor) await supervisor.close().catch(() => {});
    if (modelOnlyCodexHome) fs.rmSync(modelOnlyCodexHome, { recursive: true, force: true });
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true }); // No child has been started.
    if (worktree) error.message += ` The worktree was kept at ${worktree.checkout.root}.`;
    throw error;
  }
}
