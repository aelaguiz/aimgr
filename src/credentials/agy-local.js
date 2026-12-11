import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import lockfile from "proper-lockfile";
import { GEMINI_API_PROVIDER } from "../core/constants.js";

const labelPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const markerFile = "connection.json";
const stateError = () => new Error("Antigravity connection state is unsafe or could not be accessed.");

export function isAgyLabel(label) {
  return typeof label === "string" && labelPattern.test(label);
}

export function validateAgyLabel(label) {
  if (!isAgyLabel(label)) {
    throw new Error("Use an Antigravity label of 1–64 lowercase letters, numbers, underscores or hyphens, starting with a letter or number.");
  }
}

export function assertAgyRouteMatches(label, configuredProfile, enrolledProfile) {
  if (configuredProfile === undefined || configuredProfile === enrolledProfile) return;
  const repair = enrolledProfile ? `Restore its ${enrolledProfile} assignment.` : "Remove the assignment or enroll a separate label for the routed connection.";
  throw new Error(`Antigravity connection ${label} has a different enrolled route than the configured route. ${repair}`);
}

function lstat(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw stateError();
  }
}

function directory(dir, { create = false, privateMode = false } = {}) {
  let stat = lstat(dir);
  if (!stat && create) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw stateError();
    }
    stat = lstat(dir);
  }
  if (!stat) return false;
  const unsafeMode = privateMode ? (stat.mode & 0o7777) !== 0o700 : (stat.mode & 0o022) !== 0;
  if (!stat.isDirectory() || stat.uid !== process.getuid() || unsafeMode) {
    throw stateError();
  }
  return true;
}

function rootDirectory(homeDir, create = false) {
  if (!path.isAbsolute(homeDir)) throw stateError();
  if (!directory(homeDir)) return null;
  let canonicalHome;
  try {
    canonicalHome = fs.realpathSync(homeDir);
  } catch {
    throw stateError();
  }
  const aimgrDir = path.join(canonicalHome, ".aimgr");
  if (!directory(aimgrDir, { create })) return null;
  const root = path.join(aimgrDir, "agy");
  return directory(root, { create, privateMode: true }) ? root : null;
}

function isPrivateFile(stat) {
  return stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1 && (stat.mode & 0o7777) === 0o600;
}

function readMarker(file, label) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!isPrivateFile(stat) || stat.size > 256) throw stateError();
    const marker = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (marker.version !== 1 || marker.label !== label
      || Object.keys(marker).some(key => !["version", "label", "profileRef", "kind", "provider"].includes(key))) throw stateError();
    if (Object.hasOwn(marker, "profileRef") && (typeof marker.profileRef !== "string" || !/^[a-z0-9][a-z0-9_-]{0,127}$/.test(marker.profileRef))) {
      throw stateError();
    }
    if ((marker.kind !== undefined || marker.provider !== undefined)
      && (marker.kind !== "api-key" || marker.provider !== GEMINI_API_PROVIDER)) throw stateError();
    return marker;
  } finally {
    fs.closeSync(fd);
  }
}

function nativeGrantExists(home) {
  if (!directory(home, { privateMode: true })) return false;
  const gemini = path.join(home, ".gemini");
  if (!directory(gemini)) return false;
  const antigravity = path.join(gemini, "antigravity-cli");
  if (!directory(antigravity)) return false;
  const grant = lstat(path.join(antigravity, "antigravity-oauth-token"));
  if (grant && (!isPrivateFile(grant) || !grant.size)) throw stateError();
  return Boolean(grant);
}

function privateText(file, limit) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!isPrivateFile(stat) || stat.size > limit) throw stateError();
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function agyGrantOwner(accountHome) {
  if (!nativeGrantExists(accountHome)) return null;
  const file = path.join(accountHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  const text = privateText(file, 64 * 1024);
  let email;
  try { email = JSON.parse(text)?.id_token_email; }
  catch { return null; }
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

const ownerFile = accountHome => path.join(path.dirname(accountHome), "native-owner.sha256");

const TRANSIENT_REFRESH_GRACE_MS = 1500;
const TRANSIENT_RECHECK_MS = 150;

// Bind an existing enrollment on its first terminal launch. Concurrent first launches
// publish the same owner atomically. Google's token refresh may replace the file while
// preserving the Google account, including brief non-atomic writes or unlinks.
export function watchAgyTerminalOwner(accountHome, onSignOut) {
  const owner = agyGrantOwner(accountHome);
  if (!owner) throw stateError();
  const binding = ownerFile(accountHome);
  if (!lstat(binding)) {
    const temp = fs.mkdtempSync(path.join(path.dirname(binding), ".owner-"));
    try {
      const file = path.join(temp, "owner");
      fs.writeFileSync(file, owner, { mode: 0o600, flag: "wx" });
      fs.renameSync(file, binding);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  }
  if (privateText(binding, 64) !== owner) throw stateError();
  let stopped = false;
  let missingSince = null;
  let retryTimer = null;
  const clearRetry = () => {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  };
  const revoke = () => {
    clearRetry();
    if (!stopped) { stopped = true; onSignOut(); }
  };
  const handleTransient = () => {
    if (stopped) return;
    const now = Date.now();
    if (missingSince === null) missingSince = now;
    const elapsed = now - missingSince;
    if (elapsed >= TRANSIENT_REFRESH_GRACE_MS) {
      revoke();
      return;
    }
    if (!retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        check();
      }, Math.min(TRANSIENT_RECHECK_MS, TRANSIENT_REFRESH_GRACE_MS - elapsed));
      retryTimer.unref();
    }
  };
  const check = () => {
    if (stopped) return;
    let current;
    try { current = agyGrantOwner(accountHome); }
    catch { handleTransient(); return; }
    if (current === owner) {
      missingSince = null;
      clearRetry();
      return;
    }
    if (current !== null) {
      revoke();
      return;
    }
    handleTransient();
  };
  const watcher = fs.watch(path.join(accountHome, ".gemini", "antigravity-cli"), (event, name) => {
    if (!name || name === "antigravity-oauth-token") check();
  });
  watcher.on("error", revoke);
  // Recheck after subscribing and periodically in case the watched directory is replaced.
  const timer = setInterval(check, 1000);
  timer.unref();
  check();
  return () => { stopped = true; clearRetry(); clearInterval(timer); watcher.close(); };
}

function inspectConnection(connection, label) {
  if (!connection) return { label, status: "not-enrolled" };
  try {
    if (!directory(connection, { privateMode: true })) return { label, status: "not-enrolled" };
    const { profileRef, kind, provider } = readMarker(path.join(connection, markerFile), label);
    const accountHome = path.join(connection, "home");
    if (kind === "api-key") {
      if (!directory(accountHome, { privateMode: true }) || nativeGrantExists(accountHome)) throw stateError();
      return { label, status: "ready", accountHome, profileRef, kind, provider };
    }
    const enrolled = nativeGrantExists(accountHome);
    const binding = ownerFile(accountHome);
    const expected = enrolled && lstat(binding) ? privateText(binding, 64) : null;
    return enrolled && (expected === null || expected === agyGrantOwner(accountHome))
      ? { label, status: "ready", accountHome, profileRef }
      : { label, status: "needs-sign-in", profileRef };
  } catch {
    return { label, status: "invalid-state" };
  }
}

export function readAgyConnection(homeDir, label) {
  validateAgyLabel(label);
  const root = rootDirectory(homeDir);
  return inspectConnection(root && path.join(root, label), label);
}

export function listAgyConnections(homeDir) {
  const root = rootDirectory(homeDir);
  if (!root) return [];
  let labels;
  try {
    labels = fs.readdirSync(root);
  } catch {
    throw stateError();
  }
  return labels.filter(isAgyLabel).sort()
    .map((label) => inspectConnection(path.join(root, label), label));
}

export function agyKeyAccountHome(homeDir, label) {
  validateAgyLabel(label);
  return path.join(fs.realpathSync(homeDir), ".aimgr", "agy", label, "home");
}

export function prepareAgyKeyHome(homeDir, label, { profileRef } = {}) {
  validateAgyLabel(label);
  const root = rootDirectory(homeDir, true);
  if (!root) throw stateError();
  const connection = path.join(root, label);
  // A caller may already have written model or workspace settings before
  // the first launch. An unmarked home must not contain an OAuth grant.
  const existing = lstat(path.join(connection, markerFile))
    ? inspectConnection(connection, label) : { status: "not-enrolled" };
  if (existing.status !== "not-enrolled" && existing.kind !== "api-key") throw stateError();
  if (existing.kind === "api-key") assertAgyRouteMatches(label, profileRef, existing.profileRef);
  const accountHome = path.join(connection, "home");
  directory(connection, { create: true, privateMode: true });
  directory(accountHome, { create: true, privateMode: true });
  if (nativeGrantExists(accountHome)) throw stateError();
  const gemini = path.join(accountHome, ".gemini");
  const cli = path.join(gemini, "antigravity-cli");
  directory(gemini, { create: true });
  directory(cli, { create: true });
  const file = path.join(cli, "settings.json");
  const stat = lstat(file);
  if (stat && (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1)) throw stateError();
  const settings = stat ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  if (settings.modelProvider !== "gemini") {
    fs.writeFileSync(file, `${JSON.stringify({ ...settings, modelProvider: "gemini" }, null, 2)}\n`, { mode: 0o600 });
  }
  if (existing.status === "not-enrolled") {
    fs.writeFileSync(path.join(connection, markerFile), `${JSON.stringify({ version: 1, label, profileRef, kind: "api-key", provider: GEMINI_API_PROVIDER })}\n`, { mode: 0o600 });
  }
  return inspectConnection(connection, label);
}

// A key can have several explicitly started sessions; auto-selection sees
// whether any of their supervising AIM processes is still alive.
export function isAgyKeyInUse(accountHome) {
  const directory = path.dirname(accountHome);
  if (!lstat(directory)) return false;
  return fs.readdirSync(directory).some(name => {
    const match = /^session-(\d+)-[a-zA-Z0-9]+$/.exec(name);
    if (!match) return false;
    try { process.kill(Number(match[1]), 0); return true; }
    catch { return false; }
  });
}

export async function withAgyKeySession(accountHome, launch) {
  const marker = fs.mkdtempSync(path.join(path.dirname(accountHome), `session-${process.pid}-`));
  try { return await launch(); }
  finally { fs.rmdirSync(marker); }
}

// Sessions on one account run side by side without this lock. It serializes the
// operations that change or read the account's grant: sign-in, sign-out and quota reads.
async function lockAgyPath(target, busyMessage) {
  let release;
  let compromised = false;
  try {
    release = await lockfile.lock(target, {
      realpath: false,
      onCompromised: () => { compromised = true; },
    });
  } catch (error) {
    if (error.code === "ELOCKED") throw new Error(busyMessage);
    throw stateError();
  }
  return {
    assertHeld() { if (compromised) throw stateError(); },
    async release() { if (!compromised) await release(); },
  };
}

const lockAgyConnection = (root, label) =>
  lockAgyPath(path.join(root, label), `An Antigravity sign-in, sign-out or quota check is already in progress for ${label}.`);

async function whileHeld(lock, use) {
  try {
    const result = await use();
    lock.assertHeld();
    return result;
  } finally {
    await lock.release();
  }
}

// Serialize moves of one conversation so a retry reuses the first move's receipt.
export async function withAgyHandoffLock(receiptFile, use) {
  return whileHeld(await lockAgyPath(receiptFile, "Antigravity is already moving this conversation to another account."), use);
}

export async function withAgyConnection(homeDir, label, useConnection) {
  validateAgyLabel(label);
  const root = rootDirectory(homeDir);
  if (!root) return useConnection({ label, status: "not-enrolled" });
  const lock = await lockAgyConnection(root, label);
  return whileHeld(lock, () => useConnection(inspectConnection(path.join(root, label), label)));
}

function finishAgyReplacement(root, label, connection, pending) {
  if (!lstat(pending)) return;
  if (inspectConnection(pending, label).status !== "needs-sign-in") throw stateError();

  // If publishing was interrupted, restore the old home for another attempt.
  let archive;
  try {
    if (!lstat(connection)) {
      fs.renameSync(pending, connection);
      return;
    }
    // Put the signed-out home at a stable private path, outside the active label.
    archive = fs.mkdtempSync(path.join(root, `.signed-out-${label}-`));
    fs.renameSync(pending, archive);
  } catch {
    if (archive) {
      try { fs.rmdirSync(archive); } catch { /* The old home is still in pending. */ }
    }
    throw stateError();
  }
  return path.basename(archive);
}

export async function enrollAgyConnection(homeDir, label, signIn, { profileRef } = {}) {
  validateAgyLabel(label);
  const root = rootDirectory(homeDir, true);
  if (!root) throw stateError();
  const connection = path.join(root, label);
  const pending = path.join(root, `.reauth-${label}`);
  const lock = await lockAgyConnection(root, label);

  let candidate;
  try {
    const recoveredArchive = finishAgyReplacement(root, label, connection, pending);
    const existing = inspectConnection(connection, label);
    if (existing.status === "invalid-state") throw stateError();
    if (existing.kind === "api-key") throw new Error("Gemini API keys do not use Antigravity sign-in.");
    if (existing.status === "ready") {
      return { alreadyEnrolled: true, archiveName: recoveredArchive };
    }
    const replacing = existing.status === "needs-sign-in";
    if (replacing) {
      assertAgyRouteMatches(label, profileRef, existing.profileRef);
      profileRef = existing.profileRef;
    }
    const previous = lstat(connection);
    candidate = fs.mkdtempSync(path.join(root, ".login-"));
    const accountHome = path.join(candidate, "home");
    fs.mkdirSync(accountHome, { mode: 0o700 });
    await signIn(accountHome, profileRef);
    const current = lstat(connection);
    const currentState = inspectConnection(connection, label);
    if (!directory(candidate, { privateMode: true }) || !nativeGrantExists(accountHome)
      || current?.dev !== previous?.dev || current?.ino !== previous?.ino
      || currentState.status !== existing.status || currentState.profileRef !== existing.profileRef) {
      throw stateError();
    }
    fs.writeFileSync(path.join(candidate, markerFile), `${JSON.stringify({ version: 1, label, profileRef })}\n`, {
      flag: "wx", mode: 0o600,
    });
    // Publish the marker and the native home together only after verified sign-in.
    // The old marker cannot prove who owned the history. Keep the whole home private.
    lock.assertHeld();
    let movedOriginal = false;
    try {
      if (replacing) {
        fs.renameSync(connection, pending);
        movedOriginal = true;
      }
      fs.renameSync(candidate, connection);
    } catch {
      if (movedOriginal && !lstat(connection)) finishAgyReplacement(root, label, connection, pending);
      throw stateError();
    }
    candidate = undefined;
    const archiveName = finishAgyReplacement(root, label, connection, pending) ?? recoveredArchive;
    return { alreadyEnrolled: false, archiveName };
  } finally {
    try {
      if (candidate) fs.rmSync(candidate, { recursive: true, force: true });
    } finally {
      await lock.release();
    }
  }
}
