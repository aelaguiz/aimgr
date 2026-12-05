import { getRedisConfig } from "../../config/aimgr-config.js";
import {
  closeRedisStore,
  connectRedisStore,
  createApiCredential,
  readApiAdminStatus,
  readApiBudgetMetadata,
  updateApiBudgetCredential,
} from "../../coordination/redis-store.js";
import {
  ANTHROPIC_ADMIN_PROVIDER,
  ANTHROPIC_API_PROVIDER,
  OPENAI_ADMIN_PROVIDER,
  OPENAI_API_PROVIDER,
} from "../../core/constants.js";
import { normalizeLabel } from "../../core/normalize.js";
import { readTextFromStream } from "../../io/streams.js";
import { normalizeApiBudget, normalizeApiDollars, normalizeApiScopeId } from "../../providers/api-budget.js";

const USAGE = "Usage: aim keys add|rotate|budget|limit|may-go-past|list|remove|admin ...";
const KEY_PROVIDERS = new Map([
  ["anthropic", { api: ANTHROPIC_API_PROVIDER, admin: ANTHROPIC_ADMIN_PROVIDER }],
  ["openai", { api: OPENAI_API_PROVIDER, admin: OPENAI_ADMIN_PROVIDER }],
]);
const ARG_COUNTS = new Map([["add", 2], ["admin", 1], ["rotate", 1], ["budget", 2], ["limit", 2],
  ["may-go-past", 2], ["list", 0], ["remove", 1]]);
const DOLLARS = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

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
    dollars: opts.apiKeyBudget,
    scopeType,
    scopeId,
    startDate: opts.apiKeyStartDate,
    currency: opts.apiKeyCurrency,
    providerLimit: opts.apiKeyProviderLimit,
    providerLimitCheckedAt: opts.apiKeyProviderLimit === undefined ? null : observedAt,
    mayGoPast: opts.apiKeyMayGoPast ?? false,
  }, { now: observedAt });
}

async function listKeys(store, { opts, stdout }) {
  const [accounts, admin] = await Promise.all([readApiBudgetMetadata(store), readApiAdminStatus(store)]);
  if (opts.json) {
    stdout.write(`${JSON.stringify({ accounts, admin }, null, 2)}\n`);
    return;
  }
  if (accounts.length === 0) stdout.write("No API keys configured.\n");
  for (const { provider, label, keyHint, budget } of accounts) {
    const spent = budget.spend ? `${DOLLARS.format(budget.spend.spent)} spent` : "spend unread";
    const limit = budget.providerLimit === null ? "" : `, ${DOLLARS.format(budget.providerLimit)} provider limit`;
    const override = budget.mayGoPast ? ", may go past budget" : "";
    stdout.write(`${label} (${provider}) ${keyHint ?? ""}  ${spent}, ${DOLLARS.format(budget.dollars)} budget${limit}${override} since ${budget.startDate}  ${budget.scopeType} ${budget.scopeId}\n`);
  }
  for (const [provider, configured] of Object.entries(admin)) {
    stdout.write(`${provider} admin key ${configured ? "configured" : "missing"}\n`);
  }
}

export async function handleKeys(context) {
  const { positional, opts, homeDir, nowMs, stdin, stdout } = context;
  const [, action, first, second] = positional;
  if (opts.key !== undefined) throw new Error("Supply API keys through stdin.");
  if (ARG_COUNTS.get(action) !== positional.length - 2 || opts.afterDoubleDash.length || (opts.json && action !== "list")) {
    throw new Error(USAGE);
  }
  const observedAt = new Date(nowMs).toISOString();
  const enrolling = action === "add" || action === "admin";
  const label = action === "add" ? normalizeLabel(second) : enrolling || action === "list" ? null : normalizeLabel(first);
  const providers = enrolling ? KEY_PROVIDERS.get(first) : null;
  if (enrolling && !providers) throw new Error("Choose the anthropic or openai key provider.");
  const budget = action === "add" ? budgetFromOptions(opts, observedAt, providers.api) : undefined;
  let value = second;
  if (action === "budget") value = normalizeApiDollars(second);
  if (action === "limit") value = second === "none" ? null : normalizeApiDollars(second, "Provider limit");
  if (action === "may-go-past") {
    if (second !== "on" && second !== "off") throw new Error("May go past budget must be on or off.");
    value = second === "on";
  }

  const { redis } = getRedisConfig({ homeDir });
  const apiKey = enrolling || action === "rotate" ? await readKeyStdin(stdin) : null;
  const store = await (context.connectRedisStoreImpl ?? connectRedisStore)(redis);
  try {
    if (action === "list") return await listKeys(store, context);
    if (enrolling) {
      const provider = action === "add" ? providers.api : providers.admin;
      const result = await createApiCredential(store, { provider, label, apiKey, budget, observedAt });
      if (result.code === "duplicate_label") throw new Error(`Label ${label} is already in use.`);
      if (!result.ok) throw new Error("Could not save the API key.");
      stdout.write(action === "add" ? `Added API key ${label}.\n` : `Configured the ${first} admin key.\n`);
      return;
    }
    const matches = (await readApiBudgetMetadata(store)).filter((record) => record.label === label);
    if (matches.length !== 1) throw new Error(matches.length ? `API key label ${label} is ambiguous.` : `No API key named ${label}.`);
    const [{ provider, createdAt }] = matches;
    const result = await updateApiBudgetCredential(store, {
      provider, label, createdAt, action, value: action === "rotate" ? apiKey : value, observedAt,
    });
    if (!result.ok) throw new Error(`API key ${label} changed while saving. Run the command again.`);
    stdout.write(action === "remove" ? `Removed API key ${label}.\n` : `Updated API key ${label}.\n`);
  } finally {
    await closeRedisStore(store);
  }
}
