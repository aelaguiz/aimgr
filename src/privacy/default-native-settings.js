import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import lockfile from "proper-lockfile";
import { resolveAimgrStateDir } from "../io/paths.js";
import { codexStateIO } from "../io/codex-state-io.js";
import { parseCodexSettings, updateCodexSettings } from "../io/codex-settings-toml.js";

const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const digest = text => createHash("sha256").update(text).digest("hex");
const MAX_CONCURRENT_ATTEMPTS = 5;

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
    fsImpl.writeFileSync(fd, content, "utf8");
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

export async function ensureNativeDefaultSettings(options = {}) {
  const claude = await ensureNativeClaudeDefaultSettings(options);
  const codex = await ensureNativeCodexDefaultSettings(options);
  return { ok: claude.ok && codex.ok, claude, codex };
}
