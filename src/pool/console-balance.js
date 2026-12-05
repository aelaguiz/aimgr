import os from "node:os";
import { readApiCredentialRecord } from "../coordination/redis-store.js";
import { ANTHROPIC_ADMIN_PROVIDER } from "../core/constants.js";
import { isObject } from "../core/normalize.js";
import { API_ADMIN_LABEL, normalizeApiKey } from "../providers/api-budget.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MCP_PROTOCOL_VERSION = "2025-06-18";
const NEO_ERROR = "BrowserOS neo could not read the Anthropic Console.";
const BALANCE_ERROR = "The Anthropic Console did not return a credit balance; check that BrowserOS neo's Work profile is signed in to platform.claude.com.";

const isAmount = (value) => Number.isFinite(value) && value >= 0;
const isCents = (value) => Number.isInteger(value) && value >= 0;
const isTimestamp = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
const isText = (value) => typeof value === "string" && value.trim() && !/[\x00-\x1f\x7f]/.test(value);

// Allowlist the reading for Redis status and machine reports.
export function projectConsoleBalance(value) {
  if (!isObject(value)) return null;
  const { provider, organizationId, organizationName, balance, currency, grants, readAt, readOn } = value;
  if (provider !== "anthropic" || typeof organizationId !== "string" || !UUID.test(organizationId)
    || !isText(organizationName) || !isAmount(balance) || currency !== "USD"
    || !Array.isArray(grants) || !isTimestamp(readAt) || !isText(readOn)) return null;
  const projectedGrants = [];
  for (const grant of grants) {
    const { name, remaining, granted, expiresAt } = grant ?? {};
    if (!isText(name) || !isAmount(remaining) || !isAmount(granted)
      || (expiresAt !== null && !isTimestamp(expiresAt))) return null;
    projectedGrants.push({ name, remaining, granted, expiresAt });
  }
  return { provider, organizationId, organizationName, balance, currency, grants: projectedGrants,
    readAt: new Date(readAt).toISOString(), readOn };
}

export async function readConsoleBalance(store) {
  const raw = await store.client.get(store.keys.apiConsoleBalance());
  try { return projectConsoleBalance(JSON.parse(raw)); }
  catch { return null; }
}

async function readOrganization(store, fetchImpl) {
  const admin = await readApiCredentialRecord(store, { provider: ANTHROPIC_ADMIN_PROVIDER, label: API_ADMIN_LABEL });
  if (!admin?.credential?.apiKey) {
    throw new Error("Anthropic credit balance requires an admin key. Store it with `aim keys admin anthropic`.");
  }
  const adminKey = normalizeApiKey(admin.credential.apiKey, ANTHROPIC_ADMIN_PROVIDER);
  try {
    const response = await fetchImpl("https://api.anthropic.com/v1/organizations/me", {
      headers: { "x-api-key": adminKey, "anthropic-version": "2023-06-01" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) {
      const organization = await response.json();
      if (typeof organization?.id === "string" && UUID.test(organization.id) && isText(organization.name)) {
        return { organizationId: organization.id, organizationName: organization.name };
      }
    }
  } catch {
    // Do not relay response bodies or request errors that may contain the admin key.
  }
  throw new Error("Could not read the Anthropic organization from the Admin API.");
}

async function readRpcResult(response, id) {
  let message;
  if (response.headers.get("content-type")?.startsWith("text/event-stream")) {
    for (const line of (await response.text()).split(/\r?\n/)) {
      if (!line.startsWith("data:") || !line.slice(5).trim()) continue;
      const event = JSON.parse(line.slice(5));
      if (event?.id === id) {
        message = event;
        break;
      }
    }
  } else {
    message = await response.json();
  }
  if (message?.id !== id || !message.result || message.error) throw new Error(NEO_ERROR);
  return message.result;
}

async function readConsolePage(mcpUrl, fetchImpl, organizationId) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const request = (method, body, timeoutMs = 15_000) => fetchImpl(mcpUrl, {
    method, headers: { ...headers }, redirect: "error", signal: AbortSignal.timeout(timeoutMs), body,
  });
  const post = async (message, timeoutMs) => {
    const response = await request("POST", JSON.stringify({ jsonrpc: "2.0", ...message }), timeoutMs);
    if (!response.ok) throw new Error(NEO_ERROR);
    return response;
  };
  const url = `https://platform.claude.com/api/organizations/${organizationId}/prepaid/credits`;
  const code = `const p = await browser.open(${JSON.stringify(url)}); try { return await p.read(); } finally { await p.close(); }`;
  try {
    const initialized = await post({ id: 1, method: "initialize", params: {
      protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "aimgr", version: "1" },
    } });
    const sessionId = initialized.headers.get("mcp-session-id");
    if (!sessionId) throw new Error(NEO_ERROR);
    headers["Mcp-Session-Id"] = sessionId;
    headers["MCP-Protocol-Version"] = MCP_PROTOCOL_VERSION;
    await readRpcResult(initialized, 1);
    await post({ method: "notifications/initialized" });
    // Opening and reading the page took about 10 seconds on the M5; neo allows a run 60.
    const response = await post({ id: 2, method: "tools/call", params: { name: "run", arguments: { code } } }, 60_000);
    const { isError, structuredContent } = await readRpcResult(response, 2);
    if (isError === true || structuredContent?.ok !== true) throw new Error(NEO_ERROR);
    return structuredContent.value;
  } catch {
    throw new Error(NEO_ERROR);
  } finally {
    if (headers["Mcp-Session-Id"]) {
      try { await request("DELETE"); } catch { /* Session cleanup is best effort. */ }
    }
  }
}

function parseConsoleCredits(text) {
  try {
    const lines = text.split(/\r?\n/);
    const start = lines.indexOf("```");
    const end = lines.indexOf("```", start + 1);
    if (start < 0 || end < 0) throw new Error(BALANCE_ERROR);
    const { amount, currency, promo_tranches = [], tranches = [] } = JSON.parse(lines.slice(start + 1, end).join("\n"));
    if (!isCents(amount) || currency !== "USD") throw new Error(BALANCE_ERROR);
    const grants = [
      ...promo_tranches.map((tranche) => readGrant(tranche, "Promotional credit")),
      ...tranches.map((tranche) => readGrant(tranche, "Purchased credit")),
    ];
    return { balance: amount / 100, currency, grants };
  } catch {
    throw new Error(BALANCE_ERROR);
  }
}

function readGrant(tranche, defaultName) {
  const { name, remaining_amount_minor_units, granted_amount_minor_units, shown_expires_at, expires_at } = tranche;
  if (!isCents(remaining_amount_minor_units) || !isCents(granted_amount_minor_units)) throw new Error(BALANCE_ERROR);
  return {
    name: name ?? defaultName,
    remaining: remaining_amount_minor_units / 100,
    granted: granted_amount_minor_units / 100,
    expiresAt: shown_expires_at ?? expires_at ?? null,
  };
}

export async function readAnthropicConsoleBalance(store, {
  mcpUrl = process.env.AIM_BROWSEROS_MCP_URL || "http://127.0.0.1:9010/mcp",
  fetchImpl = globalThis.fetch, nowMs = Date.now(), hostname = os.hostname(),
} = {}) {
  const organization = await readOrganization(store, fetchImpl);
  const text = await readConsolePage(mcpUrl, fetchImpl, organization.organizationId);
  const credits = parseConsoleCredits(text);
  const reading = projectConsoleBalance({
    provider: "anthropic", ...organization, ...credits, readAt: new Date(nowMs).toISOString(), readOn: hostname,
  });
  if (!reading) throw new Error(BALANCE_ERROR);
  await store.client.set(store.keys.apiConsoleBalance(), JSON.stringify(reading));
  return reading;
}
