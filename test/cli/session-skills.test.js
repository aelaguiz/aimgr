import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { withSkillNames } from "../../src/cli/commands/pod-skills.js";
import { runClaudeCli } from "../../src/targets/claude-runner.js";
import { runCodexInteractive } from "../../src/targets/codex-runner.js";
import { prepareSyntheticNativeInvocation } from "../helpers/claude-native-invocation.js";
import { mkTempHome } from "../helpers/files.js";

const PANE = { HERDR_SOCKET_PATH: "/tmp/herdr.sock", HERDR_PANE_ID: "p1" };

// Stands in for Pod Base's fleet/session_skills.py. It answers with the names it was given, or its own.
function setup(t, body = `
names = json.loads(sys.argv[3]) or ["company"]
print(json.dumps({"names": names, "settings": {"skillOverrides": {"other": "name-only"}},
  "args": ["-c", "skills.config=[]"], "note": "More skills: other"}))`) {
  const home = mkTempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const fleet = path.join(home, ".devcluster", "pod-dashboard", "fleet");
  fs.mkdirSync(fleet, { recursive: true });
  if (body) fs.writeFileSync(path.join(fleet, "session_skills.py"), `import json, sys${body}`);
  const cwd = path.join(home, "project");
  fs.mkdirSync(cwd);
  const said = [];
  t.mock.method(process.stderr, "write", line => { said.push(line); return true; });
  return { home, cwd, said };
}

async function claude({ home, cwd }, env = {}, args = ["hello"]) {
  const homeDir = path.join(home, ".aimgr", "claude-homes", "alpha");
  const configDir = path.join(homeDir, ".claude");
  fs.mkdirSync(configDir, { recursive: true });
  const userHooksPath = path.join(configDir, ".aimgr-user-hooks.json");
  const before = { hooks: { Stop: [] }, attribution: { commit: "" } };
  fs.writeFileSync(userHooksPath, JSON.stringify(before));
  const prepared = { command: process.execPath, userHomeDir: home, homeDir, configDir, aimgrRoot: path.join(home, ".aimgr"),
    claudeHomesRoot: path.join(home, ".aimgr", "claude-homes"), selectedLabelHome: homeDir, userPluginDirs: [],
    userHooksPath, userMcpConfigPath: null };
  let call;
  await runClaudeCli({ ...prepared, preparedLaunch: prepared, cwd, args, env, platform: "linux",
    prepareClaudeNativeInvocationImpl: prepareSyntheticNativeInvocation,
    spawnImpl(_file, spawned, options) { call = { args: spawned, env: options.env }; return { status: 0, signal: null }; } });
  const file = call.args[call.args.indexOf("--settings") + 1];
  return { ...call, before, file, userHooksPath, settings: JSON.parse(fs.readFileSync(file, "utf8")) };
}

async function codex({ home, cwd }, env = {}, args = []) {
  let call;
  await runCodexInteractive({ homeDir: home, cwd, env: { PATH: "/empty", ...env }, args,
    prepareInvocation: async request => {
      call = { args: request.args, env: request.env };
      return { command: "codex", args: [], cwd, env: {}, environmentFd: 3, closeEnvironment() {}, async close() {} };
    },
    spawnImpl() {
      const child = new EventEmitter();
      process.nextTick(() => child.emit("close", 0, null));
      return child;
    } });
  return call;
}

test("Claude gets the same settings file with only the skill keys added, and helpers get the names", async t => {
  const fixture = setup(t);
  const first = await claude(fixture);
  assert.deepEqual(first.settings, { ...first.before, skillOverrides: { other: "name-only" } });
  assert.deepEqual(JSON.parse(fs.readFileSync(first.userHooksPath, "utf8")), first.before);
  assert.deepEqual(JSON.parse(first.env.AIM_SKILL_NAMES).names, ["company"]);
});

test("a helper gets its parent's names, but another Herdr pane that inherited them does not", async t => {
  const fixture = setup(t);
  const parent = withSkillNames(PANE, ["from-parent"]);
  assert.deepEqual(JSON.parse((await claude(fixture, parent)).env.AIM_SKILL_NAMES).names, ["from-parent"]);
  assert.deepEqual(JSON.parse((await codex(fixture, parent)).env.AIM_SKILL_NAMES).names, ["from-parent"]);
  assert.deepEqual(JSON.parse((await claude(fixture, { ...parent, HERDR_PANE_ID: "p2" })).env.AIM_SKILL_NAMES).names, ["company"]);
});

test("a new Codex session is told what it isn't shown, and a resumed one isn't told again", async t => {
  const fixture = setup(t);
  assert.deepEqual((await codex(fixture)).args.slice(0, 4),
    ["-c", "skills.config=[]", "-c", 'developer_instructions="More skills: other"']);
  const resumed = (await codex(fixture, {}, ["resume", "--last"])).args;
  assert.deepEqual(resumed.slice(0, 2), ["-c", "skills.config=[]"]);
  assert.ok(!resumed.some(arg => arg.startsWith("developer_instructions")));
});

test("a session Pod Base has no list for, or can't answer for, starts as it would have", async t => {
  for (const [body, lines] of [["\nprint('null')", 0], [null, 1], ["\nsys.exit(1)", 1], ["\nprint('{')", 1]]) {
    const fixture = setup(t, body);
    const inherited = { AIM_SKILL_NAMES: "not json" };
    const started = await claude(fixture, inherited);
    assert.equal(started.file, started.userHooksPath);
    assert.equal(started.env.AIM_SKILL_NAMES, undefined);
    assert.equal(fixture.said.filter(line => /skill list/.test(line)).length, lines);
    const plain = await codex(fixture, inherited);
    assert.ok(!plain.args.some(arg => /skills|developer_instructions/.test(arg)));
    t.mock.restoreAll();
  }
});

test("an agent launched with its own project settings and no list is left alone and passes nothing on", async t => {
  const fixture = setup(t);
  const started = await claude(fixture, withSkillNames({}, ["someone-else"]), ["--project-config-root", fixture.cwd, "hello"]);
  assert.equal(started.file, started.userHooksPath);
  assert.equal(started.env.AIM_SKILL_NAMES, undefined);
});
