import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import lockfile from "proper-lockfile";
import { resolveAimgrStateDir } from "../io/paths.js";
import { codexStateIO } from "../io/codex-state-io.js";
import { parseCodexSettings, updateCodexSettings } from "../io/codex-settings-toml.js";

const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const digest = text => createHash("sha256").update(text).digest("hex");
const MAX_CONCURRENT_ATTEMPTS = 5;
export const CODEX_WRAPPER_MARKER = "# Managed by AI Manager: default-codex-approval-policy-v1";
export const CODEX_LOGIN_HOOK_MARKER = "# Managed by AI Manager: codex-login-path-v1";
const CODEX_LOGIN_HOOK_COMMENT = `${CODEX_LOGIN_HOOK_MARKER} (comment out to opt out)`;
const CODEX_LOGIN_SOURCE_LINE = '[ ! -r "$HOME/.config/aimgr/codex-login.sh" ] || . "$HOME/.config/aimgr/codex-login.sh"';
const CODEX_LOGIN_MANAGED_BLOCK = `${CODEX_LOGIN_HOOK_COMMENT}\n${CODEX_LOGIN_SOURCE_LINE}\n`;
const CODEX_LOGIN_MANAGED_BLOCK_NO_NL = `${CODEX_LOGIN_HOOK_COMMENT}\n${CODEX_LOGIN_SOURCE_LINE}`;
const CODEX_PRESERVED_NAME = ".codex.aimgr-native";
const DEFAULT_CODEX_FALLBACK_PATHS = ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"];
const DEFAULT_CODEX_PROFILE_HELPER = fileURLToPath(new URL("../../scripts/codex-profile-policy.mjs", import.meta.url));

function shellSingleQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function unquoteShellSingle(quoted) {
  return quoted.slice(1, -1).replaceAll("'\\''", "'");
}

function renderCodexWrapper(targetPath, { nodeBin, profileHelperPath }) {
  const quotedTarget = shellSingleQuote(targetPath);
  const quotedNodeBin = shellSingleQuote(nodeBin);
  const quotedProfileHelper = shellSingleQuote(profileHelperPath);
  return [
    "#!/bin/sh",
    CODEX_WRAPPER_MARKER,
    "# Wraps the machine's existing Codex command without modifying any vendor binary.",
    "# Preserves explicit approval policy flags/config and profiles that define approval_policy.",
    "set -eu",
    "aimgr_codex_config_kind() {",
    "  val=$1",
    "  while :; do",
    "    case \"$val\" in",
    "      ' '*|'\t'*|'\"'*|\"'\"*) val=${val#?} ;;",
    "      *) break ;;",
    "    esac",
    "  done",
    "  case \"$val\" in",
    "    approval_policy=*|approval_policy.*|approval_policy' '*|approval_policy'\t'*|approval_policy'\"'*|approval_policy\"'\"*) return 0 ;;",
    "    profiles.*approval_policy*|profiles'\"'*approval_policy*|profiles\"'\"*approval_policy*) return 0 ;;",
    "    profile=*|profile' '*|profile'\t'*|profile'\"'*|profile\"'\"*) return 2 ;;",
    "  esac",
    "  return 1",
    "}",
    "aimgr_explicit=0",
    "aimgr_expect_config=0",
    "aimgr_expect_profile=0",
    "aimgr_skip_next=0",
    "aimgr_profile_kind=\"\"",
    "aimgr_profile_val=\"\"",
    "aimgr_record_profile() {",
    "  if [ -n \"$aimgr_profile_kind\" ]; then",
    "    aimgr_explicit=1",
    "  else",
    "    aimgr_profile_kind=$1",
    "    aimgr_profile_val=$2",
    "  fi",
    "}",
    "aimgr_handle_config() {",
    "  aimgr_rc=0",
    "  aimgr_codex_config_kind \"$1\" || aimgr_rc=$?",
    "  if [ \"$aimgr_rc\" -eq 0 ]; then",
    "    aimgr_explicit=1",
    "  elif [ \"$aimgr_rc\" -eq 2 ]; then",
    "    aimgr_record_profile config \"$1\"",
    "  fi",
    "}",
    "for arg in \"$@\"; do",
    "  if [ \"$aimgr_skip_next\" -eq 1 ]; then",
    "    aimgr_skip_next=0",
    "    continue",
    "  fi",
    "  if [ \"$aimgr_expect_profile\" -eq 1 ]; then",
    "    aimgr_expect_profile=0",
    "    aimgr_record_profile name \"$arg\"",
    "    if [ \"$aimgr_explicit\" -eq 1 ]; then break; fi",
    "    continue",
    "  fi",
    "  if [ \"$aimgr_expect_config\" -eq 1 ]; then",
    "    aimgr_expect_config=0",
    "    aimgr_handle_config \"$arg\"",
    "    if [ \"$aimgr_explicit\" -eq 1 ]; then break; fi",
    "    continue",
    "  fi",
    "  case \"$arg\" in",
    "    --) break ;;",
    "    -p|--profile) aimgr_expect_profile=1 ;;",
    "    --profile=*)",
    "      aimgr_record_profile name \"${arg#--profile=}\"",
    "      if [ \"$aimgr_explicit\" -eq 1 ]; then break; fi",
    "      ;;",
    "    -p?*)",
    "      aimgr_val=${arg#-p}",
    "      case \"$aimgr_val\" in =*) aimgr_val=${aimgr_val#=} ;; esac",
    "      aimgr_record_profile name \"$aimgr_val\"",
    "      if [ \"$aimgr_explicit\" -eq 1 ]; then break; fi",
    "      ;;",
    "    -a|--ask-for-approval|--ask-for-approval=*|-a?*) aimgr_explicit=1; break ;;",
    "    --approve-for-me|--not-so-yolo|--full-auto) aimgr_explicit=1; break ;;",
    "    -c|--config) aimgr_expect_config=1 ;;",
    "    --config=*)",
    "      aimgr_handle_config \"${arg#--config=}\"",
    "      if [ \"$aimgr_explicit\" -eq 1 ]; then break; fi",
    "      ;;",
    "    -c?*)",
    "      aimgr_val=${arg#-c}",
    "      case \"$aimgr_val\" in =*) aimgr_val=${aimgr_val#=} ;; esac",
    "      aimgr_handle_config \"$aimgr_val\"",
    "      if [ \"$aimgr_explicit\" -eq 1 ]; then break; fi",
    "      ;;",
    "    -m|--model|-s|--sandbox|-C|--cd|-i|--image|--add-dir|--output-schema|-o|--output-last-message|--local-provider|--color|--listen|--enable|--disable|--env|--remote|--remote-auth-token-env|--cloud-skills-snapshot|--thread-source|--cyber-access-program|--exec-server)",
    "      aimgr_skip_next=1",
    "      ;;",
    "  esac",
    "done",
    "if [ \"$aimgr_explicit\" -eq 1 ] || [ \"$aimgr_expect_profile\" -eq 1 ] || [ \"$aimgr_expect_config\" -eq 1 ]; then",
    `  exec ${quotedTarget} "$@"`,
    "fi",
    "if [ -n \"$aimgr_profile_kind\" ]; then",
    "  if [ -n \"${CODEX_HOME:-}\" ]; then",
    "    aimgr_codex_home=$CODEX_HOME",
    "  elif [ -n \"${HOME:-}\" ]; then",
    "    aimgr_codex_home=\"$HOME/.codex\"",
    "  else",
    "    aimgr_codex_home=\"\"",
    "  fi",
    `  if ${quotedNodeBin} ${quotedProfileHelper} "$aimgr_codex_home" "$aimgr_profile_kind" "$aimgr_profile_val" >/dev/null 2>&1; then`,
    "    :",
    "  else",
    `    exec ${quotedTarget} "$@"`,
    "  fi",
    "fi",
    `exec ${quotedTarget} -c 'approval_policy="never"' "$@"`,
    "",
  ].join("\n");
}

function parseAimgrCodexWrapper(text) {
  if (typeof text !== "string" || !text.includes(CODEX_WRAPPER_MARKER)) return null;
  const match = text.match(/^[ \t]*exec ('(?:[^']|'\\'')*') -c 'approval_policy="never"' "\$@"$/m);
  if (!match) return null;
  return { target: unquoteShellSingle(match[1]) };
}

function isExecutableRegularFile(filePath, fsImpl) {
  try {
    const stat = fsImpl.statSync(filePath);
    if (!stat.isFile()) return false;
    fsImpl.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readSmallTargetText(filePath, fsImpl, maxBytes = 16 * 1024) {
  try {
    const st = fsImpl.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return fsImpl.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function sameRealPath(left, right, fsImpl) {
  try {
    return fsImpl.realpathSync(left) === fsImpl.realpathSync(right);
  } catch {
    return path.resolve(left) === path.resolve(right);
  }
}

// Compares two PATH entries by canonical directory and exact basename, so a symlink
// such as codex-bin/codex stays distinct from the file it points to.
function sameEntryPath(left, right, fsImpl) {
  const canonical = entry => {
    const dir = path.dirname(path.resolve(entry));
    let canonicalDir = dir;
    try { canonicalDir = fsImpl.realpathSync(dir); } catch {}
    return path.join(canonicalDir, path.basename(entry));
  };
  return canonical(left) === canonical(right);
}

function stripPathEntries(pathEnv, dirToRemove, fsImpl) {
  if (!pathEnv || !dirToRemove) return pathEnv;
  const resolvedRemove = path.resolve(dirToRemove);
  let realRemove = null;
  try { realRemove = fsImpl.realpathSync(dirToRemove); } catch {}
  return String(pathEnv).split(path.delimiter).filter(entry => {
    if (!entry) return true;
    if (path.resolve(entry) === resolvedRemove) return false;
    if (realRemove) {
      try {
        if (fsImpl.realpathSync(entry) === realRemove) return false;
      } catch {}
    }
    return true;
  }).join(path.delimiter);
}

function isValidWrapperTarget(candidate, wrapperPath, fsImpl) {
  if (!isExecutableRegularFile(candidate, fsImpl)) return false;
  if (sameRealPath(candidate, wrapperPath, fsImpl)) return false;
  const text = readSmallTargetText(candidate, fsImpl);
  if (text && text.includes(CODEX_WRAPPER_MARKER)) return false;
  return true;
}

function findUnderlyingCodexOnPath({ binDir, pathEnv, fallbackPaths = DEFAULT_CODEX_FALLBACK_PATHS, fsImpl = fs }) {
  let canonicalBinDir = path.resolve(binDir);
  try { canonicalBinDir = fsImpl.realpathSync(binDir); } catch {}
  const wrapperPath = path.join(canonicalBinDir, "codex");
  const dirs = String(pathEnv ?? "").split(path.delimiter).filter(Boolean);
  const candidates = [...dirs.map(dir => path.join(dir, "codex")), ...fallbackPaths];
  const seen = new Set();
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    let candidateDir = path.dirname(resolved);
    try { candidateDir = fsImpl.realpathSync(candidateDir); } catch {}
    if (candidateDir === canonicalBinDir) continue;
    if (sameRealPath(resolved, wrapperPath, fsImpl)) continue;
    if (!isExecutableRegularFile(resolved, fsImpl)) continue;
    const text = readSmallTargetText(resolved, fsImpl);
    if (text && text.includes(CODEX_WRAPPER_MARKER)) continue;
    return resolved;
  }
  return null;
}

function resolveTargetFile(filePath, fsImpl) {
  const linkStat = fsImpl.lstatSync(filePath, { throwIfNoEntry: false });
  if (!linkStat) return { exists: false, target: filePath, mode: null };
  let target = filePath;
  if (linkStat.isSymbolicLink()) {
    try {
      target = fsImpl.realpathSync(filePath);
    } catch {
      throw new Error(`Refusing to modify dangling symlink ${filePath}.`);
    }
  }
  const stat = fsImpl.statSync(target);
  if (!stat.isFile()) {
    throw new Error(`Refusing to modify non-regular file ${filePath}.`);
  }
  return { exists: true, target, mode: stat.mode & 0o777 };
}

function flushParentDir(targetPath, fsImpl) {
  const dir = path.dirname(targetPath);
  let fd;
  try {
    fd = fsImpl.openSync(dir, "r");
    fsImpl.fsyncSync(fd);
  } catch (error) {
    if (!["EACCES", "EINVAL", "EROFS"].includes(error?.code)) throw error;
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch {}
    }
  }
}

function writeStagedFile(targetPath, content, { mode, fsImpl = fs }) {
  const dir = path.dirname(targetPath);
  const staged = path.join(dir, `.${path.basename(targetPath)}.aimgr-${process.pid}-${randomUUID()}`);
  let fd;
  try {
    fd = fsImpl.openSync(staged, "wx", mode);
    fsImpl.writeFileSync(fd, content);
    fsImpl.fchmodSync(fd, mode);
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    fd = undefined;
    return staged;
  } catch (error) {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch {}
    }
    try { fsImpl.rmSync(staged, { force: true }); } catch {}
    throw error;
  }
}

function writeFileAtomically(targetPath, content, { mode, fsImpl = fs }) {
  const staged = writeStagedFile(targetPath, content, { mode, fsImpl });
  try {
    fsImpl.renameSync(staged, targetPath);
    flushParentDir(targetPath, fsImpl);
  } catch (error) {
    try { fsImpl.rmSync(staged, { force: true }); } catch {}
    throw error;
  }
}

function copyFileAtomically(sourcePath, targetPath, { mode, fsImpl = fs }) {
  const staged = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.aimgr-${process.pid}-${randomUUID()}`);
  let fd;
  try {
    fsImpl.copyFileSync(sourcePath, staged, fs.constants.COPYFILE_EXCL);
    fd = fsImpl.openSync(staged, "r");
    fsImpl.fchmodSync(fd, mode);
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    fd = undefined;
    fsImpl.renameSync(staged, targetPath);
    flushParentDir(targetPath, fsImpl);
  } catch (error) {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch {}
    }
    try { fsImpl.rmSync(staged, { force: true }); } catch {}
    throw error;
  }
}

function writeSymlinkAtomically(linkPath, linkTarget, { fsImpl = fs }) {
  const staged = path.join(path.dirname(linkPath), `.${path.basename(linkPath)}.aimgr-${process.pid}-${randomUUID()}`);
  try {
    fsImpl.symlinkSync(linkTarget, staged);
    fsImpl.renameSync(staged, linkPath);
    flushParentDir(linkPath, fsImpl);
  } catch (error) {
    try { fsImpl.rmSync(staged, { force: true }); } catch {}
    throw error;
  }
}

async function withTargetLock(lockPath, fn, fsImpl = fs) {
  fsImpl.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(lockPath, {
    realpath: false,
    retries: { retries: 150, factor: 1.2, minTimeout: 20, maxTimeout: 250, randomize: true },
    stale: 30_000,
  });
  try {
    return await fn();
  } finally {
    await release();
  }
}

async function publishWithConcurrentMerge({
  filePath,
  createMode,
  lockPathForTarget,
  compute,
  fsImpl = fs,
  stateIO = codexStateIO,
  beforePublish,
}) {
  const initial = resolveTargetFile(filePath, fsImpl);
  let lockTarget;
  if (initial.exists) {
    lockTarget = initial.target;
  } else {
    fsImpl.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    lockTarget = path.join(fsImpl.realpathSync(path.dirname(filePath)), path.basename(filePath));
  }
  return await withTargetLock(lockPathForTarget(lockTarget), async () => {
    for (let attempt = 0; attempt < MAX_CONCURRENT_ATTEMPTS; attempt += 1) {
      const resolved = resolveTargetFile(filePath, fsImpl);
      if (!resolved.exists) {
        const next = compute(null, filePath);
        fsImpl.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
        const staged = writeStagedFile(filePath, next.content, { mode: createMode, fsImpl });
        try {
          beforePublish?.("create", filePath, attempt);
          fsImpl.linkSync(staged, filePath);
          fsImpl.unlinkSync(staged);
          flushParentDir(filePath, fsImpl);
          return { ok: true, changed: true, created: true, path: filePath };
        } catch (error) {
          try { fsImpl.rmSync(staged, { force: true }); } catch {}
          if (error?.code === "EEXIST") continue;
          throw error;
        }
      }

      const raw = fsImpl.readFileSync(resolved.target, "utf8");
      const next = compute(raw, resolved.target);
      if (!next.changed) {
        return { ok: true, changed: false, created: false, path: resolved.target };
      }

      let staged = writeStagedFile(resolved.target, next.content, { mode: resolved.mode, fsImpl });
      let published = next.content;
      try {
        beforePublish?.("exchange", resolved.target, attempt);
        stateIO({ operation: "exchange", target: resolved.target, staged });
      } catch (error) {
        try { fsImpl.rmSync(staged, { force: true }); } catch {}
        throw error;
      }

      let expectedDisplaced = raw;
      for (let mergeAttempt = 0; mergeAttempt < MAX_CONCURRENT_ATTEMPTS; mergeAttempt += 1) {
        const displaced = fsImpl.readFileSync(staged, "utf8");
        if (displaced === expectedDisplaced) {
          fsImpl.rmSync(staged, { force: true });
          return { ok: true, changed: true, created: false, path: resolved.target };
        }
        // Another writer updated resolved.target between our read and atomic swap.
        // Re-merge our single default key onto their displaced bytes, or restore
        // their exact file if the default is already satisfied or cannot merge safely.
        let remerged;
        try {
          remerged = compute(displaced, resolved.target);
        } catch (error) {
          try { stateIO({ operation: "exchange", target: resolved.target, staged }); } finally {
            fsImpl.rmSync(staged, { force: true });
          }
          throw error;
        }
        if (!remerged.changed) {
          try { stateIO({ operation: "exchange", target: resolved.target, staged }); } finally {
            fsImpl.rmSync(staged, { force: true });
          }
          return { ok: true, changed: false, created: false, path: resolved.target };
        }
        if (mergeAttempt + 1 >= MAX_CONCURRENT_ATTEMPTS) {
          try { stateIO({ operation: "exchange", target: resolved.target, staged }); } finally {
            fsImpl.rmSync(staged, { force: true });
          }
          throw new Error(`Concurrent edits prevented updating ${resolved.target}.`);
        }
        const modeNow = fsImpl.statSync(staged).mode & 0o777;
        const nextStaged = writeStagedFile(resolved.target, remerged.content, { mode: modeNow, fsImpl });
        try {
          beforePublish?.("remerge", resolved.target, mergeAttempt);
          stateIO({ operation: "exchange", target: resolved.target, staged: nextStaged });
        } catch (error) {
          fsImpl.rmSync(nextStaged, { force: true });
          try { stateIO({ operation: "exchange", target: resolved.target, staged }); } finally {
            fsImpl.rmSync(staged, { force: true });
          }
          throw error;
        }
        fsImpl.rmSync(staged, { force: true });
        expectedDisplaced = published;
        published = remerged.content;
        staged = nextStaged;
      }
    }
    throw new Error(`Concurrent edits prevented updating ${filePath}.`);
  }, fsImpl);
}

function readOptionalManagedCodexRequirements({
  etcDirectory,
  platform = process.platform,
  codexRuntimeRoot = "/opt/aimgr-codex-runtime",
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
} = {}) {
  const resolvedEtc = etcDirectory ?? (fsImpl.existsSync("/etc") ? fsImpl.realpathSync("/etc") : "/etc");
  const requirementsPath = path.join(resolvedEtc, "codex", "requirements.toml");
  let lower;
  const reqStat = fsImpl.lstatSync(requirementsPath, { throwIfNoEntry: false });
  if (reqStat) {
    if (!fsImpl.statSync(requirementsPath).isFile()) {
      throw new Error(`Managed Codex policy ${requirementsPath} is not a regular file.`);
    }
    lower = parseCodexSettings(fsImpl.readFileSync(requirementsPath, "utf8")).value;
  }
  let higher;
  if (platform === "darwin" && etcDirectory === undefined) {
    let helper = null;
    try {
      const activePath = path.join(codexRuntimeRoot, "active.json");
      const active = JSON.parse(fsImpl.readFileSync(activePath, "utf8"));
      if (typeof active?.artifactSet === "string" && /^[a-f0-9]{64}$/.test(active.artifactSet)) {
        const candidate = path.join(codexRuntimeRoot, "artifacts", active.artifactSet, "managed-preferences");
        if (fsImpl.existsSync(candidate)) helper = candidate;
      }
    } catch {
      helper = null;
    }
    if (helper) {
      const forced = JSON.parse(execFileSyncImpl(helper, [], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin" },
        timeout: 5000,
        maxBuffer: 5 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      }));
      if (forced?.requirements_toml_base64 !== undefined) {
        if (typeof forced.requirements_toml_base64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(forced.requirements_toml_base64)) {
          throw new Error("Managed Codex forced requirements_toml_base64 is invalid.");
        }
        const decoded = Buffer.from(forced.requirements_toml_base64, "base64").toString("utf8");
        higher = parseCodexSettings(decoded).value;
      }
    }
  }
  const allowed = higher?.allowed_approval_policies !== undefined
    ? higher.allowed_approval_policies
    : lower?.allowed_approval_policies;
  return !Array.isArray(allowed) || allowed.includes("never");
}

function insertTopLevelCodexKey(text, key, valueLiteral) {
  const hasBom = text.startsWith("\uFEFF");
  const body = hasBom ? text.slice(1) : text;
  const assignment = `${key} = ${valueLiteral}\n`;
  if (!body.trim()) return hasBom ? `\uFEFF${assignment}` : assignment;
  return hasBom ? `\uFEFF${assignment}${body}` : `${assignment}${body}`;
}

function computeClaudeSettings(raw, targetPath) {
  if (raw === null) {
    return {
      changed: true,
      content: `${JSON.stringify({ permissions: { denyInsteadOfPrompting: true } }, null, 2)}\n`,
    };
  }
  const stripped = raw.replace(/^\uFEFF/, "");
  let parsed;
  try {
    parsed = stripped.trim() ? JSON.parse(stripped) : {};
  } catch {
    throw new Error(`Refusing to modify malformed JSON in ${targetPath}.`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Refusing to modify non-object JSON in ${targetPath}.`);
  }
  if (parsed.permissions !== undefined && !isPlainObject(parsed.permissions)) {
    throw new Error(`Refusing to modify non-object permissions field in ${targetPath}.`);
  }
  if (parsed.permissions?.denyInsteadOfPrompting === true) {
    return { changed: false, content: raw };
  }
  const next = {
    ...parsed,
    permissions: {
      ...(parsed.permissions ?? {}),
      denyInsteadOfPrompting: true,
    },
  };
  return { changed: true, content: `${JSON.stringify(next, null, 2)}\n` };
}

function computeCodexSettings(raw, targetPath) {
  if (raw === null) {
    return { changed: true, content: 'approval_policy = "never"\n' };
  }
  let parsed;
  try {
    parsed = parseCodexSettings(raw);
  } catch {
    throw new Error(`Refusing to modify malformed TOML in ${targetPath}.`);
  }
  if (parsed.value.approval_policy === "never") {
    return { changed: false, content: raw };
  }
  const updated = Object.hasOwn(parsed.value, "approval_policy")
    ? updateCodexSettings(raw, [{ keys: ["approval_policy"], value: "never" }])
    : insertTopLevelCodexKey(raw, "approval_policy", '"never"');
  if (parseCodexSettings(updated).value.approval_policy !== "never") {
    throw new Error(`Failed to verify updated approval_policy in ${targetPath}.`);
  }
  return { changed: true, content: updated };
}

export async function ensureNativeClaudeDefaultSettings({
  homeDir,
  apply = true,
  fsImpl = fs,
  stateIO = codexStateIO,
  beforePublish,
} = {}) {
  if (!homeDir || !path.isAbsolute(homeDir)) {
    throw new Error("ensureNativeClaudeDefaultSettings requires an absolute homeDir.");
  }
  const filePath = path.join(homeDir, ".claude", "settings.json");
  const resolved = resolveTargetFile(filePath, fsImpl);
  if (!resolved.exists) {
    if (!apply) {
      return { ok: false, changed: false, path: filePath, reason: "missing ~/.claude/settings.json" };
    }
  } else {
    const raw = fsImpl.readFileSync(resolved.target, "utf8");
    const check = computeClaudeSettings(raw, resolved.target);
    if (!check.changed) {
      return { ok: true, changed: false, created: false, path: resolved.target };
    }
    if (!apply) {
      return {
        ok: false,
        changed: false,
        path: resolved.target,
        reason: `permissions.denyInsteadOfPrompting is not true in ${resolved.target}`,
      };
    }
  }
  const stateDir = resolveAimgrStateDir({ homeDir });
  return await publishWithConcurrentMerge({
    filePath,
    createMode: 0o644,
    lockPathForTarget: target => path.join(stateDir, "settings-locks", `claude-${digest(target)}`),
    compute: computeClaudeSettings,
    fsImpl,
    stateIO,
    beforePublish,
  });
}

export async function ensureNativeCodexDefaultSettings({
  homeDir,
  apply = true,
  etcDirectory,
  managedAllowsNever,
  platform = process.platform,
  codexRuntimeRoot = "/opt/aimgr-codex-runtime",
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
  stateIO = codexStateIO,
  beforePublish,
} = {}) {
  if (!homeDir || !path.isAbsolute(homeDir)) {
    throw new Error("ensureNativeCodexDefaultSettings requires an absolute homeDir.");
  }
  const filePath = path.join(homeDir, ".codex", "config.toml");
  const allowsNever = typeof managedAllowsNever === "boolean"
    ? managedAllowsNever
    : readOptionalManagedCodexRequirements({ etcDirectory, platform, codexRuntimeRoot, fsImpl, execFileSyncImpl });
  if (!allowsNever) {
    return { ok: true, changed: false, created: false, skipped: "managed_policy", path: filePath };
  }

  const resolved = resolveTargetFile(filePath, fsImpl);
  if (!resolved.exists) {
    if (!apply) {
      return { ok: false, changed: false, path: filePath, reason: "missing ~/.codex/config.toml" };
    }
  } else {
    const raw = fsImpl.readFileSync(resolved.target, "utf8");
    const check = computeCodexSettings(raw, resolved.target);
    if (!check.changed) {
      return { ok: true, changed: false, created: false, path: resolved.target };
    }
    if (!apply) {
      return {
        ok: false,
        changed: false,
        path: resolved.target,
        reason: `approval_policy is not "never" in ${resolved.target}`,
      };
    }
  }
  // Share the exact source lock path used by src/io/codex-settings.js so
  // live Codex settings reconciliation never races this update.
  const stateDir = resolveAimgrStateDir({ homeDir });
  return await publishWithConcurrentMerge({
    filePath,
    createMode: 0o600,
    lockPathForTarget: target => path.join(stateDir, "codex-settings", `source-${digest(target)}`),
    compute: computeCodexSettings,
    fsImpl,
    stateIO,
    beforePublish,
  });
}

/** Ensure bare `codex` on PATH passes default `-c approval_policy="never"`
 * before user args so resuming pre-existing `on-request` threads also takes
 * `approval_policy="never"` without replacing vendor binaries or editing
 * thread history. Preserves any existing symlink target or local wrapper
 * script verbatim at `.codex.aimgr-native`. */
export async function ensureNativeCodexCommandWrapper({
  homeDir,
  binDir,
  apply = true,
  pathEnv = process.env.PATH ?? "",
  fallbackPaths = DEFAULT_CODEX_FALLBACK_PATHS,
  etcDirectory,
  managedAllowsNever,
  platform = process.platform,
  codexRuntimeRoot = "/opt/aimgr-codex-runtime",
  nodeBin = process.env.AIMGR_NODE_BIN || process.execPath,
  profileHelperPath = DEFAULT_CODEX_PROFILE_HELPER,
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
} = {}) {
  if (!homeDir || !path.isAbsolute(homeDir)) {
    throw new Error("ensureNativeCodexCommandWrapper requires an absolute homeDir.");
  }
  const resolvedBinDir = path.resolve(binDir || path.join(homeDir, ".local", "bin"));
  const resolvedNodeBin = path.resolve(nodeBin);
  const resolvedProfileHelper = path.resolve(profileHelperPath);
  const wrapperPath = path.join(resolvedBinDir, "codex");
  const preservedPath = path.join(resolvedBinDir, CODEX_PRESERVED_NAME);

  const allowsNever = typeof managedAllowsNever === "boolean"
    ? managedAllowsNever
    : readOptionalManagedCodexRequirements({ etcDirectory, platform, codexRuntimeRoot, fsImpl, execFileSyncImpl });

  const existingStat = fsImpl.lstatSync(wrapperPath, { throwIfNoEntry: false });
  const existingText = existingStat?.isFile() ? readSmallTargetText(wrapperPath, fsImpl) : null;
  const parsedExisting = existingText ? parseAimgrCodexWrapper(existingText) : null;

  const lockPathForBin = () => {
    let canonicalDir = resolvedBinDir;
    try { canonicalDir = fsImpl.realpathSync(resolvedBinDir); } catch {}
    const stateDir = resolveAimgrStateDir({ homeDir });
    return path.join(stateDir, "settings-locks", `codex-bin-${digest(path.join(canonicalDir, "codex"))}`);
  };

  if (!allowsNever) {
    if (!parsedExisting) {
      return { ok: true, changed: false, skipped: "managed_policy", path: wrapperPath };
    }
    if (!apply) {
      return {
        ok: false,
        changed: false,
        path: wrapperPath,
        reason: `${wrapperPath} still injects approval_policy="never" despite managed policy restriction`,
      };
    }
    return await withTargetLock(lockPathForBin(), async () => {
      const currentStat = fsImpl.lstatSync(wrapperPath, { throwIfNoEntry: false });
      const currentText = currentStat?.isFile() ? readSmallTargetText(wrapperPath, fsImpl) : null;
      if (!currentText || !parseAimgrCodexWrapper(currentText)) {
        return { ok: true, changed: false, skipped: "managed_policy", path: wrapperPath };
      }
      const preservedStat = fsImpl.lstatSync(preservedPath, { throwIfNoEntry: false });
      if (preservedStat) {
        fsImpl.renameSync(preservedPath, wrapperPath);
      } else {
        fsImpl.rmSync(wrapperPath, { force: true });
      }
      flushParentDir(wrapperPath, fsImpl);
      return { ok: true, changed: true, restored: Boolean(preservedStat), skipped: "managed_policy", path: wrapperPath };
    }, fsImpl);
  }

  // Fast-path: our wrapper is already installed and delegates to a valid non-self executable.
  if (parsedExisting && isValidWrapperTarget(parsedExisting.target, wrapperPath, fsImpl)) {
    const expected = renderCodexWrapper(parsedExisting.target, {
      nodeBin: resolvedNodeBin,
      profileHelperPath: resolvedProfileHelper,
    });
    if (existingText === expected) {
      return { ok: true, changed: false, path: wrapperPath, target: parsedExisting.target };
    }
  }

  if (!apply) {
    if (!existingStat) {
      const found = findUnderlyingCodexOnPath({ binDir: resolvedBinDir, pathEnv, fallbackPaths, fsImpl });
      if (!found) {
        return { ok: true, changed: false, skipped: "codex_not_found", path: wrapperPath };
      }
      return {
        ok: false,
        changed: false,
        path: wrapperPath,
        reason: `missing managed ${wrapperPath} wrapper for ${found}`,
      };
    }
    return {
      ok: false,
      changed: false,
      path: wrapperPath,
      reason: `${wrapperPath} is not configured to default approval_policy="never"`,
    };
  }

  fsImpl.mkdirSync(resolvedBinDir, { recursive: true, mode: 0o755 });
  return await withTargetLock(lockPathForBin(), async () => {
    const stat = fsImpl.lstatSync(wrapperPath, { throwIfNoEntry: false });
    if (stat && !stat.isFile() && !stat.isSymbolicLink()) {
      throw new Error(`Refusing to modify non-file ${wrapperPath}.`);
    }

    let targetPath = null;
    let preserved = false;

    if (!stat) {
      targetPath = findUnderlyingCodexOnPath({ binDir: resolvedBinDir, pathEnv, fallbackPaths, fsImpl });
      if (!targetPath) {
        return { ok: true, changed: false, skipped: "codex_not_found", path: wrapperPath };
      }
    } else if (stat.isSymbolicLink()) {
      const rawLink = fsImpl.readlinkSync(wrapperPath);
      const resolvedLink = path.resolve(resolvedBinDir, rawLink);
      if (resolvedLink === path.resolve(wrapperPath)) {
        throw new Error(`Refusing to wrap self-referential symlink ${wrapperPath}.`);
      }
      if (!isExecutableRegularFile(resolvedLink, fsImpl)) {
        throw new Error(`Refusing to wrap dangling or non-executable symlink ${wrapperPath} -> ${rawLink}.`);
      }
      const linkText = readSmallTargetText(resolvedLink, fsImpl);
      if (linkText && linkText.includes(CODEX_WRAPPER_MARKER)) {
        throw new Error(`Refusing to wrap recursive AI Manager wrapper ${wrapperPath}.`);
      }
      // Preserve the original symlink verbatim for inspection and clean rollback.
      if (resolvedLink !== path.resolve(preservedPath)) {
        writeSymlinkAtomically(preservedPath, rawLink, { fsImpl });
      }
      targetPath = resolvedLink;
      preserved = true;
    } else {
      const text = readSmallTargetText(wrapperPath, fsImpl);
      const current = text ? parseAimgrCodexWrapper(text) : null;
      if (current) {
        if (isValidWrapperTarget(current.target, wrapperPath, fsImpl)) {
          targetPath = current.target;
        } else if (isValidWrapperTarget(preservedPath, wrapperPath, fsImpl)) {
          targetPath = preservedPath;
        } else {
          targetPath = findUnderlyingCodexOnPath({ binDir: resolvedBinDir, pathEnv, fallbackPaths, fsImpl });
        }
        if (!targetPath) {
          throw new Error(`Existing ${wrapperPath} target is missing and no underlying codex was found.`);
        }
      } else {
        // Regular non-AIM file (for example Linux home's NVM bash wrapper):
        // preserve exact bytes and mode verbatim at .codex.aimgr-native before
        // installing the AIM shim that execs it with -c approval_policy="never".
        if (!isExecutableRegularFile(wrapperPath, fsImpl)) {
          throw new Error(`Refusing to wrap non-executable file ${wrapperPath}.`);
        }
        const originalMode = stat.mode & 0o777;
        copyFileAtomically(wrapperPath, preservedPath, { mode: originalMode, fsImpl });
        targetPath = preservedPath;
        preserved = true;
      }
    }

    const desired = renderCodexWrapper(targetPath, {
      nodeBin: resolvedNodeBin,
      profileHelperPath: resolvedProfileHelper,
    });
    const existingAfter = stat?.isFile() ? readSmallTargetText(wrapperPath, fsImpl) : null;
    if (existingAfter === desired) {
      return { ok: true, changed: false, path: wrapperPath, target: targetPath, preserved };
    }
    writeFileAtomically(wrapperPath, desired, { mode: 0o755, fsImpl });
    return { ok: true, changed: true, path: wrapperPath, target: targetPath, preserved };
  }, fsImpl);
}

function renderCodexLoginHook({ codexBinDir, targetPath }) {
  const quotedCodexBinDir = shellSingleQuote(codexBinDir);
  const quotedTarget = shellSingleQuote(targetPath);
  return [
    CODEX_LOGIN_HOOK_MARKER,
    "# Prepends AI Manager's Codex-only shim directory in login shells only when bare",
    "# `codex` would otherwise resolve to the unwrapped underlying binary instead of",
    "# the user's managed Codex wrapper. Preserves all unrelated command resolution.",
    "# Set AIMGR_NO_CODEX_LOGIN_HOOK=1 or comment out the startup source line to opt out.",
    'if [ "${AIMGR_NO_CODEX_LOGIN_HOOK:-0}" != "1" ]; then',
    `  aimgr_codex_bin_dir=${quotedCodexBinDir}`,
    `  aimgr_codex_target=${quotedTarget}`,
    '  if [ -x "$aimgr_codex_bin_dir/codex" ]; then',
    '    aimgr_codex_resolved="$(command -v codex 2>/dev/null || true)"',
    '    case "$aimgr_codex_resolved" in',
    '      /*)',
    '        if [ ! "$aimgr_codex_resolved" -ef "$aimgr_codex_bin_dir/codex" ] && [ "$aimgr_codex_resolved" -ef "$aimgr_codex_target" ]; then',
    '          aimgr_codex_new_path="$aimgr_codex_bin_dir"',
    '          if [ -n "${PATH:-}" ]; then',
    '            aimgr_codex_rest="$PATH:"',
    '            while [ -n "$aimgr_codex_rest" ]; do',
    '              aimgr_codex_entry=${aimgr_codex_rest%%:*}',
    '              aimgr_codex_rest=${aimgr_codex_rest#*:}',
    '              if [ "$aimgr_codex_entry" != "$aimgr_codex_bin_dir" ]; then',
    '                aimgr_codex_new_path="$aimgr_codex_new_path:$aimgr_codex_entry"',
    '              fi',
    '            done',
    '          fi',
    '          PATH="$aimgr_codex_new_path"',
    '          export PATH',
    '        fi',
    '        ;;',
    '    esac',
    '  fi',
    '  unset aimgr_codex_bin_dir aimgr_codex_target aimgr_codex_resolved aimgr_codex_new_path aimgr_codex_rest aimgr_codex_entry',
    'fi',
    "",
  ].join("\n");
}

function selectBashLoginStartupFile(homeDir, fsImpl) {
  for (const name of [".bash_profile", ".bash_login", ".profile"]) {
    const candidate = path.join(homeDir, name);
    if (fsImpl.lstatSync(candidate, { throwIfNoEntry: false })) {
      return { path: candidate, existed: true, name };
    }
  }
  return { path: path.join(homeDir, ".profile"), existed: false, name: ".profile" };
}

function findIntactCodexLoginBlock(raw) {
  if (typeof raw !== "string" || !raw) return null;
  let searchFrom = 0;
  while (searchFrom <= raw.length) {
    const idx = raw.indexOf(CODEX_LOGIN_HOOK_COMMENT, searchFrom);
    if (idx === -1) return null;
    if (idx === 0 || raw[idx - 1] === "\n") {
      if (raw.startsWith(CODEX_LOGIN_MANAGED_BLOCK, idx)) {
        const end = idx + CODEX_LOGIN_MANAGED_BLOCK.length;
        return { start: idx, end, atEof: end === raw.length };
      }
      if (raw.startsWith(CODEX_LOGIN_MANAGED_BLOCK_NO_NL, idx)) {
        const end = idx + CODEX_LOGIN_MANAGED_BLOCK_NO_NL.length;
        if (end === raw.length) {
          return { start: idx, end, atEof: true };
        }
      }
    }
    searchFrom = idx + 1;
  }
  return null;
}

function readCodexLoginState(statePath, fsImpl) {
  try {
    const st = fsImpl.lstatSync(statePath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink()) return null;
    const parsed = JSON.parse(fsImpl.readFileSync(statePath, "utf8"));
    if (!isPlainObject(parsed) || parsed.schema !== 1 || typeof parsed.startupPath !== "string") return null;
    return {
      schema: 1,
      startupPath: parsed.startupPath,
      createdStartupFile: parsed.createdStartupFile === true,
      createdSha256: typeof parsed.createdSha256 === "string" ? parsed.createdSha256 : null,
      insertedLeadingNewline: parsed.insertedLeadingNewline === true,
    };
  } catch {
    return null;
  }
}

function inspectCodexLoginStartupText(raw) {
  if (typeof raw !== "string") {
    return { hasActiveSource: false, hasIntactBlock: false, hasUserOptOut: false };
  }
  const hasIntactBlock = findIntactCodexLoginBlock(raw) !== null;
  const lines = raw.split(/\r?\n/);
  let hasActiveSource = false;
  let hasCommentedRef = false;
  let hasEnvOptOut = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed === CODEX_LOGIN_SOURCE_LINE) {
      hasActiveSource = true;
      continue;
    }
    if (trimmed === CODEX_LOGIN_HOOK_COMMENT || trimmed === CODEX_LOGIN_HOOK_MARKER) {
      continue;
    }
    if (trimmed.startsWith("#")) {
      if (trimmed.includes(".config/aimgr/codex-login.sh") || /no-codex-login-hook/i.test(trimmed)) {
        hasCommentedRef = true;
      }
      continue;
    }
    if (/(?:^|\s|;)(?:export\s+)?AIMGR_NO_CODEX_LOGIN_HOOK=(?:1|"1"|'1')(?:\s|;|$)/.test(trimmed)) {
      hasEnvOptOut = true;
    }
    if (trimmed.includes(".config/aimgr/codex-login.sh")) {
      hasActiveSource = true;
    }
  }
  return {
    hasActiveSource,
    hasIntactBlock,
    hasUserOptOut: hasEnvOptOut || (!hasActiveSource && hasCommentedRef),
  };
}

function computeStartupWithCodexLoginHook(raw) {
  if (raw === null) {
    return {
      changed: true,
      content: CODEX_LOGIN_MANAGED_BLOCK,
      insertedLeadingNewline: false,
    };
  }
  const state = inspectCodexLoginStartupText(raw);
  if (state.hasActiveSource || state.hasUserOptOut) {
    return { changed: false, content: raw, insertedLeadingNewline: false };
  }
  const insertedLeadingNewline = raw.length > 0 && !raw.endsWith("\n");
  const prefix = insertedLeadingNewline ? `${raw}\n` : raw;
  return {
    changed: true,
    content: `${prefix}${CODEX_LOGIN_MANAGED_BLOCK}`,
    insertedLeadingNewline,
  };
}

function computeStartupWithoutCodexLoginHook(raw, { insertedLeadingNewline = false } = {}) {
  if (typeof raw !== "string") return { changed: false, content: "" };
  const match = findIntactCodexLoginBlock(raw);
  if (!match) {
    return { changed: false, content: raw };
  }
  let removeStart = match.start;
  if (insertedLeadingNewline && removeStart > 0 && raw[removeStart - 1] === "\n" && match.atEof) {
    removeStart -= 1;
  }
  return {
    changed: true,
    content: raw.slice(0, removeStart) + raw.slice(match.end),
  };
}

// Proves every Codex login hook artifact is exactly what the installer created and
// nobody has changed since, so removing them cannot lose a user edit.
function inspectUnchangedInstallerArtifacts({
  homeDir,
  hookStatePath,
  hookScriptPath,
  codexBinDir,
  codexBinLink,
  wrapperPath,
  desiredHook,
  fsImpl,
}) {
  const refuse = reason => ({ eligible: false, reason });
  const stateStat = fsImpl.lstatSync(hookStatePath, { throwIfNoEntry: false });
  if (!stateStat || stateStat.isSymbolicLink() || !stateStat.isFile()) {
    return refuse(`no record that AI Manager created the hook (${hookStatePath} is missing or not a regular file)`);
  }
  const savedState = readCodexLoginState(hookStatePath, fsImpl);
  if (!savedState) return refuse(`${hookStatePath} is unreadable`);
  const allowedStartupPaths = new Set([".bash_profile", ".bash_login", ".profile"].map(name => path.join(homeDir, name)));
  if (
    savedState.createdStartupFile !== true
    || !allowedStartupPaths.has(savedState.startupPath)
    || savedState.createdSha256 !== digest(CODEX_LOGIN_MANAGED_BLOCK)
  ) {
    return refuse(`${hookStatePath} does not prove AI Manager created ${savedState.startupPath}`);
  }

  const current = selectBashLoginStartupFile(homeDir, fsImpl);
  if (current.existed && current.path !== savedState.startupPath) {
    let currentState;
    try {
      const resolved = resolveTargetFile(current.path, fsImpl);
      currentState = inspectCodexLoginStartupText(fsImpl.readFileSync(resolved.target, "utf8"));
    } catch (error) {
      return refuse(`${current.path} is unreadable (${error.message})`);
    }
    if (currentState.hasActiveSource || currentState.hasUserOptOut) {
      return refuse(`${current.path} also refers to the Codex login hook`);
    }
  }

  const startupStat = fsImpl.lstatSync(savedState.startupPath, { throwIfNoEntry: false });
  if (startupStat) {
    if (startupStat.isSymbolicLink() || !startupStat.isFile()) {
      return refuse(`${savedState.startupPath} is not a regular file`);
    }
    const raw = readSmallTargetText(savedState.startupPath, fsImpl);
    if (raw !== CODEX_LOGIN_MANAGED_BLOCK || digest(raw) !== savedState.createdSha256) {
      return refuse(`${savedState.startupPath} was edited after AI Manager created it`);
    }
  }

  const hookStat = fsImpl.lstatSync(hookScriptPath, { throwIfNoEntry: false });
  if (hookStat) {
    if (hookStat.isSymbolicLink() || !hookStat.isFile() || readSmallTargetText(hookScriptPath, fsImpl) !== desiredHook) {
      return refuse(`${hookScriptPath} was changed after AI Manager wrote it`);
    }
  }

  const linkStat = fsImpl.lstatSync(codexBinLink, { throwIfNoEntry: false });
  if (linkStat) {
    if (!linkStat.isSymbolicLink()
      || path.resolve(codexBinDir, fsImpl.readlinkSync(codexBinLink)) !== path.resolve(wrapperPath)) {
      return refuse(`${codexBinLink} no longer points to ${wrapperPath}`);
    }
  }

  return { eligible: true, startupPath: savedState.startupPath };
}

const CODEX_LOGIN_PROBE_MARKER = "__AIMGR_CODEX__=";

function formatProbeError(error) {
  if (!error) return "unknown error";
  const parts = [];
  if (error.code === "ETIMEDOUT") {
    parts.push(error.signal ? `timed out (${error.signal})` : "timed out");
  } else if (typeof error.status === "number") {
    parts.push(`exit ${error.status}`);
  } else if (error.signal) {
    parts.push(`signal ${error.signal}`);
  } else if (error.code) {
    parts.push(String(error.code));
  }
  const stderr = typeof error.stderr === "string"
    ? error.stderr.trim()
    : Buffer.isBuffer(error.stderr) ? error.stderr.toString("utf8").trim() : "";
  if (stderr) {
    const firstLine = stderr.split(/\r?\n/).find(Boolean);
    if (firstLine) parts.push(firstLine.slice(0, 200));
  } else if (error.message && parts.length === 0) {
    parts.push(error.message.split(/\r?\n/)[0].slice(0, 200));
  }
  return parts.join(": ") || "unknown error";
}

function probeBashLoginCodex({
  homeDir,
  pathEnv,
  disableHook = false,
  codexBinDir = null,
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
}) {
  const runProbe = env => {
    let out;
    try {
      out = execFileSyncImpl(
        "/bin/bash",
        ["-lc", `printf "\\n${CODEX_LOGIN_PROBE_MARKER}%s\\n" "$(command -v codex 2>/dev/null || true)"`],
        {
          encoding: "utf8",
          env,
          timeout: 5000,
          maxBuffer: 64 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      return {
        ok: false,
        resolved: null,
        reason: `failed to probe login Bash for codex (${formatProbeError(error)})`,
      };
    }
    const lines = String(out ?? "").split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].startsWith(CODEX_LOGIN_PROBE_MARKER)) {
        return {
          ok: true,
          resolved: lines[i].slice(CODEX_LOGIN_PROBE_MARKER.length).trim(),
        };
      }
    }
    return {
      ok: false,
      resolved: null,
      reason: "failed to observe login Bash for codex (probe marker missing from output)",
    };
  };
  const baseEnv = {
    HOME: homeDir,
    USER: process.env.USER ?? "",
    LOGNAME: process.env.LOGNAME ?? "",
  };
  if (disableHook) baseEnv.AIMGR_NO_CODEX_LOGIN_HOOK = "1";
  const clean = runProbe(baseEnv);
  if (!clean.ok) return clean;
  if (clean.resolved) return clean;
  // A caller inside an already-hooked login shell inherits codex-bin first on PATH;
  // drop it so the hook-disabled lookup shows what bare `codex` resolves without the hook.
  const fallbackPath = disableHook ? stripPathEntries(pathEnv, codexBinDir, fsImpl) : pathEnv;
  if (fallbackPath) return runProbe({ ...baseEnv, PATH: fallbackPath });
  return clean;
}

/** Ensure bare `codex` in macOS login Bash/sh resolves the user's managed Codex
 * wrapper on affected Macs without altering other users, vendor binaries,
 * startup-file selection order, opt-outs, or unrelated command resolution. */
export async function ensureNativeCodexLoginHook({
  homeDir,
  binDir,
  apply = true,
  pathEnv = process.env.PATH ?? "",
  platform = process.platform,
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
  stateIO = codexStateIO,
  probeLoginCodex,
} = {}) {
  if (!homeDir || !path.isAbsolute(homeDir)) {
    throw new Error("ensureNativeCodexLoginHook requires an absolute homeDir.");
  }
  if (platform !== "darwin") {
    return { ok: true, changed: false, skipped: "non_darwin" };
  }

  const resolvedBinDir = path.resolve(binDir || path.join(homeDir, ".local", "bin"));
  const wrapperPath = path.join(resolvedBinDir, "codex");
  const configDir = path.join(homeDir, ".config", "aimgr");
  const codexBinDir = path.join(configDir, "codex-bin");
  const codexBinLink = path.join(codexBinDir, "codex");
  const hookScriptPath = path.join(configDir, "codex-login.sh");
  const hookStatePath = path.join(configDir, "codex-login-state.json");
  const startup = selectBashLoginStartupFile(homeDir, fsImpl);

  const wrapperStat = fsImpl.lstatSync(wrapperPath, { throwIfNoEntry: false });
  const wrapperText = wrapperStat?.isFile() ? readSmallTargetText(wrapperPath, fsImpl) : null;
  const parsedWrapper = wrapperText ? parseAimgrCodexWrapper(wrapperText) : null;
  const wrapperActive = Boolean(parsedWrapper && isValidWrapperTarget(parsedWrapper.target, wrapperPath, fsImpl));

  const stateDir = resolveAimgrStateDir({ homeDir });
  const lockPath = path.join(stateDir, "settings-locks", `codex-login-${digest(path.resolve(homeDir))}`);
  const startupLockPathFor = target => path.join(stateDir, "settings-locks", `shell-startup-${digest(target)}`);
  const probe = ({ disableHook = false } = {}) => {
    if (!probeLoginCodex) {
      return probeBashLoginCodex({ homeDir, pathEnv, disableHook, codexBinDir, fsImpl, execFileSyncImpl });
    }
    const effectivePathEnv = disableHook ? stripPathEntries(pathEnv, codexBinDir, fsImpl) : pathEnv;
    try {
      const result = probeLoginCodex({ homeDir, pathEnv: effectivePathEnv, disableHook });
      if (typeof result === "string") {
        return { ok: true, resolved: result };
      }
      if (isPlainObject(result) && typeof result.ok === "boolean") {
        return result.ok
          ? { ok: true, resolved: typeof result.resolved === "string" ? result.resolved : "" }
          : {
            ok: false,
            resolved: null,
            reason: typeof result.reason === "string" && result.reason
              ? result.reason
              : "failed to probe login Bash for codex",
          };
      }
      return { ok: false, resolved: null, reason: "invalid login Bash probe result" };
    } catch (error) {
      return {
        ok: false,
        resolved: null,
        reason: `failed to probe login Bash for codex (${formatProbeError(error)})`,
      };
    }
  };

  if (!wrapperActive) {
    const linkStat = fsImpl.lstatSync(codexBinLink, { throwIfNoEntry: false });
    const linkManaged = Boolean(linkStat?.isSymbolicLink()
      && path.resolve(codexBinDir, fsImpl.readlinkSync(codexBinLink)) === path.resolve(wrapperPath));
    const hookStat = fsImpl.lstatSync(hookScriptPath, { throwIfNoEntry: false });
    const hookText = hookStat?.isFile() ? readSmallTargetText(hookScriptPath, fsImpl) : null;
    const hookManaged = Boolean(hookText && hookText.includes(CODEX_LOGIN_HOOK_MARKER));
    const hookStateExists = Boolean(fsImpl.lstatSync(hookStatePath, { throwIfNoEntry: false }));
    const startupResolved = startup.existed ? resolveTargetFile(startup.path, fsImpl) : { exists: false };
    const startupState = startupResolved.exists
      ? inspectCodexLoginStartupText(fsImpl.readFileSync(startupResolved.target, "utf8"))
      : { hasIntactBlock: false };

    if (!linkManaged && !hookManaged && !hookStateExists && !startupState.hasIntactBlock) {
      return { ok: true, changed: false, skipped: "wrapper_not_active" };
    }
    if (!apply) {
      return {
        ok: false,
        changed: false,
        reason: `managed Codex login hook is still installed while ${wrapperPath} is inactive`,
      };
    }
    return await withTargetLock(lockPath, async () => {
      let changed = false;
      const savedState = readCodexLoginState(hookStatePath, fsImpl);
      const curLink = fsImpl.lstatSync(codexBinLink, { throwIfNoEntry: false });
      if (curLink?.isSymbolicLink() && path.resolve(codexBinDir, fsImpl.readlinkSync(codexBinLink)) === path.resolve(wrapperPath)) {
        fsImpl.unlinkSync(codexBinLink);
        flushParentDir(codexBinLink, fsImpl);
        try { fsImpl.rmdirSync(codexBinDir); } catch {}
        changed = true;
      }
      const curHook = fsImpl.lstatSync(hookScriptPath, { throwIfNoEntry: false });
      const curHookText = curHook?.isFile() ? readSmallTargetText(hookScriptPath, fsImpl) : null;
      if (curHookText && curHookText.includes(CODEX_LOGIN_HOOK_MARKER)) {
        fsImpl.unlinkSync(hookScriptPath);
        flushParentDir(hookScriptPath, fsImpl);
        changed = true;
      }
      const allowedStartupPaths = new Set([".bash_profile", ".bash_login", ".profile"].map(name => path.join(homeDir, name)));
      const teardownTargets = new Set([startup.path]);
      if (savedState?.startupPath && allowedStartupPaths.has(savedState.startupPath)) {
        teardownTargets.add(savedState.startupPath);
      }
      for (const targetStartupPath of teardownTargets) {
        const curStartupLink = fsImpl.lstatSync(targetStartupPath, { throwIfNoEntry: false });
        if (!curStartupLink) continue;
        const resStartup = resolveTargetFile(targetStartupPath, fsImpl);
        const insertedLeadingNewline = Boolean(
          savedState?.startupPath === targetStartupPath && savedState.insertedLeadingNewline,
        );
        const unlinked = await withTargetLock(startupLockPathFor(resStartup.target), async () => {
          const freshLink = fsImpl.lstatSync(targetStartupPath, { throwIfNoEntry: false });
          if (!freshLink) return false;
          const freshResolved = resolveTargetFile(targetStartupPath, fsImpl);
          const currentRaw = fsImpl.readFileSync(freshResolved.target, "utf8");
          const canUnlinkCreated = Boolean(
            savedState?.createdStartupFile === true
            && savedState.startupPath === targetStartupPath
            && savedState.createdSha256 === digest(CODEX_LOGIN_MANAGED_BLOCK)
            && !freshLink.isSymbolicLink()
            && currentRaw === CODEX_LOGIN_MANAGED_BLOCK
            && digest(currentRaw) === savedState.createdSha256,
          );
          if (canUnlinkCreated) {
            fsImpl.unlinkSync(targetStartupPath);
            flushParentDir(targetStartupPath, fsImpl);
            return true;
          }
          return false;
        }, fsImpl);
        if (unlinked) {
          changed = true;
        } else {
          const updated = await publishWithConcurrentMerge({
            filePath: targetStartupPath,
            createMode: resStartup.mode ?? 0o644,
            lockPathForTarget: startupLockPathFor,
            compute: raw => computeStartupWithoutCodexLoginHook(raw, { insertedLeadingNewline }),
            fsImpl,
            stateIO,
          });
          if (updated.changed) changed = true;
        }
      }
      const curStateStat = fsImpl.lstatSync(hookStatePath, { throwIfNoEntry: false });
      if (curStateStat?.isFile() && !curStateStat.isSymbolicLink()) {
        fsImpl.unlinkSync(hookStatePath);
        flushParentDir(hookStatePath, fsImpl);
        changed = true;
      }
      return { ok: true, changed, removed: changed, skipped: "wrapper_not_active" };
    }, fsImpl);
  }

  const startupResolved = startup.existed ? resolveTargetFile(startup.path, fsImpl) : { exists: false };
  const startupRaw = startupResolved.exists ? fsImpl.readFileSync(startupResolved.target, "utf8") : null;
  const startupState = inspectCodexLoginStartupText(startupRaw);
  if (startupState.hasUserOptOut) {
    return { ok: true, changed: false, skipped: "user_opt_out", startupFile: startup.path };
  }

  const desiredHook = renderCodexLoginHook({ codexBinDir, targetPath: parsedWrapper.target });
  const hookStat = fsImpl.lstatSync(hookScriptPath, { throwIfNoEntry: false });
  const hookText = hookStat?.isFile() ? readSmallTargetText(hookScriptPath, fsImpl) : null;
  const hookInstalled = Boolean(hookText && hookText.includes(CODEX_LOGIN_HOOK_MARKER));
  const linkStat = fsImpl.lstatSync(codexBinLink, { throwIfNoEntry: false });
  const linkMatches = Boolean(linkStat?.isSymbolicLink() && fsImpl.readlinkSync(codexBinLink) === wrapperPath);
  const linkManaged = Boolean(linkStat?.isSymbolicLink()
    && path.resolve(codexBinDir, fsImpl.readlinkSync(codexBinLink)) === path.resolve(wrapperPath));
  const hookStateExists = Boolean(fsImpl.lstatSync(hookStatePath, { throwIfNoEntry: false }));
  const hasInstalledArtifacts = hookInstalled || linkManaged || hookStateExists || startupState.hasActiveSource;
  const probedBefore = probe();
  if (!probedBefore.ok) {
    return {
      ok: false,
      changed: false,
      startupFile: startup.path,
      resolved: null,
      reason: probedBefore.reason,
    };
  }
  const resolvedBefore = probedBefore.resolved;
  const resolvedToWrapper = Boolean(resolvedBefore && sameRealPath(resolvedBefore, wrapperPath, fsImpl));
  const resolvedToTarget = Boolean(resolvedBefore && sameRealPath(resolvedBefore, parsedWrapper.target, fsImpl));

  // If login Bash already resolves the wrapper without our hook, leave the user's
  // existing startup setup (for example m3-max dotfiles or studio .bash_profile) untouched.
  if (resolvedToWrapper && !hasInstalledArtifacts) {
    return { ok: true, changed: false, skipped: "already_resolved", resolved: resolvedBefore };
  }
  // If login Bash finds no unwrapped underlying Codex binary at all (for example m3-36gb
  // with no Homebrew codex) and our hook was never installed, leave startup files untouched.
  if (!resolvedToWrapper && !resolvedToTarget && !hasInstalledArtifacts) {
    return { ok: true, changed: false, skipped: "not_affected", resolved: resolvedBefore || null };
  }

  // With hook artifacts present, ask login Bash what bare `codex` resolves with the hook
  // disabled. If that is not the unwrapped target, this Mac does not need the hook: remove
  // it only when every artifact is provably the installer's unchanged output.
  if (hasInstalledArtifacts) {
    const probedWithoutHook = probe({ disableHook: true });
    if (!probedWithoutHook.ok) {
      return {
        ok: false,
        changed: false,
        startupFile: startup.path,
        resolved: null,
        reason: probedWithoutHook.reason,
      };
    }
    const resolvedWithoutHook = probedWithoutHook.resolved;
    const withoutHookUsedShim = Boolean(resolvedWithoutHook && sameEntryPath(resolvedWithoutHook, codexBinLink, fsImpl));
    const withoutHookToTarget = Boolean(resolvedWithoutHook && sameRealPath(resolvedWithoutHook, parsedWrapper.target, fsImpl));
    const withoutHookToWrapper = Boolean(resolvedWithoutHook && !withoutHookUsedShim
      && sameRealPath(resolvedWithoutHook, wrapperPath, fsImpl));
    if (!withoutHookUsedShim && !withoutHookToTarget) {
      const skipped = withoutHookToWrapper ? "already_resolved" : "not_affected";
      const inspectArgs = {
        homeDir, hookStatePath, hookScriptPath, codexBinDir, codexBinLink, wrapperPath, desiredHook, fsImpl,
      };
      const leaveInstalled = inspection => {
        if (resolvedToWrapper && hookText === desiredHook && linkMatches && startupState.hasActiveSource) {
          return {
            ok: true,
            changed: false,
            startupFile: startup.path,
            hookScript: hookScriptPath,
            codexBinDir,
            resolved: resolvedBefore,
            reconciliationSkipped: inspection.reason,
          };
        }
        return {
          ok: false,
          changed: false,
          startupFile: startup.path,
          resolved: resolvedBefore || null,
          reason: `the Codex login hook is not needed (login Bash resolves ${resolvedWithoutHook || "nothing"} without it) but was left in place because ${inspection.reason}`,
        };
      };
      const inspection = inspectUnchangedInstallerArtifacts(inspectArgs);
      if (!inspection.eligible) return leaveInstalled(inspection);
      if (!apply) {
        return {
          ok: false,
          changed: false,
          startupFile: inspection.startupPath,
          resolved: resolvedWithoutHook || null,
          reason: `an unnecessary installer-created Codex login hook is installed in ${inspection.startupPath} (login Bash resolves ${resolvedWithoutHook || "nothing"} without it)`,
        };
      }
      return await withTargetLock(lockPath, async () => {
        const lockedCheck = inspectUnchangedInstallerArtifacts(inspectArgs);
        if (!lockedCheck.eligible) return leaveInstalled(lockedCheck);
        let startupLockDir = path.resolve(path.dirname(lockedCheck.startupPath));
        try { startupLockDir = fsImpl.realpathSync(startupLockDir); } catch {}
        const startupLockTarget = path.join(startupLockDir, path.basename(lockedCheck.startupPath));
        const fresh = await withTargetLock(startupLockPathFor(startupLockTarget), async () => {
          const recheck = inspectUnchangedInstallerArtifacts(inspectArgs);
          if (!recheck.eligible) return recheck;
          if (recheck.startupPath !== lockedCheck.startupPath) {
            return { eligible: false, reason: `${hookStatePath} changed startup target during reconciliation` };
          }
          if (fsImpl.lstatSync(recheck.startupPath, { throwIfNoEntry: false })) {
            fsImpl.unlinkSync(recheck.startupPath);
            flushParentDir(recheck.startupPath, fsImpl);
          }
          return recheck;
        }, fsImpl);
        if (!fresh.eligible) return leaveInstalled(fresh);
        if (fsImpl.lstatSync(codexBinLink, { throwIfNoEntry: false })) {
          fsImpl.unlinkSync(codexBinLink);
          flushParentDir(codexBinLink, fsImpl);
        }
        try { fsImpl.rmdirSync(codexBinDir); } catch {}
        if (fsImpl.lstatSync(hookScriptPath, { throwIfNoEntry: false })) {
          fsImpl.unlinkSync(hookScriptPath);
          flushParentDir(hookScriptPath, fsImpl);
        }
        fsImpl.unlinkSync(hookStatePath);
        flushParentDir(hookStatePath, fsImpl);
        return {
          ok: true,
          changed: true,
          removed: true,
          skipped,
          startupFile: fresh.startupPath,
          resolved: resolvedWithoutHook || null,
        };
      }, fsImpl);
    }
  }

  const hookUpToDate = hookText === desiredHook;
  if (resolvedToWrapper && hookUpToDate && linkMatches && startupState.hasActiveSource) {
    return {
      ok: true,
      changed: false,
      startupFile: startup.path,
      hookScript: hookScriptPath,
      codexBinDir,
      resolved: resolvedBefore,
    };
  }

  if (!apply) {
    const reasons = [];
    if (!resolvedToWrapper) {
      reasons.push(`login Bash resolves ${resolvedBefore || "nothing"} instead of managed ${wrapperPath}`);
    }
    if (!linkMatches) reasons.push(`missing or outdated ${codexBinLink}`);
    if (!hookUpToDate) reasons.push(`missing or outdated ${hookScriptPath}`);
    if (!startupState.hasActiveSource) reasons.push(`missing Codex login hook in ${startup.path}`);
    return {
      ok: false,
      changed: false,
      startupFile: startup.path,
      resolved: resolvedBefore || null,
      reason: reasons.join("; "),
    };
  }

  let changed = false;
  await withTargetLock(lockPath, async () => {
    fsImpl.mkdirSync(codexBinDir, { recursive: true, mode: 0o755 });
    const curLink = fsImpl.lstatSync(codexBinLink, { throwIfNoEntry: false });
    if (!curLink?.isSymbolicLink() || fsImpl.readlinkSync(codexBinLink) !== wrapperPath) {
      if (curLink && !curLink.isSymbolicLink() && !curLink.isFile()) {
        throw new Error(`Refusing to modify non-file ${codexBinLink}.`);
      }
      writeSymlinkAtomically(codexBinLink, wrapperPath, { fsImpl });
      changed = true;
    }
    const curHookStat = fsImpl.lstatSync(hookScriptPath, { throwIfNoEntry: false });
    const curHookText = curHookStat?.isFile() ? readSmallTargetText(hookScriptPath, fsImpl) : null;
    if (curHookStat && !curHookStat.isFile()) {
      throw new Error(`Refusing to modify non-regular file ${hookScriptPath}.`);
    }
    if (curHookText !== desiredHook) {
      writeFileAtomically(hookScriptPath, desiredHook, { mode: 0o644, fsImpl });
      changed = true;
    }
  }, fsImpl);

  let insertedLeadingNewline = false;
  const startupUpdate = await publishWithConcurrentMerge({
    filePath: startup.path,
    createMode: 0o644,
    lockPathForTarget: startupLockPathFor,
    compute: raw => {
      const next = computeStartupWithCodexLoginHook(raw);
      insertedLeadingNewline = Boolean(next.insertedLeadingNewline);
      return next;
    },
    fsImpl,
    stateIO,
  });
  if (startupUpdate.changed) {
    changed = true;
    await withTargetLock(lockPath, async () => {
      fsImpl.mkdirSync(configDir, { recursive: true, mode: 0o755 });
      const nextState = `${JSON.stringify({
        schema: 1,
        startupPath: startup.path,
        createdStartupFile: Boolean(startupUpdate.created),
        createdSha256: startupUpdate.created ? digest(CODEX_LOGIN_MANAGED_BLOCK) : null,
        insertedLeadingNewline: startupUpdate.created ? false : insertedLeadingNewline,
      }, null, 2)}\n`;
      writeFileAtomically(hookStatePath, nextState, { mode: 0o644, fsImpl });
    }, fsImpl);
  }

  const probedAfter = probe();
  if (!probedAfter.ok) {
    throw new Error(
      `Codex login hook installed in ${startup.path}, but login Bash probe failed: ${probedAfter.reason}.`,
    );
  }
  if (!probedAfter.resolved || !sameRealPath(probedAfter.resolved, wrapperPath, fsImpl)) {
    throw new Error(
      `Codex login hook installed in ${startup.path}, but login Bash still resolves ${probedAfter.resolved || "nothing"} instead of ${wrapperPath}.`,
    );
  }
  return {
    ok: true,
    changed,
    startupFile: startup.path,
    hookScript: hookScriptPath,
    codexBinDir,
    resolved: probedAfter.resolved,
  };
}

export async function ensureNativeDefaultSettings(options = {}) {
  const claude = await ensureNativeClaudeDefaultSettings(options);
  const codex = await ensureNativeCodexDefaultSettings(options);
  const codexWrapper = await ensureNativeCodexCommandWrapper(options);
  const codexLoginHook = await ensureNativeCodexLoginHook(options);
  return {
    ok: claude.ok && codex.ok && codexWrapper.ok && codexLoginHook.ok,
    claude,
    codex,
    codexWrapper,
    codexLoginHook,
  };
}
