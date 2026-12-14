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
    // Without a Git root Codex would look only inside the scratch directory.
    if (runtime === "codex" && seat !== fs.realpathSync.native(cwd)) {
      result.push("-c", 'project_root_markers=[".git",".pod-skills.json"]');
    }
    return result;
  } catch {
    throw new Error(`Could not prepare Pod Base skills for ${runtime} in ${cwd} using ${renderer}.`);
  }
}

// Antigravity reads the working directory only in a Gitless project. Its
// skill loader ignores linked directories, so use real copies for this run.
export async function runWithAgyPodSkills(request, launch) {
  const { homeDir, cwd } = request;
  const seat = podSkillHome(cwd);
  if (!seat) return launch(request);
  runPodSkillsRenderer({ homeDir, cwd, seat, runtime: "agy" });
  if (seat === fs.realpathSync.native(cwd)) return launch(request);

  const { onExit } = await import("signal-exit");
  const dir = path.join(cwd, ".agents");
  const source = path.join(seat, ".agents");
  const created = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`Cannot install pod skills through a link at ${dir}.`);
  const skills = path.join(dir, "skills");
  const manifest = path.join(dir, "skills.json");
  // Reserve only these two paths. Leave any existing files and hooks alone.
  fs.mkdirSync(skills, { mode: 0o700 });
  // A long-running job can move its scratch directory. Remove only our own copies.
  const identity = file => fs.lstatSync(file, { throwIfNoEntry: false })?.ino;
  const originalDir = identity(dir), originalSkills = identity(skills);
  let originalManifest;
  function cleanup() {
    if (identity(dir) === originalDir) {
      if (originalManifest !== undefined && identity(manifest) === originalManifest) fs.rmSync(manifest, { force: true });
      if (identity(skills) === originalSkills) fs.rmSync(skills, { recursive: true, force: true });
      if (created) {
        try { fs.rmdirSync(dir); }
        catch (error) { if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error; }
      }
    }
  }
  const unregister = onExit(cleanup);
  try {
    fs.cpSync(path.join(source, "skills"), skills, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
    fs.copyFileSync(path.join(source, "skills.json"), manifest, fs.constants.COPYFILE_EXCL);
    originalManifest = identity(manifest);
    return await launch(request);
  } finally {
    unregister();
    cleanup();
  }
}
