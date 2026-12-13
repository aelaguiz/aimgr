import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { retiredSkillArgs } from "../../src/privacy/codex-retired-skills.js";

test("selects retired skill files from the host and active account, preserving shared files", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-retired-skills-"));
  try {
    const codexHome = path.join(home, "account");
    const global = path.join(home, ".agents", "skills");
    const account = path.join(codexHome, "skills");
    const skill = (root, name) => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "SKILL.md");
      fs.writeFileSync(file, name);
      return fs.realpathSync(file);
    };
    const old = skill(global, "old");
    const other = skill(account, "other");
    const keep = skill(global, "keep");
    fs.symlinkSync(path.dirname(old), path.join(account, "old"));
    assert.deepEqual(retiredSkillArgs('["absent","old","other"]', { home, codexHome }),
      ["-c", `skills.config=[{path=${JSON.stringify(old)},enabled=false},{path=${JSON.stringify(other)},enabled=false}]`]);
    assert.deepEqual(retiredSkillArgs("[]", { home, codexHome }), []);
    assert.throws(() => retiredSkillArgs('["../keep"]', { home, codexHome }), /directory names/);
    assert.equal(fs.readFileSync(keep, "utf8"), "keep");
    assert.equal(fs.readFileSync(old, "utf8"), "old");
  } finally {
    fs.rmSync(home, { force: true, recursive: true });
  }
});
