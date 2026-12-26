import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { codexArguments } from "./codex-arguments.js";
import { parseCodexSettings } from "../io/codex-settings-toml.js";

// Pod Base names one UserPromptSubmit command for this launch. The launch must
// still carry `--disable hooks`, so an AIM without this module keeps every hook
// off. AIM swaps that flag for exactly this hook: Codex runs a user, project or
// plugin hook only when user or session-flag hook state trusts its hash, so
// every key the user's settings carry is switched off for this launch. Codex's
// startup screen still asks to review any new or changed hook, even a switched
// off one. On a Pod Base-owned seat, Codex can discover the installed
// i-have-adhd skill by reference while its legacy plugin hook stays off.
// Other active plugins and all user, project and machine hooks keep the
// existing launch untouched.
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
const codexSessionHookKey = index => `/<session-flags>/config.toml:session_start:0:${index}`;
const SESSION_TIMEOUT_SECONDS = 10;
const ADHD_PLUGIN = "i-have-adhd@i-have-adhd";
const SKILL_REFERENCE_PREFIX = "pod-base-i-have-adhd-";
const SKILL_REFERENCE = /^pod-base-i-have-adhd-([1-9]\d*)-[\da-f-]{36}$/;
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
export function codexPromptHookHash(command, event = "user_prompt_submit", timeout = TIMEOUT_SECONDS) {
  const identity = { event_name: event, hooks: [{ type: "command", command,
    timeout, async: false, additionalContextLimit: 0 }] };
  return `sha256:${createHash("sha256").update(JSON.stringify(sortedKeys(identity))).digest("hex")}`;
}

/** The SessionStart hooks a launch passes as session flags, and the state entries that trust them. */
function sessionStartHooks(commands) {
  return {
    override: `hooks.SessionStart=[{hooks=[${commands.map(command =>
      `{type="command",command=${JSON.stringify(command)},timeout=${SESSION_TIMEOUT_SECONDS},additionalContextLimit=0}`).join(",")}]}]`,
    state: commands.map((command, index) => `${JSON.stringify(codexSessionHookKey(index))}={trusted_hash=${JSON.stringify(
      codexPromptHookHash(command, "session_start", SESSION_TIMEOUT_SECONDS))},enabled=true}`),
  };
}

function hookDisables(parsed) {
  const end = parsed.originalArgs.indexOf("--");
  return parsed.optionSpans.filter(span => span.key === "--disable" && (end === -1 || span.start < end)
    && (parsed.originalArgs[span.start] === "--disable=hooks"
      || (parsed.originalArgs[span.start] === "--disable" && parsed.originalArgs[span.start + 1] === "hooks")));
}

/** Arguments that add the SessionStart hooks to a launch without a Pod Base prompt hook. A launch that
 * switches hooks off keeps them off, and an unverified Codex would ask the person to review the hooks. */
export function codexSessionStartArgs(commands, parsed, { version }) {
  if (!CODEX_PROMPT_HOOK_VERSIONS.has(version) || hookDisables(parsed).length) return [];
  const { override, state } = sessionStartHooks(commands);
  return ["-c", override, "-c", `hooks.state={${state.join(",")}}`];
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

// Pod Base already provisions this directory separately for each seat.
function seatSkills(cwd) {
  try {
    if (!fs.lstatSync(path.join(cwd, ".pod-skills.json")).isFile()) return;
    const parent = path.join(cwd, ".agents");
    const skills = path.join(parent, "skills");
    if (!fs.lstatSync(parent).isDirectory() || !fs.lstatSync(skills).isDirectory()) return;
    return skills;
  } catch (error) {
    if (!error.code) throw error;
  }
}

function clearClosedSkillReferences(skills) {
  if (!skills) return;
  for (const entry of fs.readdirSync(skills, { withFileTypes: true })) {
    const owner = entry.isSymbolicLink() && SKILL_REFERENCE.exec(entry.name)?.[1];
    if (!owner || Number(owner) > 0x7fffffff) continue;
    try { process.kill(Number(owner), 0); }
    catch (error) {
      if (error.code !== "ESRCH") continue;
      const reference = path.join(skills, entry.name);
      try {
        if (fs.lstatSync(reference, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(reference);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
}

function referenceInstalledSkill(codexHome, skills) {
  if (!skills) throw new Skip(`${ADHD_PLUGIN} uses a skill outside a provisioned Pod Base skill directory`);
  try {
    const cache = path.join(codexHome, "plugins", "cache", "i-have-adhd", "i-have-adhd");
    const versions = fs.readdirSync(cache, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^[A-Za-z0-9][A-Za-z0-9_.+-]*$/.test(entry.name));
    // Match the native preference for a local install. Avoid projecting
    // a different release if multiple remote versions remain on disk.
    const version = versions.find(entry => entry.name === "local") ?? (versions.length === 1 ? versions[0] : undefined);
    if (!version) throw new Skip(`${ADHD_PLUGIN} has no unambiguous installed version`);
    const plugin = path.join(cache, version.name);
    const manifest = JSON.parse(fs.readFileSync(path.join(plugin, ".codex-plugin", "plugin.json"), "utf8"));
    if (manifest.name !== "i-have-adhd" || manifest.skills !== "./skills/"
      || ["apps", "mcpServers", "onboardingSkill", "commands"].some(key => manifest[key])
      || [".mcp.json", ".app.json", ".apps.json"].some(file => fs.existsSync(path.join(plugin, file)))) {
      throw new Skip(`${ADHD_PLUGIN} has a different package layout or additional capabilities`);
    }
    const pluginSkills = path.join(plugin, "skills");
    if (directories(pluginSkills).join() !== "i-have-adhd") throw new Skip(`${ADHD_PLUGIN} has a different skill set`);
    const installed = fs.realpathSync(path.join(pluginSkills, "i-have-adhd"));
    if (!fs.statSync(path.join(installed, "SKILL.md")).isFile()) throw new Skip(`${ADHD_PLUGIN} has no readable skill`);
    const link = path.join(skills, `${SKILL_REFERENCE_PREFIX}${process.pid}-${randomUUID()}`);
    fs.symlinkSync(installed, link, "dir");
    return () => {
      // Only remove the alias created by this invocation. Never clean up a
      // path that the workspace owner has since replaced.
      try {
        if (fs.readlinkSync(link) === installed) fs.unlinkSync(link);
      } catch (error) {
        if (!["ENOENT", "EINVAL"].includes(error.code)) {
          process.emitWarning(`Could not remove Pod Base's Codex skill reference: ${error.message}`);
        }
      }
    };
  } catch (error) {
    if (error instanceof SyntaxError || error.code) throw new Skip(`${ADHD_PLUGIN} skill reference could not be prepared (${error.code ?? "invalid manifest"})`);
    throw error;
  }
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

/** `{ args, skipped, releaseSkill }`: native arguments that run only the named prompt hook,
 * or the launch's own arguments and the reason the hook was left out.
 * `settingsHome` holds the account's user config.toml and selected profile
 * file; `codexHome` is the CODEX_HOME the launch uses; `version` is the
 * admitted native Codex version; `managed` holds the managed policy documents
 * (inspectCodexManagedPolicy), including the macOS managed preferences. */
export function codexPromptHookArgs(command, launchArgs, { settingsHome, codexHome = settingsHome, cwd, version, systemDir = "/etc/codex",
  managed = [], sessionStartCommands = [] }) {
  if (typeof command !== "string" || !command.trim() || command.length > 8192 || /[\u0000-\u001f\u007f]/.test(command)) {
    throw new Error(`${CODEX_PROMPT_HOOK_ENV} must be one printable command line.`);
  }
  const parsed = codexArguments(launchArgs, { cwd });
  const disables = hookDisables(parsed);
  if (!disables.length) throw new Error(`${CODEX_PROMPT_HOOK_ENV} needs the launch's own --disable hooks.`);
  const removed = new Set(disables.flatMap(span => Array.from({ length: span.end - span.start }, (_, i) => span.start + i)));
  const rest = launchArgs.filter((_, i) => !removed.has(i));
  const remaining = codexArguments(rest, { cwd });
  if (remaining.harness.bypass_hook_trust || remaining.config.some(value =>
    /^\s*["']?(?:hooks\b|bypass_hook_trust\b|features\s*\.\s*["']?(?:codex_)?hooks\b)/.test(value))) {
    throw new Error(`${CODEX_PROMPT_HOOK_ENV} cannot be combined with other hook settings.`);
  }
  try {
    const skills = seatSkills(remaining.cwd);
    try { clearClosedSkillReferences(skills); }
    catch (error) {
      if (error.code !== "ENOENT") throw new Skip(`the Pod Base skill directory could not be cleaned (${error.code ?? error.message})`);
    }
    if (!CODEX_PROMPT_HOOK_VERSIONS.has(version)) throw new Skip(`Codex ${version} is not a version this hook was verified on`);
    const policy = managed.find(document => document.value && ["hooks", "plugins"].some(key => Object.hasOwn(document.value, key)));
    if (policy) throw new Skip(`${policy.source} configures hooks or plugins`);
    return hookArgs(command, rest, remaining, { settingsHome, codexHome, systemDir, skills, sessionStartCommands });
  } catch (error) {
    if (error instanceof Skip) return { args: launchArgs, skipped: error.message };
    throw error;
  }
}

function hookArgs(command, rest, remaining, { settingsHome, codexHome, systemDir, skills, sessionStartCommands }) {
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
  const start = sessionStartCommands.length ? sessionStartHooks(sessionStartCommands) : null;
  sessionStartCommands.forEach((_, index) => keys.delete(codexSessionHookKey(index)));
  const state = [`${JSON.stringify(CODEX_PROMPT_HOOK_KEY)}={trusted_hash=${JSON.stringify(codexPromptHookHash(command))},enabled=true}`,
    ...(start?.state ?? []),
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
  const on = pluginsWithHooks(codexHome).filter(id => (enabled.get(id) ?? enabled.get("_default")) !== false);
  const keepSkill = on.length === 1 && on[0] === ADHD_PLUGIN;
  if (on.length && !keepSkill) throw new Skip(`plugin ${on.join(", ")} is on and carries hooks Codex would ask to review`);
  const releaseSkill = keepSkill ? referenceInstalledSkill(codexHome, skills) : undefined;
  return { skipped: null, releaseSkill, args: [
    "--enable", "hooks",
    "-c", `hooks.UserPromptSubmit=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=${TIMEOUT_SECONDS},additionalContextLimit=0}]}]`,
    ...(start ? ["-c", start.override] : []),
    "-c", `hooks.state={${state.join(",")}}`,
    ...withSkillOverride(rest, remaining, releaseSkill),
  ] };
}

function withSkillOverride(args, parsed, releaseSkill) {
  if (!releaseSkill) return args;
  const override = ["-c", `plugins.${ADHD_PLUGIN}.enabled=false`];
  const prior = parsed.optionSpans.filter(span => span.kind === "config").at(-1);
  const index = prior?.end ?? 0;
  return [...args.slice(0, index), ...override, ...args.slice(index)];
}
