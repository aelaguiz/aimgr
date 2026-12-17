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
// off one, so no other hook may be listed at all: plugins carrying hooks are
// off for this launch (as managed Work already does for i-have-adhd) and
// hooks the user or project defines refuse the launch.
export const CODEX_PROMPT_HOOK_ENV = "POD_CODEX_PROMPT_HOOK";
export const CODEX_PROMPT_HOOK_MARKER = "POD_RUNTIME_DELIVERY";
// Codex 0.177.1 discovery keys a hook passed with -c by this synthetic source.
export const CODEX_PROMPT_HOOK_KEY = "/<session-flags>/config.toml:user_prompt_submit:0:0";
const TIMEOUT_SECONDS = 25;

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

const isFile = file => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true;
const directories = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink())).map(entry => entry.name); } catch { return []; } };

function settingsHooks(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
  try { return parseCodexSettings(text).value?.hooks ?? {}; }
  catch { throw new Error(`Codex prompt hook was not installed: ${file} is not valid TOML.`); }
}

function definesHooks(hooks) {
  return hooks && typeof hooks === "object" && Object.keys(hooks).some(key => key !== "state");
}

// Codex reads plugin hooks from hooks/hooks.json or the manifest's hooks entry.
function pluginsWithHooks(codexHome) {
  const cache = path.join(codexHome, "plugins", "cache");
  const ids = new Set();
  for (const marketplace of directories(cache)) for (const name of directories(path.join(cache, marketplace))) {
    for (const version of directories(path.join(cache, marketplace, name))) {
      const root = path.join(cache, marketplace, name, version);
      const manifests = [path.join(root, ".codex-plugin", "plugin.json"), path.join(root, "plugin.json")].filter(isFile);
      const declared = manifests.some(file => { try { return JSON.parse(fs.readFileSync(file, "utf8"))?.hooks != null; } catch { return false; } });
      if (declared || isFile(path.join(root, "hooks", "hooks.json"))) ids.add(`${name}@${marketplace}`);
    }
  }
  for (const id of ids) if (!/^[A-Za-z0-9_@-]+$/.test(id)) throw new Error(`Codex prompt hook was not installed: plugin ${JSON.stringify(id)} carries hooks and cannot be switched off by name.`);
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
  return folders.find(folder => path.resolve(folder) !== path.resolve(codexHome)
    && (isFile(path.join(folder, "hooks.json")) || definesHooks(settingsHooks(path.join(folder, "config.toml"))))) ?? null;
}

/** Native arguments that run only the named prompt hook. `settingsHome` holds
 * the account's user config.toml and selected profile file; `codexHome` is the
 * CODEX_HOME the launch uses. */
export function codexPromptHookArgs(command, launchArgs, { settingsHome, codexHome = settingsHome, cwd }) {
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
  const files = [path.join(settingsHome, "config.toml"),
    ...(remaining.profile ? [path.join(settingsHome, `${remaining.profile}.config.toml`)] : [])];
  const settings = files.map(settingsHooks);
  if (settings.some(definesHooks) || isFile(path.join(codexHome, "hooks.json"))) {
    throw new Error("Codex prompt hook was not installed: the user's Codex settings define hooks of their own.");
  }
  const project = projectDefinesHooks(remaining.cwd, codexHome);
  if (project) throw new Error(`Codex prompt hook was not installed: ${project} defines project hooks.`);
  const keys = new Set(settings.flatMap(hooks => hooks.state && typeof hooks.state === "object" ? Object.keys(hooks.state) : []));
  keys.delete(CODEX_PROMPT_HOOK_KEY);
  const state = [`${JSON.stringify(CODEX_PROMPT_HOOK_KEY)}={trusted_hash=${JSON.stringify(codexPromptHookHash(command))},enabled=true}`,
    ...[...keys].sort().map(key => `${JSON.stringify(key)}={enabled=false}`)];
  return [
    "--enable", "hooks",
    "-c", `hooks.UserPromptSubmit=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=${TIMEOUT_SECONDS},additionalContextLimit=0}]}]`,
    "-c", `hooks.state={${state.join(",")}}`,
    ...pluginsWithHooks(codexHome).flatMap(id => ["-c", `plugins.${id}.enabled=false`]),
    ...rest,
  ];
}
