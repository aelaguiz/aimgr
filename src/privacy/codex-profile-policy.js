import fs from "node:fs";
import path from "node:path";
import { codexConfigKeySegments, parseCodexSettings } from "../io/codex-settings-toml.js";

const VALID_PROFILE_NAME = /^[A-Za-z0-9_-]+$/;
const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

function stripWrappingQuotes(segment) {
  const trimmed = String(segment ?? "").trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function configKeySegments(rawKey) {
  const trimmed = String(rawKey ?? "").trim();
  if (!trimmed) return [];
  try {
    return codexConfigKeySegments(trimmed).map(stripWrappingQuotes);
  } catch {
    return trimmed.split(".").map(stripWrappingQuotes).filter(Boolean);
  }
}

export function isExplicitCodexApprovalPolicyConfigKey(rawKey) {
  const segments = configKeySegments(rawKey);
  if (!segments.length) return false;
  if (segments[0] === "approval_policy") return true;
  if (segments[0] === "profiles" && segments.length >= 3 && segments[2] === "approval_policy") return true;
  return false;
}

export function isExplicitCodexApprovalPolicyConfig(entry) {
  if (typeof entry !== "string") return false;
  const eq = entry.indexOf("=");
  if (eq === -1) return false;
  return isExplicitCodexApprovalPolicyConfigKey(entry.slice(0, eq));
}

export function parseCodexProfileConfigOverride(entry) {
  if (typeof entry !== "string") return { matched: false, profile: null };
  const eq = entry.indexOf("=");
  if (eq === -1) return { matched: false, profile: null };
  const segments = configKeySegments(entry.slice(0, eq));
  if (segments.length !== 1 || segments[0] !== "profile") {
    return { matched: false, profile: null };
  }
  const rawValue = entry.slice(eq + 1).trim();
  if (!rawValue) return { matched: true, profile: null };
  if (rawValue.startsWith('"') && rawValue.endsWith('"')) {
    try {
      const parsed = JSON.parse(rawValue);
      return { matched: true, profile: typeof parsed === "string" ? parsed : null };
    } catch {
      return { matched: true, profile: null };
    }
  }
  if (rawValue.startsWith("'") && rawValue.endsWith("'") && rawValue.length >= 2) {
    const inner = rawValue.slice(1, -1);
    return { matched: true, profile: inner.includes("'") ? null : inner };
  }
  return { matched: true, profile: rawValue };
}

/** Returns true if the named Codex profile explicitly defines `approval_policy`
 * (or cannot be inspected safely, failing closed so explicit policy is never
 * overridden). Returns false only when confirmed policy-less. */
export function codexProfileDefinesApprovalPolicy({ settingsDir, profile, fsImpl = fs } = {}) {
  if (typeof profile !== "string" || !VALID_PROFILE_NAME.test(profile)) return true;
  if (typeof settingsDir !== "string" || !settingsDir.trim()) return true;
  const resolvedDir = path.resolve(settingsDir);
  const profilePath = path.join(resolvedDir, `${profile}.config.toml`);

  let profileLstat;
  try {
    profileLstat = fsImpl.lstatSync(profilePath, { throwIfNoEntry: false });
  } catch {
    return true;
  }

  if (profileLstat) {
    let rawProfile;
    try {
      rawProfile = fsImpl.readFileSync(profilePath, "utf8");
    } catch {
      return true;
    }
    try {
      const parsed = parseCodexSettings(rawProfile).value;
      if (!isPlainObject(parsed)) return true;
      return Object.hasOwn(parsed, "approval_policy");
    } catch {
      return true;
    }
  }

  // Profile v2 file does not exist; check legacy [profiles.<name>] in config.toml.
  const configPath = path.join(resolvedDir, "config.toml");
  let configLstat;
  try {
    configLstat = fsImpl.lstatSync(configPath, { throwIfNoEntry: false });
  } catch {
    return true;
  }
  if (!configLstat) return false;
  let rawConfig;
  try {
    rawConfig = fsImpl.readFileSync(configPath, "utf8");
  } catch {
    return true;
  }
  try {
    const parsed = parseCodexSettings(rawConfig).value;
    if (!isPlainObject(parsed)) return true;
    const legacyProfile = parsed.profiles?.[profile];
    return isPlainObject(legacyProfile) && Object.hasOwn(legacyProfile, "approval_policy");
  } catch {
    return true;
  }
}
