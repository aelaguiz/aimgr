import test from "node:test";
import assert from "node:assert/strict";
import { reopenClaudeStoreIfClosed } from "../../src/coordination/claude-runtime.js";

test("a launch reopens the login store when its connection closed while Claude's settings were being checked", async () => {
  const open = { client: { isOpen: true } }, fresh = { client: { isOpen: true } };
  const opened = [];
  const connectRedisStoreImpl = async (options) => { opened.push(options.url); return fresh; };
  const runtime = { redis: { url: "redis://example.invalid" }, store: open };
  await reopenClaudeStoreIfClosed(runtime, { connectRedisStoreImpl });
  assert.equal(runtime.store, open);
  open.client.isOpen = false;
  await reopenClaudeStoreIfClosed(runtime, { connectRedisStoreImpl });
  assert.equal(runtime.store, fresh);
  assert.deepEqual(opened, ["redis://example.invalid"]);
});
