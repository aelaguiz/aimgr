import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { prepareCodexNativeInvocation as prepareInvocation } from "../../src/privacy/codex-native-invocation.js";
import { resolveCodexLaunchInputs } from "../../src/privacy/codex-launch-inputs.js";
import { prepareCodexAccountState, prepareCodexBuildHome } from "../../src/privacy/codex-account-state.js";

const prepareCodexNativeInvocation = options => prepareInvocation({
  resolveInputs: inputs => resolveCodexLaunchInputs({ ...inputs, workingDirectories: [] }), ...options,
});

test("launch recovers replaced settings links without overwriting shared settings or relaxing auth checks", async t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-recover-")));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const environment = { binding: "a".repeat(64) };
  const prepared = { ...prepareCodexAccountState({ homeDir, accountId: "api-provider:deepseek", label: "fixture", environment }), keyBacked: true };
  const policy = path.join(homeDir, "policy.json");
  fs.writeFileSync(policy, JSON.stringify({ schema: 1, version: "test", platform: process.platform, arch: process.arch,
    settingsManifest: 1, sourceCommit: "b".repeat(40) }));
  const artifact = { command: "/synthetic/codex", launcher: "/synthetic/launcher", artifactSet: "c".repeat(64),
    version: "test", policy, readPaths: [], stateIO: fileURLToPath(new URL("../../native/codex/state_io.py", import.meta.url)) };
  const { codexHome } = prepareCodexBuildHome({ account: prepared, homeDir, artifactSet: artifact.artifactSet });
  const launch = () => prepareCodexNativeInvocation({ prepared, homeDir, cwd: homeDir, args: ["-p", "sample"], environment,
    env: { HOME: homeDir, PATH: "/usr/bin:/bin" }, admitArtifact: () => artifact,
    inspectManagedPolicy: () => ({ files: [] }),
    nativeInputs: async () => ({ cwd: homeDir, reads: [], writes: [], database_roots: [prepared.sharedHome], mcp_store: "file" }),
  });
  const names = ["config.toml", "sample.config.toml"];
  for (const name of names) {
    fs.writeFileSync(path.join(prepared.sharedHome, name), 'model = "shared"\n');
    fs.writeFileSync(path.join(codexHome, name), 'model = "local"\n', { mode: 0o600 });
  }
  await (await launch()).close();
  await (await launch()).close();
  const copies = fs.readdirSync(codexHome).filter(name => name.startsWith(".recovered-"));
  assert.equal(copies.length, 2);
  for (const name of names) {
    assert.equal(fs.lstatSync(path.join(codexHome, name)).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(prepared.sharedHome, name), "utf8"), 'model = "shared"\n');
    assert.equal(fs.readFileSync(path.join(codexHome, copies.find(copy => copy.endsWith("-" + name))), "utf8"), 'model = "local"\n');
  }
  const config = path.join(codexHome, "config.toml");
  fs.unlinkSync(config);
  fs.symlinkSync("unexpected", config);
  await assert.rejects(launch(), /different owner.*config.toml/);
  assert.equal(fs.readlinkSync(config), "unexpected");
  const auth = path.join(codexHome, "auth.json");
  fs.unlinkSync(auth);
  fs.writeFileSync(auth, "{}");
  await assert.rejects(launch(), /different owner.*auth.json/);
  assert.equal(fs.readFileSync(auth, "utf8"), "{}");
});

test("relative --cd is projected once while native retains its original process cwd and arguments", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-invocation-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home"), cwd = path.join(root, "project"), selected = path.join(cwd, "child");
  fs.mkdirSync(homeDir); fs.mkdirSync(selected, { recursive: true });
  const defaultTarget = path.join(homeDir, "shared default");
  fs.mkdirSync(defaultTarget); fs.symlinkSync(defaultTarget, path.join(homeDir, ".codex"));
  const environment = { binding: "a".repeat(64) };
  const prepared = { ...prepareCodexAccountState({ homeDir, accountId: "api-provider:deepseek", label: "fixture", environment }), keyBacked: true };
  const policy = path.join(root, "policy.json");
  fs.writeFileSync(policy, JSON.stringify({ schema: 1, version: "test", platform: process.platform, arch: process.arch,
    settingsManifest: 1, sourceCommit: "b".repeat(40) }));
  const artifact = { command: "/synthetic/codex", launcher: "/synthetic/launcher", artifactSet: "c".repeat(64),
    version: "test", policy, readPaths: [], stateIO: fileURLToPath(new URL("../../native/codex/state_io.py", import.meta.url)) };
  const callerTemp = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "codex-caller-"));
  t.after(() => fs.rmSync(callerTemp, { recursive: true, force: true }));
  for (const args of [["-C", "child"], ["-C", "child", "--add-dir", "extra"]]) {
    const invocation = await prepareCodexNativeInvocation({ prepared, homeDir, cwd, args, environment,
      env: { HOME: homeDir, PATH: "/usr/bin:/bin", TMPDIR: callerTemp }, admitArtifact: () => artifact,
      inspectManagedPolicy: () => ({ files: [] }),
      nativeInputs: async ({ parsedArgs }) => {
        assert.equal(parsedArgs.config[0], 'mcp_oauth_credentials_store="file"');
        assert.equal(parsedArgs.config[1], 'approval_policy="never"');
        assert.equal(parsedArgs.cwd, selected);
        assert.equal(parsedArgs.processCwd, cwd);
        if (parsedArgs.worktree) assert.deepEqual(parsedArgs.directories, [path.join(cwd, "extra")]);
        return { cwd: selected, reads: [], writes: [], database_roots: [prepared.sharedHome], mcp_store: "file" };
      },
    });
    const scratch = invocation.args[3];
    try {
      assert.equal(invocation.environment.TMPDIR, callerTemp);
      assert.notEqual(scratch, callerTemp);
      const socketDirectory = fs.mkdtempSync(path.join(callerTemp, "com.google.Chrome."));
      const socket = net.createServer();
      try {
        await new Promise((resolve, reject) => socket.once("error", reject).listen(path.join(socketDirectory, "SingletonSocket"), resolve));
      } finally {
        if (socket.listening) await new Promise(resolve => socket.close(resolve));
        fs.rmdirSync(socketDirectory);
      }
      assert.equal(fs.statSync(scratch).mode & 0o777, 0o700);
      assert.deepEqual(fs.readdirSync(scratch), [], "environment transfer is unlinked inside private staging");
      assert.equal(invocation.prepared.sharedHome, path.join(homeDir, ".codex"), "unset CODEX_HOME retains native lexical default origin");
      assert.equal(invocation.cwd, cwd);
      assert.equal(invocation.inputs.cwd, selected);
      assert.deepEqual(invocation.args.slice(invocation.args.indexOf("--") + 1), [
        "--no-daemon", "-c", 'mcp_oauth_credentials_store="file"', "-c", 'approval_policy="never"', ...args,
      ]);
      assert.equal(fs.existsSync(path.join(prepared.sharedHome, "config.toml")), false, "default file mode does not author shared settings");
      if (process.platform === "darwin") assert.ok(invocation.args.includes(path.join(homeDir,
        "Library/Application Support/com.openai.codex/production-appcast-bootstrap.json")));
    } finally { await invocation.close(); }
    assert.equal(fs.existsSync(scratch), false, "private environment staging is removed on close");
    const later = fs.mkdtempSync(path.join(callerTemp, "after-parent-"));
    fs.rmdirSync(later);
  }
  const config = path.join(prepared.sharedHome, "config.toml");
  fs.writeFileSync(config, 'mcp_oauth_credentials_store="auto"\n');
  for (const command of [[], ["exec"], ["app-server"]]) {
    for (const mode of ["keyring", "auto"]) {
      await assert.rejects(prepareCodexNativeInvocation({ prepared, homeDir, cwd, environment,
        args: [...command, "-c", `mcp_oauth_credentials_store="${mode}"`], ownedAppServer: command[0] === "app-server",
        env: { HOME: homeDir, PATH: "/usr/bin:/bin" }, admitArtifact: () => artifact,
        inspectManagedPolicy: () => ({ files: [] }), nativeInputs: async ({ parsedArgs }) => {
          assert.deepEqual(parsedArgs.config, [
            'mcp_oauth_credentials_store="file"',
            'approval_policy="never"',
            `mcp_oauth_credentials_store="${mode}"`,
          ]);
          return { cwd, reads: [], writes: [], database_roots: [], mcp_store: mode };
        },
      }), /conflicting command-line or administrator setting/);
    }
  }
  // Existing MCP sign-ins never block a launch or get converted: the shared
  // File store stays byte-identical and the account home shares its inode.
  const file = path.join(prepared.sharedHome, ".credentials.json");
  for (const bytes of ['{}', '{"figma|0123456789abcdef":{"server_name":"figma"}}']) {
    fs.writeFileSync(file, bytes, { mode: 0o600 });
    const invocation = await prepareCodexNativeInvocation({ prepared, homeDir, cwd, environment,
      env: { HOME: homeDir, PATH: "/usr/bin:/bin" }, admitArtifact: () => artifact,
      inspectManagedPolicy: () => ({ files: [] }),
      nativeInputs: async () => ({ cwd, reads: [], writes: [], database_roots: [], mcp_store: "file" }),
    });
    try {
      assert.equal(Object.hasOwn(invocation.environment, "TMPDIR"), false, "unset caller TMPDIR keeps the native OS fallback");
      assert.equal(fs.statSync(path.join(invocation.prepared.codexHome, ".credentials.json")).ino, fs.statSync(file).ino,
        "the account home hard-links the shared MCP File store");
    } finally { await invocation.close(); }
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
  }
  assert.equal(fs.readFileSync(config, "utf8"), 'mcp_oauth_credentials_store="auto"\n');
  fs.writeFileSync(config, 'model = [\n');
  for (const args of [["--version"], ["-V"], ["--help"], ["-h"], ["exec", "--help"], ["sandbox", "-h"]]) {
    let admitted = false;
    const invocation = await prepareCodexNativeInvocation({ prepared, homeDir, cwd, environment, args,
      env: { HOME: homeDir, PATH: "/usr/bin:/bin" },
      admitArtifact: () => { admitted = true; return artifact; }, inspectManagedPolicy: () => ({ files: [] }),
      nativeInputs: () => assert.fail("Native help/version must not initialize databases"),
      resolveInputs: () => assert.fail("Native help/version must not inventory project/config inputs"),
    });
    try {
      assert.ok(admitted);
      assert.equal(invocation.command, artifact.launcher, "Inspection still enters the approved privacy boundary");
      assert.deepEqual(invocation.entries, []);
      assert.deepEqual(invocation.inputs, { cwd, writes: [], reads: [], databases: [] });
      await invocation.flushSettings();
    } finally { await invocation.close(); }
  }
  fs.unlinkSync(file); fs.writeFileSync(config, '');
  for (const args of [["sandbox", "linux", "echo", "--help"], ["mcp", "add", "fixture", "echo", "--help"],
    ["execpolicy", "check", "echo", "--help"], ["exec", "--", "--help"], ["Please explain --help"]]) {
    await assert.rejects(prepareCodexNativeInvocation({ prepared, homeDir, cwd, environment, args,
      env: { HOME: homeDir, PATH: "/usr/bin:/bin" }, admitArtifact: () => artifact,
      inspectManagedPolicy: () => ({ files: [] }),
      nativeInputs: () => { throw new Error("ordinary preparation retained"); },
    }), /ordinary preparation retained/);
  }
});

test("mixed Codex artifact builds on one account use isolated build homes and keep shared skills writable", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-mixed-artifacts-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home"), cwd = path.join(root, "project");
  const sharedSkills = path.join(homeDir, ".codex", "skills");
  const linkedSkillTarget = path.join(root, "external-skills", "linked-skill");
  for (const dir of [homeDir, cwd, path.join(sharedSkills, "local-skill"), linkedSkillTarget]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.symlinkSync(linkedSkillTarget, path.join(sharedSkills, "linked-skill"));
  fs.writeFileSync(path.join(homeDir, ".codex", "AGENTS.md"), "standing rules\n");
  const environment = { binding: "a".repeat(64) };
  const prepared = { ...prepareCodexAccountState({ homeDir, accountId: "api-provider:deepseek", label: "fixture", environment }), keyBacked: true };
  const makeArtifact = (digest, version) => {
    const policy = path.join(root, `policy-${version}.json`);
    fs.writeFileSync(policy, JSON.stringify({ schema: 1, version, platform: process.platform, arch: process.arch,
      settingsManifest: 1, sourceCommit: "b".repeat(40) }));
    return { command: `/synthetic/${version}/codex`, launcher: `/synthetic/${version}/launcher`, artifactSet: digest,
      version, policy, readPaths: [], stateIO: fileURLToPath(new URL("../../native/codex/state_io.py", import.meta.url)) };
  };
  const art173 = makeArtifact("1".repeat(64), "0.173.0");
  const art177 = makeArtifact("2".repeat(64), "0.177.1");
  const disabled = path.join(linkedSkillTarget, "SKILL.md");
  fs.writeFileSync(disabled, "---\nname: linked-skill\n---\n");
  const launches = [];
  for (const artifact of [art173, art177]) {
    const invocation = await prepareCodexNativeInvocation({
      prepared, homeDir, cwd, args: [], environment,
      env: { HOME: homeDir, PATH: "/usr/bin:/bin",
        ...(artifact === art173 ? { POD_RETIRED_SKILLS: '["linked-skill"]' } : {}) },
      admitArtifact: () => artifact,
      inspectManagedPolicy: () => ({ files: [] }),
      nativeInputs: async ({ prepared: effective }) => ({
        cwd, reads: [], writes: [], database_roots: [prepared.sharedHome],
        skill_roots: [path.join(effective.codexHome, "skills")],
        writable_skill_roots: [path.join(effective.codexHome, "skills")],
        system_skill_roots: [path.join(effective.codexHome, "skills", ".system")],
        mcp_store: "file",
      }),
    });
    launches.push(invocation);
  }
  try {
    const [first, second] = launches;
    assert.ok(first.args.includes(`skills.config=[{path=${JSON.stringify(disabled)},enabled=false}]`));
    assert.equal(first.environment.POD_RETIRED_SKILLS, undefined);
    assert.equal(second.args.some(arg => arg.startsWith("skills.config=")), false);
    assert.notEqual(first.prepared.codexHome, second.prepared.codexHome);
    assert.notEqual(first.environment.CODEX_HOME, second.environment.CODEX_HOME);
    assert.equal(first.environment.CODEX_SQLITE_HOME, prepared.sharedHome);
    assert.equal(second.environment.CODEX_SQLITE_HOME, prepared.sharedHome);
    for (const inv of launches) {
      const skillsDir = path.join(inv.prepared.codexHome, "skills");
      assert.equal(fs.lstatSync(skillsDir).isDirectory(), true);
      assert.equal(fs.lstatSync(skillsDir).isSymbolicLink(), false);
      assert.equal(fs.readlinkSync(path.join(skillsDir, "local-skill")), path.join(sharedSkills, "local-skill"));
      assert.equal(fs.readlinkSync(path.join(skillsDir, "linked-skill")), path.join(sharedSkills, "linked-skill"));
      assert.equal(fs.existsSync(path.join(skillsDir, "shared")), false);
      assert.equal(fs.readFileSync(path.join(inv.prepared.codexHome, "AGENTS.md"), "utf8"), "standing rules\n");
      assert.ok(inv.inputs.writes.includes(path.join(homeDir, ".codex", "plugins")));
      assert.ok(inv.inputs.writes.includes(path.join(inv.prepared.codexHome, ".aim-plugins")));
      assert.ok(inv.inputs.writes.includes(sharedSkills), "shared user skills root remains writable");
      assert.ok(inv.inputs.writes.includes(linkedSkillTarget), "symlinked user skills remain writable");
      assert.equal(inv.args[2], fs.realpathSync(inv.prepared.codexHome));
    }
    // New skill installed in build 1 reaches sharedSkills and build 2 on flush/close.
    fs.mkdirSync(path.join(first.prepared.codexHome, "skills", "installed-skill"), { recursive: true });
    fs.writeFileSync(path.join(first.prepared.codexHome, "skills", "installed-skill", "SKILL.md"), "---\nname: installed-skill\n---\n");
    first.flushSkills();
    assert.equal(fs.readFileSync(path.join(sharedSkills, "installed-skill", "SKILL.md"), "utf8"), "---\nname: installed-skill\n---\n");
    assert.equal(fs.readFileSync(path.join(second.prepared.codexHome, "skills", "installed-skill", "SKILL.md"), "utf8"), "---\nname: installed-skill\n---\n");
  } finally {
    for (const inv of launches) await inv.close();
  }
});

test("a Pod Base prompt hook becomes the launch's only hook and the delivery marker follows it", async t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-prompt-hook-")));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const environment = { binding: "a".repeat(64) };
  const prepared = { ...prepareCodexAccountState({ homeDir, accountId: "api-provider:deepseek", label: "fixture", environment }), keyBacked: true };
  const policy = path.join(homeDir, "policy.json");
  fs.writeFileSync(policy, JSON.stringify({ schema: 1, version: "0.177.1", platform: process.platform, arch: process.arch,
    settingsManifest: 1, sourceCommit: "b".repeat(40) }));
  const artifact = { command: "/synthetic/codex", launcher: "/synthetic/launcher", artifactSet: "c".repeat(64),
    version: "0.177.1", policy, readPaths: [], stateIO: fileURLToPath(new URL("../../native/codex/state_io.py", import.meta.url)) };
  fs.writeFileSync(path.join(prepared.sharedHome, "config.toml"), '[hooks.state."plugin@m:hooks/hooks.json:session_start:0:0"]\ntrusted_hash = "sha256:aa"\n');
  const seen = [], notices = [];
  const launch = (env, args = ["-p", "yolo", "--disable", "hooks"], { cwd = homeDir, version = "0.177.1" } = {}) => prepareCodexNativeInvocation({
    prepared, homeDir, cwd, args, environment, onNotice: message => notices.push(message),
    env: { HOME: homeDir, PATH: "/usr/bin:/bin", ...env }, admitArtifact: () => ({ ...artifact, version }),
    inspectManagedPolicy: () => ({ files: [] }),
    nativeInputs: async ({ parsedArgs }) => {
      seen.push(parsedArgs.config);
      return { cwd: homeDir, reads: [], writes: [], database_roots: [prepared.sharedHome], mcp_store: "file" };
    },
  });
  const command = "/usr/bin/python3 -B /pd/fleet/runtime_delivery.py codex /home https://pods.example";
  const hooked = await launch({ POD_CODEX_PROMPT_HOOK: command, POD_RUNTIME_DELIVERY: "claude" });
  try {
    const native = hooked.args.slice(hooked.args.indexOf("--") + 1);
    assert.equal(native.includes("--disable"), false);
    assert.deepEqual(native.slice(native.indexOf("--enable"), native.indexOf("--enable") + 2), ["--enable", "hooks"]);
    assert.ok(native.some(arg => arg.startsWith("hooks.UserPromptSubmit=") && arg.includes(JSON.stringify(command))));
    assert.ok(native.some(arg => arg.startsWith("hooks.state=") && arg.includes('"plugin@m:hooks/hooks.json:session_start:0:0"={enabled=false}')));
    assert.ok(seen.at(-1).includes("features.hooks=true") && !seen.at(-1).includes("features.hooks=false"),
      "native settings preparation sees the same hook choice");
    assert.equal(hooked.environment.POD_CODEX_PROMPT_HOOK, undefined);
    assert.equal(hooked.environment.POD_RUNTIME_DELIVERY, "codex");
  } finally { await hooked.close(); }
  const plain = await launch({ POD_RUNTIME_DELIVERY: "codex" });
  try {
    assert.ok(plain.args.includes("--disable") && !plain.args.some(arg => arg.startsWith("hooks.")));
    assert.equal(plain.environment.POD_RUNTIME_DELIVERY, undefined, "an inherited marker never claims a hook this launch lacks");
  } finally { await plain.close(); }
  await assert.rejects(launch({ POD_CODEX_PROMPT_HOOK: command }, ["-p", "yolo"]), /needs the launch's own --disable hooks/);
  const empty = await launch({ POD_CODEX_PROMPT_HOOK: "" });
  try {
    assert.ok(empty.args.includes("--disable") && !empty.args.some(arg => arg.startsWith("hooks.")), "an empty value means no hook");
    assert.equal(empty.environment.POD_CODEX_PROMPT_HOOK, undefined);
    assert.equal(empty.environment.POD_RUNTIME_DELIVERY, undefined);
  } finally { await empty.close(); }
  assert.deepEqual(notices, []);

  // Anything about the machine or project starts the seat as an older AIM would.
  const project = path.join(homeDir, "repo");
  fs.mkdirSync(path.join(project, ".git"), { recursive: true });
  fs.mkdirSync(path.join(project, ".codex"));
  fs.writeFileSync(path.join(project, ".codex", "hooks.json"), "{}");
  for (const [options, reason] of [[{ cwd: project }, /repo\/\.codex defines project hooks/],
    [{ cwd: homeDir, version: "0.178.0" }, /Codex 0\.178\.0 is not a version this hook was verified on/]]) {
    notices.length = 0;
    fs.writeFileSync(policy, JSON.stringify({ schema: 1, version: options.version ?? "0.177.1", platform: process.platform, arch: process.arch,
      settingsManifest: 1, sourceCommit: "b".repeat(40) }));
    const kept = await launch({ POD_CODEX_PROMPT_HOOK: command, POD_RUNTIME_DELIVERY: "codex" }, undefined, options);
    try {
      const native = kept.args.slice(kept.args.indexOf("--") + 1);
      assert.deepEqual(native.slice(native.indexOf("--disable"), native.indexOf("--disable") + 2), ["--disable", "hooks"]);
      assert.ok(!native.includes("--enable") && !native.some(arg => arg.startsWith("hooks.")));
      assert.equal(kept.environment.POD_RUNTIME_DELIVERY, undefined);
      assert.equal(kept.environment.POD_CODEX_PROMPT_HOOK, undefined);
      assert.equal(notices.length, 1);
      assert.match(notices[0], reason);
      assert.match(notices[0], /every hook stays off for this launch/);
    } finally { await kept.close(); }
  }
});

test("default approval_policy=never applies across profiles, resume, modelOnly and hooks while honoring explicit overrides and managed restrictions", async t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-approval-default-")));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const environment = { binding: "a".repeat(64) };
  const prepared = { ...prepareCodexAccountState({ homeDir, accountId: "api-provider:deepseek", label: "fixture", environment }), keyBacked: true };
  const policy = path.join(homeDir, "policy.json");
  fs.writeFileSync(policy, JSON.stringify({ schema: 1, version: "0.177.1", platform: process.platform, arch: process.arch,
    settingsManifest: 1, sourceCommit: "b".repeat(40) }));
  const artifact = { command: "/synthetic/codex", launcher: "/synthetic/launcher", artifactSet: "c".repeat(64),
    version: "0.177.1", policy, readPaths: [], stateIO: fileURLToPath(new URL("../../native/codex/state_io.py", import.meta.url)) };

  const runCase = async ({ args = [], modelOnly = false, ownedAppServer = false, managed = { files: [], documents: [{ value: {} }, { value: {} }, { value: {} }, { value: {} }] }, env = {} }) => {
    let seenConfig = null;
    const inv = await prepareCodexNativeInvocation({
      prepared, homeDir, cwd: homeDir, args, modelOnly, ownedAppServer, environment,
      env: { HOME: homeDir, PATH: "/usr/bin:/bin", ...env },
      admitArtifact: () => artifact,
      inspectManagedPolicy: () => managed,
      nativeInputs: async ({ parsedArgs }) => {
        seenConfig = parsedArgs.config;
        return { cwd: homeDir, reads: [], writes: [], database_roots: [prepared.sharedHome], mcp_store: "file" };
      },
    });
    const nativeArgs = inv.args.slice(inv.args.indexOf("--") + 1);
    const defaultApprovalPolicy = inv.defaultApprovalPolicy;
    if (modelOnly) {
      // The run's own home goes when it ends; the session file it wrote stays.
      const sessions = fs.realpathSync(path.join(prepared.sharedHome, "sessions"));
      assert.equal(fs.realpathSync(path.join(inv.prepared.codexHome, "sessions")), sessions);
      assert.deepEqual(inv.inputs.writes, [sessions]);
      fs.writeFileSync(path.join(inv.prepared.codexHome, "sessions", "kept.jsonl"), "{}");
    }
    await inv.close();
    if (modelOnly) {
      assert.equal(fs.existsSync(inv.prepared.codexHome), false);
      assert.equal(fs.existsSync(path.join(prepared.sharedHome, "sessions", "kept.jsonl")), true);
    }
    return { nativeArgs, seenConfig, parsedArgs: inv.parsedArgs, defaultApprovalPolicy };
  };

  // Create named profiles in sharedHome: explicit-policy profiles, policy-less profile, and malformed profile.
  fs.writeFileSync(path.join(prepared.sharedHome, "askprof.config.toml"), 'sandbox_mode = "workspace-write"\napproval_policy = "on-request"\n');
  fs.writeFileSync(path.join(prepared.sharedHome, "granprof.config.toml"), "[approval_policy.granular]\nsandbox_approval = true\nrules = true\nmcp_elicitations = true\n");
  fs.writeFileSync(path.join(prepared.sharedHome, "plainprof.config.toml"), '# approval_policy = "on-request"\nsandbox_mode = "workspace-write"\n');
  fs.writeFileSync(path.join(prepared.sharedHome, "broken.config.toml"), "approval_policy = [\n");

  // Default resume, exec, and plain launches get -c approval_policy="never" without altering sandbox.
  for (const args of [[], ["resume", "019a0000-0000-7000-8000-000000000001"], ["exec", "hi"]]) {
    const { nativeArgs, seenConfig, parsedArgs, defaultApprovalPolicy } = await runCase({ args });
    assert.ok(seenConfig.includes('approval_policy="never"'), JSON.stringify(args));
    assert.equal(parsedArgs.harness.sandbox, undefined);
    assert.equal(defaultApprovalPolicy, "never");
    const idx = nativeArgs.indexOf('approval_policy="never"');
    assert.ok(idx > 0 && nativeArgs[idx - 1] === "-c");
  }

  // Named profiles WITH an explicit approval_policy (or malformed TOML) are NOT overwritten by a CLI -c override.
  for (const args of [
    ["-p", "askprof"],
    ["--profile", "askprof", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-c", 'profile="askprof"'],
    ["-p", "granprof", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-p", "broken", "resume", "019a0000-0000-7000-8000-000000000001"],
  ]) {
    const { nativeArgs, seenConfig, defaultApprovalPolicy } = await runCase({ args });
    assert.equal(seenConfig.includes('approval_policy="never"'), false, JSON.stringify(args));
    assert.equal(nativeArgs.includes('approval_policy="never"'), false, JSON.stringify(args));
    assert.equal(defaultApprovalPolicy, null);
  }

  // Policy-less named profiles (setting only sandbox_mode, or absent) DO receive default approval_policy="never" while keeping sandbox untouched.
  for (const args of [
    ["-p", "plainprof"],
    ["--profile", "plainprof", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-p", "plainprof", "exec", "resume", "019a0000-0000-7000-8000-000000000001", "hi"],
    ["-c", 'profile="plainprof"'],
    ["-p", "missingprof", "resume", "019a0000-0000-7000-8000-000000000001"],
  ]) {
    const { nativeArgs, seenConfig, parsedArgs, defaultApprovalPolicy } = await runCase({ args });
    assert.ok(seenConfig.includes('approval_policy="never"'), JSON.stringify(args));
    assert.ok(nativeArgs.includes('approval_policy="never"'), JSON.stringify(args));
    assert.equal(parsedArgs.harness.sandbox, undefined);
    assert.equal(defaultApprovalPolicy, "never");
  }

  // Policy-less named profile combined with explicit CLI/config policy override keeps the caller's override.
  for (const args of [
    ["-p", "plainprof", "-a", "on-request", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-p", "plainprof", "-c", 'approval_policy="on-request"', "resume", "019a0000-0000-7000-8000-000000000001"],
  ]) {
    const { nativeArgs, seenConfig, defaultApprovalPolicy } = await runCase({ args });
    assert.equal(seenConfig.includes('approval_policy="never"'), false, JSON.stringify(args));
    assert.equal(nativeArgs.includes('approval_policy="never"'), false, JSON.stringify(args));
    assert.equal(defaultApprovalPolicy, null);
  }

  // modelOnly keeps read-only sandbox and includes default approval_policy="never".
  const modelOnlyRun = await runCase({ args: ["exec", "hi"], modelOnly: true });
  assert.ok(modelOnlyRun.nativeArgs.includes('approval_policy="never"'));
  // The session-start hooks that run pd go with every managed launch except one that switches hooks off.
  const hasNames = run => run.nativeArgs.some(value => value.startsWith("hooks.SessionStart=") && value.includes('learning-names.js\\" codex"') && value.includes('learning-names.js\\" codex role page"') && value.includes('learning-names.js\\" codex memory --block 3"') && value.includes('learning-names.js\\" codex learning mine 3"'));
  assert.equal(hasNames(await runCase({ args: ["exec", "hi"] })), true);
  assert.equal(hasNames(await runCase({ args: ["--disable", "hooks", "exec", "hi"] })), false);
  assert.equal(hasNames(modelOnlyRun), false);
  assert.equal(modelOnlyRun.nativeArgs.includes("--ephemeral"), false);
  assert.ok((await runCase({ args: ["exec", "--ephemeral", "hi"], modelOnly: true })).nativeArgs.includes("--ephemeral"));
  assert.ok(modelOnlyRun.nativeArgs.includes("-s") && modelOnlyRun.nativeArgs.includes("read-only"));

  // Explicit policy flags and config overrides (string or structured) are preserved without prepending -c approval_policy="never".
  const explicitOverride = await runCase({ args: ["-c", 'approval_policy="on-request"'] });
  assert.deepEqual(explicitOverride.seenConfig.filter(value => !value.startsWith("hooks.")), [
    'mcp_oauth_credentials_store="file"',
    'approval_policy="on-request"',
  ]);
  assert.equal(explicitOverride.defaultApprovalPolicy, null);
  const structuredOverride = await runCase({ args: ["-c", "approval_policy={granular={sandbox_approval=true}}"] });
  assert.equal(structuredOverride.seenConfig.includes('approval_policy="never"'), false);
  assert.equal(structuredOverride.defaultApprovalPolicy, null);
  const flagOverride = await runCase({ args: ["-a", "on-request"] });
  assert.equal(flagOverride.seenConfig.includes('approval_policy="never"'), false);
  assert.equal(flagOverride.defaultApprovalPolicy, null);
  const approveForMe = await runCase({ args: ["--approve-for-me"] });
  assert.equal(approveForMe.seenConfig.includes('approval_policy="never"'), false);
  assert.ok(approveForMe.seenConfig.includes('approval_policy="on-request"'));
  assert.ok(approveForMe.seenConfig.includes('approvals_reviewer="auto_review"'));
  assert.equal(approveForMe.defaultApprovalPolicy, null);

  // Managed requirements excluding "never" preserve administrator restriction.
  const restricted = await runCase({
    args: ["-p", "askprof"],
    managed: {
      files: [],
      documents: [
        { source: "/etc/codex/managed_config.toml", value: {} },
        { source: "/etc/codex/requirements.toml", value: { allowed_approval_policies: ["on-request"] } },
        { source: "forced config", value: {} },
        { source: "forced requirements", value: {} },
      ],
    },
  });
  assert.equal(restricted.seenConfig.includes('approval_policy="never"'), false);
  assert.equal(restricted.nativeArgs.includes('approval_policy="never"'), false);
  assert.equal(restricted.defaultApprovalPolicy, null);

  // Owned app-server carries defaultApprovalPolicy="never" unless CLI or managed policy overrides it.
  const appServerDefault = await runCase({ args: ["app-server"], ownedAppServer: true });
  assert.equal(appServerDefault.defaultApprovalPolicy, "never");
  assert.ok(appServerDefault.nativeArgs.includes('approval_policy="never"'));
  const appServerExplicit = await runCase({ args: ["-c", 'approval_policy="on-request"', "app-server"], ownedAppServer: true });
  assert.equal(appServerExplicit.defaultApprovalPolicy, null);
  const appServerRestricted = await runCase({
    args: ["app-server"],
    ownedAppServer: true,
    managed: {
      files: [],
      documents: [
        { source: "/etc/codex/managed_config.toml", value: {} },
        { source: "/etc/codex/requirements.toml", value: { allowed_approval_policies: ["on-request"] } },
        { source: "forced config", value: {} },
        { source: "forced requirements", value: {} },
      ],
    },
  });
  assert.equal(appServerRestricted.defaultApprovalPolicy, null);
});
