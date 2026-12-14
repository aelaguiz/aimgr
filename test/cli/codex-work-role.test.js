import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { workTaskArguments } from "../../src/cli/commands/codex-work.js";

test("reserved Work task loads the current seat tool settings through native project trust", t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-work-settings-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "seat");
  fs.mkdirSync(path.join(cwd, ".codex"), { recursive: true, mode: 0o700 });
  const configFile = path.join(cwd, ".codex", "config.toml");
  const config = '[mcp_servers.exa]\nurl="https://fixture.invalid/exa"\n';
  fs.writeFileSync(configFile, config, { mode: 0o600 });
  const receipt = path.join(root, "1cc7c73f-a89d-4ca3-9065-cbf26c21c335.json");
  const taskFile = receipt.replace(/\.json$/, ".task.json");
  const task = { assignment: { work: "W-19", seat: "M-9" }, request: { words: "Use these instructions." } };
  const sha = body => createHash("sha256").update(body).digest("hex");
  const body = JSON.stringify({ task, document_budget: 150_000, mcp_config_sha256: sha(config) });
  fs.writeFileSync(taskFile, body, { mode: 0o600 });
  const scope = { work: "W-19", actor: "M-9", cwd, requireMcp: true };
  const args = workTaskArguments(taskFile, receipt, scope, sha(body));
  assert.deepEqual(args.slice(0, -1), ["-c", `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`,
    "-c", "plugins.i-have-adhd@i-have-adhd.enabled=false",
    "-c", "project_doc_max_bytes=150000", "--"]);
  assert.ok(!args.join(" ").includes("fixture.invalid"));
  assert.throws(() => workTaskArguments(taskFile, receipt, { ...scope, requireMcp: false }, sha(body)), /reservation format/);
  assert.throws(() => workTaskArguments(taskFile, receipt, scope, "0".repeat(64)),
    /reserved contents/);
  fs.writeFileSync(configFile, config + "\n[features]\napps=true\n");
  assert.deepEqual(workTaskArguments(taskFile, receipt, scope, sha(body)), args);
  assert.equal(fs.readFileSync(configFile, "utf8"), config + "\n[features]\napps=true\n");
});
