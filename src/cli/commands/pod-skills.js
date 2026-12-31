import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Helpers often start in the seat's scratch directory. A separate checkout
// owns its own project settings, even when it sits below a pod home.
export function podSkillHome(cwd) {
  let directory;
  try { directory = fs.realpathSync.native(cwd); }
  catch { return null; } // Leave an inaccessible working directory to the client.
  for (let dir = directory; ; dir = path.dirname(dir)) {
    const marker = path.join(dir, ".pod-skills.json");
    if (fs.existsSync(marker) && fs.statSync(marker, { throwIfNoEntry: false })?.isFile()) return dir;
    if (path.dirname(dir) === dir || fs.existsSync(path.join(dir, ".git"))) return null;
  }
}

export function runPodSkillsRenderer({ homeDir, cwd, runtime, seat = podSkillHome(cwd) }) {
  if (!seat) return null;
  const renderer = path.join(homeDir, ".devcluster", "pod-dashboard", "fleet", `pod_${runtime}_skills.py`);
  const action = runtime === "agy" ? "prepare" : "launch_args";
  try {
    const output = execFileSync("/usr/bin/python3", ["-I", "-B", "-c",
      'import json, runpy, sys; print(json.dumps(runpy.run_path(sys.argv[1])[sys.argv[2]](sys.argv[3])))',
      renderer, action, seat], { encoding: "utf8", env: { HOME: homeDir }, stdio: ["ignore", "pipe", "pipe"] });
    const result = JSON.parse(output);
    if (runtime === "agy" ? typeof result !== "boolean" : !Array.isArray(result) || !result.every(arg => typeof arg === "string")) {
      throw new Error("Invalid Pod Base skill settings");
    }
    // Without a Git root Codex would look only inside the scratch directory.
    if (runtime === "codex" && seat !== fs.realpathSync.native(cwd)) {
      result.push("-c", 'project_root_markers=[".git",".pod-skills.json"]');
    }
    return result;
  } catch {
    process.stderr.write("[aim] Could not prepare Pod Base skill settings. Using the current settings.\n");
    return null;
  }
}

// The names a session was shown, for the helpers it starts. The value also holds the Herdr pane it was set in: a
// Herdr server started from a session gives every later pane that session's environment, and those aren't its helpers.
const NAMES_ENV = "AIM_SKILL_NAMES";
const pane = env => `${env.HERDR_SOCKET_PATH ?? ""} ${env.HERDR_PANE_ID ?? ""}`;

function namesFromParent(env) {
  try {
    const given = JSON.parse(env[NAMES_ENV]);
    return given.pane === pane(env) ? given.names : null;
  } catch { return null; }
}

export function withSkillNames(env, names) {
  const next = { ...env };
  delete next[NAMES_ENV];
  if (names?.length) next[NAMES_ENV] = JSON.stringify({ pane: pane(env), names });
  return next;
}

// What Pod Base shows a session: in an agent's folder just its names, since the settings are rendered above, and
// anywhere else the whole answer of fleet/session_skills.py. Null when the session starts as it would have.
export function sessionSkills({ runtime, homeDir, cwd, env }) {
  try {
    const seat = podSkillHome(cwd);
    if (seat) return { names: JSON.parse(fs.readFileSync(path.join(seat, ".pod-skills.json"), "utf8")).listed };
    return JSON.parse(execFileSync("/usr/bin/python3", ["-I", "-B",
      path.join(homeDir, ".devcluster", "pod-dashboard", "fleet", "session_skills.py"), runtime, cwd,
      JSON.stringify(namesFromParent(env))], {
      encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
      env: { HOME: homeDir, ...(env.PD_OWNER_SEAT ? { PD_OWNER_SEAT: env.PD_OWNER_SEAT } : {}) },
    }));
  } catch {
    process.stderr.write("[aim] Could not get this session's skill list from Pod Base. Showing every skill, as before.\n");
    return null;
  }
}

// Antigravity reads the working directory only in a Gitless project. Its
// skill loader ignores linked directories, so use real copies for this run.
export async function runWithAgyPodSkills(request, launch) {
  const { homeDir, cwd } = request;
  const seat = podSkillHome(cwd);
  if (!seat) return launch(request);
  if (runPodSkillsRenderer({ homeDir, cwd, seat, runtime: "agy" }) === null ||
      seat === fs.realpathSync.native(cwd)) return launch(request);

  const { onExit } = await import("signal-exit");
  const dir = path.join(cwd, ".agents");
  const source = path.join(seat, ".agents");
  const skills = path.join(dir, "skills");
  const manifest = path.join(dir, "skills.json");
  // A long-running job can move its scratch directory. Remove only our own copies.
  const identity = file => fs.lstatSync(file, { throwIfNoEntry: false })?.ino;
  const existing = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || identity(skills) !== undefined || identity(manifest) !== undefined)) {
    return launch(request);
  }
  let created, originalDir, originalSkills, originalManifest;
  function cleanup() {
    if (originalDir !== undefined && identity(dir) === originalDir) {
      if (originalManifest !== undefined && identity(manifest) === originalManifest) fs.rmSync(manifest, { force: true });
      if (originalSkills !== undefined && identity(skills) === originalSkills) {
        fs.rmSync(skills, { recursive: true, force: true });
      }
      if (created) {
        try { fs.rmdirSync(dir); }
        catch (error) { if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error; }
      }
    }
  }
  try {
    created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error("Cannot install skills through a link.");
    originalDir = identity(dir);
    fs.mkdirSync(skills, { mode: 0o700 });
    originalSkills = identity(skills);
    fs.cpSync(path.join(source, "skills"), skills, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
    fs.copyFileSync(path.join(source, "skills.json"), manifest, fs.constants.COPYFILE_EXCL);
    originalManifest = identity(manifest);
  } catch {
    cleanup();
    return launch(request);
  }
  const unregister = onExit(cleanup);
  try {
    return await launch(request);
  } finally {
    unregister();
    cleanup();
  }
}
