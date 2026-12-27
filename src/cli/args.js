import {
  DEFAULT_CLAUDE_FABLE_MODEL,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CLAUDE_SONNET_MODEL,
  isClaudeModelPreset,
} from "../core/constants.js";

export const CLAUDE_OPUS_RUN_PRESET_ARGS = Object.freeze([
  "--dangerously-skip-permissions",
  "--model",
  "opus",
  "--effort",
  "xhigh",
]);

export const CLAUDE_FABLE_RUN_PRESET_ARGS = Object.freeze([
  "--dangerously-skip-permissions",
  "--model",
  DEFAULT_CLAUDE_FABLE_MODEL,
  "--effort",
  "xhigh",
]);

export const CLAUDE_SONNET_RUN_PRESET_ARGS = Object.freeze([
  "--dangerously-skip-permissions",
  "--model",
  DEFAULT_CLAUDE_SONNET_MODEL,
  "--effort",
  "xhigh",
]);

export function claudeRunPresetArgs(value) {
  if (value === "opus") return CLAUDE_OPUS_RUN_PRESET_ARGS;
  if (value === "fable") return CLAUDE_FABLE_RUN_PRESET_ARGS;
  if (value === "sonnet") return CLAUDE_SONNET_RUN_PRESET_ARGS;
  return null;
}

export function isPodMember(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(value);
}

function expandClaudeRunPreset(argv) {
  if (argv.length === 2 && argv[0] === "claude" && argv[1] === "run") {
    argv = [...argv, DEFAULT_CLAUDE_MODEL];
  }
  if (argv[0] !== "claude" || argv[1] !== "run" || !argv[2]) {
    return { argv, autoSelect: false, autoSelectPreset: null };
  }
  let cursor = 2;
  let hasMember = false;
  while (cursor < argv.length && ["--model-only", "--no-mcp", "--member"].includes(argv[cursor])) {
    const memberFlag = argv[cursor] === "--member";
    hasMember ||= memberFlag;
    cursor += memberFlag ? 2 : 1;
  }
  if (!argv[cursor]) {
    return { argv, autoSelect: false, autoSelectPreset: null };
  }
  let presetIndex = cursor + 1;
  while (argv[presetIndex] === "--member" && argv[presetIndex + 1]) presetIndex += 2;
  const explicitPresetArgs = claudeRunPresetArgs(argv[presetIndex]);
  const autoPresetArgs = explicitPresetArgs || hasMember || argv[cursor + 1] === "--member" ? null : claudeRunPresetArgs(argv[cursor]);
  const presetArgs = explicitPresetArgs ?? autoPresetArgs;
  if (!presetArgs) return { argv, autoSelect: false, autoSelectPreset: null };
  const prefixLength = autoPresetArgs ? cursor : presetIndex;
  const tailIndex = autoPresetArgs ? cursor + 1 : presetIndex + 1;
  const tail = argv.slice(tailIndex);
  const trailingAimFlags = [];
  let passthroughStart = 0;
  while (passthroughStart < tail.length && ["--model-only", "--no-mcp", "--member"].includes(tail[passthroughStart])) {
    const count = tail[passthroughStart] === "--member" && tail[passthroughStart + 1] !== "--" ? 2 : 1;
    trailingAimFlags.push(...tail.slice(passthroughStart, passthroughStart + count));
    passthroughStart += count;
  }
  const rest = tail.slice(passthroughStart);
  const passthroughTail = rest[0] === "--" ? rest.slice(1) : rest;
  const hasExplicitEffort = passthroughTail.some(
    arg => arg === "--effort" || arg.startsWith("--effort="),
  );
  const effectivePresetArgs = [];
  for (let i = 0; i < presetArgs.length; i++) {
    if (hasExplicitEffort && presetArgs[i] === "--effort") {
      i += 1; // skip preset effort value when caller specifies --effort
      continue;
    }
    effectivePresetArgs.push(presetArgs[i]);
  }
  return {
    argv: [...argv.slice(0, prefixLength), ...trailingAimFlags, "--", ...effectivePresetArgs, ...passthroughTail],
    autoSelect: Boolean(autoPresetArgs),
    autoSelectPreset: autoPresetArgs ? argv[cursor] : null,
  };
}

function requireCodexResumeFresh(argv) {
  if (argv[0] !== "codex" || argv[1] !== "resume-fresh") {
    throw new Error("Unknown option: this flag is only valid for `aim codex resume-fresh`.");
  }
}

const API_KEY_ADD_OPTIONS = new Map([
  ["--budget", "apiKeyBudget"],
  ["--workspace", "apiKeyWorkspace"],
  ["--project", "apiKeyProject"],
  ["--billing-account", "apiKeyBillingAccount"],
  ["--google-account", "apiKeyGoogleAccount"],
  ["--browser-profile", "apiKeyBrowserProfile"],
  ["--start-date", "apiKeyStartDate"],
  ["--provider-limit", "apiKeyProviderLimit"],
  ["--currency", "apiKeyCurrency"],
]);

export function parseArgs(argv) {
  const expandedClaudeRun = expandClaudeRunPreset(argv);
  argv = expandedClaudeRun.argv;
  const opts = {
    home: undefined,
    url: undefined,
    keyPrefix: undefined,
    primaryHost: undefined,
    transport: undefined,
    provider: undefined,
    codex: undefined,
    claude: undefined,
    grok: undefined,
    replaceNativeAuth: false,
    mode: undefined,
    seedFromOpenclaw: undefined,
    userDataDir: undefined,
    profile: undefined,
    session: undefined,
    authFile: undefined,
    inFile: undefined,
    outFile: undefined,
    sourceHome: undefined,
    sourceConfigDir: undefined,
    key: undefined,
    tier: undefined,
    subscription: undefined,
    notes: undefined,
    manualCallbackStdio: false,
    json: false,
    compact: false,
    accounts: false,
    allAccounts: false,
    help: false,
    once: false,
    fresh: false,
    verbose: false,
    confirm: false,
    intervalSeconds: undefined,
    rotateBelowWeeklyRemainingPct: undefined,
    primeResumeRotate: false,
    routineManual: false,
    port: undefined,
    bind: undefined,
    stdio: false,
    pool: undefined,
    claudeAutoSelect: expandedClaudeRun.autoSelect,
    claudeAutoSelectPreset: expandedClaudeRun.autoSelectPreset,
    claudeMember: undefined,
    codexMember: undefined,
    claudeResumeAccountLabel: undefined,
    claudeResumeSwitchAccountPreset: undefined,
    claudeResumeCwd: undefined,
    codexResumeFreshLast: false,
    codexResumeFreshDryRun: false,
    codexResumeFreshArchiveSource: false,
    codexResumeFreshNoGoal: false,
    codexResumeFreshKeepReasoning: false,
    codexResumeFreshDropCompaction: false,
    codexResumeFreshMaxCopyMb: undefined,
    modelOnly: false,
    agySubscriptionOnly: false,
    noMcp: false,
    afterDoubleDash: [],
  };
  const positional = [];
  let clusterStatus = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      opts.afterDoubleDash = argv.slice(i + 1);
      break;
    }
    if (positional[0] === "keys" && arg.startsWith("-") && !["--home", "--json", "--help", "-h"].includes(arg)) {
      if (positional[1] === "add" && arg === "--may-go-past") {
        opts.apiKeyMayGoPast = true;
        continue;
      }
      const option = positional[1] === "add" ? API_KEY_ADD_OPTIONS.get(arg) : null;
      if (!option) throw new Error("Unknown option for `aim keys`. Supply API keys through stdin.");
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value.`);
      opts[option] = value;
      i += 1;
      continue;
    }
    if (arg === "--home") {
      opts.home = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--url") {
      opts.url = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--key-prefix") {
      opts.keyPrefix = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--primary-host") {
      opts.primaryHost = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--transport") {
      opts.transport = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--provider") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--provider requires a provider id.");
      }
      opts.provider = value;
      i += 1;
      continue;
    }
    if (arg === "--codex" || arg === "--claude" || arg === "--grok") {
      if ((argv[0] !== "pi" && argv[0] !== "prime") || argv[1] !== "use") {
        throw new Error(`Unknown option: ${arg}`);
      }
      if (arg === "--grok" && argv[0] !== "prime") {
        throw new Error("Unknown option: --grok");
      }
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(
          arg === "--codex"
            ? "--codex requires auto, an exact label, or off."
            : arg === "--claude"
              ? "--claude requires fable, opus, sonnet, an exact label, or off."
              : "--grok requires auto, an exact label, or off.",
        );
      }
      if (arg === "--codex") opts.codex = value;
      else if (arg === "--claude") opts.claude = value;
      else opts.grok = value;
      i += 1;
      continue;
    }
    if (arg === "--mode") {
      opts.mode = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--seed-from-openclaw") {
      opts.seedFromOpenclaw = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--user-data-dir") {
      opts.userDataDir = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--profile-directory") {
      opts.profileDirectory = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--profile") {
      opts.profile = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--session") {
      opts.session = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--auth-file") {
      opts.authFile = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--in") {
      opts.inFile = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--out") {
      opts.outFile = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--source-home") {
      opts.sourceHome = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--source-config-dir") {
      opts.sourceConfigDir = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--key") {
      opts.key = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--tier") {
      opts.tier = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--subscription") {
      opts.subscription = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--notes") {
      opts.notes = argv[i + 1];
      i += 1;
      continue;
    }
    const claudeLogin = positional[0] === "claude" && positional[1] === "login";
    const figmaLogin = positional[0] === "claude" && positional[1] === "figma" && positional[2] === "login";
    if ((arg === "--proxy" && claudeLogin) || (arg === "--email" && (claudeLogin || figmaLogin))) {
      const value=argv[i+1];
      if(!value || value.startsWith("--")) throw new Error(`${arg} requires a value.`);
      if(arg === "--proxy") opts.claudeLoginProxyRef=value;
      else opts.claudeLoginEmail=value;
      i+=1;continue;
    }
    if (arg === "--manual-callback-stdio") {
      opts.manualCallbackStdio = true;
      continue;
    }
    if (arg === "--manual") {
      if (argv[0] !== "routine" || argv[1] !== "run") {
        throw new Error("Unknown option: --manual");
      }
      opts.routineManual = true;
      continue;
    }
    if (arg === "--member" && ["claude", "codex"].includes(positional[0]) && ["run", "resume"].includes(positional[1])) {
      const value = argv[i + 1];
      if (!isPodMember(value)) throw new Error("--member requires <pod>/<member>.");
      const option = positional[0] === "claude" ? "claudeMember" : "codexMember";
      if (opts[option]) throw new Error("Pass --member only once.");
      opts[option] = value;
      i += 1;
      continue;
    }
    if (arg === "--subscription-only") {
      if (positional[0] !== "agy" || !["status", "run", "resume"].includes(positional[1])) {
        throw new Error("--subscription-only requires `aim agy status`, `run`, or `resume`.");
      }
      opts.agySubscriptionOnly = true;
      continue;
    }
    if (arg === "--model-only") {
      if (!["claude", "codex", "agy"].includes(argv[0]) || argv[1] !== "run") {
        throw new Error("Unknown option: --model-only is only valid for `aim claude run`, `aim codex run`, or `aim agy run`.");
      }
      opts.modelOnly = true;
      continue;
    }
    if (arg === "--no-mcp") {
      if (!["claude", "codex"].includes(argv[0]) || argv[1] !== "run") {
        throw new Error("Unknown option: --no-mcp is only valid for `aim claude run` or `aim codex run`.");
      }
      opts.noMcp = true;
      continue;
    }
    if (arg === "--port" || arg === "--bind") {
      if (argv[0] !== "mcp" && !(arg === "--port" && figmaLogin)) {
        throw new Error(`Unknown option: ${arg}`);
      }
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(arg === "--port" ? "--port requires a TCP port." : "--bind requires an IP address.");
      }
      if (arg === "--port") opts.port = value;
      else opts.bind = value;
      i += 1;
      continue;
    }
    if (arg === "--stdio") {
      if (argv[0] !== "mcp") {
        throw new Error("Unknown option: --stdio");
      }
      opts.stdio = true;
      continue;
    }
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (arg === "--compact") {
      opts.compact = true;
      continue;
    }
    if (arg === "--cluster" && argv[0] === "status") {
      clusterStatus = true;
      continue;
    }
    if (arg === "--record-pace" && argv[0] === "cluster" && argv[1] === "status") {
      opts.recordPace = true;
      continue;
    }
    if (arg === "--all-accounts") {
      if (argv[0] !== "status") throw new Error("Unknown option: --all-accounts");
      opts.allAccounts = true;
      continue;
    }
    if (arg === "--refresh-codex" && (argv[0] === "status" || (argv[0] === "cluster" && argv[1] === "status"))) {
      const target = argv[i + 1];
      if (opts.refreshCodex || !/^[a-z0-9][a-z0-9_.-]{0,127}(?:\/[a-z0-9][a-z0-9_.-]{0,127})?$/i.test(target ?? "")) {
        throw new Error("--refresh-codex requires one account label, with a fleet host for cluster status.");
      }
      opts.refreshCodex = target;
      i += 1;
      continue;
    }
    if (arg === "--accounts") {
      opts.accounts = true;
      continue;
    }
    if (arg === "--assignments") {
      opts.assignments = true;
      continue;
    }
    if (arg === "--pool") {
      opts.pool = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--once") {
      opts.once = true;
      continue;
    }
    if (arg === "--fresh") {
      opts.fresh = true;
      continue;
    }
    if (arg === "--verbose") {
      if (argv[0] !== "claude" || (argv[1] !== "status" && argv[1] !== "usage")) {
        throw new Error("Unknown option: --verbose");
      }
      opts.verbose = true;
      continue;
    }
    if (arg === "--to" && argv[0] === "agy" && argv[1] === "resume-fresh") {
      if (opts.agyDestination || !argv[i + 1] || argv[i + 1].startsWith("-")) throw new Error("--to requires one destination account label.");
      opts.agyDestination = argv[++i];
      continue;
    }
    if (arg === "--account") {
      if (argv[0] !== "claude" || argv[1] !== "resume") {
        throw new Error("Unknown option: --account");
      }
      const label = argv[i + 1];
      if (!label || label.startsWith("--")) {
        throw new Error("--account requires a Claude account label.");
      }
      opts.claudeResumeAccountLabel = label;
      i += 1;
      continue;
    }
    if (arg === "--switch-account") {
      if (argv[0] !== "claude" || argv[1] !== "resume") {
        throw new Error("Unknown option: --switch-account");
      }
      const preset = argv[i + 1];
      if (!isClaudeModelPreset(preset)) {
        throw new Error("--switch-account requires fable, opus, or sonnet.");
      }
      opts.claudeResumeSwitchAccountPreset = preset;
      i += 1;
      continue;
    }
    if (arg === "--cwd") {
      if (argv[0] !== "claude" || argv[1] !== "resume") {
        throw new Error("--cwd is only supported for `aim claude resume`.");
      }
      const dir = argv[i + 1];
      if (!dir || dir.startsWith("--")) {
        throw new Error("--cwd requires a directory path.");
      }
      opts.claudeResumeCwd = dir;
      i += 1;
      continue;
    }
    if (arg === "--last") {
      requireCodexResumeFresh(argv);
      opts.codexResumeFreshLast = true;
      continue;
    }
    if (arg === "--dry-run") {
      requireCodexResumeFresh(argv);
      opts.codexResumeFreshDryRun = true;
      continue;
    }
    if (arg === "--archive-source") {
      requireCodexResumeFresh(argv);
      opts.codexResumeFreshArchiveSource = true;
      continue;
    }
    if (arg === "--no-goal") {
      requireCodexResumeFresh(argv);
      opts.codexResumeFreshNoGoal = true;
      continue;
    }
    if (arg === "--keep-reasoning") {
      requireCodexResumeFresh(argv);
      opts.codexResumeFreshKeepReasoning = true;
      continue;
    }
    if (arg === "--drop-compaction") {
      requireCodexResumeFresh(argv);
      opts.codexResumeFreshDropCompaction = true;
      continue;
    }
    if (arg === "--max-copy-mb") {
      requireCodexResumeFresh(argv);
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--max-copy-mb requires a size in MiB.");
      }
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error("--max-copy-mb requires a positive number of MiB.");
      }
      opts.codexResumeFreshMaxCopyMb = parsed;
      i += 1;
      continue;
    }
    if (arg === "--confirm") {
      opts.confirm = true;
      continue;
    }
    if (arg === "--interval-seconds") {
      opts.intervalSeconds = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--rotate-below-weekly-remaining-pct" || arg === "--rotate-below-5h-remaining-pct") {
      opts.rotateBelowWeeklyRemainingPct = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--rotate" && argv[0] === "prime" && argv[1] === "resume") {
      opts.primeResumeRotate = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      continue;
    }
    if (
      arg.startsWith("-")
      && argv[0] === "claude"
      && (argv[1] === "run" || argv[1] === "resume")
    ) {
      opts.afterDoubleDash = argv.slice(i);
      break;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }

  if (clusterStatus) {
    if (positional.length !== 1) throw new Error("Usage: aim status --cluster");
    return { opts, positional: ["cluster", "status"] };
  }
  return { opts, positional };
}
