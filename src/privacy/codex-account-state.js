import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { codexStateIO, durableCodexWrite, durableCodexMkdir } from "../io/codex-state-io.js";
import { writeJsonFileIfChanged } from "../io/json-store.js";
import { readCodexInstallationId } from "../targets/codex-installation-id.js";
import { normalizeLabel } from "../core/normalize.js";
import { readCodexEnvironment } from "./codex-environment.js";

const hash = text => createHash("sha256").update(text).digest("hex");
export const CODEX_SHARED_INSTRUCTION_NAMES = Object.freeze(["AGENTS.md", "AGENTS.override.md", "instructions.md"]);
const SHARED_DIRECTORIES = ["skills", "agents", "rules", "memories", "memory", "sessions", "archived_sessions", "plugins", "marketplaces", "prompts", "thread-writer-locks"];
export const CODEX_SHARED_STATE_NAMES = Object.freeze([...SHARED_DIRECTORIES, ...CODEX_SHARED_INSTRUCTION_NAMES, "history.jsonl", "session_index.jsonl"]);
const SHARED = new Set(CODEX_SHARED_STATE_NAMES);
const BUILD_SHARED_STATE_NAMES = Object.freeze(CODEX_SHARED_STATE_NAMES.filter(name => name !== "skills" && name !== "plugins"));

// MCP OAuth tokens are OS-user scoped, independent of account or settings
// origin. Reuse native's ordinary default-home lock inodes so those sessions
// and every AIM home serialize the same rotating MCP credential.
export const codexMcpLockDirectory = homeDir => path.join(homeDir, ".codex", "mcp-oauth-locks");

const MCP_CREDENTIALS = ".credentials.json";
const lstatOrNull = file => {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
};

// The shared settings home may name its token file through a link (the legacy
// ~/.aimgr/codex-cli home does); the hard link must reach the real file.
function sharedMcpCredentialsTarget(sharedHome) {
  let file = path.join(sharedHome, MCP_CREDENTIALS);
  for (let hops = 0; hops < 8; hops += 1) {
    const stat = lstatOrNull(file);
    if (!stat || !stat.isSymbolicLink()) return file;
    file = path.resolve(path.dirname(file), fs.readlinkSync(file));
  }
  return null;
}

// Codex keeps MCP OAuth tokens in $CODEX_HOME/.credentials.json when
// mcp_oauth_credentials_store="file". It rewrites that file in place and
// refuses a symlinked path, so each account home hard-links the shared file:
// one sign-in per machine serves every account, and the shared
// mcp-oauth-locks directory serializes refreshes. Best effort: a home that
// cannot link keeps a private store, and diverged files are left untouched.
export function linkCodexMcpCredentials({ sharedHome, codexHome }) {
  try {
    const shared = sharedMcpCredentialsTarget(sharedHome);
    if (!shared) return;
    const own = path.join(codexHome, MCP_CREDENTIALS);
    let mine = lstatOrNull(own);
    if (mine?.isSymbolicLink()) { fs.unlinkSync(own); mine = null; }
    let theirs = lstatOrNull(shared);
    if ((mine && !mine.isFile()) || (theirs && !theirs.isFile()) || (mine && theirs)) return;
    if (mine) { fs.linkSync(own, shared); return; }
    if (!theirs) {
      // An empty JSON object is native's empty store. Creating it links every
      // home before its first sign-in, so that sign-in reaches every account.
      try { fs.writeFileSync(shared, "{}", { flag: "wx", mode: 0o600 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      theirs = lstatOrNull(shared);
      if (!theirs?.isFile()) return;
    }
    fs.linkSync(shared, own);
  } catch {
    // Linking only shares sign-ins; Codex still runs with a private store.
  }
}

function readOwner(home) {
  try { return JSON.parse(fs.readFileSync(path.join(home, ".aim-account.json"), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

export const CODEX_BUDGET_THREAD_BOUNDARY = "Codex threads never move between a budget account and a ChatGPT account.";
export const codexBudgetHomesDir = homeDir => path.join(homeDir, ".aimgr", "codex-homes");

// An empty label identifies the collection itself. Follow an existing alias
// as well so a subscription home cannot adopt the budget thread store.
export function codexBudgetHomeLabel(homeDir, candidate) {
  if (!candidate) return null;
  const root = codexBudgetHomesDir(homeDir);
  const labelWithin = (parent, child) => {
    const relative = path.relative(parent, child);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
    return relative.split(path.sep)[0];
  };
  const label = labelWithin(root, candidate);
  if (label !== null) return label;
  try { return labelWithin(fs.realpathSync(root), fs.realpathSync(candidate)); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

export function codexSharedHome({ homeDir, env = {}, environment }) {
  let selected = path.resolve(env.CODEX_HOME || path.join(homeDir, ".codex"));
  // Native canonicalizes an explicitly selected home before interpreting its
  // config paths. Preserve lexical paths inside files; only the home differs.
  if (env.CODEX_HOME) {
    try { selected = fs.realpathSync(selected); }
    catch (error) { if (error.code !== "ENOENT") throw error; } // AIM may provision a new home below.
  }
  if ([selected, env.CODEX_SQLITE_HOME].some(candidate => codexBudgetHomeLabel(homeDir, candidate) !== null)) {
    throw new Error(CODEX_BUDGET_THREAD_BOUNDARY);
  }
  const owner = readOwner(selected);
  if (owner && owner.environmentId !== environment?.binding) throw new Error("The selected Codex home belongs to another environment. Sign in on this machine; do not import its credentials.");
  const sharedHome = owner?.schema === 1 && path.isAbsolute(owner.sharedHome) ? owner.sharedHome : selected;
  if (sharedHome !== selected && codexBudgetHomeLabel(homeDir, sharedHome) !== null) throw new Error(CODEX_BUDGET_THREAD_BOUNDARY);
  return sharedHome;
}

export function codexAccountPaths({ homeDir, accountId, memberBinding, env = {}, environment = readCodexEnvironment() }) {
  if (typeof accountId !== "string" || !accountId.trim()) throw new Error("Codex private state requires the underlying account identity.");
  const base = path.join(homeDir, ".aimgr");
  const sharedHome = codexSharedHome({ homeDir, env, environment });
  if (!/^[a-f0-9]{64}$/.test(environment?.binding)) throw new Error("Codex account state requires a provisioned environment identity.");
  const identity = memberBinding ? `${accountId}\0${memberBinding}` : accountId;
  const accountRoot = path.join(base, "accounts", "openai-codex", hash(`${environment.binding}\0${identity}`));
  // A custom settings origin gets its own native home, but the same account's
  // credentials/ID and native refresh lock remain at one canonical target.
  const codexHome = path.join(accountRoot, "homes", hash(sharedHome));
  return { base, accountRoot, codexHome, sharedHome, accountId, environmentId: environment.binding };
}

function createOnce(file, text) {
  const staged = `${file}.${randomUUID()}`;
  durableCodexWrite(staged, text, { exclusive: true });
  try { fs.linkSync(staged, file); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  finally { fs.unlinkSync(staged); }
  const directory = fs.openSync(path.dirname(file), "r");
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}

export function codexBudgetAccountPaths({ homeDir, label, createdAt, environment }) {
  label = normalizeLabel(label);
  const base = path.join(homeDir, ".aimgr");
  const codexHome = path.join(codexBudgetHomesDir(homeDir), label);
  return { base, label, codexHome, accountRoot: codexHome, sharedHome: codexHome,
    accountId: `api-provider:openai:${label}`, budgetCreatedAt: createdAt, environmentId: environment?.binding };
}

export function prepareCodexBudgetAccountState({ homeDir, label, createdAt, environment, apiKey }) {
  const prepared = codexBudgetAccountPaths({ homeDir, label, createdAt, environment });
  const { codexHome } = prepared;
  const root = codexBudgetHomesDir(homeDir);
  for (const directory of [root, codexHome]) {
    durableCodexMkdir(directory);
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
      throw new Error("Codex budget homes require private, owned directories.");
    }
  }
  if (fs.readdirSync(codexHome, { withFileTypes: true }).some(entry => entry.isSymbolicLink())) {
    throw new Error("Codex budget homes require isolated local state.");
  }
  const ownerFile = path.join(codexHome, "owner.json");
  if (!fs.existsSync(ownerFile)) createOnce(ownerFile, JSON.stringify({ createdAt }) + "\n");
  if (JSON.parse(fs.readFileSync(ownerFile, "utf8")).createdAt !== createdAt) {
    throw new Error(`Codex budget home for "${label}" belongs to a previous enrollment.`);
  }
  const authFile = path.join(codexHome, "auth.json");
  if (fs.existsSync(authFile)) {
    const stat = fs.lstatSync(authFile);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077)) {
      throw new Error("Codex budget auth requires a private, singly owned file.");
    }
    let auth;
    try { auth = JSON.parse(fs.readFileSync(authFile, "utf8")); }
    catch { throw new Error("Codex budget auth contains invalid state."); }
    if (auth?.auth_mode !== "apikey" || auth.tokens != null) {
      throw new Error("Codex budget homes require API-key-only auth.");
    }
  }
  writeJsonFileIfChanged(authFile, { auth_mode: "apikey", OPENAI_API_KEY: apiKey }, { mode: 0o600 });
  const idFile = path.join(codexHome, "installation_id");
  if (!fs.existsSync(idFile)) createOnce(idFile, randomUUID() + "\n");
  return Object.freeze({ ...prepared, installationId: readCodexInstallationId({ codexHome }) });
}

export function codexStateLink(file, target, { settings = false, helperPath } = {}) {
  const stat = lstatOrNull(file);
  if (stat) {
    // A save by rename can replace the build's settings link. Swap it back
    // atomically, keeping the displaced inode (including any outstanding writes).
    // Never publish an older snapshot over shared settings or grant project trust.
    if (settings && /^(?:[A-Za-z0-9_-]+\.)?config\.toml$/.test(path.basename(file))
        && stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1) {
      const backup = path.join(path.dirname(file), `.recovered-${randomUUID()}-${path.basename(file)}`);
      fs.symlinkSync(target, backup);
      try {
        codexStateIO({ operation: "exchange", target: file, staged: backup }, { helperPath });
      } finally {
        // A failed exchange or another launch repairing first leaves a link.
        if (lstatOrNull(backup)?.isSymbolicLink() && fs.readlinkSync(backup) === target) fs.unlinkSync(backup);
      }
      return;
    }
    if (!stat.isSymbolicLink() || path.resolve(path.dirname(file), fs.readlinkSync(file)) !== target) {
      throw new Error(`Codex state entry has a different owner: ${file}`);
    }
    return;
  }
  try { fs.symlinkSync(target, file); }
  catch (error) { if (error.code !== "EEXIST") throw error; codexStateLink(file, target, { settings, helperPath }); }
}

export function prepareCodexAccountState({ homeDir, env = {}, accountId, label, environment, memberBinding, legacyMember }) {
  let prepared = codexAccountPaths({ homeDir, env, accountId, environment, memberBinding: legacyMember ? null : memberBinding });
  durableCodexMkdir(prepared.sharedHome);
  // New explicit homes can lie beneath a symlinked parent. Resolve their
  // native origin after provisioning, before recording a private-home owner.
  prepared = codexAccountPaths({ homeDir, env, accountId, environment, memberBinding: legacyMember ? null : memberBinding });
  for (const directory of [prepared.accountRoot, prepared.codexHome, codexMcpLockDirectory(homeDir)]) durableCodexMkdir(directory);
  const ownerFile = path.join(prepared.codexHome, ".aim-account.json");
  createOnce(ownerFile, JSON.stringify({ schema: 1, accountId, environmentId: prepared.environmentId, sharedHome: prepared.sharedHome, accountRoot: prepared.accountRoot }) + "\n");
  const owner = readOwner(prepared.codexHome);
  if (owner?.schema !== 1 || owner.accountId !== accountId || owner.environmentId !== prepared.environmentId || owner.sharedHome !== prepared.sharedHome || owner.accountRoot !== prepared.accountRoot) {
    throw new Error("Codex private home belongs to a different account, environment or settings origin.");
  }
  const accountOwnerFile = path.join(prepared.accountRoot, "owner.json");
  createOnce(accountOwnerFile, JSON.stringify({ schema: 1, accountId, environmentId: prepared.environmentId }) + "\n");
  const accountOwner = JSON.parse(fs.readFileSync(accountOwnerFile, "utf8"));
  if (accountOwner.schema !== 1 || accountOwner.accountId !== accountId || accountOwner.environmentId !== prepared.environmentId) throw new Error("Codex primary credentials belong to a different account or environment.");
  const idFile = path.join(prepared.accountRoot, "installation_id");
  if (!fs.existsSync(idFile)) {
    // Legacy label-derived IDs have no environment provenance. A destination
    // must not inherit one just because a copied auth file names this account.
    createOnce(idFile, randomUUID() + "\n");
  }
  const installationId = readCodexInstallationId({ codexHome: prepared.accountRoot });
  if (!installationId) throw new Error("Codex account installation identity is invalid.");
  createOnce(path.join(prepared.accountRoot, "auth.lock"), "");
  for (const name of ["auth.json", "auth.lock", "installation_id"]) codexStateLink(path.join(prepared.codexHome, name), path.join(prepared.accountRoot, name));
  codexStateLink(path.join(prepared.codexHome, "mcp-oauth-locks"), codexMcpLockDirectory(homeDir));
  linkCodexMcpCredentials(prepared);
  // Native and ordinary installers create these lazily. Link every classified
  // directory before first use so new skills/plugins and history cannot start
  // private parallel trees or conflict with later shared installations.
  for (const name of SHARED_DIRECTORIES) {
    const directory = path.join(prepared.sharedHome, name);
    try { fs.lstatSync(directory); } // Preserve authored links, including absent optional destinations.
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
  }
  for (const name of ["history.jsonl", "session_index.jsonl"]) {
    const fd = fs.openSync(path.join(prepared.sharedHome, name), "a", 0o600);
    fs.closeSync(fd);
  }
  // An absent override must stay absent so native falls back to AGENTS.md.
  // Dangling links preserve that behavior and make later authored files visible.
  for (const name of SHARED) codexStateLink(path.join(prepared.codexHome, name), path.join(prepared.sharedHome, name));
  return Object.freeze({ ...prepared, label, ...(memberBinding ? { memberBinding, legacyMember } : {}), installationId });
}

const isSharedSkillEntryName = name => typeof name === "string" && name.length > 0 && !name.startsWith(".");

function readDirNamesOrEmpty(directory) {
  try { return fs.readdirSync(directory); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return [];
    throw error;
  }
}

function linkTargetOrNull(file) {
  const stat = lstatOrNull(file);
  if (!stat?.isSymbolicLink()) return null;
  try { return path.resolve(path.dirname(file), fs.readlinkSync(file)); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function realpathOrPath(file) {
  try { return fs.realpathSync(file); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return path.resolve(file);
    throw error;
  }
}

function replaceWithSymlink(file, target) {
  const staged = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    fs.symlinkSync(target, staged);
    fs.renameSync(staged, file);
  } catch (error) {
    try { fs.unlinkSync(staged); } catch {}
    if (error.code === "ENOENT") return;
    throw error;
  }
}

function promoteSkillEntry(buildEntry, sharedEntry) {
  const current = lstatOrNull(buildEntry);
  if (!current) return false;
  if (current.isSymbolicLink() && linkTargetOrNull(buildEntry) === sharedEntry) return false;
  // Never overwrite an already-present shared skill.
  if (lstatOrNull(sharedEntry)) return false;
  if (current.isSymbolicLink()) {
    let rawTarget;
    try { rawTarget = fs.readlinkSync(buildEntry); }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
    const realSharedDir = realpathOrPath(path.dirname(sharedEntry));
    const realSharedEntry = path.join(realSharedDir, path.basename(sharedEntry));
    const resolvedTarget = path.isAbsolute(rawTarget)
      ? path.resolve(rawTarget)
      : path.resolve(realpathOrPath(path.dirname(buildEntry)), rawTarget);
    if (resolvedTarget === sharedEntry || resolvedTarget === realSharedEntry) return false;
    const target = path.isAbsolute(rawTarget)
      ? rawTarget
      : (path.relative(realSharedDir, resolvedTarget) || ".");
    try {
      fs.symlinkSync(target, sharedEntry);
    } catch (error) {
      if (error.code === "EEXIST") return false;
      throw error;
    }
    replaceWithSymlink(buildEntry, sharedEntry);
    return true;
  }
  try {
    fs.renameSync(buildEntry, sharedEntry);
  } catch (error) {
    if (["ENOENT", "EEXIST", "ENOTEMPTY"].includes(error.code)) return false;
    if (error.code === "EXDEV") {
      const staged = path.join(path.dirname(sharedEntry), `.${path.basename(sharedEntry)}.${randomUUID()}.tmp`);
      try {
        fs.cpSync(buildEntry, staged, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
        if (lstatOrNull(sharedEntry)) {
          fs.rmSync(staged, { recursive: true, force: true });
          return false;
        }
        fs.renameSync(staged, sharedEntry);
        fs.rmSync(buildEntry, { recursive: true, force: true });
      } catch (copyError) {
        try { fs.rmSync(staged, { recursive: true, force: true }); } catch {}
        throw copyError;
      }
    } else {
      throw error;
    }
  }
  try {
    fs.symlinkSync(sharedEntry, buildEntry);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  return true;
}

function isAccessibleDirectory(directory) {
  try { return fs.statSync(directory).isDirectory(); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return false;
    throw error;
  }
}

function promoteLocalBuildSkills(buildSkillsDir, sharedSkillsDir) {
  let promoted = false;
  for (const name of readDirNamesOrEmpty(buildSkillsDir)) {
    if (!isSharedSkillEntryName(name)) continue;
    const buildEntry = path.join(buildSkillsDir, name);
    const sharedEntry = path.join(sharedSkillsDir, name);
    // Clean up legacy skills/shared -> sharedSkillsDir links from earlier builds.
    if (name === "shared" && linkTargetOrNull(buildEntry) === sharedSkillsDir) {
      try { fs.unlinkSync(buildEntry); } catch (error) { if (error.code !== "ENOENT") throw error; }
      continue;
    }
    if (linkTargetOrNull(buildEntry) !== sharedEntry) {
      if (promoteSkillEntry(buildEntry, sharedEntry)) promoted = true;
    }
  }
  return promoted;
}

function projectSharedSkills(buildSkillsDir, sharedSkillsDir) {
  const sharedNames = new Set(readDirNamesOrEmpty(sharedSkillsDir).filter(isSharedSkillEntryName));
  for (const name of sharedNames) {
    const buildEntry = path.join(buildSkillsDir, name);
    const sharedEntry = path.join(sharedSkillsDir, name);
    if (!lstatOrNull(buildEntry)) {
      try { fs.symlinkSync(sharedEntry, buildEntry); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
  }
  for (const name of readDirNamesOrEmpty(buildSkillsDir)) {
    if (!isSharedSkillEntryName(name)) continue;
    const buildEntry = path.join(buildSkillsDir, name);
    const sharedEntry = path.join(sharedSkillsDir, name);
    if (linkTargetOrNull(buildEntry) === sharedEntry && !sharedNames.has(name) && !lstatOrNull(sharedEntry)) {
      try { fs.unlinkSync(buildEntry); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
}

export function syncCodexBuildSkills({ account, includeSiblings = true } = {}) {
  if (!account?.codexHome || !account?.sharedHome || !account?.accountRoot) return;
  const buildSkillsDir = path.join(account.codexHome, "skills");
  const sharedSkillsDir = path.join(account.sharedHome, "skills");
  if (!isAccessibleDirectory(buildSkillsDir) || !isAccessibleDirectory(sharedSkillsDir)) return;
  const siblingSkillsDirs = [];
  if (includeSiblings) {
    const sharedHash = hash(account.sharedHome);
    const accountRoots = [];
    const accountsDir = account.base ? path.join(account.base, "accounts", "openai-codex") : null;
    if (accountsDir && isAccessibleDirectory(accountsDir)) {
      for (const name of readDirNamesOrEmpty(accountsDir)) {
        const candidate = path.join(accountsDir, name);
        if (lstatOrNull(candidate)?.isDirectory()) accountRoots.push(candidate);
      }
    }
    if (!accountRoots.includes(account.accountRoot)) accountRoots.push(account.accountRoot);
    for (const root of accountRoots) {
      const buildsRoot = path.join(root, "builds");
      for (const artifactDir of readDirNamesOrEmpty(buildsRoot)) {
        const siblingHome = path.join(buildsRoot, artifactDir, sharedHash);
        const candidate = path.join(siblingHome, "skills");
        if (candidate === buildSkillsDir) continue;
        if (!lstatOrNull(candidate)?.isDirectory()) continue;
        const owner = readOwner(siblingHome);
        if (owner?.schema !== 1 || owner.sharedHome !== account.sharedHome || owner.environmentId !== account.environmentId) continue;
        siblingSkillsDirs.push(candidate);
      }
    }
  }
  let promoted = promoteLocalBuildSkills(buildSkillsDir, sharedSkillsDir);
  for (const siblingSkillsDir of siblingSkillsDirs) {
    if (promoteLocalBuildSkills(siblingSkillsDir, sharedSkillsDir)) promoted = true;
  }
  projectSharedSkills(buildSkillsDir, sharedSkillsDir);
  if (promoted) {
    for (const siblingSkillsDir of siblingSkillsDirs) {
      projectSharedSkills(siblingSkillsDir, sharedSkillsDir);
    }
  }
}

export function superviseCodexBuildSkills({ account, debounceMs = 150 } = {}) {
  const buildSkillsDir = path.join(account.codexHome, "skills");
  const sharedSkillsDir = path.join(account.sharedHome, "skills");
  const watchers = [];
  let timer = null;
  let closed = false;

  const flush = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    try { syncCodexBuildSkills({ account, includeSiblings: true }); }
    catch { /* Best-effort live sync; next launch reconciles cleanly. */ }
  };

  const schedule = delay => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (closed) return;
      flush();
    }, delay);
    timer.unref?.();
  };

  const watchDir = (directory, delay) => {
    if (!isAccessibleDirectory(directory)) return;
    try {
      const watcher = fs.watch(directory, (_eventType, filename) => {
        if (closed) return;
        if (typeof filename === "string" && filename.startsWith(".")) return;
        schedule(delay);
      });
      watcher.on("error", () => {});
      watcher.unref?.();
      watchers.push(watcher);
    } catch {
      // Fall back to launch/close reconciliation if the OS cannot watch this dir.
    }
  };

  watchDir(buildSkillsDir, debounceMs);
  watchDir(sharedSkillsDir, Math.min(50, debounceMs));

  return {
    flush,
    close() {
      if (closed) return;
      closed = true;
      for (const watcher of watchers) {
        try { watcher.close(); } catch {}
      }
      watchers.length = 0;
      flush();
    },
  };
}

// Codex removes every unlisted plugin in these marketplaces during account
// sync (core-plugins/remote/remote_installed_plugin_sync.rs). Sharing their
// directories makes other accounts reinstall the bundles and restart MCP.
const REMOTE_MARKETPLACES = new Set([
  "openai-curated-remote", "created-by-me-remote", "workspace-directory",
  "workspace-shared-with-me", "workspace-shared-with-me-private", "workspace-shared-with-me-unlisted",
]);

export function prepareCodexBuildPlugins({ codexHome, sharedHome }) {
  const shared = path.join(sharedHome, "plugins");
  const plugins = path.join(codexHome, "plugins");
  const local = path.join(codexHome, ".aim-plugins");
  const cache = path.join(local, "cache");
  const sharedCache = path.join(shared, "cache");
  for (const dir of [local, cache]) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid()) throw new Error("Invalid private Codex plugin directory.");
  }
  // Local installations and plugin data stay shared. Keep remote staging and
  // all six account-managed catalogs private, even on first use.
  for (const name of ["data", ".plugin-appserver"]) {
    const target = path.join(shared, name);
    if (name === "data") fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    if (lstatOrNull(target)) codexStateLink(path.join(local, name), target);
  }
  const marketplaces = new Set(["openai-bundled", "openai-curated", "openai-primary-runtime",
    ...readDirNamesOrEmpty(sharedCache)]);
  const sources = path.join(sharedHome, "marketplaces");
  for (const name of readDirNamesOrEmpty(sources)) {
    if (isAccessibleDirectory(path.join(sources, name))) marketplaces.add(name);
  }
  for (const name of marketplaces) {
    if (name.startsWith(".") || REMOTE_MARKETPLACES.has(name.toLowerCase())) continue;
    const entry = path.join(cache, name);
    if (lstatOrNull(entry)?.isDirectory()) continue; // Preserve locally installed marketplaces.
    const target = path.join(sharedCache, name);
    if (lstatOrNull(target) && !isAccessibleDirectory(target)) continue;
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    codexStateLink(entry, target);
  }
  // Publish the completed tree without a missing-link window for live sessions.
  if (linkTargetOrNull(plugins) === shared) replaceWithSymlink(plugins, local);
  codexStateLink(plugins, local);
}

export function prepareCodexBuildHome({ account, homeDir, artifactSet }) {
  if (!account?.accountRoot || !account?.sharedHome || !account?.accountId || !account?.environmentId) {
    throw new Error("Codex build home requires prepared account state.");
  }
  if (typeof artifactSet !== "string" || !/^[a-f0-9]{64}$/.test(artifactSet)) {
    throw new Error("Codex build home requires a valid artifact set digest.");
  }
  const codexHome = path.join(account.accountRoot, "builds", artifactSet, hash(account.sharedHome));
  for (const directory of [codexHome, path.join(codexHome, "skills"), codexMcpLockDirectory(homeDir)]) {
    durableCodexMkdir(directory);
  }
  const ownerFile = path.join(codexHome, ".aim-account.json");
  createOnce(ownerFile, JSON.stringify({
    schema: 1,
    accountId: account.accountId,
    environmentId: account.environmentId,
    sharedHome: account.sharedHome,
    accountRoot: account.accountRoot,
    artifactSet,
  }) + "\n");
  const owner = readOwner(codexHome);
  if (owner?.schema !== 1 || owner.accountId !== account.accountId || owner.environmentId !== account.environmentId
    || owner.sharedHome !== account.sharedHome || owner.accountRoot !== account.accountRoot
    || owner.artifactSet !== artifactSet) {
    throw new Error("Codex build home belongs to a different account, environment, settings origin or artifact build.");
  }
  for (const name of ["auth.json", "auth.lock", "installation_id"]) {
    codexStateLink(path.join(codexHome, name), path.join(account.accountRoot, name));
  }
  codexStateLink(path.join(codexHome, "mcp-oauth-locks"), codexMcpLockDirectory(homeDir));
  linkCodexMcpCredentials({ sharedHome: account.sharedHome, codexHome });
  for (const name of BUILD_SHARED_STATE_NAMES) {
    codexStateLink(path.join(codexHome, name), path.join(account.sharedHome, name));
  }
  prepareCodexBuildPlugins({ codexHome, sharedHome: account.sharedHome });
  const buildAccount = Object.freeze({ ...account, codexHome, artifactSet });
  // Keep $CODEX_HOME/skills/.system isolated per Codex artifact build so mixed
  // builds on the same Mac never overwrite each other's bundled skills or
  // trigger cross-session FSEvents rescans, while exposing every shared user
  // skill directly at $CODEX_HOME/skills/<name> and promoting new installs back
  // to sharedHome/skills across builds.
  syncCodexBuildSkills({ account: buildAccount, includeSiblings: true });
  return buildAccount;
}
