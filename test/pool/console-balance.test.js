import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import test from "node:test";
import { InitializeRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { buildRedisKeys, createApiCredential, readApiCredentialRecord } from "../../src/coordination/redis-store.js";
import { ANTHROPIC_ADMIN_PROVIDER } from "../../src/core/constants.js";
import { readAnthropicConsoleBalance, readConsoleBalance, parseGeminiBilling, parseGeminiSpend, refreshGeminiConsoleBalance, readGeminiConsoleBalance } from "../../src/pool/console-balance.js";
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

test("AI Studio parsers read the visible billing and experimental monthly spend text", () => {
  assert.deepEqual(parseGeminiBilling("$1,234.56 eligible GCP credits\nPaid 1\n· $500 Billing Account Tier Cap"),
    { tier: "Paid 1", tierCap: 500, eligibleCredits: 1234.56 });
  assert.deepEqual(parseGeminiSpend("Monthly spend capExperimental\nSet spend cap\n$0.27\n/\n-"),
    { spent: 0.27, projectCap: null });
  assert.deepEqual(parseGeminiSpend("Monthly spend capExperimental\nSet spend cap\n$0.27\n/\n$45.00"),
    { spent: 0.27, projectCap: 45 });
  assert.throws(() => parseGeminiSpend("Monthly spend cap"), /AI Studio did not return/);
});

test("Gemini balance reads all enrolled projects in one BrowserOS run and shares the billing reading", async t => {
  const store = { client: new FakeRedisClient(), keys: buildRedisKeys("aimgr:test:gemini-console") };
  const provider = "gemini-api";
  for (const label of ["one", "two"]) {
    await createApiCredential(store, { provider, label, apiKey: "AIza-synthetic-console-1234",
      gemini: { project: "fixture-" + label, billingAccount: "fixture-billing", googleAccount: "owner@example.test" } });
  }
  const opened = [], closed = [];
  let runCalls = 0;
  let next = false;
  const browser = {
    async open(url) {
      opened.push(url);
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get("authuser"), "owner@example.test");
      let text;
      if (parsed.pathname === "/billing") {
        assert.equal(parsed.searchParams.get("billing"), "fixture-billing");
        text = "$1,234.56 eligible GCP credits\nPaid 1\n· $500 Billing Account Tier Cap";
      } else {
        const one = parsed.searchParams.get("project") === "fixture-one";
        const spent = one ? (next ? 14 : 10) : (next ? 26 : 20);
        text = "Monthly spend capExperimental\nSet spend cap\n$" + spent + "\n/\n-";
      }
      let reads = 0;
      return {
        async evaluateInPage(fn) {
          assert.equal(fn.toString(), "() => document.body.innerText");
          // BrowserOS neo wraps the page result as { value }.
          return { value: reads++ ? text : "Monthly spend cap" };
        },
        async close() { closed.push(url); },
      };
    },
  };
  const fetchImpl = async (url, { method, body }) => {
    assert.equal(url, MCP_URL);
    if (method === "DELETE") return new Response(null, { status: 202 });
    const rpc = JSON.parse(body);
    if (rpc.method === "initialize") return Response.json({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "mcp-session-id": "fixture" } });
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    assert.equal(rpc.params.name, "run");
    runCalls++;
    const execute = new Function("browser", "return (async () => {" + rpc.params.arguments.code + "})()");
    const value = await execute(browser);
    return Response.json({ jsonrpc: "2.0", id: 2, result: { structuredContent: { ok: true, value } } });
  };
  const nowMs = Date.parse("2026-12-11T00:00:00.000Z");
  const read = time => refreshGeminiConsoleBalance(store, { nowMs: time, fetchImpl, hostname: "fixture-machine", mcpUrl: MCP_URL });
  const expected = { provider: "gemini", tier: "Paid 1", tierCap: 500, eligibleCredits: 1234.56, monthSpent: 30,
    currency: "USD", readAt: new Date(nowMs).toISOString(), readOn: "fixture-machine" };
  assert.deepEqual(await read(nowMs), expected);
  assert.equal(runCalls, 1);
  assert.deepEqual(closed, opened);
  assert.equal(opened.length, 3);
  for (const label of ["one", "two"]) {
    const record = await readApiCredentialRecord(store, { provider, label });
    assert.deepEqual(record.reading, expected);
    assert.equal(record.projectSpend.spendPerDay, null);
  }
  assert.deepEqual(await readGeminiConsoleBalance(store), expected);
  next = true;
  const second = await read(nowMs + 86_400_000);
  assert.equal(second.monthSpent, 40);
  const one = await readApiCredentialRecord(store, { provider, label: "one" });
  assert.equal(one.projectSpend.spent, 14);
  assert.equal(one.projectSpend.spendPerDay, 4);
  assert.equal(one.projectSpend.spentLast24h, 4);
  assert.equal(runCalls, 2);
  assert.deepEqual(closed, opened);
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake.invalid:6379", keyPrefix: store.keys.prefix } } });
  const output = await runCli(["keys", "balance", "gemini", "--json", "--home", homeDir], {
    connectRedisStoreImpl: async () => store, fetchImpl, nowImpl: () => nowMs + 2 * 86_400_000,
  });
  const cliReading = JSON.parse(output);
  assert.deepEqual(cliReading, { ...second, readAt: new Date(nowMs + 2 * 86_400_000).toISOString(), readOn: os.hostname() });
  assert.equal(runCalls, 3);
});
