import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import test from "node:test";
import { InitializeRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { buildRedisKeys, createApiCredential } from "../../src/coordination/redis-store.js";
import { ANTHROPIC_ADMIN_PROVIDER } from "../../src/core/constants.js";
import { readAnthropicConsoleBalance, readConsoleBalance } from "../../src/pool/console-balance.js";
import { runCli } from "../helpers/cli-runner.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";
import { mkTempHome } from "../helpers/files.js";

const PAGE = fs.readFileSync(new URL("./fixtures/anthropic-console-read.txt", import.meta.url), "utf8");
const ADMIN_KEY = "sk-ant-admin01-synthetic-console-key";
const ORG_ID = "00000000-0000-4000-8000-000000000001";
const MCP_URL = "http://127.0.0.1:9010/mcp";
const READ_AT = "2026-12-05T12:40:00.000Z";
const NOW = Date.parse(READ_AT);
const HOST = "Amir-M5";
const EXPECTED = {
  provider: "anthropic", organizationId: ORG_ID, organizationName: "Fun Country",
  balance: 10144.54, currency: "USD", readAt: READ_AT, readOn: HOST,
  grants: [
    { name: "API credit (Team)", remaining: 30.94, granted: 300, expiresAt: "2026-12-07T00:00:00Z" },
    { name: "API credit (Team)", remaining: 500, granted: 500, expiresAt: "2027-01-04T17:31:36Z" },
    { name: "Promotional credit", remaining: 9613.49, granted: 10000, expiresAt: "2027-12-04T00:00:00Z" },
  ],
};

async function fixture({ page = PAGE, sse = true, runResult, organizationId = ORG_ID, failDelete = false } = {}) {
  const store = { client: new FakeRedisClient(), keys: buildRedisKeys("aimgr:test:console") };
  await createApiCredential(store, { provider: ANTHROPIC_ADMIN_PROVIDER, apiKey: ADMIN_KEY });
  const calls = [];
  const rpc = (id, result, headers = {}) => {
    const message = { jsonrpc: "2.0", id, result };
    return sse ? new Response(`data: \nid: 0\nretry: 3000\n\ndata: {"jsonrpc":"2.0","id":999,"result":{}}\n\ndata: ${JSON.stringify(message)}\n\n`, {
      headers: { ...headers, "content-type": "text/event-stream" },
    }) : Response.json(message, { headers });
  };
  const fetchImpl = async (url, { method, headers, body }) => {
    if (url === "https://api.anthropic.com/v1/organizations/me") {
      calls.push("organization");
      assert.equal(method ?? "GET", "GET");
      assert.deepEqual(headers, { "x-api-key": ADMIN_KEY, "anthropic-version": "2023-06-01" });
      return Response.json({ id: organizationId, type: "organization", name: "Fun Country" });
    }
    assert.equal(url, MCP_URL);
    const message = body && JSON.parse(body);
    calls.push(message?.method ?? method);
    assert.equal(headers["Content-Type"], "application/json");
    assert.equal(headers.Accept, "application/json, text/event-stream");
    if (message?.method === "initialize") {
      assert.equal(method, "POST");
      assert.equal(headers["Mcp-Session-Id"], undefined);
      InitializeRequestSchema.parse(message);
      assert.equal(message.params.clientInfo.name, "aimgr");
      assert.equal(message.params.protocolVersion, "2025-06-18");
      return rpc(1, { protocolVersion: "2025-06-18" }, { "mcp-session-id": "console-session" });
    }
    assert.equal(headers["Mcp-Session-Id"], "console-session");
    assert.equal(headers["MCP-Protocol-Version"], "2025-06-18");
    if (method === "DELETE") {
      if (failDelete) throw new Error("session gone");
      return new Response(null, { status: 202 });
    }
    assert.equal(method, "POST");
    if (message.method === "notifications/initialized") {
      assert.equal(message.id, undefined);
      return new Response(null, { status: 202 });
    }
    assert.equal(message.method, "tools/call");
    assert.deepEqual(message.params, { name: "run", arguments: {
      code: `const p = await browser.open("https://platform.claude.com/api/organizations/${ORG_ID}/prepaid/credits"); try { return await p.read(); } finally { await p.close(); }`,
    } });
    return rpc(2, runResult ?? { structuredContent: { ok: true, value: page }, isError: false });
  };
  return { store, fetchImpl, calls,
    read: (nowMs = NOW) => readAnthropicConsoleBalance(store, { fetchImpl, mcpUrl: MCP_URL, nowMs, hostname: HOST }) };
}

test("reads the captured Console page over MCP SSE and stores only the balance reading", async () => {
  const { store, read, calls } = await fixture();
  assert.equal(await readConsoleBalance(store), null);
  assert.deepEqual(await read(), EXPECTED);
  assert.deepEqual(calls, ["organization", "initialize", "notifications/initialized", "tools/call", "DELETE"]);
  assert.deepEqual(await readConsoleBalance(store), EXPECTED);
  assert.deepEqual(JSON.parse(await store.client.get("aimgr:test:console:api-console-balance:anthropic")), EXPECTED);
  await store.client.set(store.keys.apiConsoleBalance(), JSON.stringify({ ...EXPECTED, balance: "10144.54" }));
  assert.equal(await readConsoleBalance(store), null);
});

test("accepts JSON-RPC responses and maps purchased grants even when DELETE fails", async () => {
  const page = '```\n{"amount":0,"currency":"USD","tranches":[{"name":null,"remaining_amount_minor_units":0,"granted_amount_minor_units":500,"expires_at":null}]}\n```';
  const { read, calls } = await fixture({ sse: false, page, failDelete: true });
  const reading = await read();
  assert.equal(reading.balance, 0);
  assert.deepEqual(reading.grants, [{ name: "Purchased credit", remaining: 0, granted: 5, expiresAt: null }]);
  assert.equal(calls.at(-1), "DELETE");
});

test("signed-out pages, invalid balances and unsuccessful runs preserve the last good reading", async () => {
  const balanceError = /The Anthropic Console did not return a credit balance.*Work profile/;
  const neoError = /BrowserOS neo could not read the Anthropic Console/;
  for (const [options, error] of [
    [{ page: "Sign in to see PRIVATE_PAGE" }, balanceError],
    [{ page: '```\n{"amount":"100","currency":"USD","error":"PRIVATE_PAGE"}\n```' }, balanceError],
    [{ runResult: { isError: true, structuredContent: { ok: true, value: "PRIVATE_PAGE" } } }, neoError],
    [{ runResult: { structuredContent: { ok: false, value: "PRIVATE_PAGE" } } }, neoError],
  ]) {
    const { store, read, calls } = await fixture(options);
    await store.client.set(store.keys.apiConsoleBalance(), JSON.stringify(EXPECTED));
    await assert.rejects(read(NOW + 60_000), (err) => {
      assert.match(err.message, error);
      assert.doesNotMatch(err.message, /PRIVATE_PAGE/);
      return true;
    });
    assert.equal(calls.at(-1), "DELETE");
    assert.deepEqual(await readConsoleBalance(store), EXPECTED);
  }
});

test("an invalid organization ID never reaches BrowserOS neo", async () => {
  const { store, read, calls } = await fixture({ organizationId: "../prepaid/credits" });
  await assert.rejects(read(), /Could not read the Anthropic organization/);
  assert.deepEqual(calls, ["organization"]);
  assert.equal(await readConsoleBalance(store), null);
});

test("aim keys balance anthropic prints the Console balance and grants or JSON", async (t) => {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const { store, fetchImpl } = await fixture();
  writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake:6379" } } });
  const args = ["keys", "balance", "anthropic", "--home", homeDir];
  const deps = { connectRedisStoreImpl: async () => store, nowImpl: () => NOW, fetchImpl };
  const output = await runCli(args, deps);
  assert.match(output, /^Anthropic credit \(Console\): \$10,144\.54 left, read \d{1,2}:\d{2} [AP]M on /);
  // Expiry dates print in this machine's time zone, as the Console shows them.
  const expires = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" }).format(Date.parse("2026-12-07T00:00:00Z"));
  assert.ok(output.includes(`  API credit (Team): $30.94 of $300.00, expires ${expires}\n`));
  assert.deepEqual(JSON.parse(await runCli([...args, "--json"], deps)), { ...EXPECTED, readOn: os.hostname() });
});
