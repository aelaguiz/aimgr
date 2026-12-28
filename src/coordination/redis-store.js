import { assertClaudeCredentialExportable } from "../credentials/claude-local.js";
import { createClient } from "redis";
import {
  normalizeCredentialRecord,
  normalizeKeyPrefix,
  normalizeMetaRecord,
} from "./records.js";
import { validateAgyLabel } from "../credentials/agy-local.js";
import { normalizeLabel, normalizeProviderId } from "../core/normalize.js";
import {
  ANTHROPIC_ADMIN_PROVIDER,
  ANTHROPIC_PROVIDER,
  API_ADMIN_PROVIDERS,
  API_BUDGET_PROVIDERS,
  GEMINI_API_PROVIDER,
  OPENAI_ADMIN_PROVIDER,
  OPENAI_CODEX_PROVIDER,
} from "../core/constants.js";
import {
  API_ADMIN_LABEL,
  apiKeyHint,
  buildApiKeyFingerprint,
  normalizeApiBudget,
  normalizeApiBudgetSpend,
  normalizeApiDollars,
  normalizeApiKey,
} from "../providers/api-budget.js";

const API_KEY_PROVIDERS = [...API_BUDGET_PROVIDERS, ...API_ADMIN_PROVIDERS];

export function buildRedisKeys(keyPrefix) {
  const prefix = normalizeKeyPrefix(keyPrefix);
  return {
    prefix,
    meta: () => `${prefix}meta`,
    credentials: () => `${prefix}credentials`,
    credentialsByProvider: (provider) => `${prefix}credentialsByProvider:${provider}`,
    credential: ({ provider, label }) => `${prefix}credential:${provider}:${label}`,
    accountNotes: () => `${prefix}accountNotes`,
    accountNote: ({ provider, label }) => `${prefix}accountNote:${provider}:${label}`,
    poolUsage: ({ pool, label }) => `${prefix}poolUsage:${pool}:${label}`,
    workLaunch: (digest) => `${prefix}workLaunch:${digest}`,
    apiConsoleBalance: (provider = "anthropic") => `${prefix}api-console-balance:${provider}`,
    geminiConsoleBalance: (billingAccount) => `${prefix}api-console-balance:gemini:${billingAccount}`,
    geminiKeyCredit: () => `${prefix}gemini-key-credit`,
    apiSpendRead: ({ provider, label, window }) => `${prefix}api-spend-read:${provider}:${label}:${window}`,
    apiSpendHold: ({ provider, label }) => `${prefix}api-spend-hold:${provider}:${label}`,
    agyPlanTiers: () => `${prefix}agy:planTiers`,
    agyAccountLabels: () => `${prefix}agy:accountLabels`,
  };
}

export const REDIS_CONNECTION_POLICY_OBSERVE = "observe";
export const REDIS_CONNECTION_POLICY_ONE_SHOT = "one-shot";
export const REDIS_CONNECTION_POLICY_LEASED = "leased";

const REDIS_CONNECTION_POLICIES = new Set([
  REDIS_CONNECTION_POLICY_OBSERVE,
  REDIS_CONNECTION_POLICY_ONE_SHOT,
  REDIS_CONNECTION_POLICY_LEASED,
]);

function normalizeTimeoutMs(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

export function buildRedisConnectionPolicy(connectionPolicy = REDIS_CONNECTION_POLICY_ONE_SHOT, {
  timeoutMs,
} = {}) {
  if (!REDIS_CONNECTION_POLICIES.has(connectionPolicy)) {
    throw new Error(`Unsupported Redis connection policy: ${String(connectionPolicy)}.`);
  }
  const fallbackTimeoutMs = connectionPolicy === REDIS_CONNECTION_POLICY_OBSERVE ? 2_000 : 5_000;
  const boundedTimeoutMs = normalizeTimeoutMs(timeoutMs, fallbackTimeoutMs);
  if (connectionPolicy === REDIS_CONNECTION_POLICY_LEASED) {
    return {
      initialConnectTimeoutMs: boundedTimeoutMs,
      clientOptions: {
        disableOfflineQueue: true,
        socket: {
          connectTimeout: boundedTimeoutMs,
          reconnectStrategy: (retries) => Math.min(100 * (2 ** Math.min(retries, 4)), 1_000),
        },
      },
    };
  }
  return {
    initialConnectTimeoutMs: boundedTimeoutMs,
    clientOptions: {
      socket: {
        connectTimeout: boundedTimeoutMs,
        socketTimeout: boundedTimeoutMs,
        reconnectStrategy: false,
      },
    },
  };
}

// Compatibility name for read-only callers; the policy remains centralized.
export function buildRedisStatusClientOptions({ timeoutMs = 2_000 } = {}) {
  return buildRedisConnectionPolicy(REDIS_CONNECTION_POLICY_OBSERVE, { timeoutMs }).clientOptions;
}

async function connectWithInitialDeadline(client, timeoutMs) {
  let timeoutId = null;
  const connectPromise = Promise.resolve().then(() => client.connect());
  // Retain a rejection handler even when the deadline wins, so a late connect
  // rejection cannot become an unhandled process error.
  connectPromise.catch(() => {});
  try {
    await Promise.race([
      connectPromise,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("Redis initial connection timed out.")), timeoutMs);
        timeoutId.unref?.();
      }),
    ]);
  } catch (error) {
    try {
      client.destroy?.();
    } catch {
      // Preserve the fixed, value-free connection error.
    }
    throw error;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

// One lost packet can use up a whole attempt: a Linux resolver waits 5 seconds before it asks again.
// A fresh attempt usually connects at once. A refusal from the server itself is an answer, so it isn't retried.
const INITIAL_CONNECT_ATTEMPTS = 3;
const RETRYABLE_CONNECT_CODES = new Set(["EAI_AGAIN", "ENOTFOUND", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE"]);

function isLostConnection(error) {
  return RETRYABLE_CONNECT_CODES.has(error?.code)
    || /initial connection timed out|connection timeout|socket closed unexpectedly/i.test(String(error?.message ?? ""));
}

export async function connectRedisStore({
  url,
  keyPrefix,
  client = null,
  clientOptions = {},
  connectionPolicy = REDIS_CONNECTION_POLICY_ONE_SHOT,
  initialConnectTimeoutMs,
  createClientImpl = createClient,
} = {}) {
  if (!url && !client) {
    throw new Error("Missing Redis URL.");
  }
  const policy = buildRedisConnectionPolicy(connectionPolicy, {
    timeoutMs: initialConnectTimeoutMs,
  });
  const connect = async () => {
    const candidate = createClientImpl({
      ...policy.clientOptions,
      ...clientOptions,
      socket: {
        ...policy.clientOptions.socket,
        ...(clientOptions.socket ?? {}),
      },
      url,
    });
    candidate.on("error", () => {});
    await connectWithInitialDeadline(
      candidate,
      normalizeTimeoutMs(initialConnectTimeoutMs, policy.initialConnectTimeoutMs),
    );
    return candidate;
  };
  let redisClient = client;
  for (let attempt = 1; !redisClient; attempt += 1) {
    try {
      redisClient = await connect();
    } catch (error) {
      if (attempt >= INITIAL_CONNECT_ATTEMPTS || !isLostConnection(error)) throw error;
    }
  }
  return {
    client: redisClient,
    ownsClient: !client,
    keyPrefix: normalizeKeyPrefix(keyPrefix),
    keys: buildRedisKeys(keyPrefix),
  };
}

export async function closeRedisStore(store) {
  if (store?.ownsClient && store.client?.isOpen) {
    // quit() waits for the server's goodbye. If the connection ends first, the redis client never
    // settles that wait and Node exits 13 with no output (issue 130). close() asks for no reply.
    await store.client.close();
  }
}

function parseJsonRecord(raw, key) {
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse Redis JSON record ${key}: ${String(err?.message ?? err)}`);
  }
}

async function readIndexedRecordEntries(store, indexKey, includeKey = () => true) {
  const keys = await store.client.sMembers(indexKey);
  const sortedKeys = keys.filter(includeKey).sort();
  if (sortedKeys.length === 0) return [];
  const values = await store.client.mGet(sortedKeys);
  return values.map((raw, index) => ({
    key: sortedKeys[index],
    value: parseJsonRecord(raw, sortedKeys[index]),
  })).filter((entry) => entry.value !== null);
}

function isRedisWatchError(err) {
  const message = String(err?.message ?? err);
  return err?.name === "WatchError" || /watched keys/i.test(message);
}

export async function readSnapshot(store, { excludeCodexGrants = false, excludeClaudeGrants = false } = {}) {
  // API keys are read by exact label, and budget status uses a safe projection.
  const excludedKeyPrefixes = API_KEY_PROVIDERS.map((provider) => store.keys.credential({ provider, label: "" }));
  const [metaRaw, credentialsRaw] = await Promise.all([
    store.client.get(store.keys.meta()),
    excludeCodexGrants || excludeClaudeGrants
      ? readOtherProviderRecords(store, { excludeCodexGrants, excludeClaudeGrants })
      : readIndexedRecordEntries(store, store.keys.credentials(),
        (key) => !excludedKeyPrefixes.some((prefix) => key.startsWith(prefix))).then(
        (entries) => entries.map((entry) => entry.value)),
  ]);
  const meta = parseJsonRecord(metaRaw, store.keys.meta());
  const credentials = credentialsRaw
    .filter((record) => !API_KEY_PROVIDERS.includes(normalizeProviderId(record.provider)))
    .map((record) => normalizeCredentialRecord(record))
    .sort((a, b) => `${a.provider}:${a.label}`.localeCompare(`${b.provider}:${b.label}`));
  return {
    meta: meta ? normalizeMetaRecord(meta) : null,
    credentials,
    observedAt: new Date().toISOString(),
    keyPrefix: store.keyPrefix,
  };
}

async function readOtherProviderRecords(store, { excludeCodexGrants, excludeClaudeGrants }) {
  // Exclude provider grants on the server before they cross this connection.
  const excludedProviders = [
    ...API_KEY_PROVIDERS,
    ...(excludeCodexGrants ? [OPENAI_CODEX_PROVIDER] : []),
    ...(excludeClaudeGrants ? [ANTHROPIC_PROVIDER] : []),
  ];
  const raws = await store.client.eval(`
-- AIMGR_OTHER_PROVIDER_RECORDS_V1
local out={}
local excludedProviders={}
for i=2,#ARGV do excludedProviders[ARGV[i]]=true end
for _,key in ipairs(redis.call('SMEMBERS',KEYS[1])) do
  local excluded=false
  for provider in pairs(excludedProviders) do
    local prefix=ARGV[1]..provider..':'
    if string.sub(key,1,#prefix)==prefix then excluded=true; break end
  end
  if not excluded then
    local raw=redis.call('GET',key)
    if raw and not excludedProviders[cjson.decode(raw).provider] then table.insert(out,raw) end
  end
end
return out`, {
    keys: [store.keys.credentials()],
    arguments: [`${store.keys.prefix}credential:`, ...excludedProviders],
  });
  return raws.map((raw) => parseJsonRecord(raw, store.keys.credentials()));
}

// Notes have their own records so older credential writers cannot erase them.
export async function readAccountNotes(store) {
  const entries = await readIndexedRecordEntries(store, store.keys.accountNotes());
  return entries.map(({ key, value }) => {
    const provider = normalizeProviderId(value?.provider);
    const label = normalizeLabel(value?.label);
    if (!provider || !label || key !== store.keys.accountNote({ provider, label })
      || !(value.note === null || typeof value.note === "string")) {
      throw new Error("Redis account note index is inconsistent.");
    }
    return { provider, label, note: value.note, version: value.version };
  }).filter((record) => record.note !== null)
    .sort((a, b) => `${a.provider}:${a.label}`.localeCompare(`${b.provider}:${b.label}`));
}

export async function readAccountNote(store, { provider, label }) {
  const key = store.keys.accountNote({ provider, label });
  return parseJsonRecord(await store.client.get(key), key);
}

export async function writeAccountNote(store, { provider, label, note, expectedVersion }) {
  return casPutJsonRecord(store, {
    key: store.keys.accountNote({ provider, label }),
    indexKeys: [store.keys.accountNotes()],
    expectedVersion,
    nextRecord: { kind: "aimgr.account-note.v1", provider, label, note },
    updatedBy: "aimgr-cli",
  });
}

export async function readCredentialRecordsByProvider(store, provider) {
  const normalizedProvider = normalizeProviderId(provider);
  if (!normalizedProvider) {
    throw new Error("Missing provider for Redis credential read.");
  }
  const entries = await readIndexedRecordEntries(store, store.keys.credentialsByProvider(normalizedProvider));
  const records = [];
  const identities = new Set();
  for (const entry of entries) {
    const record = normalizeCredentialRecord(entry.value);
    const expectedKey = store.keys.credential(record);
    const identity = `${record.provider}:${record.label}`;
    if (entry.key !== expectedKey || record.provider !== normalizedProvider || identities.has(identity)) {
      throw new Error("Redis provider credential index is inconsistent.");
    }
    identities.add(identity);
    records.push(record);
  }
  return records.sort((left, right) => left.label.localeCompare(right.label));
}

export async function readApiCredentialRecord(store, { provider, label }) {
  if (!API_KEY_PROVIDERS.includes(provider)) throw new Error("Invalid API key provider.");
  if (provider === GEMINI_API_PROVIDER) validateAgyLabel(label);
  const expectedLabel = provider === GEMINI_API_PROVIDER ? label : API_ADMIN_PROVIDERS.includes(provider) ? API_ADMIN_LABEL : normalizeLabel(label);
  const key = store.keys.credential({ provider, label: expectedLabel });
  let raw;
  try {
    raw = JSON.parse(await store.client.get(key));
  } catch {
    throw new Error("Could not read the API key record safely.");
  }
  if (!raw) return null;
  if (raw.provider !== provider || raw.label !== expectedLabel) throw new Error("Invalid API key record in Redis.");
  const record = normalizeCredentialRecord(raw);
  if (record.budget) record.budget = normalizeApiBudget(record.budget);
  return record;
}

export async function readApiBudgetMetadata(store) {
  const rows = await store.client.eval(`
-- AIMGR_API_BUDGET_METADATA_V1
local result={}
for i,index in ipairs(KEYS) do
  local provider=ARGV[i]
  for _,key in ipairs(redis.call('SMEMBERS',index)) do
    local raw=redis.call('GET',key)
    if raw then
      local record=cjson.decode(raw)
      if record.provider~=provider or type(record.label)~='string' or key~=ARGV[#KEYS+1]..provider..':'..record.label then
        return redis.error_reply('Invalid API budget index.')
      end
      table.insert(result,cjson.encode({provider=provider,label=record.label,createdAt=record.createdAt,
        keyHint=record.identity.keyHint,budget=record.budget,gemini=record.gemini,reading=record.reading,projectSpend=record.projectSpend}))
    end
  end
end
return result`, {
    keys: API_BUDGET_PROVIDERS.map(store.keys.credentialsByProvider),
    arguments: [...API_BUDGET_PROVIDERS, `${store.keys.prefix}credential:`],
  }).catch(() => { throw new Error("Could not read API budget metadata safely."); });
  return rows.map((row) => {
    const { provider, label, createdAt, keyHint, budget, gemini, reading, projectSpend } = JSON.parse(row);
    return {
      provider,
      label,
      createdAt,
      keyHint: typeof keyHint === "string" && /^\*\*\*[A-Za-z0-9_-]{4}$/.test(keyHint) ? keyHint : null,
      ...(provider === GEMINI_API_PROVIDER ? { gemini, reading: reading ?? null, projectSpend: projectSpend ?? null } : { budget: normalizeApiBudget(budget) }),
    };
  }).sort((left, right) => left.label.localeCompare(right.label));
}

export async function readApiAdminStatus(store) {
  const [anthropic, openai] = await store.client.eval(`
-- AIMGR_API_ADMIN_STATUS_V1
local result={}
for _,key in ipairs(KEYS) do
  local raw=redis.call('GET',key)
  local record=raw and cjson.decode(raw)
  local apiKey=record and record.credential and record.credential.apiKey
  table.insert(result,type(apiKey)=='string' and #apiKey>0 and 1 or 0)
end
return result`, {
    keys: [ANTHROPIC_ADMIN_PROVIDER, OPENAI_ADMIN_PROVIDER].map((provider) =>
      store.keys.credential({ provider, label: API_ADMIN_LABEL })),
  }).catch(() => { throw new Error("Could not read admin key configuration safely."); });
  return { anthropic: anthropic === 1, openai: openai === 1 };
}

// Patch the current record in Redis so operator changes and spend refreshes
// can run concurrently without overwriting one another or returning secrets.
async function writeApiCredential(store, { provider, label, action, value, createdAt, observedAt }) {
  const result = await store.client.eval(`
-- AIMGR_API_CREDENTIAL_WRITE_V1
local action,value,createdAt,observedAt=ARGV[1],cjson.decode(ARGV[2]),ARGV[3],ARGV[4]
local raw=redis.call('GET',KEYS[1])
local current=raw and cjson.decode(raw)
if action=='create' then
  if current then return 'duplicate_label' end
  if redis.call('SISMEMBER',KEYS[4],value.label)==1 then return 'duplicate_label' end
  local suffix=':'..value.label
  for _,key in ipairs(redis.call('SMEMBERS',KEYS[2])) do
    if string.sub(key,-#suffix)==suffix and redis.call('EXISTS',key)==1 then return 'duplicate_label' end
  end
  if value.provider=='gemini-api' then
    for _,key in ipairs(redis.call('SMEMBERS',KEYS[3])) do
      local existing=redis.call('GET',key)
      if existing and cjson.decode(existing).gemini.project==value.gemini.project then return 'duplicate_project' end
    end
  end
elseif action~='admin' then
  if not current then return 'missing' end
  if current.createdAt~=createdAt then return 'scope_changed' end
  if action=='remove' then
    redis.call('DEL',KEYS[1])
    redis.call('SREM',KEYS[2],KEYS[1])
    redis.call('SREM',KEYS[3],KEYS[1])
    return 'written'
  elseif action=='rotate' then
    current.credential.apiKey=value.apiKey
    current.identity.keyFingerprint=value.keyFingerprint
    current.identity.keyHint=value.keyHint
  elseif action=='budget' then
    current.budget.dollars=value or cjson.null
  elseif action=='limit' then
    current.budget.providerLimit=value
    if value==cjson.null or value==nil then
      current.budget.providerLimitCheckedAt=cjson.null
    else
      current.budget.providerLimitCheckedAt=observedAt
    end
  elseif action=='may-go-past' then
    current.budget.mayGoPast=value
  elseif action=='browser-profile' then
    if value==cjson.null then value=nil end
    current.gemini.browserProfile=value
  elseif action=='gemini-reading' then
    if current.reading and current.reading.readAt>=value.reading.readAt then return 'written' end
    current.reading=value.reading
    current.projectSpend=value.projectSpend
  elseif action=='spend' then
    local budget=current.budget
    if budget.scopeType~=value.scopeType or budget.scopeId~=value.scopeId or budget.startDate~=value.startDate
      or budget.currency~=value.currency then return 'scope_changed' end
    if type(budget.spend)=='table' and budget.spend.readAt>=value.spend.readAt then
      return {'newer_spend',cjson.encode(budget.spend)}
    end
    budget.spend=value.spend
  else
    return redis.error_reply('Invalid API key operation.')
  end
end
local record=current or value
if action=='admin' and current then
  record.credential=value.credential
  record.identity=value.identity
end
if not record.updatedAt or record.updatedAt<observedAt then record.updatedAt=observedAt end
record.updatedBy='aimgr-cli'
record.version=(current and current.version or 0)+1
redis.call('SET',KEYS[1],cjson.encode(record))
redis.call('SADD',KEYS[2],KEYS[1])
redis.call('SADD',KEYS[3],KEYS[1])
return 'written'`, {
    keys: [store.keys.credential({ provider, label }), store.keys.credentials(), store.keys.credentialsByProvider(provider), store.keys.agyAccountLabels()],
    arguments: [action, JSON.stringify(value ?? null), createdAt ?? "", observedAt],
  }).catch(() => { throw new Error("Could not write the API key record safely."); });
  if (Array.isArray(result) && result[0] === "newer_spend") {
    return { ok: true, code: "newer_spend", spend: normalizeApiBudgetSpend(JSON.parse(result[1])) };
  }
  return { ok: result === "written", code: result };
}

function apiKeyMaterial(raw, provider) {
  const apiKey = normalizeApiKey(raw, provider);
  return { apiKey, keyHint: apiKeyHint(apiKey), keyFingerprint: buildApiKeyFingerprint(apiKey) };
}

export async function createApiCredential(store, { provider, label, apiKey: raw, budget, gemini, observedAt = new Date().toISOString() }) {
  if (!API_KEY_PROVIDERS.includes(provider)) throw new Error("Invalid API key provider.");
  const admin = API_ADMIN_PROVIDERS.includes(provider);
  const { apiKey, keyHint, keyFingerprint } = apiKeyMaterial(raw, provider);
  const record = normalizeCredentialRecord({
    provider,
    label: admin ? API_ADMIN_LABEL : label,
    credential: { apiKey },
    identity: { keyFingerprint, keyHint },
    policy: { pool: { enabled: false } },
    ...(admin ? {} : provider === GEMINI_API_PROVIDER ? { gemini } : { budget: normalizeApiBudget(budget, { now: observedAt }) }),
  }, { now: observedAt });
  return writeApiCredential(store, { provider, label: record.label, action: admin ? "admin" : "create", value: record, observedAt });
}

export async function updateApiBudgetCredential(store, { provider, label, createdAt, action, value, observedAt = new Date().toISOString() }) {
  if (!API_BUDGET_PROVIDERS.includes(provider)) throw new Error("Invalid API budget provider.");
  if (!createdAt) throw new Error("Missing API key enrollment time.");
  if (provider === GEMINI_API_PROVIDER) {
    validateAgyLabel(label);
    if (!["rotate", "remove", "browser-profile"].includes(action)) throw new Error("Gemini API keys have no budget or provider limit in AI Manager.");
  }
  switch (action) {
    case "rotate": value = apiKeyMaterial(value, provider); break;
    case "budget": value = value === null ? null : normalizeApiDollars(value); break;
    case "limit": value = value === null ? null : normalizeApiDollars(value, "Provider limit"); break;
    case "may-go-past":
      if (typeof value !== "boolean") throw new Error("May go past budget must be on or off.");
      break;
    case "browser-profile":
      if (provider !== GEMINI_API_PROVIDER) throw new Error("Only Gemini API keys can set a browser profile.");
      break;
    case "remove": break;
    default: throw new Error("Invalid API key operation.");
  }
  return writeApiCredential(store, { provider, label: provider === GEMINI_API_PROVIDER ? label : normalizeLabel(label), action, value, createdAt, observedAt });
}

export async function writeGeminiReading(store, { label, createdAt, reading, projectSpend }) {
  return writeApiCredential(store, { provider: GEMINI_API_PROVIDER, label, createdAt,
    action: "gemini-reading", value: { reading, projectSpend }, observedAt: reading.readAt });
}

export async function writeApiBudgetSpend(store, { provider, label, createdAt, budget, spend }) {
  if (!API_BUDGET_PROVIDERS.includes(provider)) throw new Error("Invalid API budget provider.");
  if (!createdAt) throw new Error("Missing API key enrollment time.");
  const { scopeType, scopeId, startDate, currency } = normalizeApiBudget(budget);
  const reading = normalizeApiBudgetSpend(spend);
  if (reading?.currency !== currency) throw new Error("API spend reading currency does not match the budget.");
  return writeApiCredential(store, {
    provider, label: normalizeLabel(label), createdAt, action: "spend", observedAt: reading.readAt,
    value: { scopeType, scopeId, startDate, currency, spend: reading },
  });
}

function buildWrittenRecord({ current, expectedVersion, nextRecord, updatedBy, observedAt }) {
  const creating = expectedVersion === null || expectedVersion === undefined;
  const nextVersion = creating ? 1 : Number(expectedVersion) + 1;
  return {
    ...nextRecord,
    createdAt: current?.createdAt ?? nextRecord.createdAt ?? observedAt,
    updatedAt: observedAt,
    updatedBy: updatedBy ?? nextRecord.updatedBy ?? null,
    version: nextVersion,
  };
}

// This is the only shared mutation boundary for Redis-backed AIM state. Callers
// pass record-shaped data; raw keys and WATCH/MULTI/EXEC stay here.
export async function casPutJsonRecord(store, { key, indexKeys = [], expectedVersion, nextRecord, updatedBy, observedAt = new Date().toISOString() }) {
  await store.client.watch(key);
  try {
    const currentRaw = await store.client.get(key);
    const current = parseJsonRecord(currentRaw, key);
    if (expectedVersion === null || expectedVersion === undefined) {
      if (current) {
        await store.client.unwatch();
        return { ok: false, code: "stale_version", currentVersion: current.version, current };
      }
    } else if (!current || current.version !== expectedVersion) {
      await store.client.unwatch();
      return {
        ok: false,
        code: "stale_version",
        currentVersion: current?.version ?? null,
        current,
      };
    }

    const written = buildWrittenRecord({ current, expectedVersion, nextRecord, updatedBy, observedAt });
    const tx = store.client.multi();
    tx.set(key, JSON.stringify(written));
    for (const indexKey of indexKeys) {
      tx.sAdd(indexKey, key);
    }
    let result;
    try {
      result = await tx.exec();
    } catch (err) {
      if (!isRedisWatchError(err)) throw err;
      result = null;
    }
    if (result === null) {
      const latest = parseJsonRecord(await store.client.get(key), key);
      return { ok: false, code: "stale_version", currentVersion: latest?.version ?? null, current: latest };
    }
    return { ok: true, record: written };
  } finally {
    try {
      await store.client.unwatch();
    } catch {
      // WATCH is cleared by EXEC on success; this keeps early returns tidy.
    }
  }
}

export async function publishMeta(store, { expectedVersion, metaRecord, updatedBy, observedAt } = {}) {
  const record = normalizeMetaRecord(metaRecord, { now: observedAt });
  return casPutJsonRecord(store, {
    key: store.keys.meta(),
    expectedVersion,
    nextRecord: record,
    updatedBy,
    observedAt,
  });
}

export async function publishCredential(store, { expectedVersion, credentialRecord, updatedBy, observedAt } = {}) {
  assertCodexCredentialExportable(credentialRecord?.credential);
  assertClaudeCredentialExportable(credentialRecord?.credential);
  const record = normalizeCredentialRecord(credentialRecord, { now: observedAt });
  return casPutJsonRecord(store, {
    key: store.keys.credential(record),
    indexKeys: [
      store.keys.credentials(),
      store.keys.credentialsByProvider(record.provider),
    ],
    expectedVersion,
    nextRecord: record,
    updatedBy,
    observedAt,
  });
}

export async function importCredentialsSnapshot(store, snapshot, {
  updatedBy = "import",
  observedAt = new Date().toISOString(),
  replaceExisting = false,
} = {}) {
  const results = [];
  const current = replaceExisting ? await readSnapshot(store) : null;
  const currentCredentials = new Map(
    (current?.credentials ?? []).map((record) => [`${record.provider}:${record.label}`, record]),
  );
  if (snapshot.meta) {
    results.push(await publishMeta(store, {
      expectedVersion: replaceExisting ? current?.meta?.version ?? null : null,
      metaRecord: snapshot.meta,
      updatedBy,
      observedAt,
    }));
  }
  for (const credential of snapshot.credentials ?? []) {
    const key = `${credential.provider}:${credential.label}`;
    results.push(await publishCredential(store, {
      expectedVersion: replaceExisting ? currentCredentials.get(key)?.version ?? null : null,
      credentialRecord: credential,
      updatedBy,
      observedAt,
    }));
  }
  return results;
}
import { assertCodexCredentialExportable } from "../credentials/codex-local.js";
