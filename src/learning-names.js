import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The SessionStart hooks that put what `pd` prints in front of a new, resumed, cleared or compacted
// session: the names of what our leaders taught, the page of whoever runs a part of the business, the
// agent's own working memory, and what the processes it runs have learned. `pd` finds the company from
// the folder or the seat. Each is its own hook because Claude Code cuts one hook's text at 10,000
// characters, and all but the role's page have three each, one for each block `pd` prints them in. A
// block with nothing in it adds nothing. No session may fail for this: when `pd` is too slow the session is told
// what to run itself, and on any other failure it starts without the text.
const THIS_FILE = fileURLToPath(import.meta.url);

// What each hook runs `pd` with, under the name Antigravity's hooks.json keeps it by.
const PD_ARGS = {
  "learning-names": "",
  "learning-names-2": "learning names 2",
  "learning-names-3": "learning names 3",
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
    const call = randomUUID();
    env.POD_SYSTEM_LOG_STARTUP_ID = call;
    env.POD_SYSTEM_LOG_ORIGIN_FD = "3";
    const start = performance.now();
    const result = spawnSync("pd", args, {
      cwd: payload.cwd || process.cwd(),
      env,
      encoding: "utf8",
      timeout: 5000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore", "pipe"],
    });
    const timedOut = result.error?.code === "ETIMEDOUT";
    const text = timedOut
      ? `Pod Base was slow to answer, so what "pd ${args.join(" ")}" prints is missing here. Run it yourself.`
      : result.status === 0 && !result.error ? result.stdout.trim() : "";
    if (text) {
      process.stdout.write(`${JSON.stringify(runtime === "agy"
        ? { injectSteps: [{ systemMessage: { systemMessage: text } }] }
        : { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } })}\n`);
    }
    // pd already chose the site for this folder. Only the current host pass
    // consumes these counts. No files to drain or network work on startup.
    const site = result.output?.[3];
    if (!site || !/^[a-f0-9]{20}$/.test(site)) return;
    const [kind, what, number] = args;
    const emitted = !!text && !timedOut;
    const row = {
      at: new Date().toISOString(), call, runtime, session: payload.session_id, agent: env.PD_OWNER_MEMBER,
      component: kind === "memory" ? "memory" : kind === "role" ? "knowledge" : "learnings",
      route: kind === "memory" ? kind : `${kind} ${what}`, block: Number(number || 1),
      ms: Math.round(performance.now() - start), bytes: emitted ? Buffer.byteLength(text) : 0, emitted,
      outcome: timedOut ? "timed_out" : result.error || result.status !== 0 ? "failed" : emitted ? "ok" : "empty",
    };
    const fifo = path.join(env.HOME, ".config", "pod-dashboard", "delivery-v2", site, "startup.fifo");
    const fd = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    try {
      if (fs.fstatSync(fd).isFIFO()) fs.writeSync(fd, JSON.stringify(row) + "\n");
    } finally { fs.closeSync(fd); }
  } catch {
    // The session starts without the text.
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE) {
  await main(process.argv[2], process.argv.slice(3));
}
