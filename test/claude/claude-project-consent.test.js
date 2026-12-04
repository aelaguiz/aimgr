import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { inheritClaudeProjectConsent } from "../../src/targets/claude-project-consent.js";
import { mkTempHome, writeJson } from "../helpers/files.js";

function accountConfig(home, label) {
  return path.join(home, ".aimgr", "claude-homes", label, ".claude");
}

test("managed Claude reuses only positive consent for the current project", () => {
  const home = mkTempHome();
  const cwd = path.join(home, "work");
  const unrelated = path.join(home, "other");
  const source = accountConfig(home, "source");
  const selected = accountConfig(home, "selected");
  fs.mkdirSync(cwd);
  writeJson(path.join(home, ".claude.json"), {
    oauthAccount: { accountUuid: "normal-account-must-not-copy" },
    projects: { [cwd]: { hasTrustDialogAccepted: true, allowedTools: ["normal-tool-must-not-copy"] } },
  });
  writeJson(path.join(source, ".claude.json"), {
    oauthAccount: { accountUuid: "source-account-must-not-copy" },
    projects: {
      [cwd]: {
        hasClaudeMdExternalIncludesApproved: true,
        hasClaudeMdExternalIncludesWarningShown: true,
        lastSessionId: "source-session-must-not-copy",
      },
      [unrelated]: { hasTrustDialogAccepted: true },
    },
  });
  writeJson(path.join(selected, ".claude.json"), {
    oauthAccount: { accountUuid: "selected-account" },
    projects: { [cwd]: { hasTrustDialogAccepted: false, existing: "keep" } },
  });

  const result = inheritClaudeProjectConsent({ userHomeDir: home, configDir: selected, cwd });
  assert.deepEqual(result, { wrote: true, trusted: true, externalImportsApproved: true });
  const target = JSON.parse(fs.readFileSync(path.join(selected, ".claude.json"), "utf8"));
  assert.deepEqual(target.projects[cwd], {
    hasTrustDialogAccepted: true,
    existing: "keep",
    hasClaudeMdExternalIncludesApproved: true,
    hasClaudeMdExternalIncludesWarningShown: true,
  });
  assert.equal(target.oauthAccount.accountUuid, "selected-account");
  assert.equal(target.projects[unrelated], undefined);
  assert.doesNotMatch(JSON.stringify(target), /must-not-copy/);
  assert.deepEqual(inheritClaudeProjectConsent({ userHomeDir: home, configDir: selected, cwd }), {
    wrote: false, trusted: true, externalImportsApproved: true,
  });
});

test("managed Claude leaves a new project unapproved until the user accepts it", () => {
  const home = mkTempHome();
  const cwd = path.join(home, "new-work");
  const selected = accountConfig(home, "selected");
  fs.mkdirSync(cwd);
  writeJson(path.join(home, ".claude.json"), {
    projects: { [cwd]: { hasTrustDialogAccepted: false, hasClaudeMdExternalIncludesApproved: false } },
  });
  writeJson(path.join(selected, ".claude.json"), {
    oauthAccount: { accountUuid: "selected-account" },
    projects: { [cwd]: { hasTrustDialogAccepted: false } },
  });
  const targetPath = path.join(selected, ".claude.json");
  const before = fs.readFileSync(targetPath, "utf8");
  assert.deepEqual(inheritClaudeProjectConsent({ userHomeDir: home, configDir: selected, cwd }), {
    wrote: false, trusted: false, externalImportsApproved: false,
  });
  assert.equal(fs.readFileSync(targetPath, "utf8"), before);
});

test("existing project approvals do not read other account homes", (t) => {
  const home = mkTempHome();
  const cwd = path.join(fs.realpathSync(home), "work");
  fs.mkdirSync(cwd);
  const selected = accountConfig(home, "selected");
  writeJson(path.join(selected, ".claude.json"), { projects: { [cwd]: {
    hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: true,
    hasClaudeMdExternalIncludesWarningShown: true,
  } } });
  t.mock.method(fs, "readdirSync", () => { throw new Error("already-approved project scanned other accounts"); });
  assert.deepEqual(inheritClaudeProjectConsent({ userHomeDir: home, configDir: selected, cwd }),
    { wrote: false, trusted: true, externalImportsApproved: true });
});

test("subdirectory launch inherits and repairs external-include consent on the git project root (B-606)", () => {
  const home = mkTempHome();
  const repo = path.join(fs.realpathSync(home), "psbrain");
  const seatDir = path.join(repo, "pods", "feature", "watcher");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(seatDir, { recursive: true });
  const source = accountConfig(home, "source");
  const selected = accountConfig(home, "selected");
  writeJson(path.join(source, ".claude.json"), {
    projects: {
      [repo]: {
        hasTrustDialogAccepted: true,
        hasClaudeMdExternalIncludesApproved: true,
        hasClaudeMdExternalIncludesWarningShown: true,
      },
    },
  });
  writeJson(path.join(selected, ".claude.json"), {
    oauthAccount: { accountUuid: "selected-account" },
    projects: {
      [repo]: {
        hasTrustDialogAccepted: true,
        hasClaudeMdExternalIncludesApproved: false,
        hasClaudeMdExternalIncludesWarningShown: true,
      },
    },
  });

  const result = inheritClaudeProjectConsent({ userHomeDir: home, configDir: selected, cwd: seatDir });
  assert.deepEqual(result, { wrote: true, trusted: true, externalImportsApproved: true });
  const target = JSON.parse(fs.readFileSync(path.join(selected, ".claude.json"), "utf8"));
  assert.equal(target.projects[repo].hasClaudeMdExternalIncludesApproved, true);
  assert.equal(target.projects[repo].hasClaudeMdExternalIncludesWarningShown, true);
  assert.equal(target.projects[seatDir].hasClaudeMdExternalIncludesApproved, true);
  assert.equal(target.projects[seatDir].hasClaudeMdExternalIncludesWarningShown, true);
});
