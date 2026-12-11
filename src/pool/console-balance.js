import os from "node:os";
import { readApiCredentialRecord, readApiBudgetMetadata, writeGeminiReading } from "../coordination/redis-store.js";
import { ANTHROPIC_ADMIN_PROVIDER, GEMINI_API_PROVIDER } from "../core/constants.js";
import { isObject } from "../core/normalize.js";
import { API_ADMIN_LABEL, normalizeApiKey } from "../providers/api-budget.js";
import { readGeminiSpend } from "./budget-spend.js";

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

async function runBrowserCode(mcpUrl, fetchImpl, code, errorMessage = NEO_ERROR) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const request = (method, body, timeoutMs = 15_000) => fetchImpl(mcpUrl, {
    method, headers: { ...headers }, redirect: "error", signal: AbortSignal.timeout(timeoutMs), body,
  });
  const post = async (message, timeoutMs) => {
    const response = await request("POST", JSON.stringify({ jsonrpc: "2.0", ...message }), timeoutMs);
    if (!response.ok) throw new Error(NEO_ERROR);
    return response;
  };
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
    throw new Error(errorMessage);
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
  const url = `https://platform.claude.com/api/organizations/${organization.organizationId}/prepaid/credits`;
  const code = `const p = await browser.open(${JSON.stringify(url)}); try { return await p.read(); } finally { await p.close(); }`;
  const text = await runBrowserCode(mcpUrl, fetchImpl, code);
  const credits = parseConsoleCredits(text);
  const reading = projectConsoleBalance({
    provider: "anthropic", ...organization, ...credits, readAt: new Date(nowMs).toISOString(), readOn: hostname,
  });
  if (!reading) throw new Error(BALANCE_ERROR);
  await store.client.set(store.keys.apiConsoleBalance(), JSON.stringify(reading));
  return reading;
}

const GEMINI_READ_ERROR = "AI Studio did not return Gemini spend and billing tier; check the enrolled Google account in BrowserOS neo.";
const DOLLAR_AMOUNT = "\\$([\\d,]+(?:\\.\\d{1,2})?)";
const dollars = value => Number(value.replaceAll(",", ""));
const BILLING_READY = /eligible GCP credits[\s\S]*Billing Account Tier Cap/;
const SPEND_READY = /Monthly spend cap(?:Experimental)?\s+Set spend cap\s+\$\d/;

export function parseGeminiBilling(text) {
  const credits = new RegExp(DOLLAR_AMOUNT + "\\s+eligible GCP credits").exec(text);
  const tier = new RegExp("(Paid \\d+)\\s*·\\s*" + DOLLAR_AMOUNT + "\\s+Billing Account Tier Cap").exec(text);
  if (!credits || !tier) throw new Error(GEMINI_READ_ERROR);
  return { tier: tier[1], tierCap: dollars(tier[2]), eligibleCredits: dollars(credits[1]) };
}

export function parseGeminiSpend(text) {
  const spend = new RegExp("Monthly spend cap(?:Experimental)?\\s+Set spend cap\\s+" + DOLLAR_AMOUNT
    + "\\s*/\\s*(?:-|" + DOLLAR_AMOUNT + ")").exec(text);
  if (!spend) throw new Error(GEMINI_READ_ERROR);
  return { spent: dollars(spend[1]), projectCap: spend[2] === undefined ? null : dollars(spend[2]) };
}

export function projectGeminiReading(value) {
  const { provider, tier, tierCap, eligibleCredits, monthSpent, currency, readAt, readOn } = value ?? {};
  if (provider !== "gemini" || typeof tier !== "string" || !/^Paid \d+$/.test(tier) || !isAmount(tierCap) || tierCap === 0
    || !isAmount(eligibleCredits) || !isAmount(monthSpent) || currency !== "USD"
    || !isTimestamp(readAt) || !isText(readOn)) return null;
  return { provider, tier, tierCap, eligibleCredits, monthSpent, currency,
    readAt: new Date(readAt).toISOString(), readOn };
}

export async function readGeminiConsoleBalance(store) {
  const raw = await store.client.get(store.keys.apiConsoleBalance("gemini"));
  try { return projectGeminiReading(JSON.parse(raw)); }
  catch { return null; }
}

function studioUrl(page, field, value, googleAccount) {
  const url = new URL(`https://aistudio.google.com/${page}`);
  url.searchParams.set(field, value);
  url.searchParams.set("authuser", googleAccount);
  return url.toString();
}

export async function refreshGeminiConsoleBalance(store, {
  mcpUrl = process.env.AIM_BROWSEROS_MCP_URL || "http://127.0.0.1:9010/mcp",
  fetchImpl = globalThis.fetch, nowMs = Date.now(), hostname = os.hostname(),
} = {}) {
  const keys = (await readApiBudgetMetadata(store)).filter(key => key.provider === GEMINI_API_PROVIDER);
  if (!keys.length) return null;
  const { billingAccount, googleAccount } = keys[0].gemini;
  // A console reading describes one billing account, not a sum of unrelated
  // tier caps and credits.
  if (keys.some(key => key.gemini.billingAccount !== billingAccount)) {
    throw new Error("Gemini console balance requires enrolled projects on the same billing account.");
  }
  const urls = [
    [studioUrl("billing", "billing", billingAccount, googleAccount), BILLING_READY.source],
    // The spend cap's label renders before its dollar figure, so wait for the figure.
    ...keys.map(({ gemini }) => [studioUrl("spend", "project", gemini.project, gemini.googleAccount), SPEND_READY.source]),
  ];
  const code = `const results = []; for (const [url, ready] of ${JSON.stringify(urls)}) {
    const page = await browser.open(url);
    try {
      const deadline = Date.now() + 20000;
      let text;
      do {
        text = (await page.evaluateInPage(() => document.body.innerText)).value;
        if (new RegExp(ready).test(text)) break;
        await new Promise(resolve => setTimeout(resolve, 200));
      } while (Date.now() < deadline);
      results.push(text);
    } finally { await page.close(); }
  } return results;`;
  const [billingText, ...spendTexts] = await runBrowserCode(mcpUrl, fetchImpl, code, GEMINI_READ_ERROR);
  const billing = parseGeminiBilling(billingText);
  const projects = keys.map((_, index) => parseGeminiSpend(spendTexts[index]));
  const readAt = new Date(nowMs).toISOString();
  const monthSpent = Math.round(projects.reduce((sum, project) => sum + project.spent, 0) * 100) / 100;
  const reading = projectGeminiReading({ provider: "gemini", ...billing, monthSpent,
    currency: "USD", readAt, readOn: hostname });
  if (!reading) throw new Error(GEMINI_READ_ERROR);
  for (const [index, key] of keys.entries()) {
    const projectSpend = readGeminiSpend(projects[index], key.projectSpend, readAt);
    const result = await writeGeminiReading(store, { label: key.label, createdAt: key.createdAt, reading, projectSpend });
    if (!result.ok) throw new Error("A Gemini API key changed while reading AI Studio.");
  }
  await store.client.set(store.keys.apiConsoleBalance("gemini"), JSON.stringify(reading));
  return reading;
}
