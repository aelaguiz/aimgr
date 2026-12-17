import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { codexArguments } from "./codex-arguments.js";
import { parseCodexSettings } from "../io/codex-settings-toml.js";

// Pod Base names one UserPromptSubmit command for this launch. The launch must
// still carry `--disable hooks`, so an AIM without this module keeps every hook
// off. AIM swaps that flag for exactly this hook: Codex runs a user, project or
// plugin hook only when user or session-flag hook state trusts its hash, so
// every key the user's settings carry is switched off for this launch. Codex's
// startup screen still asks to review any new or changed hook, even a switched
// off one, and AIM neither accepts trust for a hook nor switches off a plugin
// the seat uses. So the hook goes in only when no other hook would be listed:
// no hook-carrying plugin is on (managed Work already switches off
// i-have-adhd), and the machine, user and project define no hooks.
//
// A launcher mistake throws. Anything about the machine, account or project
// (an unverified Codex version, another hook, an unreadable file) leaves the
// launch exactly as asked, with every hook off and no delivery marker, so the
// seat starts the way an older AIM starts it.
export const CODEX_PROMPT_HOOK_ENV = "POD_CODEX_PROMPT_HOOK";
export const CODEX_PROMPT_HOOK_MARKER = "POD_RUNTIME_DELIVERY";
// Codex 0.177.1 discovery keys a hook passed with -c by this synthetic source.
export const CODEX_PROMPT_HOOK_KEY = "/<session-flags>/config.toml:user_prompt_submit:0:0";
const TIMEOUT_SECONDS = 25;
// The key and trust hash above were checked against these native versions.
export const CODEX_PROMPT_HOOK_VERSIONS = new Set(["0.177.1"]);

class Skip extends Error {}
// Codex splits a -c key on every dot without unquoting, so only a bare id is read.
const PLUGIN_SETTING = /^plugins\.([A-Za-z0-9_@-]+)\.enabled=(true|false)$/;

function sortedKeys(value) {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedKeys(value[key])]));
  }
  return value;
}

/** Codex's trust hash: SHA-256 of the sorted JSON of the normalized handler
 * group (hooks/src/engine/discovery.rs hook_hash, config fingerprint.rs). */
export function codexPromptHookHash(command) {
  const identity = { event_name: "user_prompt_submit", hooks: [{ type: "command", command,
    timeout: TIMEOUT_SECONDS, async: false, additionalContextLimit: 0 }] };
  return `sha256:${createHash("sha256").update(JSON.stringify(sortedKeys(identity))).digest("hex")}`;
}

function isFile(file) {
  try { return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true; }
  catch { throw new Skip(`${file} could not be read`); }
}
function directories(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw new Skip(`${dir} could not be read`);
  }
  return entries.filter(entry => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink())).map(entry => entry.name);
}

function settingsValue(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return {}; throw new Skip(`${file} could not be read`); }
  try { return parseCodexSettings(text).value ?? {}; }
  catch { throw new Skip(`${file} is not valid TOML`); }
}
const settingsHooks = file => settingsValue(file).hooks ?? {};

function definesHooks(hooks) {
  return hooks && typeof hooks === "object" && Object.keys(hooks).some(key => key !== "state");
}

// Codex reads plugin hooks from hooks/hooks.json or the manifest's hooks entry.
// Which plugins Codex loads also depends on remote installs AIM cannot see, so
// every hook-carrying plugin in the cache counts as on unless switched off.
function pluginsWithHooks(codexHome) {
  const cache = path.join(codexHome, "plugins", "cache");
  const ids = new Set();
  for (const marketplace of directories(cache)) for (const name of directories(path.join(cache, marketplace))) {
    for (const version of directories(path.join(cache, marketplace, name))) {
      const root = path.join(cache, marketplace, name, version);
      const manifests = [path.join(root, ".codex-plugin", "plugin.json"), path.join(root, "plugin.json")].filter(isFile);
      const declared = manifests.some(file => {
        try { return JSON.parse(fs.readFileSync(file, "utf8"))?.hooks != null; }
        catch { throw new Skip(`${file} could not be read`); }
      });
      if (declared || isFile(path.join(root, "hooks", "hooks.json"))) ids.add(`${name}@${marketplace}`);
    }
  }
  return [...ids].sort();
}

// Project layers come from .codex folders between the working folder and its
// Git root, or the working folder alone outside Git (config find_project_root).
function projectDefinesHooks(cwd, codexHome) {
  const folders = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    folders.push(path.join(dir, ".codex"));
    if (fs.existsSync(path.join(dir, ".git"))) break;
    if (path.dirname(dir) === dir) { folders.splice(1); break; }
  }
  return folders.find(folder => {
    if (path.resolve(folder) === path.resolve(codexHome)) return false;
    if (isFile(path.join(folder, "hooks.json"))) return true;
    const value = settingsValue(path.join(folder, "config.toml"));
    return definesHooks(value.hooks) || Object.hasOwn(value, "plugins");
  }) ?? null;
}

/** `{ args, skipped }`: native arguments that run only the named prompt hook,
 * or the launch's own arguments and the reason the hook was left out.
 * `settingsHome` holds the account's user config.toml and selected profile
 * file; `codexHome` is the CODEX_HOME the launch uses; `version` is the
 * admitted native Codex version; `managed` holds the managed policy documents
 * (inspectCodexManagedPolicy), including the macOS managed preferences. */
export function codexPromptHookArgs(command, launchArgs, { settingsHome, codexHome = settingsHome, cwd, version, systemDir = "/etc/codex",
  managed = [] }) {
  if (typeof command !== "string" || !command.trim() || command.length > 8192 || /[\u0000-\u001f\u007f]/.test(command)) {
    throw new Error(`${CODEX_PROMPT_HOOK_ENV} must be one printable command line.`);
  }
  const parsed = codexArguments(launchArgs, { cwd });
  const end = parsed.originalArgs.indexOf("--");
  const disables = parsed.optionSpans.filter(span => span.key === "--disable" && (end === -1 || span.start < end)
    && (parsed.originalArgs[span.start] === "--disable=hooks"
      || (parsed.originalArgs[span.start] === "--disable" && parsed.originalArgs[span.start + 1] === "hooks")));
  if (!disables.length) throw new Error(`${CODEX_PROMPT_HOOK_ENV} needs the launch's own --disable hooks.`);
  const removed = new Set(disables.flatMap(span => Array.from({ length: span.end - span.start }, (_, i) => span.start + i)));
  const rest = launchArgs.filter((_, i) => !removed.has(i));
  const remaining = codexArguments(rest, { cwd });
  if (remaining.harness.bypass_hook_trust || remaining.config.some(value =>
    /^\s*["']?(?:hooks\b|bypass_hook_trust\b|features\s*\.\s*["']?(?:codex_)?hooks\b)/.test(value))) {
    throw new Error(`${CODEX_PROMPT_HOOK_ENV} cannot be combined with other hook settings.`);
  }
  try {
    if (!CODEX_PROMPT_HOOK_VERSIONS.has(version)) throw new Skip(`Codex ${version} is not a version this hook was verified on`);
    const policy = managed.find(document => document.value && ["hooks", "plugins"].some(key => Object.hasOwn(document.value, key)));
    if (policy) throw new Skip(`${policy.source} configures hooks or plugins`);
    return { args: hookArgs(command, rest, remaining, { settingsHome, codexHome, systemDir }), skipped: null };
  } catch (error) {
    if (error instanceof Skip) return { args: launchArgs, skipped: error.message };
    throw error;
  }
}

function hookArgs(command, rest, remaining, { settingsHome, codexHome, systemDir }) {
  // Machine-wide and managed hooks need no trust, so --enable hooks would run them.
  if (isFile(path.join(systemDir, "hooks.json")) || ["config.toml", "managed_config.toml", "requirements.toml"]
    .some(name => { const value = settingsValue(path.join(systemDir, name)); return Object.hasOwn(value, "hooks") || Object.hasOwn(value, "plugins"); })) {
    throw new Skip(`${systemDir} configures hooks or plugins for every Codex on this machine`);
  }
  const files = [path.join(settingsHome, "config.toml"),
    ...(remaining.profile ? [path.join(settingsHome, `${remaining.profile}.config.toml`)] : [])];
  const values = files.map(settingsValue);
  const settings = values.map(value => value.hooks ?? {});
  if (settings.some(definesHooks) || isFile(path.join(codexHome, "hooks.json"))) {
    throw new Skip("the user's Codex settings define hooks of their own");
  }
  const project = projectDefinesHooks(remaining.cwd, codexHome);
  if (project) throw new Skip(`${project} defines project hooks or plugins`);
  const keys = new Set(settings.flatMap(hooks => hooks.state && typeof hooks.state === "object" ? Object.keys(hooks.state) : []));
  keys.delete(CODEX_PROMPT_HOOK_KEY);
  const state = [`${JSON.stringify(CODEX_PROMPT_HOOK_KEY)}={trusted_hash=${JSON.stringify(codexPromptHookHash(command))},enabled=true}`,
    ...[...keys].sort().map(key => `${JSON.stringify(key)}={enabled=false}`)];
  // Last setting wins: the user's config.toml, its profile file, then the launch's own -c.
  const enabled = new Map();
  for (const value of values) for (const [id, plugin] of Object.entries(value.plugins ?? {})) {
    if (typeof plugin?.enabled === "boolean") enabled.set(id, plugin.enabled);
  }
  for (const value of remaining.config.filter(value => /^\s*["']?plugins\b/.test(value))) {
    const match = PLUGIN_SETTING.exec(value);
    if (!match) throw new Skip(`the launch sets ${value.split("=")[0].trim()} in a form AIM does not read`);
    enabled.set(match[1], match[2] === "true");
  }
  const on = pluginsWithHooks(codexHome).filter(id => enabled.get(id) !== false);
  if (on.length) throw new Skip(`plugin ${on.join(", ")} is on and carries hooks Codex would ask to review`);
  return [
    "--enable", "hooks",
    "-c", `hooks.UserPromptSubmit=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=${TIMEOUT_SECONDS},additionalContextLimit=0}]}]`,
    "-c", `hooks.state={${state.join(",")}}`,
    ...rest,
  ];
}
