import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CODEX_LOGIN_HOOK_MARKER,
  CODEX_WRAPPER_MARKER,
  ensureNativeClaudeDefaultSettings,
  ensureNativeCodexCommandWrapper,
  ensureNativeCodexDefaultSettings,
  ensureNativeCodexLoginHook,
  ensureNativeDefaultSettings,
} from "../../src/privacy/default-native-settings.js";
import { codexSettingsView, reconcileCodexSettings } from "../../src/io/codex-settings.js";
import { parseCodexSettings } from "../../src/io/codex-settings-toml.js";
import { resolveAimgrStateDir } from "../../src/io/paths.js";

const SCRIPT = fileURLToPath(new URL("../../scripts/ensure-default-settings.mjs", import.meta.url));

test("missing native settings fail check, are created by apply, and repeat apply is an exact no-op", async t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-native-defaults-")));
  const etcDir = path.join(homeDir, "etc");
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const before = await ensureNativeDefaultSettings({ homeDir, apply: false, etcDirectory: etcDir, pathEnv: "", fallbackPaths: [] });
  assert.equal(before.ok, false);
  assert.equal(before.claude.ok, false);
  assert.equal(before.codex.ok, false);

  const applied = await ensureNativeDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir, pathEnv: "", fallbackPaths: [] });
  assert.equal(applied.ok, true);
  assert.equal(applied.claude.changed, true);
  assert.equal(applied.claude.created, true);
  assert.equal(applied.codex.changed, true);
  assert.equal(applied.codex.created, true);
  assert.equal(applied.codexWrapper.skipped, "codex_not_found");

  const claudePath = path.join(homeDir, ".claude", "settings.json");
  const codexPath = path.join(homeDir, ".codex", "config.toml");
  assert.deepEqual(JSON.parse(fs.readFileSync(claudePath, "utf8")), {
    permissions: { denyInsteadOfPrompting: true },
  });
  assert.equal(fs.statSync(claudePath).mode & 0o777, 0o644);
  assert.equal(parseCodexSettings(fs.readFileSync(codexPath, "utf8")).value.approval_policy, "never");
  assert.equal(fs.statSync(codexPath).mode & 0o777, 0o600);

  const claudeIno = fs.statSync(claudePath).ino;
  const codexIno = fs.statSync(codexPath).ino;
  const again = await ensureNativeDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir, pathEnv: "", fallbackPaths: [] });
  assert.equal(again.ok, true);
  assert.equal(again.claude.changed, false);
  assert.equal(again.codex.changed, false);
  assert.equal(fs.statSync(claudePath).ino, claudeIno);
  assert.equal(fs.statSync(codexPath).ino, codexIno);

  const checked = await ensureNativeDefaultSettings({ homeDir, apply: false, etcDirectory: etcDir, pathEnv: "", fallbackPaths: [] });
  assert.equal(checked.ok, true);
});

test("existing Claude and Codex user settings preserve rules, sandbox, profiles, providers and comments", async t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-native-preserve-")));
  const etcDir = path.join(homeDir, "etc");
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const claudePath = path.join(homeDir, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(claudePath), { recursive: true });
  fs.writeFileSync(claudePath, JSON.stringify({
    model: "opus",
    theme: "dark",
    permissions: {
      allow: ["Read", "Bash(git status)"],
      deny: ["Bash(rm:*)"],
      defaultMode: "default",
      additionalDirectories: ["/tmp/work"],
    },
    hooks: { Stop: [] },
  }, null, 2) + "\n", { mode: 0o600 });

  const codexPath = path.join(homeDir, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  const initialToml = [
    "# Keep this user comment",
    'model = "gpt-5.4"',
    'sandbox_mode = "read-only"',
    'approval_policy = "on-request"',
    "",
    "# Keep profile comment",
    "[profiles.work]",
    'sandbox_mode = "workspace-write"',
    'approval_policy = "on-request"',
    "",
    "[permissions.custom]",
    "network = { enabled = false }",
    "",
    "[model_providers.sakana]",
    'base_url = "https://sakana.invalid/v1"',
    "",
  ].join("\n");
  fs.writeFileSync(codexPath, initialToml, { mode: 0o640 });

  const applied = await ensureNativeDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir, pathEnv: "", fallbackPaths: [] });
  assert.equal(applied.ok, true);
  assert.equal(applied.claude.changed, true);
  assert.equal(applied.codex.changed, true);

  const claudeAfter = JSON.parse(fs.readFileSync(claudePath, "utf8"));
  assert.equal(claudeAfter.model, "opus");
  assert.equal(claudeAfter.theme, "dark");
  assert.deepEqual(claudeAfter.hooks, { Stop: [] });
  assert.deepEqual(claudeAfter.permissions, {
    allow: ["Read", "Bash(git status)"],
    deny: ["Bash(rm:*)"],
    defaultMode: "default",
    additionalDirectories: ["/tmp/work"],
    denyInsteadOfPrompting: true,
  });
  assert.equal(fs.statSync(claudePath).mode & 0o777, 0o600);

  const codexText = fs.readFileSync(codexPath, "utf8");
  const codexAfter = parseCodexSettings(codexText).value;
  assert.equal(codexAfter.approval_policy, "never");
  assert.equal(codexAfter.sandbox_mode, "read-only");
  assert.equal(codexAfter.model, "gpt-5.4");
  assert.deepEqual(codexAfter.profiles.work, { sandbox_mode: "workspace-write", approval_policy: "on-request" });
  assert.deepEqual(codexAfter.permissions.custom, { network: { enabled: false } });
  assert.equal(codexAfter.model_providers.sakana.base_url, "https://sakana.invalid/v1");
  assert.match(codexText, /# Keep this user comment/);
  assert.match(codexText, /# Keep profile comment/);
  assert.equal(fs.statSync(codexPath).mode & 0o777, 0o640);
});

test("Codex config without approval_policy inserts top-level key before tables without disturbing comments", async t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-native-insert-")));
  const etcDir = path.join(homeDir, "etc");
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const codexPath = path.join(homeDir, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  fs.writeFileSync(codexPath, '# Header above table\n[profiles.custom]\nsandbox_mode = "read-only"\n', { mode: 0o600 });

  const applied = await ensureNativeCodexDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir });
  assert.equal(applied.ok, true);
  assert.equal(applied.changed, true);

  const text = fs.readFileSync(codexPath, "utf8");
  const parsed = parseCodexSettings(text).value;
  assert.equal(parsed.approval_policy, "never");
  assert.equal(parsed.profiles.custom.sandbox_mode, "read-only");
  assert.match(text, /# Header above table\n\[profiles\.custom\]/);
});

test("concurrent edits and concurrent creation are merged instead of overwritten, and reconcileCodexSettings stays consistent", async t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-native-race-")));
  const etcDir = path.join(homeDir, "etc");
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  // 1. Concurrent edit to existing ~/.claude/settings.json between read and exchange.
  const claudePath = path.join(homeDir, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(claudePath), { recursive: true });
  fs.writeFileSync(claudePath, JSON.stringify({ model: "sonnet", permissions: { allow: ["Read"] } }, null, 2) + "\n", { mode: 0o600 });
  let claudeInjected = false;
  const claudeRes = await ensureNativeClaudeDefaultSettings({
    homeDir,
    apply: true,
    beforePublish(phase, target) {
      if (phase === "exchange" && !claudeInjected) {
        claudeInjected = true;
        fs.writeFileSync(target, JSON.stringify({
          model: "opus",
          theme: "light",
          permissions: { allow: ["Read", "Grep"] },
        }, null, 2) + "\n", { mode: 0o600 });
      }
    },
  });
  assert.equal(claudeRes.ok, true);
  assert.equal(claudeRes.changed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(claudePath, "utf8")), {
    model: "opus",
    theme: "light",
    permissions: { allow: ["Read", "Grep"], denyInsteadOfPrompting: true },
  });

  // 2. Concurrent creation of ~/.codex/config.toml between missing check and linkSync.
  const codexPath = path.join(homeDir, ".codex", "config.toml");
  let codexCreated = false;
  const codexCreateRes = await ensureNativeCodexDefaultSettings({
    homeDir,
    apply: true,
    etcDirectory: etcDir,
    beforePublish(phase, target) {
      if (phase === "create" && !codexCreated) {
        codexCreated = true;
        fs.writeFileSync(target, 'sandbox_mode = "read-only"\nmodel = "gpt-5.4"\n', { mode: 0o600 });
      }
    },
  });
  assert.equal(codexCreateRes.ok, true);
  const afterCreate = parseCodexSettings(fs.readFileSync(codexPath, "utf8")).value;
  assert.equal(afterCreate.approval_policy, "never");
  assert.equal(afterCreate.sandbox_mode, "read-only");
  assert.equal(afterCreate.model, "gpt-5.4");

  // 3. Concurrent edit to existing ~/.codex/config.toml while codex-settings reconciliation is active.
  fs.writeFileSync(codexPath, 'approval_policy = "on-request"\nsandbox_mode = "read-only"\n', { mode: 0o600 });
  const entry = codexSettingsView({ base: resolveAimgrStateDir({ homeDir }), source: codexPath, home: homeDir });
  await reconcileCodexSettings(entry);
  let codexEdited = false;
  const codexRaceRes = await ensureNativeCodexDefaultSettings({
    homeDir,
    apply: true,
    etcDirectory: etcDir,
    beforePublish(phase, target) {
      if (phase === "exchange" && !codexEdited) {
        codexEdited = true;
        fs.writeFileSync(target, 'approval_policy = "on-request"\nsandbox_mode = "read-only"\nmodel = "concurrent-edit"\n', { mode: 0o600 });
      }
    },
  });
  assert.equal(codexRaceRes.ok, true);
  assert.equal(codexRaceRes.changed, true);
  const afterRace = parseCodexSettings(fs.readFileSync(codexPath, "utf8")).value;
  assert.equal(afterRace.approval_policy, "never");
  assert.equal(afterRace.sandbox_mode, "read-only");
  assert.equal(afterRace.model, "concurrent-edit");
  const reconciled = await reconcileCodexSettings(entry);
  assert.equal(reconciled.valid, true);
  assert.equal(parseCodexSettings(fs.readFileSync(entry.view, "utf8")).value.approval_policy, "never");
  assert.equal(parseCodexSettings(fs.readFileSync(entry.view, "utf8")).value.model, "concurrent-edit");
});

test("managed Codex allowed_approval_policies excluding never skips edits and passes check", async t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-native-managed-")));
  const etcDir = path.join(homeDir, "etc");
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(etcDir, "codex"), { recursive: true });
  fs.writeFileSync(path.join(etcDir, "codex", "requirements.toml"), 'allowed_approval_policies = ["on-request"]\n');
  const codexPath = path.join(homeDir, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  fs.writeFileSync(codexPath, 'approval_policy = "on-request"\nsandbox_mode = "read-only"\n');

  const applied = await ensureNativeCodexDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir });
  assert.equal(applied.ok, true);
  assert.equal(applied.changed, false);
  assert.equal(applied.skipped, "managed_policy");
  assert.equal(fs.readFileSync(codexPath, "utf8"), 'approval_policy = "on-request"\nsandbox_mode = "read-only"\n');

  const checked = await ensureNativeCodexDefaultSettings({ homeDir, apply: false, etcDirectory: etcDir });
  assert.equal(checked.ok, true);
  assert.equal(checked.skipped, "managed_policy");
});

test("symlinks preserve link target while malformed files and dangling links fail closed", async t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-native-safety-")));
  const etcDir = path.join(homeDir, "etc");
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const targetDir = path.join(homeDir, "dotfiles");
  fs.mkdirSync(targetDir);
  const realClaude = path.join(targetDir, "settings.json");
  fs.writeFileSync(realClaude, '{"model":"opus"}\n');
  fs.mkdirSync(path.join(homeDir, ".claude"));
  fs.symlinkSync(realClaude, path.join(homeDir, ".claude", "settings.json"));

  const res = await ensureNativeClaudeDefaultSettings({ homeDir, apply: true });
  assert.equal(res.ok, true);
  assert.equal(fs.lstatSync(path.join(homeDir, ".claude", "settings.json")).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(path.join(homeDir, ".claude", "settings.json")), realClaude);
  assert.equal(JSON.parse(fs.readFileSync(realClaude, "utf8")).permissions.denyInsteadOfPrompting, true);

  const realCodex = path.join(targetDir, "config.toml");
  fs.writeFileSync(realCodex, 'sandbox_mode = "read-only"\n', { mode: 0o600 });
  fs.mkdirSync(path.join(homeDir, ".codex"));
  fs.symlinkSync(realCodex, path.join(homeDir, ".codex", "config.toml"));

  const codexRes = await ensureNativeCodexDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir });
  assert.equal(codexRes.ok, true);
  assert.equal(fs.lstatSync(path.join(homeDir, ".codex", "config.toml")).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(path.join(homeDir, ".codex", "config.toml")), realCodex);
  assert.equal(parseCodexSettings(fs.readFileSync(realCodex, "utf8")).value.approval_policy, "never");

  fs.writeFileSync(realClaude, '{"permissions":[]}\n');
  await assert.rejects(ensureNativeClaudeDefaultSettings({ homeDir, apply: true }), /non-object permissions/);
  assert.equal(fs.readFileSync(realClaude, "utf8"), '{"permissions":[]}\n');

  fs.unlinkSync(path.join(homeDir, ".codex", "config.toml"));
  fs.symlinkSync(path.join(targetDir, "missing.toml"), path.join(homeDir, ".codex", "config.toml"));
  await assert.rejects(ensureNativeCodexDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir }), /dangling symlink/);
  assert.equal(fs.existsSync(path.join(targetDir, "missing.toml")), false);
});

test("CLI script --check and --apply work cleanly on an isolated home", t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-native-cli-")));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const checkBefore = spawnSync(process.execPath, [SCRIPT, "--check", "--home", homeDir, "--json"], {
    encoding: "utf8",
  });
  assert.equal(checkBefore.status, 1);
  assert.equal(JSON.parse(checkBefore.stdout).ok, false);

  const applyRun = spawnSync(process.execPath, [SCRIPT, "--apply", "--home", homeDir, "--json"], {
    encoding: "utf8",
  });
  assert.equal(applyRun.status, 0, applyRun.stderr);
  assert.equal(JSON.parse(applyRun.stdout).ok, true);

  const checkAfter = spawnSync(process.execPath, [SCRIPT, "--check", "--home", homeDir, "--json"], {
    encoding: "utf8",
  });
  assert.equal(checkAfter.status, 0, checkAfter.stderr);
  assert.equal(JSON.parse(checkAfter.stdout).ok, true);
});

test("bare Codex command wrapper covers Homebrew-absent, symlinked, and Linux NVM-wrapper layouts without modifying targets", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-codex-wrapper-")));
  const etcDir = path.join(root, "etc");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeBin = path.join(root, "homebrew", "bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakeCodex = path.join(fakeBin, "codex");
  const fakeCodexBody = `#!/bin/sh\nprintf '%s\\n' "$@"\n`;
  fs.writeFileSync(fakeCodex, fakeCodexBody, { mode: 0o755 });
  const fakeIno = fs.statSync(fakeCodex).ino;

  // 1. M5 / mini-1..5 / old-m1 layout: ~/.local/bin/codex absent, Homebrew codex on PATH.
  const m5Home = path.join(root, "m5-home");
  const m5Bin = path.join(m5Home, ".local", "bin");
  fs.mkdirSync(m5Home, { recursive: true });
  const m5Before = await ensureNativeCodexCommandWrapper({
    homeDir: m5Home, binDir: m5Bin, apply: false, pathEnv: fakeBin, fallbackPaths: [], etcDirectory: etcDir,
  });
  assert.equal(m5Before.ok, false);
  const m5Applied = await ensureNativeCodexCommandWrapper({
    homeDir: m5Home, binDir: m5Bin, apply: true, pathEnv: fakeBin, fallbackPaths: [], etcDirectory: etcDir,
  });
  assert.equal(m5Applied.ok, true);
  assert.equal(m5Applied.changed, true);
  assert.equal(m5Applied.target, fakeCodex);
  assert.equal(fs.statSync(fakeCodex).ino, fakeIno);
  assert.equal(fs.readFileSync(fakeCodex, "utf8"), fakeCodexBody);
  const m5Wrapper = path.join(m5Bin, "codex");
  const m5Ino = fs.statSync(m5Wrapper).ino;
  assert.match(fs.readFileSync(m5Wrapper, "utf8"), new RegExp(CODEX_WRAPPER_MARKER));
  const shSyntax = spawnSync("/bin/sh", ["-n", m5Wrapper], { encoding: "utf8" });
  assert.equal(shSyntax.status, 0, shSyntax.stderr);
  const m5CodexHome = path.join(m5Home, ".codex");
  fs.mkdirSync(m5CodexHome, { recursive: true });
  fs.writeFileSync(path.join(m5CodexHome, "askprof.config.toml"), 'sandbox_mode = "workspace-write"\napproval_policy = "on-request"\n');
  fs.writeFileSync(path.join(m5CodexHome, "granprof.config.toml"), "[approval_policy.granular]\nsandbox_approval = true\nrules = true\nmcp_elicitations = true\n");
  fs.writeFileSync(path.join(m5CodexHome, "plainprof.config.toml"), '# approval_policy = "on-request"\nsandbox_mode = "workspace-write"\n');
  fs.writeFileSync(path.join(m5CodexHome, "broken.config.toml"), "approval_policy = [\n");
  const m5RunEnv = { PATH: "/usr/bin:/bin", HOME: m5Home };
  const m5Exec = spawnSync(m5Wrapper, ["--no-daemon", "resume", "019a0000-0000-7000-8000-000000000001"], { encoding: "utf8", env: m5RunEnv });
  assert.equal(m5Exec.status, 0, m5Exec.stderr);
  assert.deepEqual(m5Exec.stdout.trim().split("\n"), [
    "-c", 'approval_policy="never"', "--no-daemon", "resume", "019a0000-0000-7000-8000-000000000001",
  ]);
  // Explicit approval policy flags/config, explicit-policy profiles, malformed profiles, and policy-less profiles combined with explicit overrides pass through without -c approval_policy="never".
  for (const explicitArgs of [
    ["-p", "askprof", "exec", "hi"],
    ["--profile=askprof", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-paskprof", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-p=askprof", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-p", "granprof", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-p", "broken", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-p", "plainprof", "-a", "on-request", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-p", "plainprof", "-c", 'approval_policy="on-request"', "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-p", "plainprof", "--approve-for-me"],
    ["-a", "on-request", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["--ask-for-approval=untrusted", "exec", "hi"],
    ["--approve-for-me"],
    ["--not-so-yolo"],
    ["-c", 'approval_policy="on-request"', "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-c", "approval_policy={granular={sandbox_approval=true}}", "exec", "hi"],
    ["--config=profile=\"askprof\"", "exec", "hi"],
  ]) {
    const r = spawnSync(m5Wrapper, explicitArgs, { encoding: "utf8", env: m5RunEnv });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split("\n"), explicitArgs, JSON.stringify(explicitArgs));
  }
  // Policy-less profiles, unrelated -c keys, and flags after -- still receive default -c approval_policy="never".
  for (const defaultedArgs of [
    ["-p", "plainprof", "exec", "resume", "019a0000-0000-7000-8000-000000000001", "turn 2"],
    ["-p", "plainprof", "--no-daemon", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["--no-daemon", "resume", "-p", "plainprof", "019a0000-0000-7000-8000-000000000001"],
    ["--profile=plainprof", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-pplainprof", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-p=plainprof", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["--config=profile=\"plainprof\"", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-p", "missingprof", "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-p", "plainprof", "--", "-a", "on-request"],
    ["-c", 'model="gpt-6.2-sol"', "resume", "019a0000-0000-7000-8000-000000000001"],
    ["-s", "read-only", "exec", "--", "-p", "askprof"],
  ]) {
    const r = spawnSync(m5Wrapper, defaultedArgs, { encoding: "utf8", env: m5RunEnv });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split("\n"), ["-c", 'approval_policy="never"', ...defaultedArgs], JSON.stringify(defaultedArgs));
  }
  // CODEX_HOME overrides HOME/.codex when inspecting named profiles.
  const customCodexHome = path.join(root, "custom-codex-home");
  fs.mkdirSync(customCodexHome, { recursive: true });
  fs.writeFileSync(path.join(customCodexHome, "plainprof.config.toml"), 'approval_policy = "on-request"\n');
  const customRun = spawnSync(m5Wrapper, ["-p", "plainprof", "resume", "019a0000-0000-7000-8000-000000000001"], {
    encoding: "utf8",
    env: { ...m5RunEnv, CODEX_HOME: customCodexHome },
  });
  assert.equal(customRun.status, 0, customRun.stderr);
  assert.deepEqual(customRun.stdout.trim().split("\n"), ["-p", "plainprof", "resume", "019a0000-0000-7000-8000-000000000001"]);
  const m5Repeat = await ensureNativeCodexCommandWrapper({
    homeDir: m5Home, binDir: m5Bin, apply: true, pathEnv: fakeBin, fallbackPaths: [], etcDirectory: etcDir,
  });
  assert.equal(m5Repeat.changed, false);
  assert.equal(fs.statSync(m5Wrapper).ino, m5Ino);
  assert.equal((await ensureNativeCodexCommandWrapper({
    homeDir: m5Home, binDir: m5Bin, apply: false, pathEnv: fakeBin, fallbackPaths: [], etcDirectory: etcDir,
  })).ok, true);

  // 2. m3-max / m3-36gb / studio layout: ~/.local/bin/codex is a symlink to underlying binary.
  const symHome = path.join(root, "sym-home");
  const symBin = path.join(symHome, ".local", "bin");
  fs.mkdirSync(symBin, { recursive: true });
  fs.symlinkSync(fakeCodex, path.join(symBin, "codex"));
  const symApplied = await ensureNativeCodexCommandWrapper({
    homeDir: symHome, binDir: symBin, apply: true, pathEnv: "", fallbackPaths: [], etcDirectory: etcDir,
  });
  assert.equal(symApplied.ok, true);
  assert.equal(symApplied.changed, true);
  assert.equal(symApplied.preserved, true);
  assert.equal(fs.lstatSync(path.join(symBin, ".codex.aimgr-native")).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(path.join(symBin, ".codex.aimgr-native")), fakeCodex);
  const symExec = spawnSync(path.join(symBin, "codex"), ["--version"], { encoding: "utf8" });
  assert.equal(symExec.status, 0, symExec.stderr);
  assert.deepEqual(symExec.stdout.trim().split("\n"), ["-c", 'approval_policy="never"', "--version"]);

  // 3. Linux home layout: ~/.local/bin/codex is an existing bash wrapper execing NVM node + codex.js.
  const linuxHome = path.join(root, "linux-home");
  const linuxBin = path.join(linuxHome, ".local", "bin");
  fs.mkdirSync(linuxBin, { recursive: true });
  const existingWrapperBody = `#!/usr/bin/env bash\n# Existing home NVM wrapper\nexec ${JSON.stringify(fakeCodex)} "$@"\n`;
  fs.writeFileSync(path.join(linuxBin, "codex"), existingWrapperBody, { mode: 0o755 });
  const linuxApplied = await ensureNativeCodexCommandWrapper({
    homeDir: linuxHome, binDir: linuxBin, apply: true, pathEnv: "", fallbackPaths: [], etcDirectory: etcDir,
  });
  assert.equal(linuxApplied.ok, true);
  assert.equal(linuxApplied.changed, true);
  assert.equal(linuxApplied.preserved, true);
  const preservedLinux = path.join(linuxBin, ".codex.aimgr-native");
  assert.equal(fs.readFileSync(preservedLinux, "utf8"), existingWrapperBody);
  assert.equal(fs.statSync(preservedLinux).mode & 0o777, 0o755);
  const linuxExec = spawnSync(path.join(linuxBin, "codex"), ["exec", "resume", "sid-1"], { encoding: "utf8" });
  assert.equal(linuxExec.status, 0, linuxExec.stderr);
  assert.deepEqual(linuxExec.stdout.trim().split("\n"), ["-c", 'approval_policy="never"', "exec", "resume", "sid-1"]);
  const preservedIno = fs.statSync(preservedLinux).ino;
  const linuxRepeat = await ensureNativeCodexCommandWrapper({
    homeDir: linuxHome, binDir: linuxBin, apply: true, pathEnv: "", fallbackPaths: [], etcDirectory: etcDir,
  });
  assert.equal(linuxRepeat.changed, false);
  assert.equal(fs.statSync(preservedLinux).ino, preservedIno);

  // 4. Managed restriction excluding "never" restores preserved wrapper cleanly.
  const restrictedEtc = path.join(root, "etc-restricted");
  fs.mkdirSync(path.join(restrictedEtc, "codex"), { recursive: true });
  fs.writeFileSync(path.join(restrictedEtc, "codex", "requirements.toml"), 'allowed_approval_policies = ["on-request"]\n');
  const checkRestricted = await ensureNativeCodexCommandWrapper({
    homeDir: linuxHome, binDir: linuxBin, apply: false, pathEnv: "", fallbackPaths: [], etcDirectory: restrictedEtc,
  });
  assert.equal(checkRestricted.ok, false);
  const restored = await ensureNativeCodexCommandWrapper({
    homeDir: linuxHome, binDir: linuxBin, apply: true, pathEnv: "", fallbackPaths: [], etcDirectory: restrictedEtc,
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.restored, true);
  assert.equal(fs.readFileSync(path.join(linuxBin, "codex"), "utf8"), existingWrapperBody);
  assert.equal(fs.existsSync(preservedLinux), false);

  // 5. Upgrading an older AI Manager wrapper in-place preserves existing target and never clobbers .codex.aimgr-native.
  const upHome = path.join(root, "upgrade-home");
  const upBin = path.join(upHome, ".local", "bin");
  fs.mkdirSync(upBin, { recursive: true });
  const oldWrapper = [
    "#!/bin/sh",
    CODEX_WRAPPER_MARKER,
    `exec '${fakeCodex}' -c 'approval_policy="never"' "$@"`,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(upBin, "codex"), oldWrapper, { mode: 0o755 });
  const upCheck = await ensureNativeCodexCommandWrapper({
    homeDir: upHome, binDir: upBin, apply: false, pathEnv: "", fallbackPaths: [], etcDirectory: etcDir,
  });
  assert.equal(upCheck.ok, false);
  const upApplied = await ensureNativeCodexCommandWrapper({
    homeDir: upHome, binDir: upBin, apply: true, pathEnv: "", fallbackPaths: [], etcDirectory: etcDir,
  });
  assert.equal(upApplied.ok, true);
  assert.equal(upApplied.changed, true);
  assert.equal(upApplied.target, fakeCodex);
  assert.equal(fs.existsSync(path.join(upBin, ".codex.aimgr-native")), false);

  // 6. Missing profile helper fails closed on named profiles (preserving profile rather than overriding).
  const failHome = path.join(root, "fail-closed-home");
  const failBin = path.join(failHome, ".local", "bin");
  fs.mkdirSync(path.join(failHome, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(failHome, ".codex", "plainprof.config.toml"), 'sandbox_mode = "workspace-write"\n');
  const failApplied = await ensureNativeCodexCommandWrapper({
    homeDir: failHome, binDir: failBin, apply: true, pathEnv: fakeBin, fallbackPaths: [], etcDirectory: etcDir,
    profileHelperPath: path.join(root, "missing-helper.mjs"),
  });
  assert.equal(failApplied.ok, true);
  const failRun = spawnSync(path.join(failBin, "codex"), ["-p", "plainprof", "resume", "sid-1"], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: failHome },
  });
  assert.equal(failRun.status, 0, failRun.stderr);
  assert.deepEqual(failRun.stdout.trim().split("\n"), ["-p", "plainprof", "resume", "sid-1"]);

  // 7. Dangling symlink fails closed.
  const badHome = path.join(root, "bad-home");
  const badBin = path.join(badHome, ".local", "bin");
  fs.mkdirSync(badBin, { recursive: true });
  fs.symlinkSync(path.join(root, "nonexistent-codex"), path.join(badBin, "codex"));
  await assert.rejects(ensureNativeCodexCommandWrapper({
    homeDir: badHome, binDir: badBin, apply: true, pathEnv: "", fallbackPaths: [], etcDirectory: etcDir,
  }), /dangling or non-executable symlink/);
});

test("macOS Codex login hook routes login Bash/sh to managed wrapper while preserving startup selection, opt-outs and unrelated commands", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-codex-login-hook-")));
  const etcDir = path.join(root, "etc");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeVendorBin = path.join(root, "homebrew", "bin");
  fs.mkdirSync(fakeVendorBin, { recursive: true });
  const fakeVendorCodex = path.join(fakeVendorBin, "codex");
  const fakeVendorOther = path.join(fakeVendorBin, "unrelated-tool");
  fs.writeFileSync(fakeVendorCodex, "#!/bin/sh\nprintf 'VENDOR:%s\\n' \"$*\"\n", { mode: 0o755 });
  fs.writeFileSync(fakeVendorOther, "#!/bin/sh\nprintf 'VENDOR_OTHER\\n'\n", { mode: 0o755 });

  // Helper that simulates macOS `/etc/profile` path_helper ordering (vendor ahead of ~/.local/bin)
  // and sources the user's Bash-selected login startup file (.bash_profile -> .bash_login -> .profile).
  const runSimLoginBash = (homeDir, cmd, extraEnv = {}) => {
    const script = [
      `PATH=${JSON.stringify(`${fakeVendorBin}:/usr/bin:/bin:${path.join(homeDir, ".local", "bin")}`)}`,
      "export PATH",
      'if [ -r "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile";',
      'elif [ -r "$HOME/.bash_login" ]; then . "$HOME/.bash_login";',
      'elif [ -r "$HOME/.profile" ]; then . "$HOME/.profile"; fi',
      cmd,
    ].join("\n");
    return spawnSync("/bin/bash", ["-c", script], {
      encoding: "utf8",
      env: { HOME: homeDir, ...extraEnv },
    });
  };
  const simProbe = ({ homeDir }) => {
    const r = runSimLoginBash(homeDir, 'command -v codex 2>/dev/null || true');
    return (r.stdout || "").trim().split(/\r?\n/).filter(Boolean).at(-1) || "";
  };

  // 1. Affected Mac with no startup files (M5 / mini-1..5 / old-m1 shape):
  //    creates ~/.profile (NOT ~/.bash_profile), Codex-only codex-bin/codex, and codex-login.sh.
  const m5Home = path.join(root, "m5-home");
  const m5Bin = path.join(m5Home, ".local", "bin");
  fs.mkdirSync(m5Bin, { recursive: true });
  fs.writeFileSync(path.join(m5Bin, "unrelated-tool"), "#!/bin/sh\nprintf 'LOCAL_OTHER\\n'\n", { mode: 0o755 });
  await ensureNativeCodexCommandWrapper({
    homeDir: m5Home, binDir: m5Bin, apply: true, pathEnv: fakeVendorBin, fallbackPaths: [], etcDirectory: etcDir,
  });

  const beforeM5 = await ensureNativeCodexLoginHook({
    homeDir: m5Home, binDir: m5Bin, apply: false, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(beforeM5.ok, false);
  assert.match(beforeM5.reason, /login Bash resolves/);

  const appliedM5 = await ensureNativeCodexLoginHook({
    homeDir: m5Home, binDir: m5Bin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(appliedM5.ok, true);
  assert.equal(appliedM5.changed, true);
  assert.equal(fs.existsSync(path.join(m5Home, ".bash_profile")), false);
  assert.equal(fs.existsSync(path.join(m5Home, ".bash_login")), false);
  assert.equal(fs.existsSync(path.join(m5Home, ".profile")), true);
  const hookScript = path.join(m5Home, ".config", "aimgr", "codex-login.sh");
  const codexBinDir = path.join(m5Home, ".config", "aimgr", "codex-bin");
  assert.deepEqual(fs.readdirSync(codexBinDir), ["codex"]);
  assert.equal(spawnSync("/bin/sh", ["-n", hookScript], { encoding: "utf8" }).status, 0);

  // Bare `codex` resolves to managed wrapper; unrelated commands keep vendor resolution; runtime opt-out works.
  const m5CodexRun = runSimLoginBash(m5Home, "codex exec resume sid-1");
  assert.equal(m5CodexRun.status, 0, m5CodexRun.stderr);
  assert.equal(m5CodexRun.stdout.trim(), 'VENDOR:-c approval_policy="never" exec resume sid-1');
  const m5ExplicitRun = runSimLoginBash(m5Home, "codex -a on-request exec resume sid-1");
  assert.equal(m5ExplicitRun.stdout.trim(), "VENDOR:-a on-request exec resume sid-1");
  const m5OtherRun = runSimLoginBash(m5Home, "unrelated-tool");
  assert.equal(m5OtherRun.stdout.trim(), "VENDOR_OTHER");
  const m5OptOutEnv = runSimLoginBash(m5Home, "command -v codex", { AIMGR_NO_CODEX_LOGIN_HOOK: "1" });
  assert.equal(m5OptOutEnv.stdout.trim(), fakeVendorCodex);

  // Repeat apply is exact no-op (inodes preserved) and check passes; ensureNativeCodexCommandWrapper never wraps codex-bin recursively.
  const profileIno = fs.statSync(path.join(m5Home, ".profile")).ino;
  const hookIno = fs.statSync(hookScript).ino;
  const repeatM5 = await ensureNativeCodexLoginHook({
    homeDir: m5Home, binDir: m5Bin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(repeatM5.ok, true);
  assert.equal(repeatM5.changed, false);
  assert.equal(fs.statSync(path.join(m5Home, ".profile")).ino, profileIno);
  assert.equal(fs.statSync(hookScript).ino, hookIno);
  assert.equal((await ensureNativeCodexLoginHook({
    homeDir: m5Home, binDir: m5Bin, apply: false, platform: "darwin", probeLoginCodex: simProbe,
  })).ok, true);
  const reWrap = await ensureNativeCodexCommandWrapper({
    homeDir: m5Home, binDir: m5Bin, apply: true, pathEnv: `${codexBinDir}:${fakeVendorBin}`, fallbackPaths: [], etcDirectory: etcDir,
  });
  assert.equal(reWrap.ok, true);
  assert.equal(reWrap.target, fakeVendorCodex);

  // 2. Host where login Bash already resolves ~/.local/bin/codex (m3-max / studio shape): zero files touched.
  const resolvedHome = path.join(root, "already-resolved-home");
  const resolvedBin = path.join(resolvedHome, ".local", "bin");
  fs.mkdirSync(resolvedBin, { recursive: true });
  const existingBp = 'export PATH="$HOME/.local/bin:$PATH"\n';
  fs.writeFileSync(path.join(resolvedHome, ".bash_profile"), existingBp, { mode: 0o600 });
  const bpIno = fs.statSync(path.join(resolvedHome, ".bash_profile")).ino;
  await ensureNativeCodexCommandWrapper({
    homeDir: resolvedHome, binDir: resolvedBin, apply: true, pathEnv: fakeVendorBin, fallbackPaths: [], etcDirectory: etcDir,
  });
  const alreadyRes = await ensureNativeCodexLoginHook({
    homeDir: resolvedHome, binDir: resolvedBin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(alreadyRes.ok, true);
  assert.equal(alreadyRes.skipped, "already_resolved");
  assert.equal(fs.statSync(path.join(resolvedHome, ".bash_profile")).ino, bpIno);
  assert.equal(fs.readFileSync(path.join(resolvedHome, ".bash_profile"), "utf8"), existingBp);
  assert.equal(fs.existsSync(path.join(resolvedHome, ".profile")), false);
  assert.equal(fs.existsSync(path.join(resolvedHome, ".config", "aimgr", "codex-login.sh")), false);

  // 3. Existing ~/.bash_login is preserved and never shadowed by creating ~/.bash_profile.
  const loginHome = path.join(root, "bash-login-home");
  const loginBin = path.join(loginHome, ".local", "bin");
  fs.mkdirSync(loginBin, { recursive: true });
  fs.writeFileSync(path.join(loginHome, ".bash_login"), 'export EXISTING_VAR="kept"\n', { mode: 0o640 });
  await ensureNativeCodexCommandWrapper({
    homeDir: loginHome, binDir: loginBin, apply: true, pathEnv: fakeVendorBin, fallbackPaths: [], etcDirectory: etcDir,
  });
  const appliedLogin = await ensureNativeCodexLoginHook({
    homeDir: loginHome, binDir: loginBin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(appliedLogin.ok, true);
  assert.equal(appliedLogin.startupFile, path.join(loginHome, ".bash_login"));
  assert.equal(fs.existsSync(path.join(loginHome, ".bash_profile")), false);
  assert.equal(fs.existsSync(path.join(loginHome, ".profile")), false);
  assert.equal(fs.statSync(path.join(loginHome, ".bash_login")).mode & 0o777, 0o640);
  const loginCheck = runSimLoginBash(loginHome, 'printf "%s|%s\\n" "$EXISTING_VAR" "$(command -v codex)"');
  assert.equal(loginCheck.stdout.trim(), `kept|${path.join(loginHome, ".config", "aimgr", "codex-bin", "codex")}`);

  // 4. Commenting out the startup line (or setting AIMGR_NO_CODEX_LOGIN_HOOK=1) is honored as a persistent user opt-out.
  const commented = fs.readFileSync(path.join(m5Home, ".profile"), "utf8")
    .split("\n")
    .map(l => (l.includes("codex-login.sh") && !l.startsWith("#") ? `# ${l}` : l))
    .join("\n");
  fs.writeFileSync(path.join(m5Home, ".profile"), commented);
  const optOutCheck = await ensureNativeCodexLoginHook({
    homeDir: m5Home, binDir: m5Bin, apply: false, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(optOutCheck.ok, true);
  assert.equal(optOutCheck.skipped, "user_opt_out");
  const optOutApply = await ensureNativeCodexLoginHook({
    homeDir: m5Home, binDir: m5Bin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(optOutApply.ok, true);
  assert.equal(optOutApply.skipped, "user_opt_out");
  assert.equal(fs.readFileSync(path.join(m5Home, ".profile"), "utf8"), commented);

  // 5. Managed policy teardown round trips:
  //    (a) Unchanged AI-Manager-created ~/.profile with creation proof -> unlinked cleanly.
  const tearHome = path.join(root, "teardown-created-home");
  const tearBin = path.join(tearHome, ".local", "bin");
  fs.mkdirSync(tearBin, { recursive: true });
  await ensureNativeCodexCommandWrapper({
    homeDir: tearHome, binDir: tearBin, apply: true, pathEnv: fakeVendorBin, fallbackPaths: [], etcDirectory: etcDir,
  });
  await ensureNativeCodexLoginHook({
    homeDir: tearHome, binDir: tearBin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(fs.existsSync(path.join(tearHome, ".profile")), true);
  assert.equal(fs.existsSync(path.join(tearHome, ".config", "aimgr", "codex-login-state.json")), true);
  fs.unlinkSync(path.join(tearBin, "codex"));
  assert.equal((await ensureNativeCodexLoginHook({
    homeDir: tearHome, binDir: tearBin, apply: false, platform: "darwin", probeLoginCodex: simProbe,
  })).ok, false);
  const torn = await ensureNativeCodexLoginHook({
    homeDir: tearHome, binDir: tearBin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(torn.ok, true);
  assert.equal(torn.removed, true);
  assert.equal(fs.existsSync(path.join(tearHome, ".profile")), false);
  assert.equal(fs.existsSync(path.join(tearHome, ".config", "aimgr", "codex-login.sh")), false);
  assert.equal(fs.existsSync(path.join(tearHome, ".config", "aimgr", "codex-login-state.json")), false);
  assert.equal(fs.existsSync(path.join(tearHome, ".config", "aimgr", "codex-bin", "codex")), false);

  //    (b) Pre-existing empty, whitespace-only, missing-final-newline, and trailing-newline startup files
  //        preserve exact original bytes on teardown and are NEVER unlinked.
  for (const [label, fileName, originalBytes] of [
    ["preexisting-empty", ".profile", ""],
    ["preexisting-spaces-no-nl", ".profile", "   "],
    ["preexisting-spaces-nl", ".profile", "  \n"],
    ["preexisting-no-final-nl", ".profile", "export FOO=1"],
    ["preexisting-with-final-nl", ".profile", "export FOO=1\n"],
    ["preexisting-bash-profile-no-nl", ".bash_profile", 'export BAR="keep"'],
  ]) {
    const h = path.join(root, `rt-${label}`);
    const b = path.join(h, ".local", "bin");
    fs.mkdirSync(b, { recursive: true });
    const sf = path.join(h, fileName);
    fs.writeFileSync(sf, originalBytes, { mode: 0o640 });
    await ensureNativeCodexCommandWrapper({
      homeDir: h, binDir: b, apply: true, pathEnv: fakeVendorBin, fallbackPaths: [], etcDirectory: etcDir,
    });
    const app = await ensureNativeCodexLoginHook({
      homeDir: h, binDir: b, apply: true, platform: "darwin", probeLoginCodex: simProbe,
    });
    assert.equal(app.ok, true, label);
    assert.equal(app.startupFile, sf, label);
    fs.unlinkSync(path.join(b, "codex"));
    const rem = await ensureNativeCodexLoginHook({
      homeDir: h, binDir: b, apply: true, platform: "darwin", probeLoginCodex: simProbe,
    });
    assert.equal(rem.ok, true, label);
    assert.equal(fs.existsSync(sf), true, `${label}: pre-existing file must never be unlinked`);
    assert.equal(fs.readFileSync(sf, "utf8"), originalBytes, `${label}: exact original bytes must round-trip`);
    assert.equal(fs.statSync(sf).mode & 0o777, 0o640, `${label}: mode preserved`);
    assert.equal((await ensureNativeCodexLoginHook({
      homeDir: h, binDir: b, apply: false, platform: "darwin", probeLoginCodex: simProbe,
    })).ok, true, `${label}: check clean after teardown`);
  }

  //    (c) AI-Manager-created ~/.profile edited by user afterward (even adding a single newline) is NOT unlinked.
  const editedHome = path.join(root, "teardown-edited-created");
  const editedBin = path.join(editedHome, ".local", "bin");
  fs.mkdirSync(editedBin, { recursive: true });
  await ensureNativeCodexCommandWrapper({
    homeDir: editedHome, binDir: editedBin, apply: true, pathEnv: fakeVendorBin, fallbackPaths: [], etcDirectory: etcDir,
  });
  await ensureNativeCodexLoginHook({
    homeDir: editedHome, binDir: editedBin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  const editedProfile = path.join(editedHome, ".profile");
  fs.appendFileSync(editedProfile, "\nexport AFTER_EDIT=1");
  fs.unlinkSync(path.join(editedBin, "codex"));
  await ensureNativeCodexLoginHook({
    homeDir: editedHome, binDir: editedBin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(fs.existsSync(editedProfile), true);
  assert.equal(fs.readFileSync(editedProfile, "utf8"), "\nexport AFTER_EDIT=1");

  //    (d) Without creation proof (missing codex-login-state.json), teardown strips the intact block and NEVER unlinks.
  const noProofHome = path.join(root, "teardown-no-proof");
  const noProofBin = path.join(noProofHome, ".local", "bin");
  fs.mkdirSync(noProofBin, { recursive: true });
  await ensureNativeCodexCommandWrapper({
    homeDir: noProofHome, binDir: noProofBin, apply: true, pathEnv: fakeVendorBin, fallbackPaths: [], etcDirectory: etcDir,
  });
  await ensureNativeCodexLoginHook({
    homeDir: noProofHome, binDir: noProofBin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  fs.unlinkSync(path.join(noProofHome, ".config", "aimgr", "codex-login-state.json"));
  fs.unlinkSync(path.join(noProofBin, "codex"));
  await ensureNativeCodexLoginHook({
    homeDir: noProofHome, binDir: noProofBin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(fs.existsSync(path.join(noProofHome, ".profile")), true);
  assert.equal(fs.readFileSync(path.join(noProofHome, ".profile"), "utf8"), "");

  //    (e) Partial or user-modified managed block is left byte-for-byte untouched on teardown.
  const partialHome = path.join(root, "teardown-partial-block");
  const partialBin = path.join(partialHome, ".local", "bin");
  fs.mkdirSync(partialBin, { recursive: true });
  const partialProfile = path.join(partialHome, ".profile");
  const partialContent = '# Managed by AI Manager: codex-login-path-v1 (comment out to opt out)\n# [ ! -r "$HOME/.config/aimgr/codex-login.sh" ] || . "$HOME/.config/aimgr/codex-login.sh"\n';
  fs.writeFileSync(partialProfile, partialContent);
  const partialRes = await ensureNativeCodexLoginHook({
    homeDir: partialHome, binDir: partialBin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(partialRes.ok, true);
  assert.equal(fs.readFileSync(partialProfile, "utf8"), partialContent);

  //    (f) Pre-existing file with missing final newline where user later appended a line after the managed block
  //        keeps the newline separator so user lines are never glued together on teardown.
  const midHome = path.join(root, "teardown-middle-block");
  const midBin = path.join(midHome, ".local", "bin");
  fs.mkdirSync(midBin, { recursive: true });
  const midProfile = path.join(midHome, ".profile");
  fs.writeFileSync(midProfile, "export FIRST=1");
  await ensureNativeCodexCommandWrapper({
    homeDir: midHome, binDir: midBin, apply: true, pathEnv: fakeVendorBin, fallbackPaths: [], etcDirectory: etcDir,
  });
  await ensureNativeCodexLoginHook({
    homeDir: midHome, binDir: midBin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  fs.appendFileSync(midProfile, "export SECOND=2\n");
  fs.unlinkSync(path.join(midBin, "codex"));
  await ensureNativeCodexLoginHook({
    homeDir: midHome, binDir: midBin, apply: true, platform: "darwin", probeLoginCodex: simProbe,
  });
  assert.equal(fs.readFileSync(midProfile, "utf8"), "export FIRST=1\nexport SECOND=2\n");

  // 6. Non-Darwin skips cleanly with zero writes.
  const linuxRes = await ensureNativeCodexLoginHook({
    homeDir: tearHome, binDir: tearBin, apply: true, platform: "linux",
  });
  assert.equal(linuxRes.ok, true);
  assert.equal(linuxRes.skipped, "non_darwin");

  // 7. Real macOS /bin/bash -lc + /bin/sh -lc end-to-end check on isolated HOME when Homebrew codex exists.
  if (process.platform === "darwin" && fs.existsSync("/opt/homebrew/bin/codex")) {
    const realIsoHome = path.join(root, "real-darwin-bash-lc");
    fs.mkdirSync(realIsoHome, { recursive: true });
    const res = await ensureNativeDefaultSettings({
      homeDir: realIsoHome, apply: true, etcDirectory: etcDir,
    });
    assert.equal(res.ok, true);
    assert.equal(res.codexLoginHook.ok, true);
    assert.equal(fs.existsSync(path.join(realIsoHome, ".bash_profile")), false);
    assert.equal(fs.existsSync(path.join(realIsoHome, ".profile")), true);
    assert.match(fs.readFileSync(path.join(realIsoHome, ".config", "aimgr", "codex-login.sh"), "utf8"), new RegExp(CODEX_LOGIN_HOOK_MARKER));
    for (const shBin of ["/bin/bash", "/bin/sh"]) {
      const r = spawnSync(shBin, ["-lc", "command -v codex"], {
        encoding: "utf8",
        env: { HOME: realIsoHome, USER: process.env.USER ?? "", LOGNAME: process.env.LOGNAME ?? "" },
      });
      assert.equal(r.status, 0, `${shBin}: ${r.stderr}`);
      assert.equal(fs.realpathSync(r.stdout.trim()), fs.realpathSync(path.join(realIsoHome, ".local", "bin", "codex")));
    }
    const rOptOut = spawnSync("/bin/bash", ["-lc", "command -v codex"], {
      encoding: "utf8",
      env: { HOME: realIsoHome, USER: process.env.USER ?? "", LOGNAME: process.env.LOGNAME ?? "", AIMGR_NO_CODEX_LOGIN_HOOK: "1" },
    });
    assert.equal(rOptOut.stdout.trim(), "/opt/homebrew/bin/codex");
  }
});
