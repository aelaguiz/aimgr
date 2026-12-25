import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import test from "node:test";
import { InitializeRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { buildRedisKeys, createApiCredential, readApiCredentialRecord } from "../../src/coordination/redis-store.js";
import { ANTHROPIC_ADMIN_PROVIDER } from "../../src/core/constants.js";
import { readAnthropicConsoleBalance, readConsoleBalance, parseGeminiBilling, parseGeminiSpend, refreshGeminiConsoleBalance, readGeminiConsoleBalance } from "../../src/pool/console-balance.js";
import { runCli, runCliWithExitCode } from "../helpers/cli-runner.js";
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

// neo 0.0.116 has one tool, run: a script over Playwright's context and neo, answered as JSON text and then neo's own notes.
async function answerRun({ name, arguments: args }, { context, neo }) {
  assert.equal(name, "run");
  try {
    const value = await new Function("context", "neo", "return (async () => {" + args.code + "\n})()")(context, neo);
    return { content: [{ type: "text", text: JSON.stringify(value, null, 2) + "\nconsole:\nTip: a note from neo" }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error.message }] };
  }
}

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
    let closed = false;
    const context = { async newPage() {
      return {
        async goto(url) { assert.equal(url, `https://platform.claude.com/api/organizations/${ORG_ID}/prepaid/credits`); },
        async evaluate(fn) {
          assert.equal(fn.toString(), "() => document.body.innerText");
          return page;
        },
        async close() { closed = true; },
      };
    } };
    const result = await answerRun(message.params, { context });
    assert.ok(closed);
    return rpc(2, runResult ?? result);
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
  const page = '{"amount":0,"currency":"USD","tranches":[{"name":null,"remaining_amount_minor_units":0,"granted_amount_minor_units":500,"expires_at":null}]}';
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
    [{ page: '{"amount":"100","currency":"USD","error":"PRIVATE_PAGE"}' }, balanceError],
    [{ runResult: { isError: true, content: [{ type: "text", text: "PRIVATE_PAGE" }] } }, neoError],
    [{ runResult: { content: [{ type: "text", text: "PRIVATE_PAGE" }] } }, neoError],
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

const GEMINI_NOW = Date.parse("2026-12-11T00:00:00.000Z");
const geminiReading = (nowMs, monthSpent, tierCap = 500, eligibleCredits = 1234.56) => ({
  provider: "gemini", tier: "Paid 1", tierCap, eligibleCredits, monthSpent, currency: "USD",
  readAt: new Date(nowMs).toISOString(), readOn: "fixture-machine",
});

async function geminiFixture(t, keys, { failedProfile, closedProfile, movedProfile } = {}) {
  const store = { client: new FakeRedisClient(), keys: buildRedisKeys("aimgr:test:gemini-console") };
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake.invalid:6379" } } });
  for (const [label, billingAccount, browserProfile, googleAccount = label + "@example.test"] of keys) {
    await createApiCredential(store, { provider: "gemini-api", label, apiKey: "AIza-synthetic-console-1234",
      gemini: { project: "fixture-" + label, billingAccount, googleAccount, browserProfile } });
  }

  const calls = [], opened = [], closed = [];
  const sessions = new Map();
  let nowMs = GEMINI_NOW;
  function page(profile) {
    let current;
    return {
      async goto(url) {
        current = url;
        opened.push([profile, url]);
      },
      async evaluate(fn) {
        assert.equal(fn.toString(), "() => document.body.innerText");
        const url = new URL(current);
        if (url.pathname === "/billing") {
          return url.searchParams.get("billing") === "billing-two"
            ? "$75 eligible GCP credits\nPaid 1 · $250 Billing Account Tier Cap"
            : "$1,234.56 eligible GCP credits\nPaid 1 · $500 Billing Account Tier Cap";
        }
        const first = url.searchParams.get("project") === "fixture-one";
        const spent = first ? 10 : 20;
        return "Monthly spend capExperimental\nSet spend cap\n$" + (spent + (nowMs > GEMINI_NOW ? 4 : 0)) + "\n/\n-";
      },
      async close() { closed.push(profile); },
    };
  }
  const fetchImpl = async (url, { method, headers, body }) => {
    assert.equal(url, MCP_URL);
    const sessionId = headers["Mcp-Session-Id"];
    if (method === "DELETE") {
      calls.push([sessionId, "DELETE"]);
      assert.ok(sessions.delete(sessionId));
      return new Response(null, { status: 202 });
    }
    const rpc = JSON.parse(body);
    const reply = (result, headers) => Response.json({ jsonrpc: "2.0", id: rpc.id, result }, { headers });
    if (rpc.method === "initialize") {
      assert.equal(sessionId, undefined);
      const id = String(calls.length);
      sessions.set(id, {});
      calls.push([id, "initialize"]);
      return reply({}, { "mcp-session-id": id });
    }
    const session = sessions.get(sessionId);
    assert.ok(session);
    if (rpc.method === "notifications/initialized") {
      calls.push([sessionId, rpc.method]);
      return new Response(null, { status: 202 });
    }
    const log = (what, detail = null) => calls.push([sessionId, what, detail]);
    // A selection takes effect from the next run.
    session.binding = session.selected;
    const placed = () => {
      if (!session.loaded) throw new Error("profile_not_loaded");
    };
    const neo = {
      async selectProfile({ name }) {
        log("selectProfile", name);
        if (name === failedProfile) throw new Error("profile_not_found: PRIVATE_NAME");
        session.selected = { name, browserProfileId: "profile-" + name };
        session.loaded = name !== closedProfile;
      },
      async getProfile() {
        return movedProfile && session.windowsChecked ? { bound: true, binding: { name: "Work", browserProfileId: "profile-Work" } }
          : { bound: !!session.binding, binding: session.binding, status: { error: null } };
      },
      async listWindows() {
        session.windowsChecked = true;
        placed();
        return { windows: [{ windowId: 7 }] };
      },
      async loadProfile(id) {
        assert.equal(id, session.binding.browserProfileId);
        log("loadProfile", session.binding.name);
        session.loaded = true;
      },
      async openWindow() {
        placed();
        log("openWindow");
        session.opened = true;
        return { window: { windowId: 9 } };
      },
      async closeWindow(id) { log("closeWindow", id); },
    };
    const context = { pages: () => (session.opened ? [page(session.binding.name)] : []), async newPage() {
      assert.ok(!session.opened, "a new window's first page goes in its starting tab");
      placed();
      return page(session.binding.name);
    } };
    return reply(await answerRun(rpc.params, { context, neo }));
  };
  return { store, calls, opened, closed,
    read: (time = GEMINI_NOW) => {
      nowMs = time;
      return refreshGeminiConsoleBalance(store, { nowMs, fetchImpl, hostname: "fixture-machine", mcpUrl: MCP_URL });
    },
    cli: (...args) => runCliWithExitCode(["keys", "balance", "gemini", "--home", homeDir, ...args], {
      connectRedisStoreImpl: async () => store, fetchImpl, nowImpl: () => nowMs,
    }),
  };
}

test("Gemini reads two billing accounts in their own BrowserOS profiles", async t => {
  const { store, calls, opened, closed, read, cli } = await geminiFixture(t, [
    ["one", "billing-one", "Owner One"],
    ["two", "billing-two", "Owner Two"],
  ], { closedProfile: "Owner Two" });
  const one = geminiReading(GEMINI_NOW, 10);
  const two = geminiReading(GEMINI_NOW, 20, 250, 75);
  assert.deepEqual(await read(), [{ billingAccount: "billing-one", reading: one }, { billingAccount: "billing-two", reading: two }]);
  assert.deepEqual(calls.filter(call => call.length === 3), [
    ["0", "selectProfile", "Owner One"],
    ["4", "selectProfile", "Owner Two"],
    ["4", "loadProfile", "Owner Two"],
    ["4", "openWindow", null],
    ["4", "closeWindow", 9],
  ]);
  assert.deepEqual(opened.map(([profile, url]) => [profile, decodeURIComponent(new URL(url).search)]), [
    ["Owner One", "?billing=billing-one&authuser=one@example.test"],
    ["Owner One", "?project=fixture-one&authuser=one@example.test"],
    ["Owner Two", "?billing=billing-two&authuser=two@example.test"],
    ["Owner Two", "?project=fixture-two&authuser=two@example.test"],
  ]);
  assert.deepEqual(closed, ["Owner One"]);
  assert.deepEqual(JSON.parse(await store.client.get("aimgr:test:gemini-console:api-console-balance:gemini:billing-one")), one);
  assert.deepEqual(await readGeminiConsoleBalance(store, "billing-two"), two);
  for (const label of ["one", "two"]) {
    const record = await readApiCredentialRecord(store, { provider: "gemini-api", label });
    const expected = label === "one" ? one : two;
    assert.deepEqual(record.reading, expected);
    assert.equal(record.projectSpend.spent, expected.monthSpent);
  }
  assert.equal(await store.client.get(store.keys.apiConsoleBalance("gemini")), null);
  const json = await cli("--json");
  assert.equal(json.exitCode, 0);
  assert.deepEqual(JSON.parse(json.stdout), [
    { billingAccount: "billing-one", reading: { ...one, readOn: os.hostname() } },
    { billingAccount: "billing-two", reading: { ...two, readOn: os.hostname() } },
  ]);
});

test("Gemini reads one billing account's projects using a configured login and retains spend pace", async t => {
  const { store, opened, calls, read } = await geminiFixture(t, [
    ["one", "billing-one"],
    ["two", "billing-one", "Owner Two"],
  ]);
  const [first] = await read();
  assert.deepEqual(first.reading, geminiReading(GEMINI_NOW, 30));
  assert.equal(opened.length, 3);
  assert.ok(opened.every(([profile, url]) => profile === "Owner Two"
    && new URL(url).searchParams.get("authuser") === "two@example.test"));
  const [second] = await read(GEMINI_NOW + 86_400_000);
  assert.equal(second.reading.monthSpent, 38);
  const one = await readApiCredentialRecord(store, { provider: "gemini-api", label: "one" });
  assert.equal(one.projectSpend.spent, 14);
  assert.equal(one.projectSpend.spendPerDay, 4);
  assert.equal(one.projectSpend.spentLast24h, 4);
});

test("Gemini skips an unconfigured billing account without any MCP calls", async t => {
  const { store, calls, read, cli } = await geminiFixture(t, [["one", "billing-one"]]);
  assert.deepEqual(await read(), [{ billingAccount: "billing-one", reading: null, skipped: "no browser profile" }]);
  assert.equal(await readGeminiConsoleBalance(store, "billing-one"), null);
  assert.deepEqual(await cli(), { stdout: "Gemini (AI Studio, billing-one): no browser profile\n", exitCode: 0 });
  assert.deepEqual(calls, []);
});

test("a Gemini binding failure and a profile conflict leave other billing accounts readable", async t => {
  const { store, calls, opened, cli } = await geminiFixture(t, [
    ["one", "billing-one", "Missing Profile"],
    ["two", "billing-two", "Owner Two"],
    ["three", "billing-three", "Owner Three"],
    ["four", "billing-three", "Owner Four"],
  ], { failedProfile: "Missing Profile" });
  const output = await cli();
  assert.equal(output.exitCode, 1);
  assert.match(output.stdout, /Gemini \(AI Studio, billing-one\): read failed \(Could not prepare BrowserOS neo profile "Missing Profile"\.\)/);
  assert.match(output.stdout, /Gemini \(AI Studio, billing-two\): \$75\.00 eligible GCP credits, \$20\.00 of \$250\.00/);
  assert.match(output.stdout, /Gemini \(AI Studio, billing-three\): read failed \(Keys name different BrowserOS neo profiles\.\)/);
  assert.equal(output.stdout.trim().split("\n").length, 3);
  assert.deepEqual(calls.filter(call => call[0] === "0").map(call => call[1]),
    ["initialize", "notifications/initialized", "selectProfile", "DELETE"]);
  assert.deepEqual(opened.map(([profile]) => profile), ["Owner Two", "Owner Two"]);
  assert.equal(await readGeminiConsoleBalance(store, "billing-one"), null);
  assert.equal((await readGeminiConsoleBalance(store, "billing-two")).monthSpent, 20);
  assert.equal(await readGeminiConsoleBalance(store, "billing-three"), null);
});

test("a session that lands in another profile opens nothing", async t => {
  const { opened, read } = await geminiFixture(t, [["one", "billing-one", "Owner One"]], { movedProfile: true });
  const [{ reading, error }] = await read();
  assert.equal(reading, null);
  assert.match(error, /AI Studio did not return/);
  assert.deepEqual(opened, []);
});
