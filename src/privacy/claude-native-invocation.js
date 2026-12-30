import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeWorkingDirectories } from "./claude-working-directories.js";
import { captureHelperLaunch, writeSessionOwner } from "../session-owner.js";
import { captureLaunch, CLAUDE_LAUNCH_EVIDENCE, PROBE_ATTEMPT_ID, REMOTE_LAUNCH_CONTEXT } from "../launch-evidence.js";
import { admitClaudeArtifact } from "./claude-artifacts.js";
import { readClaudeActiveAppState } from "./claude-state-source.js";
import { assertClaudeBudgetHome, assertClaudeBudgetSettings, assertClaudeIndividualOAuth, claudeBudgetProviderEnvironment,
  claudeStoredOAuthEnvironment, cleanClaudeRootEnvironment } from "./claude-provider-admission.js";
import { CLAUDE_MODEL_DEFAULTS } from "../core/constants.js";
import { composeClaudePrivacySettings, ClaudePrivacySettingsError, inspectClaudeArguments } from "./claude-settings.js";
import { stageClaudeSettingsSnapshot, claudeArgsWithSettingsSnapshot } from "./claude-settings-handoff.js";
import { inspectClaudeManagedPolicy } from "./claude-managed-policy.js";
import { validateClaudeSettingsSnapshot } from "./claude-settings-validation-runner.js";
import { retainClaudeLaunchFiles } from "./claude-launch-retention.js";
import { claudeNativeSettingsFiles, nativeClaudeHeaderSourceAccepted, readClaudeNativeSettingsSource,
  resolveClaudeSessionHeaders, pinClaudeSessionHeaders } from "./claude-session-headers.js";
import { readClaudeLaunchState, stageClaudeLaunchEnvironment, buildClaudePrivacyEnvironment, resolveClaudeTaskReadRoots, resolveClaudeConfiguredInputs, resolveClaudeUpdateRoots } from "./claude-launch-inputs.js";
import { withClaudeNativeStateLocks } from "../credentials/claude-native-state-lock.js";
import { writeJsonFileIfChanged } from "../io/json-store.js";
import { ANTHROPIC_API_PROVIDER } from "../core/constants.js";
import { normalizeApiKey } from "../providers/api-budget.js";
import { inheritClaudeProjectConsent } from "../targets/claude-project-consent.js";

const fail = reason => { throw new ClaudePrivacySettingsError(reason); };

const MODEL_ONLY_STRIP_VALUE_FLAGS = new Set([
  "--mcp-config", "--plugin-dir", "--plugin-dir-no-mcp", "--add-dir",
  "--setting-sources", "--tools", "--allowedTools", "--allowed-tools",
]);
const MODEL_ONLY_STRIP_BOOL_FLAGS = new Set([
  "--strict-mcp-config", "--disable-slash-commands",
]);

function modelOnlyClaudeArgs(args) {
  const cleaned = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      cleaned.push(...args.slice(i));
      break;
    }
    if (MODEL_ONLY_STRIP_BOOL_FLAGS.has(arg)) continue;
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (MODEL_ONLY_STRIP_VALUE_FLAGS.has(flag)) {
      if (eq === -1) i += 1;
      continue;
    }
    cleaned.push(arg);
  }
  return [
    "--tools", "",
    "--strict-mcp-config",
    "--mcp-config", '{"mcpServers":{}}',
    "--setting-sources", "",
    "--disable-slash-commands",
    ...cleaned,
  ];
}

async function approveBudgetApiKey({ configDir, apiKey, userHomeDir, cwd, modelOnly }) {
  const appStatePath = path.join(configDir, ".claude.json");
  return await withClaudeNativeStateLocks({ configDir, appStatePath }, () => {
    const { state, legacy } = readClaudeActiveAppState({ configDir });
    if (legacy) fail("the Claude budget home uses a legacy app-state file");
    const credentialDocument = readClaudeLaunchState(path.join(configDir, ".credentials.json"), { optional: true });
    assertClaudeBudgetHome({ credentialDocument, appState: state });
    for (const file of ["settings.json", "cowork_settings.json"]) {
      assertClaudeBudgetSettings(readClaudeLaunchState(path.join(configDir, file), { optional: true }));
    }
    // Reviewed Claude Code 2.1.334 compares trim().slice(-20) against
    // customApiKeyResponses.approved for interactive environment keys.
    const suffix = apiKey.slice(-20);
    const responses = state.customApiKeyResponses ?? {};
    const approved = Array.isArray(responses.approved) ? responses.approved : [];
    const rejected = Array.isArray(responses.rejected) ? responses.rejected : [];
    if (!approved.includes(suffix) || rejected.includes(suffix)) {
      state.customApiKeyResponses = {
        approved: [...new Set([...approved, suffix])],
        rejected: rejected.filter(value => value !== suffix),
      };
      writeJsonFileIfChanged(appStatePath, state, { mode: 0o600 });
    }
    if (modelOnly) return state;
    inheritClaudeProjectConsent({ userHomeDir, configDir, cwd });
    return readClaudeActiveAppState({ configDir }).state;
  });
}

/** Assemble the same admitted native entry for interactive, unattended and
 * maintenance launches. Call under the existing account guard, after credential
 * reconciliation. Route setup remains outside this function and must complete
 * before the returned invocation executes. The isolated doctor has no auth or
 * network, even when the eventual account is ordinary (T02/T07/T08/T18).
 *
 * Read/update roots come from the pinned build's reviewed path inventory, not
 * arbitrary inherited environment. Native entry independently canonicalizes
 * them and fixes its vendor target; the caller cannot choose a payload image.
 */
export async function prepareClaudeNativeInvocation({
  preparedLaunch, args, env, cwd, readRoots, updateRoots,
  workingDirectories = claudeWorkingDirectories,
  expectedIdentity, budgetApiKey, requiredHooks = {},
  modelOnly = false, serviceName, launchKind, continuationOf,
  stdoutIsTTY = Boolean(process.stdout.isTTY),
  admitArtifact = admitClaudeArtifact, inspectManagedPolicy = inspectClaudeManagedPolicy,
  validateSnapshot = validateClaudeSettingsSnapshot,
  validateHeaderSource = nativeClaudeHeaderSourceAccepted,
} = {}) {
  // Privacy is independent of assigned routing, including callers retaining
  // the old protectedAccount:false argument during an upgrade.
  const protectedAccount = true;
  let scratch, snapshot, environmentFd, retention, started = false, executableAliases = [];
  try {
    if (!preparedLaunch || !path.isAbsolute(cwd ?? "")
      || (readRoots !== undefined && !Array.isArray(readRoots)) || (updateRoots !== undefined && !Array.isArray(updateRoots))
      || [...(readRoots ?? []), ...(updateRoots ?? [])].some(file => !path.isAbsolute(file)) || (readRoots?.length ?? 0) > 256 || (updateRoots?.length ?? 0) > 256) {
      fail("the native privacy launch inputs are incomplete");
    }
    const artifact = admitArtifact({ selectedCommand: preparedLaunch.command,
      pinnedArtifactSet: env.AIMGR_CLAUDE_ARTIFACT_SET });
    // The admitted policy bytes are immutable and included in the artifact
    // digest. Identity is never discovered by executing an unapproved binary.
    const policy = JSON.parse(fs.readFileSync(artifact.policy, "utf8"));
    if (policy.schema !== 1 || policy.platform !== process.platform || policy.arch !== process.arch
      || policy.version !== artifact.version || !/^[a-f0-9]{12}$/.test(policy.vendorCommit ?? "")) fail("the approved native validation identity is missing");
    // Lock the reviewed Claude/helper/policy bytes, not the user's OS release.
    // testedKernelRelease records the test environment only: requiring equality
    // would force unrelated OS upgrades across machines with active work. The
    // fixed native entry must still apply its policy successfully before Claude
    // executes; an actual enforcement failure has no unsandboxed fallback.
    const configDir = fs.realpathSync(preparedLaunch.configDir);
    const budgetAccount = budgetApiKey !== undefined;
    let appState;
    let identity;
    if (budgetAccount) {
      if (preparedLaunch.loginStaging || expectedIdentity) fail("the Claude budget launch requires its own account home");
      budgetApiKey = normalizeApiKey(budgetApiKey, ANTHROPIC_API_PROVIDER);
      env = cleanClaudeRootEnvironment(env);
      appState = await approveBudgetApiKey({ configDir, apiKey: budgetApiKey, userHomeDir: preparedLaunch.userHomeDir, cwd, modelOnly });
    } else {
      appState = readClaudeActiveAppState({ configDir }).state;
    }
    if (!budgetAccount && !preparedLaunch.loginStaging) {
      const credentialDocument = readClaudeLaunchState(path.join(configDir, ".credentials.json"));
      identity = assertClaudeIndividualOAuth({ credentialDocument, appState,
        accountUuid: expectedIdentity?.accountUuid ?? appState.oauthAccount?.accountUuid,
        organizationUuid: expectedIdentity?.organizationUuid ?? appState.oauthAccount?.organizationUuid });
    }
    // Preserve the ORIGINAL inline-settings origin before choosing a private
    // runtime scratch. Reusing the cleaned validator env changes permission
    // anchors for relative native sandbox/read rules (T15).
    const nativeTempDirectory = path.resolve(cwd, env.CLAUDE_CODE_TMPDIR || os.tmpdir(), `claude-${process.getuid()}`);
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(configDir, ".aim-private-runtime-")));
    fs.chmodSync(scratch, 0o700);
    let effectiveCwd = cwd;
    let effectiveArgs = args;
    let effectiveRequiredHooks = requiredHooks;
    let defaultFlagSettings = {};
    let modelOnlySessionId;
    if (modelOnly) {
      // Claude files each session under its working directory's name. One empty
      // directory per account keeps these runs together under projects/.
      effectiveCwd = path.join(configDir, "model-only");
      fs.mkdirSync(effectiveCwd, { recursive: true, mode: 0o700 });
      effectiveArgs = modelOnlyClaudeArgs(args);
      // Hooks are off, so SessionStart can't record whose run this is. Choose
      // the ID here and record the owner once the run has started.
      const { options, optionValues } = inspectClaudeArguments(args);
      if (!options.some(option => ["--no-session-persistence", "-c", "--continue", "-r", "--resume", "--fork-session"].includes(option))) {
        modelOnlySessionId = optionValues["--session-id"]?.at(-1);
        if (!modelOnlySessionId) {
          modelOnlySessionId = randomUUID();
          effectiveArgs = ["--session-id", modelOnlySessionId, ...effectiveArgs];
        }
      }
      effectiveRequiredHooks = {};
      defaultFlagSettings = {
        disableAllHooks: true,
        enabledPlugins: {},
        enableAllProjectMcpServers: false,
      };
    }
    const emptyProfiles = path.join(scratch, "profiles");
    fs.mkdirSync(emptyProfiles, { mode: 0o500 });
    const providerEnvironment = budgetAccount ? claudeBudgetProviderEnvironment({ emptyProfiles })
      : claudeStoredOAuthEnvironment({ emptyProfiles, subscriptionType: identity?.subscriptionType });
    // Every session, a one-answer run too, deletes the chats in its account's folder that nobody used for this
    // many days: 30, unless told. So the user's own choice in ~/.claude/settings.json goes with every launch.
    const chatDays = preparedLaunch.userHomeDir
      ? readClaudeNativeSettingsSource(path.join(preparedLaunch.userHomeDir, ".claude", "settings.json"))?.cleanupPeriodDays
      : undefined;
    const composition = composeClaudePrivacySettings({
      args: effectiveArgs, cwd: effectiveCwd, protectedAccount, chatDays,
      defaultFlagSettings, requiredHooks: effectiveRequiredHooks, nativeTempDirectory, providerEnvironment,
    });
    if (budgetAccount) {
      assertClaudeBudgetSettings(composition.settings);
      for (const file of claudeNativeSettingsFiles({ parsed: inspectClaudeArguments(effectiveArgs), cwd: effectiveCwd,
        configDir, userHomeDir: preparedLaunch.userHomeDir, env, stdoutIsTTY })) {
        const settings = readClaudeNativeSettingsSource(file);
        assertClaudeBudgetSettings({ env: settings?.env });
      }
    }
    const validation = { expected: { version: artifact.version, commit: policy.vendorCommit,
      platform: process.platform, arch: process.arch, entrypoint: artifact.command },
    nativeLauncher: artifact.launcher, scratchParent: scratch };
    providerEnvironment.ANTHROPIC_CUSTOM_HEADERS = await resolveClaudeSessionHeaders({ args: effectiveArgs, cwd: effectiveCwd, configDir,
      userHomeDir: preparedLaunch.userHomeDir, composition, env, appState, stdoutIsTTY,
      sourceAccepted: source => validateHeaderSource(source, validation) });
    pinClaudeSessionHeaders(composition, providerEnvironment.ANTHROPIC_CUSTOM_HEADERS);
    const managedPolicy = inspectManagedPolicy({ protectedAccount, providerEnvironment, cwd: effectiveCwd,
      userHomeDir: preparedLaunch.userHomeDir, ...(budgetAccount ? { budgetAccount } : {}) });
    if (modelOnly) {
      readRoots = [...(managedPolicy.tlsReadPaths ?? [])];
      updateRoots = [];
    } else if (readRoots === undefined) {
      const task = resolveClaudeConfiguredInputs({ args: effectiveArgs, cwd: effectiveCwd, configDir, userHomeDir: preparedLaunch.userHomeDir,
        composition, env, appState, stdoutIsTTY, loginStaging: preparedLaunch.loginStaging });
      executableAliases = task.executableAliases ?? [];
      task.taskFiles.push(...(managedPolicy.tlsReadPaths ?? []));
      const sharedMemoryDirectory = path.join(preparedLaunch.userHomeDir, ".claude/projects");
      fs.mkdirSync(sharedMemoryDirectory, { recursive: true, mode: 0o700 });
      readRoots = resolveClaudeTaskReadRoots({ ...task, userHomeDir: preparedLaunch.userHomeDir,
        configDir, appState, sharedMemoryDirectory,
        workingDirectories: workingDirectories({ homeDir: preparedLaunch.userHomeDir, env, accountRoot: path.dirname(configDir) }),
        userPluginDirs: [...task.userPluginDirs, ...(preparedLaunch.userPluginDirs ?? [])] });
    }
    updateRoots ??= resolveClaudeUpdateRoots({ userHomeDir: preparedLaunch.userHomeDir, env, cwd: effectiveCwd, vendorCommand: artifact.command });
    snapshot = stageClaudeSettingsSnapshot(composition);
    await validateSnapshot({ ...validation, snapshot, managedPolicy });
    const defaults = preparedLaunch.loginStaging ? {} : CLAUDE_MODEL_DEFAULTS;
    const environment = buildClaudePrivacyEnvironment({ env: { ...defaults, ...env, ...providerEnvironment }, protectedAccount,
      artifactSet: artifact.artifactSet, emptyProfiles, scratch });
    if (budgetAccount) environment.ANTHROPIC_API_KEY = budgetApiKey;
    // Nested AIM must resolve the pinned immutable Claude, not an old user
    // installation whose update/cache reads are deliberately denied below.
    // This changes only the child environment; preserve every existing PATH
    // entry for builds/MCP. Native live PATH settings remain live, and an
    // explicit different selection must still pass ordinary artifact checks.
    environment.PATH = path.dirname(artifact.command) + (environment.PATH ? path.delimiter + environment.PATH : "");
    // SessionStart runs later. Pass the original scope only through this
    // launch's private environment, never the account's shared hook settings.
    delete environment.AIMGR_CLAUDE_LAUNCH_SCOPE;
    delete environment[REMOTE_LAUNCH_CONTEXT];
    delete environment[CLAUDE_LAUNCH_EVIDENCE];
    delete environment[PROBE_ATTEMPT_ID];
    const helperLaunch = !preparedLaunch.loginStaging && captureHelperLaunch(env, Date.now());
    if (helperLaunch) environment.AIMGR_CLAUDE_LAUNCH_SCOPE = JSON.stringify(helperLaunch);
    const parsed = inspectClaudeArguments(effectiveArgs);
    const headless = parsed.eagerPrint || parsed.options.includes("-p") || parsed.options.includes("--print");
    // On a subscription Claude stores a -p run's text for an hour, at 1.6 times the five-minute price.
    // These runs almost never pause five minutes. One that does can set CLAUDE_CODE_PROMPT_CACHE_TTL=1h.
    if (headless) environment.CLAUDE_CODE_PROMPT_CACHE_TTL ??= "5m";
    const terminal = Boolean(stdoutIsTTY && process.stdin.isTTY && !headless);
    const operation = parsed.options.includes("--fork-session") ? "fork"
      : parsed.options.some(option => ["-c", "--continue", "-r", "--resume"].includes(option)) ? "resume" : "start";
    const noPersistence = parsed.options.includes("--no-session-persistence");
    const jsonResult = headless && parsed.optionValues["--output-format"]?.at(-1) === "json";
    const launchEvidence = !preparedLaunch.loginStaging && !parsed.selectedCommand &&
      !parsed.options.some(option => ["--version", "-v", "--help", "-h"].includes(option))
      ? { configDir, persistence: !noPersistence, jsonResult,
        context: captureLaunch({ runtime: "claude", env, homeDir: preparedLaunch.userHomeDir, terminal,
          mode: serviceName ? "service" : terminal ? "interactive" : "headless", operation, serviceName, launchKind, continuationOf }) }
      : undefined;
    environmentFd = stageClaudeLaunchEnvironment(environment, scratch);
    const combinedReads = modelOnly
      ? [...new Set([...readRoots, ...(artifact.readPaths ?? [])])]
      : [...new Set([...readRoots, ...(artifact.readPaths ?? []), ...managedPolicy.resolvedReadPaths])];
    if (!modelOnly && process.platform === "darwin") {
      // Only the new immutable helper understands executable-alias entries.
      // Old approved bundles retain their original native MCP behavior; an
      // incomplete optional-server inventory must not refuse unrelated work.
      // Never replace the user's configured command or bypass build admission.
      const nativeRoots = [configDir, scratch, "/System", "/usr", "/bin", "/sbin", "/dev",
        "/Library/Apple", "/Library/Developer", "/private/etc", "/private/var/db/dyld", "/private/preboot/Cryptexes/OS"];
      const covered = file => [...combinedReads, ...nativeRoots].some(root => file === root || file.startsWith(root + path.sep));
      const needed = executableAliases.filter(file => !covered(file));
      if (policy.mcpExecutableAliases === true) combinedReads.push(...new Set(needed));
    }
    if (combinedReads.length > 256) fail("the task and machine read roots exceed native policy capacity");
    snapshot.assertUnchanged();
    retention = retainClaudeLaunchFiles({ configDir, settings: snapshot.file, scratch });
    const nativeArgs = ["v1", "protected", configDir,
      fs.realpathSync(snapshot.file), scratch, "3", String(combinedReads.length), ...combinedReads,
      String(updateRoots.length), ...updateRoots, "--", ...claudeArgsWithSettingsSnapshot(effectiveArgs, snapshot)];
    return Object.freeze({ command: artifact.launcher, args: Object.freeze(nativeArgs),
      cwd: effectiveCwd,
      vendorCommand: artifact.command, artifact, environment, environmentFd, launchEvidence,
      // Caller closes its FD immediately after spawn; the supervisor holds
      // its inherited copy and passes it as fd3 only to the fixed native entry.
      closeEnvironment() { if (environmentFd !== undefined) { fs.closeSync(environmentFd); environmentFd = undefined; } },
      markStarted() {
        started = true;
        if (!modelOnlySessionId) return;
        try {
          writeSessionOwner({ homeDir: preparedLaunch.userHomeDir, runtime: "claude", sessionId: modelOnlySessionId,
            cwd: effectiveCwd, env: environment, helperLaunch, claudeStartup: true });
        } catch { /* Ownership collection must not interrupt Claude. */ }
      },
      disposeBeforeStart() {
        if (environmentFd !== undefined) { fs.closeSync(environmentFd); environmentFd = undefined; }
        if (started) return;
        snapshot.dispose(); fs.rmSync(scratch, { recursive: true, force: true }); retention.cancelBeforeStart();
      },
      // Do not delete a snapshot at foreground exit: native background owners
      // can replay --settings later. Retirement is a stopped-owner operation;
      // the account coordinator retires these only after stopped-owner proof.
      retainedPaths: Object.freeze({ settings: snapshot.file, scratch }),
    });
  } catch (error) {
    if (environmentFd !== undefined) fs.closeSync(environmentFd);
    retention?.cancelBeforeStart();
    snapshot?.dispose();
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    if (error?.code?.startsWith("AIMGR_CLAUDE_")) throw error;
    fail("the native privacy launch could not be prepared safely");
  }
}
