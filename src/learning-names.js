import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The SessionStart hook that puts the names of what our leaders taught in front of a new, resumed,
// cleared or compacted session. `pd learning names` finds the company from the folder or the seat.
// No session may fail for this, so any failure prints nothing.
const THIS_FILE = fileURLToPath(import.meta.url);

export function learningNamesCommand(runtime) {
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(THIS_FILE)} ${runtime}`;
}

// Antigravity reads its account-wide hooks from the account's own home, which AI Manager keeps.
export function registerAgyLearningNames(accountHome) {
  try {
    const file = path.join(accountHome, ".gemini", "config", "hooks.json");
    let hooks = {};
    try { hooks = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") return; }
    hooks["learning-names"] = { SessionStart: [{ type: "command", command: learningNamesCommand("agy"), timeout: 10 }] };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify(hooks, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // The session starts without the names.
  }
}

async function main(runtime) {
  try {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const payload = input.trim() ? JSON.parse(input) : {};
    const env = { ...process.env };
    // Antigravity runs hooks with the account's HOME and keeps the caller's beside it for tool shells.
    const prefix = env.JETSKI_MCP_ENV_RESTORE_PREFIX;
    if (prefix && env[`${prefix}HOME`]) env.HOME = env[`${prefix}HOME`];
    const text = execFileSync("pd", ["learning", "names"], {
      cwd: payload.cwd || process.cwd(),
      env,
      encoding: "utf8",
      timeout: 5000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!text) return;
    process.stdout.write(`${JSON.stringify(runtime === "agy"
      ? { injectSteps: [{ systemMessage: { systemMessage: text } }] }
      : { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } })}\n`);
  } catch {
    // The session starts without the names.
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE) {
  await main(process.argv[2]);
}
