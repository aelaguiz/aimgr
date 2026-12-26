import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The SessionStart hooks that put what `pd` prints in front of a new, resumed, cleared or compacted
// session: the names of what our leaders taught, and the page of whoever runs a part of the business.
// `pd` finds the company from the folder or the seat. They are two hooks because Claude Code cuts one
// hook's text at 10,000 characters. No session may fail for this: when `pd` is too slow the session is told
// what to run itself, and on any other failure it starts without the text.
const THIS_FILE = fileURLToPath(import.meta.url);

export function learningNamesCommand(runtime) {
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(THIS_FILE)} ${runtime}`;
}

export function rolePageCommand(runtime) {
  return `${learningNamesCommand(runtime)} role page`;
}

// Antigravity reads its account-wide hooks from the account's own home, which AI Manager keeps.
export function registerAgySessionStart(accountHome) {
  try {
    const file = path.join(accountHome, ".gemini", "config", "hooks.json");
    let hooks = {};
    try { hooks = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") return; }
    hooks["learning-names"] = { SessionStart: [{ type: "command", command: learningNamesCommand("agy"), timeout: 10 }] };
    hooks["role-page"] = { SessionStart: [{ type: "command", command: rolePageCommand("agy"), timeout: 10 }] };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify(hooks, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // The session starts without the text.
  }
}

async function main(runtime, pdArgs) {
  try {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const payload = input.trim() ? JSON.parse(input) : {};
    const env = { ...process.env };
    // Antigravity runs hooks with the account's HOME and keeps the caller's beside it for tool shells.
    const prefix = env.JETSKI_MCP_ENV_RESTORE_PREFIX;
    if (prefix && env[`${prefix}HOME`]) env.HOME = env[`${prefix}HOME`];
    const args = pdArgs.length ? pdArgs : ["learning", "names"];
    let text;
    try {
      text = execFileSync("pd", args, {
        cwd: payload.cwd || process.cwd(),
        env,
        encoding: "utf8",
        timeout: 5000,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch (error) {
      if (error.code !== "ETIMEDOUT") throw error;
      text = `Pod Base was slow to answer, so what "pd ${args.join(" ")}" prints is missing here. Run it yourself.`;
    }
    if (!text) return;
    process.stdout.write(`${JSON.stringify(runtime === "agy"
      ? { injectSteps: [{ systemMessage: { systemMessage: text } }] }
      : { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } })}\n`);
  } catch {
    // The session starts without the text.
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE) {
  await main(process.argv[2], process.argv.slice(3));
}
