import path from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA_VERSION = "0.2";

export const AIMGR_CONFIG_VERSION = 1;

export const AIMGR_LOCAL_STATE_VERSION = 1;

export const AIMGR_REDIS_DEFAULT_KEY_PREFIX = "aimgr:v1:";

// Setup examples only. The real endpoint and credentials belong in private config.
export const AIMGR_REDIS_PRIMARY_URL = "rediss://default:<password>@redis.example.com:6379";

export const AIMGR_REDIS_PRIMARY_HOST = "redis.example.com";

export const AIMGR_REDIS_TRANSPORT = "tls";

export const OPENAI_CODEX_PROVIDER = "openai-codex";

export const ANTHROPIC_PROVIDER = "anthropic";

export const ANTHROPIC_API_PROVIDER = "anthropic-api";
export const OPENAI_API_PROVIDER = "openai-api";
export const GEMINI_API_PROVIDER = "gemini-api";
export const ANTHROPIC_ADMIN_PROVIDER = "anthropic-admin";
export const OPENAI_ADMIN_PROVIDER = "openai-admin";
export const API_BUDGET_PROVIDERS = Object.freeze([ANTHROPIC_API_PROVIDER, OPENAI_API_PROVIDER, GEMINI_API_PROVIDER]);
export const API_ADMIN_PROVIDERS = Object.freeze([ANTHROPIC_ADMIN_PROVIDER, OPENAI_ADMIN_PROVIDER]);

// Temporary per-launch defaults for the verified Poker Skill model rollout.
// The shared native settings and approved runtime still use vendor defaults.
const CLAUDE_FAMILY_MODEL_DEFAULTS = Object.freeze({
  ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-6",
  ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-6",
});

export function currentClaudeModel(model) {
  if (typeof model !== "string") return model;
  return model.replace(/^claude-(opus|sonnet)-5-5(?=$|\[1m\]$)/, "claude-$1-5-6");
}

export function claudeModelEnvironment(env, { includeDefaults = true } = {}) {
  const result = includeDefaults ? { ...CLAUDE_FAMILY_MODEL_DEFAULTS, ...env } : { ...env };
  for (const key of [...Object.keys(CLAUDE_FAMILY_MODEL_DEFAULTS), "ANTHROPIC_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]) {
    if (Object.hasOwn(result, key)) result[key] = currentClaudeModel(result[key]);
  }
  return result;
}

// Claude Code resolves Fable using its existing alias.
export const DEFAULT_CLAUDE_FABLE_MODEL = "fable";

export const DEFAULT_CLAUDE_SONNET_MODEL = "sonnet";

// Prime calls the provider directly and needs an exact id its own model list
// declares. Prime 0.9.5 declares Fable up to 5.1.
export const PRIME_CLAUDE_FABLE_MODEL = "claude-fable-5-1";

// Label-free `aim claude run <preset>` names. Sonnet shares the Fable-scoped
// weekly window (Anthropic reports it as `seven_day_sonnet`).
export const CLAUDE_MODEL_PRESETS = Object.freeze(["fable", "opus", "sonnet"]);

export function isClaudeModelPreset(value) {
  return CLAUDE_MODEL_PRESETS.includes(value);
}

export const SAKANA_PROVIDER = "sakana";

export const XAI_PROVIDER = "xai";

export const OPENROUTER_PROVIDER = "openrouter";

// Key-backed Prime providers hold no AIM account or OAuth label: the credential
// lives in the managed Prime model catalog, so a routine pins provider/model and
// records no AIM credential binding.
export const PRIME_KEY_BACKED_PROVIDERS = Object.freeze([OPENROUTER_PROVIDER]);

export function isPrimeKeyBackedProvider(provider) {
  return PRIME_KEY_BACKED_PROVIDERS.includes(String(provider ?? ""));
}

export const OPENCLAW_ENFORCED_CODEX_MODEL = "openai-codex/gpt-5.4";

export const OPENCLAW_ENFORCED_ANTHROPIC_MODEL = "anthropic/claude-opus-4-6";

export const DEFAULT_ANTHROPIC_OAUTH_SCOPES = ["org:create_api_key", "user:profile", "user:inference"];

export const INFERRED_ANTHROPIC_SUBSCRIPTION_MAX = "claude_max";

export const INFERRED_ANTHROPIC_SUBSCRIPTION_PRO = "claude_pro";

export const INFERRED_ANTHROPIC_RATE_LIMIT_TIER_MAX = "oauth_claude_max_inferred";

export const INFERRED_ANTHROPIC_RATE_LIMIT_TIER_PRO = "oauth_claude_pro_inferred";

export const CODEX_AUTH_STORE_MODE_FILE = "file";

export const CODEX_AUTH_STORE_MODE_KEYRING = "keyring";

export const CODEX_AUTH_STORE_MODE_AUTO = "auto";

export const DEFAULT_AUTHORITY_STATE_REMOTE_PATH = "$HOME/.aimgr/secrets.json";

export const REAUTH_MODE_BROWSER_MANAGED = "browser-managed";

export const REAUTH_MODE_MANUAL_CALLBACK = "manual-callback";

export const REAUTH_MODE_NATIVE_CLAUDE = "native-claude";

export const LEGACY_INTERACTIVE_OAUTH_MODE_AIM_BROWSER_PROFILE = "aim-browser-profile";

export const LEGACY_INTERACTIVE_OAUTH_MODE_OPENCLAW_BROWSER_PROFILE = "openclaw-browser-profile";

export const BROWSER_MODE_AIM_PROFILE = "aim-profile";

export const BROWSER_MODE_CHROME_PROFILE = "chrome-profile";

export const BROWSER_MODE_AGENT_BROWSER = "agent-browser";

export const CLAUDE_NATIVE_BUNDLE_EXPORT_VERSION = 1;

const AIMGR_SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_AGENTS_REPO_ROOT = path.resolve(AIMGR_SRC_ROOT, "..", "..", "..", "..", "..");

export const HERMES_AUTH_STORE_VERSION = 1;

export const HERMES_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";

export const STATUS_RESET_TIMEZONE = "America/Chicago";

export const DEFAULT_AGENT_DEMAND_LOOKBACK_DAYS = 7;

export const MIN_AGENT_DEMAND_WEIGHT = 1;

export const KEEP_CURRENT_DEMAND_RATIO_THRESHOLD = 0.15;

export const KEEP_CURRENT_OVERFLOW_WEIGHT_FACTOR = 0.25;

export const LOCAL_CLI_MIN_PRIMARY_REMAINING_PCT = 80;

export const DEFAULT_CODEX_WATCH_INTERVAL_SECONDS = 300;

export const DEFAULT_CODEX_WATCH_ROTATE_BELOW_WEEKLY_REMAINING_PCT = 20;

export const HERMES_SESSION_DEMAND_SOURCE = "hermes-session-tokens";

export const OPENCLAW_SESSION_DEMAND_SOURCE = "openclaw-session-tokens";

export const COLD_START_EQUAL_SHARE_DEMAND_SOURCE = "cold-start-equal-share";

export const STATUS_RESET_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: STATUS_RESET_TIMEZONE,
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZoneName: "short",
});

export const SUPPORTED_OAUTH_PROVIDERS = new Map([
  [
    OPENAI_CODEX_PROVIDER,
    {
      id: OPENAI_CODEX_PROVIDER,
      name: "OpenAI Codex (ChatGPT Plus/Pro subscription)",
    },
  ],
  [
    ANTHROPIC_PROVIDER,
    {
      id: ANTHROPIC_PROVIDER,
      name: "Anthropic (Claude Pro/Max subscription)",
    },
  ],
  [
    XAI_PROVIDER,
    {
      id: XAI_PROVIDER,
      name: "xAI (SuperGrok subscription)",
    },
  ],
]);
