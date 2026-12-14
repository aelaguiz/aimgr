import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import test from "node:test";
import { runWorkHelperHook, startWorkHelperHook, workHelperArgs } from "../src/coordination/work-helper-hook.mjs";

const bound = { model: "gpt-6.3-astra", effort: "medium" };
const input = (tool_name, tool_input = {}, model = bound.model) =>
  Readable.from([Buffer.from(JSON.stringify({ tool_name, tool_input, model }))]);

test("only matching helper actions on the current launch are admitted", async t => {
  let current = true;
  let checks = 0;
  const service = await startWorkHelperHook({
    ...bound, current: async () => { checks += 1; return current; },
  });
  t.after(() => service.close());
  const run = (name, args, model) => runWorkHelperHook(input(name, args, model), service.env);
  for (const tool of ["spawn_agent", "multi_agent_v1resume_agent", "multi_agent_v1send_input",
    "followup_task", "send_message"]) {
    assert.equal(await run(tool), true, tool);
  }
  assert.equal(await run("spawn_agent", { agent_type: "explorer", model: bound.model,
    reasoning_effort: bound.effort, service_tier: "default" }), true);
  for (const override of [{ model: "gpt-5.6-terra" }, { reasoning_effort: "low" },
    { service_tier: "fast" }, { agent_type: "unknown" }]) {
    assert.equal(await run("spawn_agent", override), false);
  }
  assert.equal(await run("spawn_agent", {}, "other"), false);
  assert.equal(checks, 6);
  assert.equal(await run("mcp__slack__send_message"), true);
  current = false;
  assert.equal(await run("followup_task"), false);
  assert.equal(checks, 7);
  assert.equal(await runWorkHelperHook(input("spawn_agent"), { ...service.env,
    AIMGR_WORK_HOOK_SECRET: "0".repeat(64) }), false);
  service.close();
  await assert.rejects(run("spawn_agent"));
});

test("approved stock Codex loads the exact trusted Work hook", {
  skip: process.platform !== "darwin" || !process.env.TEST_APPROVED_CODEX_STOCK,
}, async t => {
  const runtime = "/opt/aimgr-codex-runtime";
  const selector = JSON.parse(await readFile(path.join(runtime, "active.json")));
  const dir = path.join(runtime, "artifacts", selector.artifactSet);
  const manifest = JSON.parse(await readFile(path.join(dir, "approval.json")));
  assert.equal(manifest.version, "0.177.1");
  assert.equal(manifest.approval.kind, "normal-use");
  assert.equal(manifest.files[manifest.entrypoint].sha256,
    "fc5f968354111f6318ab7efacac8562c464e9bbf0ea5610a10a88b71a56b2989");
  const privateHome = await mkdtemp(path.join(tmpdir(), "work-hook-stock-"));
  t.after(() => rm(privateHome, { recursive: true }));
  const proc = spawn("/usr/bin/sandbox-exec",
    ["-p", "(version 1)(allow default)(deny network*)", path.join(dir, manifest.entrypoint),
      ...workHelperArgs(bound.model, bound.effort), "app-server"],
    { cwd: privateHome, env: { HOME: privateHome, CODEX_HOME: privateHome, PATH: "/usr/bin:/bin" },
      stdio: ["pipe", "pipe", "pipe"], signal: AbortSignal.timeout(8000) });
  proc.on("error", error => { if (error.name !== "AbortError") throw error; });
  t.after(() => proc.kill());
  const output = createInterface({ input: proc.stdout });
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize",
    params: { clientInfo: { name: "work_hook_test", version: "1" } } }) + "\n");
  for await (const line of output) {
    const result = JSON.parse(line);
    if (result.id === 0) {
      for (const rpc of [{ method: "initialized" },
        { id: 1, method: "hooks/list", params: { cwds: [privateHome] } }]) {
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...rpc }) + "\n");
      }
    }
    if (result.id !== 1) continue;
    const hooks = result.result.data[0].hooks;
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0].source, "sessionFlags");
    assert.equal(hooks[0].eventName, "preToolUse");
    assert.equal(hooks[0].async, false);
    assert.equal(hooks[0].trustStatus, "trusted");
    assert.equal(hooks[0].enabled, true);
    return;
  }
  assert.fail("The approved source did not report the trusted Work hook");
});
