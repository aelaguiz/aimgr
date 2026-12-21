import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../../src/cli/args.js";

test("bare Claude run selects the Opus preset", () => {
  assert.deepEqual(parseArgs(["claude", "run"]), parseArgs(["claude", "run", "opus"]));
});

test("parseArgs accepts --model-only on claude, codex, and agy run", () => {
  const claudeBefore = parseArgs(["claude", "run", "--model-only", "fable", "--", "-p", "hi"]);
  assert.equal(claudeBefore.opts.modelOnly, true);
  assert.equal(claudeBefore.opts.claudeAutoSelect, true);
  assert.equal(claudeBefore.opts.claudeAutoSelectPreset, "fable");
  assert.deepEqual(claudeBefore.positional, ["claude", "run"]);
  assert.ok(claudeBefore.opts.afterDoubleDash.includes("-p"));

  const claudeAfter = parseArgs(["claude", "run", "fable", "--model-only", "--", "-p", "hi"]);
  assert.equal(claudeAfter.opts.modelOnly, true);
  assert.equal(claudeAfter.opts.claudeAutoSelectPreset, "fable");
  assert.deepEqual(claudeAfter.positional, ["claude", "run"]);
  assert.ok(claudeAfter.opts.afterDoubleDash.includes("-p"));

  const claudeLabel = parseArgs(["claude", "run", "--model-only", "acct1", "--", "-p", "hi"]);
  assert.equal(claudeLabel.opts.modelOnly, true);
  assert.deepEqual(claudeLabel.positional, ["claude", "run", "acct1"]);
  assert.deepEqual(claudeLabel.opts.afterDoubleDash, ["-p", "hi"]);

  const codex = parseArgs(["codex", "run", "--model-only", "--", "exec", "hi"]);
  assert.equal(codex.opts.modelOnly, true);
  assert.deepEqual(codex.positional, ["codex", "run"]);
  assert.deepEqual(codex.opts.afterDoubleDash, ["exec", "hi"]);

  const agy = parseArgs(["agy", "run", "--model-only", "iphone_se_1", "--", "--print", "hi"]);
  assert.equal(agy.opts.modelOnly, true);
  assert.deepEqual(agy.positional, ["agy", "run", "iphone_se_1"]);
  assert.deepEqual(agy.opts.afterDoubleDash, ["--print", "hi"]);
});

test("parseArgs rejects --model-only on non-run commands", () => {
  assert.throws(() => parseArgs(["claude", "status", "--model-only"]), /--model-only/);
  assert.throws(() => parseArgs(["codex", "resume-fresh", "--model-only"]), /--model-only/);
  assert.throws(() => parseArgs(["agy", "status", "--model-only"]), /--model-only/);
  assert.throws(() => parseArgs(["status", "--model-only"]), /--model-only/);
});
