import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ensureNativeClaudeDefaultSettings,
  ensureNativeCodexDefaultSettings,
  ensureNativeDefaultSettings,
} from "../../src/privacy/default-native-settings.js";
import { parseCodexSettings } from "../../src/io/codex-settings-toml.js";

const SCRIPT = fileURLToPath(new URL("../../scripts/ensure-default-settings.mjs", import.meta.url));

test("missing native settings fail check, are created by apply, and repeat apply is an exact no-op", t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-native-defaults-")));
  const etcDir = path.join(homeDir, "etc");
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const before = ensureNativeDefaultSettings({ homeDir, apply: false, etcDirectory: etcDir });
  assert.equal(before.ok, false);
  assert.equal(before.claude.ok, false);
  assert.equal(before.codex.ok, false);

  const applied = ensureNativeDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir });
  assert.equal(applied.ok, true);
  assert.equal(applied.claude.changed, true);
  assert.equal(applied.claude.created, true);
  assert.equal(applied.codex.changed, true);
  assert.equal(applied.codex.created, true);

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
  const again = ensureNativeDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir });
  assert.equal(again.ok, true);
  assert.equal(again.claude.changed, false);
  assert.equal(again.codex.changed, false);
  assert.equal(fs.statSync(claudePath).ino, claudeIno);
  assert.equal(fs.statSync(codexPath).ino, codexIno);

  const checked = ensureNativeDefaultSettings({ homeDir, apply: false, etcDirectory: etcDir });
  assert.equal(checked.ok, true);
});

test("existing Claude and Codex user settings preserve rules, sandbox, profiles, providers and comments", t => {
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

  const applied = ensureNativeDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir });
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

test("Codex config without approval_policy inserts top-level key before tables without disturbing comments", t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-native-insert-")));
  const etcDir = path.join(homeDir, "etc");
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const codexPath = path.join(homeDir, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  fs.writeFileSync(codexPath, '# Header above table\n[profiles.custom]\nsandbox_mode = "read-only"\n', { mode: 0o600 });

  const applied = ensureNativeCodexDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir });
  assert.equal(applied.ok, true);
  assert.equal(applied.changed, true);

  const text = fs.readFileSync(codexPath, "utf8");
  const parsed = parseCodexSettings(text).value;
  assert.equal(parsed.approval_policy, "never");
  assert.equal(parsed.profiles.custom.sandbox_mode, "read-only");
  assert.match(text, /# Header above table\n\[profiles\.custom\]/);
});

test("managed Codex allowed_approval_policies excluding never skips edits and passes check", t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-native-managed-")));
  const etcDir = path.join(homeDir, "etc");
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(etcDir, "codex"), { recursive: true });
  fs.writeFileSync(path.join(etcDir, "codex", "requirements.toml"), 'allowed_approval_policies = ["on-request"]\n');
  const codexPath = path.join(homeDir, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  fs.writeFileSync(codexPath, 'approval_policy = "on-request"\nsandbox_mode = "read-only"\n');

  const applied = ensureNativeCodexDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir });
  assert.equal(applied.ok, true);
  assert.equal(applied.changed, false);
  assert.equal(applied.skipped, "managed_policy");
  assert.equal(fs.readFileSync(codexPath, "utf8"), 'approval_policy = "on-request"\nsandbox_mode = "read-only"\n');

  const checked = ensureNativeCodexDefaultSettings({ homeDir, apply: false, etcDirectory: etcDir });
  assert.equal(checked.ok, true);
  assert.equal(checked.skipped, "managed_policy");
});

test("symlinks preserve link target while malformed files and dangling links fail closed", t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-native-safety-")));
  const etcDir = path.join(homeDir, "etc");
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const targetDir = path.join(homeDir, "dotfiles");
  fs.mkdirSync(targetDir);
  const realClaude = path.join(targetDir, "settings.json");
  fs.writeFileSync(realClaude, '{"model":"opus"}\n');
  fs.mkdirSync(path.join(homeDir, ".claude"));
  fs.symlinkSync(realClaude, path.join(homeDir, ".claude", "settings.json"));

  const res = ensureNativeClaudeDefaultSettings({ homeDir, apply: true });
  assert.equal(res.ok, true);
  assert.equal(fs.lstatSync(path.join(homeDir, ".claude", "settings.json")).isSymbolicLink(), true);
  assert.equal(JSON.parse(fs.readFileSync(realClaude, "utf8")).permissions.denyInsteadOfPrompting, true);

  fs.writeFileSync(realClaude, '{"permissions":[]}\n');
  assert.throws(() => ensureNativeClaudeDefaultSettings({ homeDir, apply: true }), /non-object permissions/);
  assert.equal(fs.readFileSync(realClaude, "utf8"), '{"permissions":[]}\n');

  const codexDir = path.join(homeDir, ".codex");
  fs.mkdirSync(codexDir);
  const codexLink = path.join(codexDir, "config.toml");
  fs.symlinkSync(path.join(targetDir, "missing.toml"), codexLink);
  assert.throws(() => ensureNativeCodexDefaultSettings({ homeDir, apply: true, etcDirectory: etcDir }), /dangling symlink/);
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
