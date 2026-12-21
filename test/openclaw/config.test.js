import test from "node:test";
import assert from "node:assert/strict";
import {
  readOpenclawAgentsListFromConfig,
  readOpenclawBindingsFromConfig,
} from "../../src/openclaw/config.js";
import { installFakeOpenclaw } from "../helpers/fakes.js";
import { mkTempHome, withEnv } from "../helpers/files.js";

test("OpenClaw config readers use fake PATH output and fail closed on malformed reads", async () => {
  const home = mkTempHome();
  const fakeBinDir = installFakeOpenclaw({
    rootDir: home,
    agentsList: [{ id: "agent_boss", model: "openai/gpt-5.4" }],
    bindingsList: [{ label: "boss", provider: "openai-codex" }],
  });

  await withEnv({ HOME: home, PATH: `${fakeBinDir}:${process.env.PATH}` }, async () => {
    assert.deepEqual(readOpenclawAgentsListFromConfig(), [{ id: "agent_boss", model: "openai/gpt-5.4" }]);
    assert.deepEqual(readOpenclawBindingsFromConfig(), [{ label: "boss", provider: "openai-codex" }]);
  });

  const malformedHome = mkTempHome();
  const malformedBinDir = installFakeOpenclaw({
    rootDir: malformedHome,
    agentsList: [],
    configGetRawByKey: { "agents.list": "{\"not\":\"an-array\"}" },
  });

  await withEnv({ HOME: malformedHome, PATH: `${malformedBinDir}:${process.env.PATH}` }, async () => {
    // Config reads are the live OpenClaw discovery boundary. Reject malformed output before deriving agent status.
    assert.throws(() => readOpenclawAgentsListFromConfig(), /expected JSON array/);
  });

  const failedHome = mkTempHome();
  const failedBinDir = installFakeOpenclaw({
    rootDir: failedHome,
    agentsList: [],
    failConfigGetKeys: ["bindings"],
  });

  await withEnv({ HOME: failedHome, PATH: `${failedBinDir}:${process.env.PATH}` }, async () => {
    assert.throws(() => readOpenclawBindingsFromConfig(), /fake config get failed for bindings/);
  });
});
