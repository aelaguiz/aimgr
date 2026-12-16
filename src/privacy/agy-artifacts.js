import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createArtifactAdmission } from "./artifact-admission.js";

const runtimeRootDefault = "/opt/aimgr-agy-runtime";
const privacyAbi = "agy-privacy-v7";
const requiredEntries = [
  { field: "entrypoint", file: "agy", role: "vendor", executable: true, error: "the fixed Antigravity executable is missing" },
  { field: "launcher", file: "launcher", role: "launcher", executable: true, error: "the fixed Antigravity launcher is missing" },
  { field: "policy", file: "policy.json", role: "policy", executable: false, error: "the fixed Antigravity policy manifest is missing" },
];

const admission = createArtifactAdmission({
  provider: "Antigravity",
  runtimeRootDefault,
  privacyAbi,
  offsiteHostFile: "/opt/aimgr-state-audit/AGY_TEST_HOST.json",
  requiredEntries: () => requiredEntries,
});

export const {
  AdmissionError: AgyAdmissionError,
  inspectAdministratorPath: inspectAgyAdministratorPath,
} = admission;

export function supportsAgyPlatform(platform = process.platform, arch = process.arch) {
  return (platform === "linux" && arch === "x64") || (platform === "darwin" && arch === "arm64");
}

// Google's Developer ID on the Antigravity CLI.
const googleCliRequirement = '=identifier "cli" and anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV" '
  + "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists";

export function agyBundleStore({ env = process.env, homeDir = os.homedir() } = {}) {
  return path.join(env.AIMGR_DATA_HOME || path.join(homeDir, ".local/share/aimgr"), "runtime-bundles");
}

/** macOS runs Google's client straight from the newest approved bundle this
 * machine holds. The Seatbelt policy ships with AIM, so a Mac bundle needs
 * only `agy` and its approval record: no launcher and no administrator copy. */
export function selectAgyMacBundle({ store = agyBundleStore() } = {}) {
  let names = [];
  try { names = fs.readdirSync(store).sort(); } catch { /* No bundles on this machine. */ }
  let newest = null;
  for (const name of names) {
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(store, name, "approval.json"), "utf8")); } catch { continue; }
    const approvedAt = Date.parse(manifest?.approval?.approvedAt);
    const file = manifest?.files?.agy;
    if (manifest?.entrypoint !== "agy" || manifest.platform !== "darwin" || manifest.arch !== "arm64"
      || manifest.approval?.kind !== "normal-use" || !Number.isFinite(approvedAt)
      || !Number.isSafeInteger(file?.size) || !/^[a-f0-9]{64}$/.test(file.sha256 ?? "")) continue;
    if (!newest || approvedAt >= newest.approvedAt) newest = { name, approvedAt, file, version: String(manifest.version) };
  }
  if (!newest) throw new AgyAdmissionError(`no approved macOS Antigravity bundle is in ${store}`);
  let command;
  try {
    command = fs.realpathSync(path.join(store, newest.name, "agy"));
    const stat = fs.statSync(command);
    if (!stat.isFile() || stat.size !== newest.file.size) throw new Error();
    fs.accessSync(command, fs.constants.X_OK);
  } catch {
    throw new AgyAdmissionError(`the Antigravity executable in ${path.join(store, newest.name)} is missing or is not the approved build`);
  }
  return Object.freeze({ platform: "darwin", arch: "arm64", version: newest.version, bundle: newest.name,
    command, store: path.dirname(path.dirname(command)), vendorSha256: newest.file.sha256 });
}

export function hasAgyRuntime({ runtimeRoot = runtimeRootDefault, platform = process.platform, store } = {}) {
  if (platform === "darwin") {
    try { return Boolean(selectAgyMacBundle({ store })); } catch { return false; }
  }
  const active = path.join(runtimeRoot, "active.json");
  try {
    const stat = fs.lstatSync(active);
    if (!stat.isFile() || stat.size > 4096) return false;
    const selector = JSON.parse(fs.readFileSync(active, "utf8"));
    if (selector?.schema !== 1 || typeof selector.artifactSet !== "string" || !/^[a-f0-9]{64}$/.test(selector.artifactSet)) return false;
    const bundle = path.join(runtimeRoot, "artifacts", selector.artifactSet);
    const approval = path.join(bundle, "approval.json");
    const manifest = fs.lstatSync(approval);
    if (!manifest.isFile() || manifest.size > 1024 * 1024) return false;
    // Presence and compatibility are status hints. The launch path checks approval and hashes.
    return JSON.parse(fs.readFileSync(approval, "utf8"))?.privacyAbi === privacyAbi
      && requiredEntries.every(({ file }) => fs.lstatSync(path.join(bundle, file)).isFile());
  } catch {
    return false;
  }
}

export function admitAgyArtifact({ platform = process.platform, arch = process.arch, ...options } = {}) {
  if (!supportsAgyPlatform(platform, arch)) {
    throw new AgyAdmissionError("the native runtime requires Linux x64 or macOS arm64");
  }
  if (platform === "darwin") return selectAgyMacBundle(options);
  return admission.admitArtifact({ ...options, platform, arch });
}

/** `aim agy privacy status`: the one place that reads the whole macOS
 * executable, comparing it with the approved build and Google's signature. */
function inspectAgyMacBundle() {
  const artifact = selectAgyMacBundle();
  const digest = crypto.createHash("sha256");
  const fd = fs.openSync(artifact.command, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    for (let size; (size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) digest.update(buffer.subarray(0, size));
  } finally { fs.closeSync(fd); }
  if (digest.digest("hex") !== artifact.vendorSha256) {
    throw new AgyAdmissionError(`the Antigravity executable in bundle ${artifact.bundle} differs from the approved build`);
  }
  try {
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--all-architectures", "-R", googleCliRequirement, artifact.command],
      { stdio: "ignore", timeout: 60_000 });
  } catch {
    throw new AgyAdmissionError(`the Antigravity executable in bundle ${artifact.bundle} lacks Google's Developer ID signature`);
  }
  // runsFromBundleStore tells the release installer there is nothing to activate.
  // resumeFreshModelAndEffort: `aim agy resume-fresh ... -- --model <m> --effort <e>` starts the moved conversation on them.
  return { supported: true, runsFromBundleStore: true, resumeFreshModelAndEffort: true,
    runtime: { version: artifact.version, bundle: artifact.bundle } };
}

export function inspectAgyRuntime({ platform = process.platform, arch = process.arch, admitArtifact = admitAgyArtifact } = {}) {
  if (!supportsAgyPlatform(platform, arch)) return { supported: false, runtime: null };
  try {
    if (platform === "darwin") return inspectAgyMacBundle();
    const artifact = admitArtifact({ platform, arch });
    if (artifact.approvalKind !== "normal-use") {
      return { supported: true, privacyAbi, runtime: null, refusal: "The selected Antigravity runtime is approved for offsite tests only." };
    }
    // From agy-privacy-v7 the Linux launcher passes a terminal session its own
    // --model, --effort and --mode, so callers need not set the account's saved model.
    return { supported: true, privacyAbi, resumeFreshModelAndEffort: true,
      runtime: { artifactSet: artifact.artifactSet, version: artifact.version, privacyAbi, terminalModelAndEffort: true } };
  } catch (error) {
    if (!(error instanceof AgyAdmissionError)) throw error;
    return { supported: true, ...(platform === "darwin" ? { runsFromBundleStore: true } : { privacyAbi }), runtime: null, refusal: error.message.split("\n", 1)[0] };
  }
}
