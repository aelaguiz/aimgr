import { getRedisConfig } from "../../config/aimgr-config.js";
import {
  closeRedisStore,
  connectRedisStore,
  createApiCredential,
  readApiAdminStatus,
  readApiBudgetMetadata,
  REDIS_CONNECTION_POLICY_LEASED,
  updateApiBudgetCredential,
} from "../../coordination/redis-store.js";
import {
  ANTHROPIC_ADMIN_PROVIDER,
  ANTHROPIC_API_PROVIDER,
  OPENAI_ADMIN_PROVIDER,
  OPENAI_API_PROVIDER,
  GEMINI_API_PROVIDER,
} from "../../core/constants.js";
import { validateAgyLabel, isAgyLabel } from "../../credentials/agy-local.js";
import { normalizeLabel } from "../../core/normalize.js";
import { readTextFromStream } from "../../io/streams.js";
import { readAnthropicConsoleBalance, readGeminiConsoleBalances, refreshGeminiConsoleBalance } from "../../pool/console-balance.js";
import { normalizeApiBudget, normalizeApiDollars, normalizeApiScopeId, validateGeminiApiKey } from "../../providers/api-budget.js";

const USAGE = "Usage: aim keys add|rotate|budget|limit|may-go-past|browser-profile|list|remove|admin|balance ...";
const KEY_PROVIDERS = new Map([
  ["anthropic", { api: ANTHROPIC_API_PROVIDER, admin: ANTHROPIC_ADMIN_PROVIDER }],
  ["gemini", { api: GEMINI_API_PROVIDER }],
  ["openai", { api: OPENAI_API_PROVIDER, admin: OPENAI_ADMIN_PROVIDER }],
]);
const ARG_COUNTS = new Map([["add", 2], ["admin", 1], ["rotate", 1], ["budget", 2], ["limit", 2],
  ["may-go-past", 2], ["browser-profile", 2], ["list", 0], ["remove", 1], ["balance", 1]]);
const DOLLARS = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const READ_TIME = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const GRANT_DATE = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });

async function readKeyStdin(stdin) {
  if (stdin?.isTTY || typeof stdin?.[Symbol.asyncIterator] !== "function") {
    throw new Error("Pipe the API key to `aim keys` on stdin.");
  }
  return readTextFromStream(stdin);
}

function budgetFromOptions(opts, observedAt, providerApi) {
  const isOpenAi = providerApi === OPENAI_API_PROVIDER;
  const scopeType = isOpenAi ? "project" : "workspace";
  const rawScope = isOpenAi ? (opts.apiKeyProject ?? opts.apiKeyWorkspace) : opts.apiKeyWorkspace;
  const scopeId = normalizeApiScopeId(rawScope, isOpenAi ? "--project ID" : "--workspace ID");
  return normalizeApiBudget({
    dollars: opts.apiKeyBudget ?? null,
    scopeType,
    scopeId,
    startDate: opts.apiKeyStartDate,
    currency: opts.apiKeyCurrency,
    providerLimit: opts.apiKeyProviderLimit,
    providerLimitCheckedAt: opts.apiKeyProviderLimit === undefined ? null : observedAt,
    mayGoPast: opts.apiKeyMayGoPast ?? false,
  }, { now: observedAt });
}

function browserProfileName(value) {
  if (!value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw new Error("Invalid BrowserOS neo profile name.");
  return value;
}

function geminiFromOptions(opts) {
  if (["apiKeyBudget", "apiKeyProviderLimit", "apiKeyStartDate", "apiKeyMayGoPast", "apiKeyCurrency", "apiKeyWorkspace"]
    .some(option => opts[option] !== undefined)) {
    throw new Error("Gemini API keys have no AI Manager budget; specify their Google project, billing account and Google account.");
  }
  const googleAccount = opts.apiKeyGoogleAccount;
  if (typeof googleAccount !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(googleAccount)) {
    throw new Error("Missing or invalid --google-account email.");
  }
  return {
    project: normalizeApiScopeId(opts.apiKeyProject, "--project ID"),
    billingAccount: normalizeApiScopeId(opts.apiKeyBillingAccount, "--billing-account ID"),
    googleAccount,
    ...(opts.apiKeyBrowserProfile === undefined ? {} : { browserProfile: browserProfileName(opts.apiKeyBrowserProfile) }),
  };
}

async function listKeys(store, { opts, stdout }) {
  const [accounts, admin] = await Promise.all([readApiBudgetMetadata(store), readApiAdminStatus(store)]);
  const balances = await readGeminiConsoleBalances(store, accounts);
  for (const account of accounts) {
    if (account.provider === GEMINI_API_PROVIDER) account.reading = balances[account.gemini.billingAccount];
  }
  if (opts.json) {
    stdout.write(`${JSON.stringify({ accounts, admin }, null, 2)}\n`);
    return;
  }
  if (accounts.length === 0) stdout.write("No API keys configured.\n");
  for (const { provider, label, keyHint, budget, reading } of accounts) {
    if (provider === GEMINI_API_PROVIDER) {
      const spent = reading ? `${DOLLARS.format(reading.monthSpent)} spent against ${DOLLARS.format(reading.tierCap)} billing tier cap` : "spend unread";
      stdout.write(`${label} (${provider}) ${keyHint ?? ""}  ${spent}, no budget\n`);
      continue;
    }
    const spent = budget.spend ? `${DOLLARS.format(budget.spend.spent)} spent` : "spend unread";
    const budgetText = budget.dollars === null ? "no budget" : `${DOLLARS.format(budget.dollars)} budget`;
    const limit = budget.providerLimit === null ? "" : `, ${DOLLARS.format(budget.providerLimit)} provider limit`;
    const override = budget.mayGoPast ? ", may go past budget" : "";
    stdout.write(`${label} (${provider}) ${keyHint ?? ""}  ${spent}, ${budgetText}${limit}${override} since ${budget.startDate}  ${budget.scopeType} ${budget.scopeId}\n`);
  }
  for (const [provider, configured] of Object.entries(admin)) {
    stdout.write(`${provider} admin key ${configured ? "configured" : "missing"}\n`);
  }
}

async function showConsoleBalance(store, { opts, stdout, fetchImpl, nowMs }) {
  const reading = await readAnthropicConsoleBalance(store, { fetchImpl, nowMs });
  if (opts.json) {
    stdout.write(`${JSON.stringify(reading, null, 2)}\n`);
    return;
  }
  const { balance, readAt, readOn, grants } = reading;
  stdout.write(`Anthropic credit (Console): ${DOLLARS.format(balance)} left, read ${READ_TIME.format(Date.parse(readAt))} on ${readOn}\n`);
  for (const { name, remaining, granted, expiresAt } of grants) {
    const expiry = expiresAt === null ? "" : `, expires ${GRANT_DATE.format(Date.parse(expiresAt))}`;
    stdout.write(`  ${name}: ${DOLLARS.format(remaining)} of ${DOLLARS.format(granted)}${expiry}\n`);
  }
}

async function showGeminiBalance(store, { opts, stdout, fetchImpl, nowMs, setExitCode }) {
  const results = await refreshGeminiConsoleBalance(store, { fetchImpl, nowMs });
  if (opts.json) stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  else if (!results.length) stdout.write("No Gemini API keys configured.\n");
  else for (const { billingAccount, reading, error } of results) {
    const prefix = `Gemini (AI Studio, ${billingAccount}):`;
    if (reading) stdout.write(`${prefix} ${DOLLARS.format(reading.eligibleCredits)} eligible GCP credits, ${DOLLARS.format(reading.monthSpent)} of ${DOLLARS.format(reading.tierCap)} monthly billing tier cap, read ${READ_TIME.format(Date.parse(reading.readAt))} on ${reading.readOn}\n`);
    else stdout.write(`${prefix} ${error ? `read failed (${error})` : "no browser profile"}\n`);
  }
  if (results.some(({ error }) => error)) setExitCode(1);
}

export async function handleKeys(context) {
  const { positional, opts, homeDir, nowMs, stdin, stdout } = context;
  const [, action, first, second] = positional;
  if (opts.key !== undefined) throw new Error("Supply API keys through stdin.");
  if (ARG_COUNTS.get(action) !== positional.length - 2 || opts.afterDoubleDash.length
    || (opts.json && action !== "list" && action !== "balance")) {
    throw new Error(USAGE);
  }
  if (action === "balance" && !["anthropic", "gemini"].includes(first)) throw new Error("Usage: aim keys balance anthropic|gemini [--json]");
  const observedAt = new Date(nowMs).toISOString();
  const enrolling = action === "add" || action === "admin";
  const geminiAdd = action === "add" && first === "gemini";
  if (geminiAdd) validateAgyLabel(second);
  const label = action === "add" ? (geminiAdd ? second : normalizeLabel(second))
    : enrolling || action === "list" || action === "balance" ? null : (isAgyLabel(first) ? first : normalizeLabel(first));
  const providers = enrolling ? KEY_PROVIDERS.get(first) : null;
  if (enrolling && (!providers || (action === "admin" && !providers.admin))) throw new Error("Choose a supported key provider (anthropic, openai or gemini; no Gemini admin key).");
  const gemini = geminiAdd ? geminiFromOptions(opts) : undefined;
  if (!geminiAdd && opts.apiKeyBrowserProfile !== undefined) throw new Error("--browser-profile is for Gemini keys only.");
  if (!geminiAdd && (opts.apiKeyBillingAccount !== undefined || opts.apiKeyGoogleAccount !== undefined)) {
    throw new Error("--billing-account and --google-account are for Gemini keys only.");
  }
  const budget = action === "add" && !geminiAdd ? budgetFromOptions(opts, observedAt, providers.api) : undefined;
  let value = second;
  if (action === "budget") value = second === "none" ? null : normalizeApiDollars(second);
  if (action === "browser-profile") value = second === "none" ? null : browserProfileName(second);
  if (action === "limit") value = second === "none" ? null : normalizeApiDollars(second, "Provider limit");
  if (action === "may-go-past") {
    if (second !== "on" && second !== "off") throw new Error("May go past budget must be on or off.");
    value = second === "on";
  }

  const { redis } = getRedisConfig({ homeDir });
  const apiKey = enrolling || action === "rotate" ? await readKeyStdin(stdin) : null;
  if (geminiAdd) await validateGeminiApiKey(apiKey, context.fetchImpl);
  // Reading the Console through the browser leaves Redis idle past the one-shot socket timeout.
  const store = await (context.connectRedisStoreImpl ?? connectRedisStore)(
    action === "balance" ? { ...redis, connectionPolicy: REDIS_CONNECTION_POLICY_LEASED } : redis);
  try {
    if (action === "list") return await listKeys(store, context);
    if (action === "balance") return await (first === "gemini" ? showGeminiBalance : showConsoleBalance)(store, context);
    if (enrolling) {
      const provider = action === "add" ? providers.api : providers.admin;
      const result = await createApiCredential(store, { provider, label, apiKey, budget, gemini, observedAt });
      if (result.code === "duplicate_label") throw new Error(`Label ${label} is already in use.`);
      if (result.code === "duplicate_project") throw new Error("A Gemini API key is already enrolled for this Google project.");
      if (!result.ok) throw new Error("Could not save the API key.");
      stdout.write(action === "add" ? `Added API key ${label}.\n` : `Configured the ${first} admin key.\n`);
      return;
    }
    const matches = (await readApiBudgetMetadata(store)).filter((record) => record.label === label);
    if (matches.length !== 1) throw new Error(matches.length ? `API key label ${label} is ambiguous.` : `No API key named ${label}.`);
    const [{ provider, createdAt }] = matches;
    if (provider === GEMINI_API_PROVIDER && action === "rotate") await validateGeminiApiKey(apiKey, context.fetchImpl);
    const result = await updateApiBudgetCredential(store, {
      provider, label, createdAt, action, value: action === "rotate" ? apiKey : value, observedAt,
    });
    if (!result.ok) throw new Error(`API key ${label} changed while saving. Run the command again.`);
    stdout.write(action === "remove" ? `Removed API key ${label}.\n` : `Updated API key ${label}.\n`);
  } finally {
    await closeRedisStore(store);
  }
}
