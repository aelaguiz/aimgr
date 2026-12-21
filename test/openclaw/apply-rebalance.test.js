import test from "node:test";
import assert from "node:assert/strict";
import { runCli } from "../helpers/cli-runner.js";

test("rebalance rejects OpenClaw before opening the account store", async () => {
  await assert.rejects(
    runCli(["rebalance", "openclaw"], {
      connectRedisStoreImpl: () => assert.fail("unexpected account store access"),
    }),
    /Unsupported rebalance target: openclaw/,
  );
});
