import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  codexProfileDefinesApprovalPolicy,
  isExplicitCodexApprovalPolicyConfig,
  isExplicitCodexApprovalPolicyConfigKey,
  parseCodexProfileConfigOverride,
} from "../../src/privacy/codex-profile-policy.js";

test("codexProfileDefinesApprovalPolicy distinguishes explicit policies, policy-less profiles, and fail-closed inputs", t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-codex-prof-pol-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dir, "config.toml"), [
    'approval_policy = "never"',
    "[profiles.legacy_ask]",
    'approval_policy = "on-request"',
    "[profiles.legacy_plain]",
    'sandbox_mode = "workspace-write"',
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "plainprof.config.toml"), [
    '# approval_policy = "on-request"',
    'sandbox_mode = "workspace-write"',
    "[mcp_servers.demo]",
    'approval_policy = "ignored-nested-key"',
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "askprof.config.toml"), 'sandbox_mode = "workspace-write"\napproval_policy = "on-request"\n');
  fs.writeFileSync(path.join(dir, "granprof.config.toml"), "[approval_policy.granular]\nsandbox_approval = true\nrules = true\nmcp_elicitations = true\n");
  fs.writeFileSync(path.join(dir, "dottedprof.config.toml"), "approval_policy.granular.sandbox_approval = true\n");
  fs.writeFileSync(path.join(dir, "inlineprof.config.toml"), "approval_policy = { granular = { sandbox_approval = true } }\n");
  fs.writeFileSync(path.join(dir, "broken.config.toml"), "approval_policy = [\n");
  fs.symlinkSync(path.join(dir, "plainprof.config.toml"), path.join(dir, "linkplain.config.toml"));
  fs.symlinkSync(path.join(dir, "askprof.config.toml"), path.join(dir, "linkask.config.toml"));
  fs.symlinkSync(path.join(dir, "missing-target.toml"), path.join(dir, "dangling.config.toml"));

  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "plainprof" }), false);
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "linkplain" }), false);
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "missingprof" }), false);
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "legacy_plain" }), false);

  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "askprof" }), true);
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "linkask" }), true);
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "granprof" }), true);
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "dottedprof" }), true);
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "inlineprof" }), true);
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "legacy_ask" }), true);

  // Fail closed on malformed TOML, dangling links, invalid names, or missing settingsDir.
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "broken" }), true);
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "dangling" }), true);
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "../askprof" }), true);
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: dir, profile: "" }), true);
  assert.equal(codexProfileDefinesApprovalPolicy({ settingsDir: null, profile: "plainprof" }), true);
});

test("config key and profile override parsers handle quoted, dotted, and nested forms", () => {
  assert.equal(isExplicitCodexApprovalPolicyConfig('approval_policy="on-request"'), true);
  assert.equal(isExplicitCodexApprovalPolicyConfig("approval_policy.granular.sandbox_approval=true"), true);
  assert.equal(isExplicitCodexApprovalPolicyConfig(' "approval_policy" = "untrusted" '), true);
  assert.equal(isExplicitCodexApprovalPolicyConfig('profiles.plainprof.approval_policy="on-request"'), true);
  assert.equal(isExplicitCodexApprovalPolicyConfig('sandbox_mode="read-only"'), false);
  assert.equal(isExplicitCodexApprovalPolicyConfigKey("approval_policy"), true);
  assert.equal(isExplicitCodexApprovalPolicyConfigKey("approval_policy.granular.rules"), true);
  assert.equal(isExplicitCodexApprovalPolicyConfigKey("profiles.work.approval_policy"), true);
  assert.equal(isExplicitCodexApprovalPolicyConfigKey("profile"), false);

  assert.deepEqual(parseCodexProfileConfigOverride('profile="plainprof"'), { matched: true, profile: "plainprof" });
  assert.deepEqual(parseCodexProfileConfigOverride("profile='askprof'"), { matched: true, profile: "askprof" });
  assert.deepEqual(parseCodexProfileConfigOverride("profile = plainprof"), { matched: true, profile: "plainprof" });
  assert.deepEqual(parseCodexProfileConfigOverride(' "profile" = "plainprof" '), { matched: true, profile: "plainprof" });
  assert.deepEqual(parseCodexProfileConfigOverride('profile_other="plainprof"'), { matched: false, profile: null });
  assert.deepEqual(parseCodexProfileConfigOverride('sandbox_mode="read-only"'), { matched: false, profile: null });
});
