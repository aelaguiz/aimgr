import { GEMINI_API_PROVIDER } from "../core/constants.js";
import { readApiCredentialRecord } from "../coordination/redis-store.js";
import { agyProfileRef } from "../network/agy-native-route.js";

// Google has no API for a key's prepaid balance, and AI Studio's "eligible credits" can show money on a key
// Google refuses. So ask for one token and believe the answer. A refused request costs nothing.
const ASK_URL = "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent";
const ASK_BODY = JSON.stringify({ contents: [{ parts: [{ text: "hi" }] }], generationConfig: { maxOutputTokens: 1 } });
const RECHECK_MS = 30 * 60_000;

export const GEMINI_CREDIT_TEXT = Object.freeze({
  "no-credit": "no prepaid credit left",
  "billing-problem": "Google reports a billing problem",
});

export function projectGeminiCredit(value) {
  const { state, checkedAt } = value ?? {};
  if (!(state === "ok" || Object.hasOwn(GEMINI_CREDIT_TEXT, state)) || !Number.isFinite(Date.parse(checkedAt))) return null;
  return { state, checkedAt: new Date(checkedAt).toISOString() };
}

// Null means Google gave no answer about money: a busy, network or unfamiliar error says nothing about credit.
export async function askGeminiCredit(apiKey, fetchImpl = globalThis.fetch) {
  try {
    const response = await fetchImpl(ASK_URL, {
      method: "POST", body: ASK_BODY, redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "x-goog-api-key": apiKey, "content-type": "application/json" },
    });
    if (response.status === 200) return "ok";
    if (response.status === 402) return "no-credit";
    if (response.status === 403 && /billing account/i.test((await response.json())?.error?.message)) return "billing-problem";
  } catch { /* Request errors can contain the key. */ }
  return null;
}

export async function readGeminiCredits(store, keys) {
  const saved = keys.length ? await store.client.hGetAll(store.keys.geminiKeyCredit()).catch(() => ({})) : {};
  return Object.fromEntries(keys.flatMap(({ label, keyHint }) => {
    try {
      const value = JSON.parse(saved[label]);
      const credit = projectGeminiCredit(value);
      // A rotated key starts without the old key's answer.
      return credit && value.keyHint === keyHint ? [[label, credit]] : [];
    } catch { return []; }
  }));
}

// Refresh each key whose saved answer is older than okMs, or older than half an hour when Google refused it, and
// share the answers with every machine. No answer leaves the saved one in place.
export async function checkGeminiCredits(store, keys, { config, okMs = RECHECK_MS, fetchImpl, nowMs = Date.now() } = {}) {
  const credits = await readGeminiCredits(store, keys);
  await Promise.all(keys.map(async ({ label, keyHint }) => {
    const credit = credits[label];
    const age = credit ? nowMs - Date.parse(credit.checkedAt) : Infinity;
    if (age < (credit?.state === "ok" ? okMs : RECHECK_MS) || agyProfileRef(config, label) !== undefined) return;
    try {
      const record = await readApiCredentialRecord(store, { provider: GEMINI_API_PROVIDER, label });
      const state = await askGeminiCredit(record.credential.apiKey, fetchImpl);
      if (!state) return;
      credits[label] = { state, checkedAt: new Date(nowMs).toISOString() };
      await store.client.hSet(store.keys.geminiKeyCredit(), { [label]: JSON.stringify({ ...credits[label], keyHint }) });
    } catch { /* Keep what is known about this key. */ }
  }));
  return credits;
}
