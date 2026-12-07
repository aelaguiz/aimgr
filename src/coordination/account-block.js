import path from "node:path";
import { getRedisConfig } from "../config/aimgr-config.js";
import { getBlockedReason, isSubscriptionRefusalErrorMessage } from "../core/account-block.js";
import { ANTHROPIC_PROVIDER, SUBSCRIPTION_INACTIVE_BLOCKED_REASON, SUPPORTED_OAUTH_PROVIDERS } from "../core/constants.js";
import { normalizeLabel } from "../core/normalize.js";
import { readJsonFile, writeJsonFileIfChanged } from "../io/json-store.js";
import { resolveAimgrStateDir } from "../io/paths.js";
import { closeRedisStore, connectRedisStore } from "./redis-store.js";

// Change only the policy field, without fetching or rewriting grants in Node.
// Bumping the record version invalidates any credential publication in flight.
const SET_BLOCK = `
-- AIMGR_ACCOUNT_BLOCK_V1
local match, item
for _,key in ipairs(KEYS) do
  local raw=redis.call('GET',key)
  if raw then
    if match then return 'ambiguous' end
    match=key; item=cjson.decode(raw)
  end
end
if not match then return 'missing' end
if type(item.policy)~='table' then item.policy={} end
if type(item.policy.reauth)~='table' then item.policy.reauth={} end
local reauth=item.policy.reauth
local reason=ARGV[1]
if ARGV[2]=='preserve' and type(reauth.blockedReason)=='string' and string.find(reauth.blockedReason,'%S') then
  reason=reauth.blockedReason
end
local previous=reauth.blockedReason
if (reason=='' and previous~=nil) or (reason~='' and previous~=reason) then
  if reason=='' then reauth.blockedReason=nil else reauth.blockedReason=reason end
  item.version=(item.version or 0)+1
  item.updatedAt=ARGV[3]; item.updatedBy='aimgr-cli'
  redis.call('SET',match,cjson.encode(item))
end
return cjson.encode({provider=item.provider,version=item.version,reason=reason})
`;

export async function setRedisAccountBlock(store, { providers, label, reason, preserveExisting = false }) {
  const result = await store.client.eval(SET_BLOCK, {
    keys: providers.map(provider => store.keys.credential({ provider, label })),
    arguments: [reason, preserveExisting ? "preserve" : "replace", new Date().toISOString()],
  });
  if (result === "ambiguous") throw new Error(`Account ${label} matches multiple providers. Specify --provider.`);
  if (result === "missing") throw new Error(`Unknown account ${label}.`);
  return JSON.parse(result);
}

export function writeLocalAccountBlock({ homeDir, provider, label, reason, version }) {
  writeJsonFileIfChanged(localAccountBlockPath({ homeDir, provider, label }), {
    reauth: reason ? { blockedReason: reason } : {},
    version,
  }, { mode: 0o600 });
}

function localAccountBlockPath({ homeDir, provider, label }) {
  if (!SUPPORTED_OAUTH_PROVIDERS.has(provider)) throw new Error("Invalid account block provider.");
  return path.join(resolveAimgrStateDir({ homeDir }), "account-blocks", provider, `${normalizeLabel(label)}.json`);
}

export function readLocalAccountBlock(options) {
  return readJsonFile(localAccountBlockPath(options));
}

export function offlineAccountBlockedReason(homeDir, record) {
  const local = readLocalAccountBlock({ homeDir, provider: record.provider, label: record.label });
  if (local && (local.version === undefined || local.version >= (record.version ?? 0))) {
    return getBlockedReason(local.reauth);
  }
  return getBlockedReason(record.policy?.reauth);
}

export async function recordClaudeSubscriptionRefusal({
  homeDir, label, store, state, text, connectRedisStoreImpl = connectRedisStore,
}) {
  if (!isSubscriptionRefusalErrorMessage(text)) return false;
  let block = { provider: ANTHROPIC_PROVIDER, reason: SUBSCRIPTION_INACTIVE_BLOCKED_REASON };
  let opened;
  try {
    if (!store) {
      const { redis } = getRedisConfig({ homeDir, requireConfigured: false });
      if (redis.url) opened = await connectRedisStoreImpl(redis);
    }
    if (store || opened) {
      block = await setRedisAccountBlock(store ?? opened, {
        providers: [ANTHROPIC_PROVIDER], label, reason: block.reason, preserveExisting: true,
      });
    }
  } finally {
    const account = state?.accountsByProvider?.[ANTHROPIC_PROVIDER]?.[label] ?? state?.accounts?.[label];
    if (account?.provider === ANTHROPIC_PROVIDER) {
      account.reauth = { ...account.reauth, blockedReason: block.reason };
    }
    try {
      writeLocalAccountBlock({ homeDir, label, ...block });
    } finally {
      if (opened) await closeRedisStore(opened);
    }
  }
  return block.reason;
}
