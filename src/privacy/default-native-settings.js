import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { parseCodexSettings, updateCodexSettings } from "../io/codex-settings-toml.js";

const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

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

function writeFileAtomically(targetPath, content, { mode, fsImpl = fs }) {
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
    fsImpl.renameSync(staged, targetPath);
  } catch (error) {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch {}
    }
    try { fsImpl.rmSync(staged, { force: true }); } catch {}
    throw error;
  }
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

export function ensureNativeClaudeDefaultSettings({
  homeDir,
  apply = true,
  fsImpl = fs,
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
    fsImpl.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const content = `${JSON.stringify({ permissions: { denyInsteadOfPrompting: true } }, null, 2)}\n`;
    writeFileAtomically(filePath, content, { mode: 0o644, fsImpl });
    return { ok: true, changed: true, created: true, path: filePath };
  }

  const raw = fsImpl.readFileSync(resolved.target, "utf8");
  const stripped = raw.replace(/^\uFEFF/, "");
  let parsed;
  try {
    parsed = stripped.trim() ? JSON.parse(stripped) : {};
  } catch {
    throw new Error(`Refusing to modify malformed JSON in ${resolved.target}.`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Refusing to modify non-object JSON in ${resolved.target}.`);
  }
  if (parsed.permissions !== undefined && !isPlainObject(parsed.permissions)) {
    throw new Error(`Refusing to modify non-object permissions field in ${resolved.target}.`);
  }
  if (parsed.permissions?.denyInsteadOfPrompting === true) {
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
  const next = {
    ...parsed,
    permissions: {
      ...(parsed.permissions ?? {}),
      denyInsteadOfPrompting: true,
    },
  };
  writeFileAtomically(resolved.target, `${JSON.stringify(next, null, 2)}\n`, { mode: resolved.mode, fsImpl });
  return { ok: true, changed: true, created: false, path: resolved.target };
}

export function ensureNativeCodexDefaultSettings({
  homeDir,
  apply = true,
  etcDirectory,
  managedAllowsNever,
  platform = process.platform,
  codexRuntimeRoot = "/opt/aimgr-codex-runtime",
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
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
    fsImpl.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    writeFileAtomically(filePath, 'approval_policy = "never"\n', { mode: 0o600, fsImpl });
    return { ok: true, changed: true, created: true, path: filePath };
  }

  const raw = fsImpl.readFileSync(resolved.target, "utf8");
  let parsed;
  try {
    parsed = parseCodexSettings(raw);
  } catch {
    throw new Error(`Refusing to modify malformed TOML in ${resolved.target}.`);
  }
  if (parsed.value.approval_policy === "never") {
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
  const updated = Object.hasOwn(parsed.value, "approval_policy")
    ? updateCodexSettings(raw, [{ keys: ["approval_policy"], value: "never" }])
    : insertTopLevelCodexKey(raw, "approval_policy", '"never"');
  if (parseCodexSettings(updated).value.approval_policy !== "never") {
    throw new Error(`Failed to verify updated approval_policy in ${resolved.target}.`);
  }
  writeFileAtomically(resolved.target, updated, { mode: resolved.mode, fsImpl });
  return { ok: true, changed: true, created: false, path: resolved.target };
}

export function ensureNativeDefaultSettings(options = {}) {
  const claude = ensureNativeClaudeDefaultSettings(options);
  const codex = ensureNativeCodexDefaultSettings(options);
  return { ok: claude.ok && codex.ok, claude, codex };
}
