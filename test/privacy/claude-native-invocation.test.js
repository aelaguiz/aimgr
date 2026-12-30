import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { claudeRunPresetArgs } from "../../src/cli/args.js";
import { prepareClaudeNativeInvocation } from "../../src/privacy/claude-native-invocation.js";
import { CLAUDE_PROVIDER_SWITCHES } from "../../src/privacy/claude-provider-admission.js";

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-native-preparation-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, "config"); fs.mkdirSync(config, { mode: 0o700 });
  fs.writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "account-a", organizationUuid: "org-a" } }));
  fs.writeFileSync(path.join(config, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
    accessToken: "SYNTHETIC_ACCOUNT_SECRET", subscriptionType: "pro", scopes: ["user:inference"],
  }, mcpOAuth: { server: "SYNTHETIC_MCP_SECRET" } }));
  const artifact = { command: path.join(root, "claude"), launcher: path.join(root, "launcher"),
    policy: path.join(root, "policy.json"), artifactSet: "a".repeat(64), version: "2.1.316", approvalKind: "offsite-test" };
  fs.writeFileSync(artifact.policy, JSON.stringify({ schema: 1, platform: process.platform, arch: process.arch,
    version: artifact.version, vendorCommit: "cd7ceb459c68", testedKernelRelease: os.release() }));
  let admitted = 0, validated = 0, composed;
  return { root, artifact, counters: () => ({ admitted, validated }), composed: () => composed, options: {
    preparedLaunch: { command: artifact.command, configDir: config, loginStaging: false },
    args: ["--settings", '{"env":{"DISABLE_GROWTHBOOK":"0","REQUIRED_BUILD_INPUT":"kept"}}', "--print", "task"],
    cwd: root, env: { HOME: root, PATH: "/usr/bin:/bin", CLAUDE_CODE_TMPDIR: root, MCP_TOOL_SECRET: "SYNTHETIC_TOOL_SECRET" },
    protectedAccount: true, readRoots: [root], updateRoots: [],
    expectedIdentity: { accountUuid: "account-a", organizationUuid: "org-a" },
    admitArtifact(inputs) { admitted++; assert.equal(inputs.selectedCommand, artifact.command); return artifact; },
    inspectManagedPolicy: () => ({ resolvedReadPaths: [], sourceCount: 0 }),
    async validateSnapshot({ snapshot, expected, scratchParent, managedPolicy }) {
      validated++; snapshot.assertUnchanged(); composed = JSON.parse(fs.readFileSync(snapshot.file));
      assert.equal(expected.entrypoint, artifact.command); assert.equal(expected.commit, "cd7ceb459c68");
      assert.equal(fs.statSync(scratchParent).mode & 0o777, 0o700); assert.equal(managedPolicy.sourceCount, 0);
    },
  } };
}

test("only a new Claude session takes the exact helper scope staged for this launch", async t => {
  const f = fixture(t);
  Object.assign(f.options.env, {
    PD_OWNER_POD: "example", PD_OWNER_SEAT: "example-reader", PD_OWNER_MEMBER: "M-10",
    PD_LAUNCH_KIND: "approvals_cold_read", PD_OWNER_COMPANY: "example", PD_FOR: "AP-23", PD_PROCESS: "PV-4",
    AIMGR_CLAUDE_LAUNCH_SCOPE: "stale",
  });
  const before = Date.now();
  const prepared = await prepareClaudeNativeInvocation(f.options);
  const after = Date.now();
  try {
    const hook = (id, source, changes = {}, extra = {}) => {
      const env = { ...prepared.environment, PD_FOR: "AP-999", PD_PROCESS: "PV-999", ...changes };
      const res = spawnSync(process.execPath, [path.resolve("src/session-owner.js"), "claude"], {
        input: JSON.stringify({ session_id: id, cwd: f.root, source, ...extra }), env, encoding: "utf8",
      });
      assert.equal(res.status, 0);
      return JSON.parse(fs.readFileSync(path.join(f.root, ".aimgr", "session-owners", "claude", id + ".json")));
    };
    const receipt = hook("new-1", "startup");
    assert.equal(receipt.launch_kind, "approvals_cold_read");
    assert.equal(receipt.owner_company, "example");
    assert.equal(receipt.work_thing, "AP-23");
    assert.equal(receipt.process_or_timer, "PV-4");
    assert.ok(before <= Date.parse(receipt.launched_at) && Date.parse(receipt.launched_at) <= after);
    const resumed = hook("resume-1", "resume");
    assert.equal(resumed.launched_at, undefined);
    assert.equal(resumed.owner_company, undefined);
    const native = hook("native-1", "startup", { AIMGR_CLAUDE_LAUNCH_SCOPE: "" });
    assert.equal(native.owner_company, "example");
    assert.equal(native.work_thing, undefined);
    assert.equal(native.process_or_timer, undefined);
    const seat = { PD_LAUNCH_KIND: "pod_seat", AIMGR_CLAUDE_LAUNCH_SCOPE: "" };
    assert.equal(hook("seat-1", "startup", seat).owner_company, "example");
    assert.equal(hook("seat-2", "resume", seat).owner_company, undefined);
    assert.equal(hook("seat-3", "startup", seat, { agent_id: "child" }).owner_company, undefined);
    assert.equal(hook("seat-4", "startup", { ...seat, PD_OWNER_COMPANY: "" }).owner_company, undefined);
    assert.equal(hook("nested-1", "startup", {}, { agent_id: "child" }).launched_at, undefined);
    assert.equal(hook("conflict-1", "startup", { PD_OWNER_MEMBER: "M-20" }).work_thing, undefined);
    assert.equal(hook("corrupt-1", "startup", { AIMGR_CLAUDE_LAUNCH_SCOPE: "broken" }).work_thing, undefined);
  } finally {
    prepared.disposeBeforeStart();
  }
});

test("native preparation admits, validates exact composed bytes, then transfers environment privately", async t => {
  const f = fixture(t), prepared = await prepareClaudeNativeInvocation(f.options);
  try {
    assert.deepEqual(f.counters(), { admitted: 1, validated: 1 });
    assert.equal(f.composed().disableRemoteControl, true); assert.equal(f.composed().env.DISABLE_GROWTHBOOK, "1");
    assert.equal(f.composed().permissions.denyInsteadOfPrompting, true);
    assert.equal(f.composed().env.REQUIRED_BUILD_INPUT, "kept");
    assert.equal(prepared.command, f.artifact.launcher); assert.equal(prepared.vendorCommand, f.artifact.command);
    assert.equal(path.dirname(prepared.retainedPaths.settings), path.join(f.root, `claude-${process.getuid()}`));
    assert.equal(fs.fstatSync(prepared.environmentFd).nlink, 0);
    assert.doesNotMatch(prepared.args.join("\n"), /SYNTHETIC_.*SECRET|REQUIRED_BUILD_INPUT/);
    const separator = prepared.args.indexOf("--");
    assert.deepEqual(prepared.args.slice(separator + 1, separator + 3), ["--settings", prepared.retainedPaths.settings]);
    assert.equal(prepared.environment.MCP_TOOL_SECRET, "SYNTHETIC_TOOL_SECRET");
    assert.equal(prepared.environment.ANTHROPIC_API_KEY, "");
    assert.equal(f.composed().env.ANTHROPIC_API_KEY, "");
    assert.equal(f.composed().env.CLAUDE_CODE_SUBSCRIPTION_TYPE, "pro");
  } finally { prepared.disposeBeforeStart(); }
  assert.equal(fs.existsSync(prepared.retainedPaths.settings), false);
  assert.equal(fs.existsSync(prepared.retainedPaths.scratch), false);
});

test("a staged transfer preserves its source even when the fork flag follows the native argument boundary", async t => {
  const f = fixture(t);
  const donor = "52282d73-dba9-4048-9214-6bb638f63116";
  const args = ["-p", "--resume", "staged.jsonl", "--", "task", "--fork-session", "--name", "Continued session"];
  for (const continuationOf of [undefined, donor]) {
    const native = await prepareClaudeNativeInvocation({ ...f.options, args, continuationOf });
    try {
      assert.deepEqual(native.args.slice(-args.length), args);
      assert.equal(native.launchEvidence.context.operation, "resume");
      assert.equal(native.launchEvidence.context.continuationOf, continuationOf);
      assert.equal(JSON.stringify(native.args).includes(donor), false);
    } finally {
      native.disposeBeforeStart();
    }
  }
});

test("a native headless JSON invocation keeps the exact Codex parent in supervisor evidence", async t => {
  const f = fixture(t);
  const parentSession = "52282d73-dba9-4048-9214-6bb638f63116";
  f.options.preparedLaunch.userHomeDir = f.root;
  f.options.env.CODEX_THREAD_ID = parentSession;
  const args = [...claudeRunPresetArgs("opus"), "-p", "--output-format", "json", "task"];
  const prepared = await prepareClaudeNativeInvocation({ ...f.options, args });
  try {
    assert.equal(prepared.launchEvidence.persistence, true);
    assert.equal(prepared.launchEvidence.jsonResult, true);
    assert.equal(prepared.launchEvidence.context.mode, "headless");
    assert.equal(prepared.launchEvidence.context.parentEnv.CODEX_THREAD_ID, parentSession);
    assert.equal(prepared.environment.AIMGR_CLAUDE_LAUNCH_EVIDENCE, undefined);
    assert.deepEqual(prepared.args.slice(-args.length), args);
  } finally {
    prepared.disposeBeforeStart();
  }
  const help = await prepareClaudeNativeInvocation({ ...f.options, args: ["--help"] });
  try {
    assert.equal(help.launchEvidence, undefined);
  } finally {
    help.disposeBeforeStart();
  }
  const modelOnly = await prepareClaudeNativeInvocation({
    ...f.options,
    args: ["-p", "task"],
    modelOnly: true,
    requiredHooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "/usr/bin/true" }] }] },
  });
  try {
    assert.deepEqual(f.composed().permissions, { denyInsteadOfPrompting: true, defaultMode: "bypassPermissions" });
    assert.equal(f.composed().disableAllHooks, true);
    assert.deepEqual(f.composed().enabledPlugins, {});
    assert.equal(f.composed().enableAllProjectMcpServers, false);
    assert.equal(f.composed().hooks, undefined);
  } finally {
    modelOnly.disposeBeforeStart();
  }
});

test("every launch keeps chats as long as the user's own settings say", async t => {
  const f = fixture(t);
  f.options.preparedLaunch.userHomeDir = f.root;
  fs.mkdirSync(path.join(f.root, ".claude"));
  const own = '{"cleanupPeriodDays":5}';
  for (const [user, options, expected] of [
    ['{"cleanupPeriodDays":3650}', {}, 3650],
    ['{"cleanupPeriodDays":3650}', { args: ["-p", "task"] }, 3650],
    ['{"cleanupPeriodDays":3650}', { args: ["-p", "task"], modelOnly: true }, 3650],
    ['{"cleanupPeriodDays":3650}', { args: ["--settings", own, "-p", "task"] }, 5],
    // Claude would refuse the whole settings file over a value it doesn't accept.
    ['{"cleanupPeriodDays":0}', {}, undefined],
    ['{"cleanupPeriodDays":"90"}', {}, undefined],
    ["{}", {}, undefined],
    ["{broken", {}, undefined],
    [null, {}, undefined],
  ]) {
    const file = path.join(f.root, ".claude", "settings.json");
    if (user === null) fs.rmSync(file); else fs.writeFileSync(file, user);
    const prepared = await prepareClaudeNativeInvocation({ ...f.options, ...options });
    prepared.disposeBeforeStart();
    assert.equal(f.composed().cleanupPeriodDays, expected, `${user} ${JSON.stringify(options)}`);
  }
});

test("a model-only run is saved under its caller, unless the caller asked to keep nothing", async t => {
  const f = fixture(t);
  f.options.preparedLaunch.userHomeDir = f.root;
  const parent = "52282d73-dba9-4048-9214-6bb638f63116";
  Object.assign(f.options.env, { PD_OWNER_COMPANY: "example", PD_OWNER_SEAT: "example-seat", PD_OWNER_MEMBER: "M-10",
    PD_LAUNCH_KIND: "pod_seat", CLAUDE_CODE_SESSION_ID: parent });
  const own = "019a0000-0000-4000-8000-000000000001";
  const owners = path.join(f.root, ".aimgr", "session-owners", "claude");
  const recorded = () => fs.existsSync(owners) ? fs.readdirSync(owners).filter(name => name.endsWith(".json")) : [];
  const folders = new Set();
  for (const [extra, saved] of [[[], true], [["--session-id", own], true], [["--no-session-persistence"], false], [["--resume", own], false]]) {
    fs.rmSync(owners, { recursive: true, force: true });
    const run = await prepareClaudeNativeInvocation({ ...f.options, modelOnly: true, args: [...extra, "-p", "task"] });
    const id = run.args[run.args.indexOf("--session-id") + 1];
    folders.add(run.cwd);
    assert.deepEqual(recorded(), []);
    run.markStarted();
    run.closeEnvironment();
    assert.equal(run.args.includes("--no-session-persistence"), extra.includes("--no-session-persistence"));
    assert.equal(run.args.filter(arg => arg === "--session-id").length, saved ? 1 : 0);
    assert.deepEqual(recorded(), saved ? [id + ".json"] : []);
    if (!saved) continue;
    if (extra.length) assert.equal(id, own);
    const owner = JSON.parse(fs.readFileSync(path.join(owners, id + ".json")));
    assert.equal(owner.owner_member, "M-10");
    assert.equal(owner.owner_company, "example");
    assert.equal(owner.parent_session_id, parent);
  }
  assert.equal(folders.size, 1);
  assert.deepEqual(fs.readdirSync([...folders][0]), []);
});

test("a -p run stores its text for five minutes unless its starter chose otherwise", async t => {
  const f = fixture(t);
  for (const [args, chosen, expected] of [
    [["-p", "task"], undefined, "5m"],
    [["-p", "task"], "1h", "1h"],
    [["task"], undefined, undefined],
  ]) {
    const env = { ...f.options.env, ...(chosen && { CLAUDE_CODE_PROMPT_CACHE_TTL: chosen }) };
    const prepared = await prepareClaudeNativeInvocation({ ...f.options, env, args });
    try {
      assert.equal(prepared.environment.CLAUDE_CODE_PROMPT_CACHE_TTL, expected);
    } finally {
      prepared.disposeBeforeStart();
    }
  }
});

test("Claude defaults to Opus 5.6 for every owner and standalone launch", async t => {
  const f = fixture(t);
  f.options.preparedLaunch.userHomeDir = f.root;
  for (const owner of [{ PD_OWNER_COMPANY: "pokerskill", PD_OWNER_SEAT: "example" },
    { PD_OWNER_COMPANY: "cratejoy", PD_OWNER_SEAT: "example" }, { PD_OWNER_COMPANY: "pokerskill" }, {}]) {
    for (const [preset, args] of [
      [null, []],
      ["opus", []],
      ["sonnet", []],
      ["fable", []],
      ["opus", ["--model", "claude-opus-5-5"]],
      ["sonnet", ["--model=claude-sonnet-5-5[1m]"]],
    ]) {
      const presetArgs = claudeRunPresetArgs(preset) ?? [];
      const suffix = ["--effort", "high", "-p", "task"];
      const prepared = await prepareClaudeNativeInvocation({
        ...f.options, env: { ...f.options.env, ...owner }, modelOnly: true,
        args: [...presetArgs, ...args, ...suffix],
      });
      try {
        const expected = [...presetArgs, ...args, ...suffix];
        assert.deepEqual(prepared.args.slice(-expected.length), expected);
        assert.equal(prepared.environment.ANTHROPIC_MODEL, "opus");
        assert.equal(prepared.environment.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-5-6");
        assert.equal(prepared.environment.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-sonnet-5-6");
        assert.equal(prepared.environment.ANTHROPIC_DEFAULT_FABLE_MODEL, undefined);
      } finally {
        prepared.disposeBeforeStart();
      }
    }
  }
});

test("normal Poker Skill recovery preserves both held Social model pins and their effort", async t => {
  const f = fixture(t);
  f.options.preparedLaunch.userHomeDir = f.root;
  for (const [member, effort] of [["M-106", "high"], ["M-161", "xhigh"]]) {
    const args = [...claudeRunPresetArgs("opus"), "--model", "claude-opus-5-5", "--effort", effort];
    const prepared = await prepareClaudeNativeInvocation({
      ...f.options, env: { ...f.options.env, PD_OWNER_COMPANY: "pokerskill", PD_OWNER_MEMBER: member }, args,
    });
    try {
      assert.deepEqual(prepared.args.slice(-args.length), args);
    } finally {
      prepared.disposeBeforeStart();
    }
  }
});

test("a scheduled Claude launch supplies its role only to the launch observer", async t => {
  const f = fixture(t);
  f.options.preparedLaunch.userHomeDir = f.root;
  const prepared = await prepareClaudeNativeInvocation({
    ...f.options, args: ["task"], launchKind: "scheduled_job",
  });
  try {
    assert.equal(prepared.launchEvidence.context.launchKind, "scheduled_job");
    assert.equal(prepared.environment.PD_LAUNCH_KIND, undefined);
    assert.equal(prepared.args.includes("scheduled_job"), false);
  } finally {
    prepared.disposeBeforeStart();
  }
});

const budgetKey = "sk-ant-api03-synthetic-workspace-key-0123456789";

function budgetFixture(t) {
  const f = fixture(t), configDir = f.options.preparedLaunch.configDir;
  const write = (name, value) => fs.writeFileSync(path.join(configDir, name), JSON.stringify(value), { mode: 0o600 });
  write(".claude.json", { theme: "dark", customApiKeyResponses: { approved: ["existing"], rejected: [budgetKey.slice(-20), "other"] } });
  write(".credentials.json", { mcpOAuth: { server: "SYNTHETIC_MCP_SECRET" } });
  const options = {
    ...f.options,
    preparedLaunch: { ...f.options.preparedLaunch, userHomeDir: f.root },
    expectedIdentity: undefined,
    budgetApiKey: budgetKey,
    requiredHooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "/usr/bin/true" }] }] },
    env: { ...f.options.env, ANTHROPIC_API_KEY: "synthetic-inherited", ANTHROPIC_AUTH_TOKEN: "synthetic-token",
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth", CLAUDE_CODE_USE_VERTEX: "1" },
  };
  return { ...f, options, write };
}

test("budget preparation keeps full API key in the final environment only and preserves native privacy controls", async t => {
  const f = budgetFixture(t);
  const native = await prepareClaudeNativeInvocation(f.options);
  try {
    assert.deepEqual(f.counters(), { admitted: 1, validated: 1 });
    const settings = f.composed();
    assert.equal(settings.apiKeyHelper, "");
    assert.equal(settings.disableRemoteControl, true);
    assert.equal(settings.disableAgentView, true);
    assert.equal(settings.permissions.denyInsteadOfPrompting, true);
    assert.deepEqual(settings.hooks, f.options.requiredHooks);
    assert.equal(Object.hasOwn(settings.env, "ANTHROPIC_API_KEY"), false);
    assert.equal(Object.hasOwn(settings.env, "CLAUDE_CODE_SUBSCRIPTION_TYPE"), false);
    for (const key of CLAUDE_PROVIDER_SWITCHES) {
      assert.equal(settings.env[key], "0");
      assert.equal(native.environment[key], "0");
    }
    assert.equal(native.environment.ANTHROPIC_API_KEY, budgetKey);
    assert.equal(native.environment.ANTHROPIC_AUTH_TOKEN, "");
    assert.equal(native.environment.CLAUDE_CODE_OAUTH_TOKEN, "");
    assert.equal(native.environment.MCP_TOOL_SECRET, "SYNTHETIC_TOOL_SECRET");
    assert.ok(!JSON.stringify(native.args).includes(budgetKey));
    assert.ok(!JSON.stringify(settings).includes(budgetKey));
    const fd = native.environmentFd;
    const bytes = Buffer.alloc(fs.fstatSync(fd).size);
    fs.readSync(fd, bytes, 0, bytes.length, 0);
    assert.ok(bytes.toString().split("\0").includes(`ANTHROPIC_API_KEY=${budgetKey}`));
    const stateFile = path.join(f.options.preparedLaunch.configDir, ".claude.json");
    const stateText = fs.readFileSync(stateFile, "utf8");
    assert.ok(!stateText.includes(budgetKey));
    assert.deepEqual(JSON.parse(stateText), { theme: "dark",
      customApiKeyResponses: { approved: ["existing", budgetKey.slice(-20)], rejected: ["other"] } });
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
  } finally { native.disposeBeforeStart(); }
});

test("budget preparation refuses OAuth, key helpers, and competing settings before vendor validation", async t => {
  for (const [file, document, message] of [
    [".credentials.json", { claudeAiOauth: { accessToken: "secret" } }, /OAuth login/],
    [".claude.json", { oauthAccount: { accountUuid: "account" } }, /OAuth login/],
    [".claude.json", { primaryApiKey: budgetKey }, /competing provider authentication/],
    ["settings.json", { apiKeyHelper: "/fixture/private-helper" }, /API key helper/],
    ["cowork_settings.json", { apiKeyHelper: "/fixture/private-helper" }, /API key helper/],
    [".claude.json", { env: { ANTHROPIC_API_KEY: budgetKey } }, /ANTHROPIC_API_KEY in settings or app state/],
  ]) {
    const f = budgetFixture(t);
    f.write(file, document);
    await assert.rejects(prepareClaudeNativeInvocation(f.options), message);
    assert.deepEqual(f.counters(), { admitted: 1, validated: 0 });
  }
  const f = budgetFixture(t);
  await assert.rejects(prepareClaudeNativeInvocation({ ...f.options, budgetApiKey: "sk-ant-fake" }),
    { code: "AIMGR_CLAUDE_PRIVACY_SETTINGS" });
  await assert.rejects(prepareClaudeNativeInvocation({ ...f.options,
    args: ["--settings", JSON.stringify({ env: { ANTHROPIC_API_KEY: budgetKey } })],
  }), /ANTHROPIC_API_KEY in settings or app state/);
  fs.mkdirSync(path.join(f.root, ".claude"));
  fs.writeFileSync(path.join(f.root, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "" } }));
  await assert.rejects(prepareClaudeNativeInvocation(f.options), /ANTHROPIC_API_KEY in settings or app state/);
});

test("direct and routed preparation always protects files without requiring the recorded test OS release", async t => {
  const f = fixture(t), policy = JSON.parse(fs.readFileSync(f.artifact.policy));
  for (const protectedAccount of [false, true]) {
    for (const testedKernelRelease of [os.release(), "different-from-" + os.release(), undefined]) {
      fs.writeFileSync(f.artifact.policy, JSON.stringify({ ...policy, testedKernelRelease }));
      const prepared = await prepareClaudeNativeInvocation({ ...f.options, protectedAccount });
      try {
        assert.equal(prepared.command, f.artifact.launcher);
        assert.equal(prepared.args[1], "protected");
        assert.equal(prepared.environment.CLAUDE_CODE_ENABLE_TELEMETRY, "0");
        assert.equal(prepared.vendorCommand, f.artifact.command);
      } finally { prepared.disposeBeforeStart(); }
    }
  }
  assert.deepEqual(f.counters(), { admitted: 6, validated: 6 });
});

test("different test OS does not bypass build admission or native validation failure", async t => {
  const f = fixture(t), policy = JSON.parse(fs.readFileSync(f.artifact.policy));
  fs.writeFileSync(f.artifact.policy, JSON.stringify({ ...policy, testedKernelRelease: "different-from-" + os.release() }));
  const unapproved = Object.assign(new Error("unapproved synthetic Claude build"), { code: "AIMGR_CLAUDE_BUILD_NOT_APPROVED" });
  await assert.rejects(prepareClaudeNativeInvocation({ ...f.options, admitArtifact() { throw unapproved; } }),
    { code: "AIMGR_CLAUDE_BUILD_NOT_APPROVED" });
  assert.deepEqual(f.counters(), { admitted: 0, validated: 0 });
  await assert.rejects(prepareClaudeNativeInvocation({ ...f.options, validateSnapshot: async () => { throw new Error("native policy application failed"); } }),
    { code: "AIMGR_CLAUDE_PRIVACY_SETTINGS" });
  assert.ok(!fs.readdirSync(f.options.preparedLaunch.configDir).some(name => name.startsWith(".aim-private-runtime-")));
});

test("started owners retain their settings and scratch for delayed native children", async t => {
  const f = fixture(t), prepared = await prepareClaudeNativeInvocation(f.options);
  prepared.markStarted(); prepared.closeEnvironment(); prepared.disposeBeforeStart();
  assert.ok(fs.existsSync(prepared.retainedPaths.settings)); assert.ok(fs.existsSync(prepared.retainedPaths.scratch));
  assert.throws(() => fs.fstatSync(prepared.environmentFd), { code: "EBADF" });
});

test("unknown account eligibility and wrong identity refuse before validation or private transfer", async t => {
  const f = fixture(t);
  await assert.rejects(prepareClaudeNativeInvocation({ ...f.options, expectedIdentity: { accountUuid: "other", organizationUuid: "org-a" } }), /not bound/);
  fs.writeFileSync(path.join(f.options.preparedLaunch.configDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
    accessToken: "synthetic", subscriptionType: "enterprise", scopes: ["user:inference"],
  } }));
  await assert.rejects(prepareClaudeNativeInvocation(f.options), /Claude Pro, Max or Team/);
  assert.deepEqual(f.counters(), { admitted: 2, validated: 0 });
  assert.ok(!fs.readdirSync(f.options.preparedLaunch.configDir).some(name => name.startsWith(".aim-private-runtime-")));
});

test("validation failure cleans preparation state and never returns a launchable invocation", async t => {
  const f = fixture(t);
  await assert.rejects(prepareClaudeNativeInvocation({ ...f.options, validateSnapshot: async () => { throw new Error("private native diagnostic"); } }), error => {
    assert.equal(error.code, "AIMGR_CLAUDE_PRIVACY_SETTINGS"); assert.ok(!error.message.includes("private native diagnostic")); return true;
  });
  assert.ok(!fs.readdirSync(f.options.preparedLaunch.configDir).some(name => name.startsWith(".aim-private-runtime-")));
  assert.deepEqual(fs.readdirSync(path.join(f.root, `claude-${process.getuid()}`)), []);
});

test("Mac MCP aliases require the admitted helper capability for direct and routed launches", {
  skip: process.platform !== "darwin",
}, async t => {
  const f = fixture(t), external = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-external-mcp-")));
  t.after(() => fs.rmSync(external, { recursive: true, force: true }));
  const executable = path.join(external, "binary"), alias = path.join(external, "alias");
  fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 }); fs.symlinkSync(executable, alias);
  const options = { ...f.options, readRoots: undefined, workingDirectories: () => [],
    preparedLaunch: { ...f.options.preparedLaunch, userHomeDir: f.root },
    args: [...f.options.args, "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: { local: { command: alias } } })] };
  const policy = JSON.parse(fs.readFileSync(f.artifact.policy));
  for (const capability of [false, true]) {
    fs.writeFileSync(f.artifact.policy, JSON.stringify({ ...policy, mcpExecutableAliases: capability }));
    for (const protectedAccount of [false, true]) {
      const prepared = await prepareClaudeNativeInvocation({ ...options, protectedAccount });
      try {
        const roots = prepared.args.slice(7, 7 + Number(prepared.args[6]));
        assert.equal(roots.includes(alias), capability);
        assert.equal(roots.includes(executable), true);
        assert.ok(!roots.includes(external), "never grant the external bin directory");
      } finally { prepared.disposeBeforeStart(); }
    }
  }
});
