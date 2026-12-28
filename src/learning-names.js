import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The SessionStart hooks that put what `pd` prints in front of a new, resumed, cleared or compacted
// session: the names of what our leaders taught, the page of whoever runs a part of the business, the
// agent's own working memory, and what the processes it runs have learned. `pd` finds the company from
// the folder or the seat. Each is its own hook because Claude Code cuts one hook's text at 10,000
// characters, and the last two have three each, one for each block `pd` prints them in. A block with
// nothing in it adds nothing. No session may fail for this: when `pd` is too slow the session is told
// what to run itself, and on any other failure it starts without the text.
const THIS_FILE = fileURLToPath(import.meta.url);

// What each hook runs `pd` with, under the name Antigravity's hooks.json keeps it by.
const PD_ARGS = {
  "learning-names": "",
  "role-page": "role page",
  "working-memory": "memory",
  "working-memory-2": "memory --block 2",
  "working-memory-3": "memory --block 3",
  "process-learnings": "learning mine",
  "process-learnings-2": "learning mine 2",
  "process-learnings-3": "learning mine 3",
};

// Each start hook of this runtime: its name, what follows the script in its command, and the command.
export function startHooks(runtime) {
  return Object.entries(PD_ARGS).map(([name, pd]) => {
    const args = pd ? `${runtime} ${pd}` : runtime;
    return { name, args, command: `${JSON.stringify(process.execPath)} ${JSON.stringify(THIS_FILE)} ${args}` };
  });
}

// Antigravity reads its account-wide hooks from the account's own home, which AI Manager keeps.
export function registerAgySessionStart(accountHome) {
  try {
    const file = path.join(accountHome, ".gemini", "config", "hooks.json");
    let hooks = {};
    try { hooks = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") return; }
    for (const { name, command } of startHooks("agy")) {
      hooks[name] = { SessionStart: [{ type: "command", command, timeout: 10 }] };
    }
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
