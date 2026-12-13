import { OPENAI_CODEX_PROVIDER } from "../core/constants.js";
import { normalizeLabel } from "../core/normalize.js";

// Projection happens inside Redis. Fetching a legacy credential record and
// deleting its tokens in Node would already have transferred a foreign grant.
const READ_METADATA = `
-- AIMGR_CODEX_METADATA_READ_V1
local keys=redis.call('SMEMBERS',KEYS[1])
local out={}
for _,key in ipairs(keys) do
  local raw=redis.call('GET',key)
  if raw then
    local item=cjson.decode(raw)
    if item.provider~=ARGV[2] or type(item.label)~='string' or key~=ARGV[1]..item.label then
      return redis.error_reply('invalid Codex metadata index')
    end
    local policy=item.policy or {}
    local identity=item.identity or {}
    local member=redis.call('HGET',KEYS[2],item.label)
    table.insert(out,{label=item.label,accountId=identity.accountId,memberBinding=member or nil,
      policy={egress=policy.egress,expect=policy.expect,browser=policy.browser,pool=policy.pool}})
  end
end
return cjson.encode(out)
`;

export async function readCodexAccountMetadata(store) {
  let result;
  try {
    result = JSON.parse(await store.client.eval(READ_METADATA, {
      keys: [store.keys.credentialsByProvider(OPENAI_CODEX_PROVIDER), memberIndex(store)],
      arguments: [store.keys.credential({ provider: OPENAI_CODEX_PROVIDER, label: "" }), OPENAI_CODEX_PROVIDER],
    }));
  } catch { throw new Error("Codex account metadata could not be read safely."); }
  // Redis cjson encodes an empty Lua table as an object.
  if (!Array.isArray(result)) {
    if (result && Object.keys(result).length === 0) return [];
    throw new Error("Codex account metadata has an invalid shape.");
  }
  return result.map(item => {
    const shared = result.some(other => other !== item && other.accountId === item.accountId);
    const memberBinding = item.memberBinding ?? null;
    const unbound = (shared && !memberBinding) || (memberBinding && !/^[a-f0-9]{64}$/.test(memberBinding));
    return { ...item, label: normalizeLabel(item.label), ...(unbound ? { unbound: true } : {}) };
  })
    .sort((a, b) => a.label.localeCompare(b.label));
}

// A new local authorization may create the label's metadata, but must not
// rewrite an existing legacy grant even when the underlying account matches.
const memberIndex = store => store.keys.credentialsByProvider(OPENAI_CODEX_PROVIDER) + ":members";
const CREATE_METADATA = `
-- AIMGR_CODEX_METADATA_CREATE_V1
local raw=redis.call('GET',KEYS[1])
local pinned=redis.call('HGET',KEYS[4],ARGV[3])
if pinned and pinned~=ARGV[5] then return 'identity_conflict' end
for _,key in ipairs(redis.call('SMEMBERS',KEYS[3])) do
  local value=redis.call('GET',key)
  if value and key~=KEYS[1] then
    local other=cjson.decode(value)
    if other.identity and other.identity.accountId==ARGV[4] then
      local member=redis.call('HGET',KEYS[4],other.label)
      if ARGV[5]=='' or member==ARGV[5] or (not raw and not member) then return 'identity_conflict' end
    end
  end
end
if raw then
  local current=cjson.decode(raw)
  if current.provider~=ARGV[2] or current.label~=ARGV[3] or not current.identity or current.identity.accountId~=ARGV[4] then
    return 'identity_conflict'
  end
  if ARGV[5]~='' then redis.call('HSET',KEYS[4],ARGV[3],ARGV[5]) end
  return 'unchanged'
end
if ARGV[5]~='' then redis.call('HSET',KEYS[4],ARGV[3],ARGV[5]) end
redis.call('SET',KEYS[1],ARGV[1])
redis.call('SADD',KEYS[2],KEYS[1])
redis.call('SADD',KEYS[3],KEYS[1])
return 'created'
`;

export async function ensureCodexAccountMetadata(store, { label, accountId, memberBinding = null, now = new Date().toISOString() }) {
  label = normalizeLabel(label);
  if (memberBinding != null && !/^[a-f0-9]{64}$/.test(memberBinding)) throw new Error("Invalid Codex member identity.");
  if (typeof accountId !== "string" || !accountId.trim()) throw new Error("Codex metadata requires an account identity.");
  const record = { kind: "aimgr.credential.v1", provider: OPENAI_CODEX_PROVIDER, label,
    credential: {}, identity: { accountId }, policy: { pool: { enabled: true } },
    health: { status: "candidate", reason: "credential_missing" }, provenance: {},
    createdAt: now, updatedAt: now, updatedBy: "aimgr-codex-local", version: 1 };
  let outcome;
  try {
    outcome = await store.client.eval(CREATE_METADATA, {
      keys: [store.keys.credential({ provider: OPENAI_CODEX_PROVIDER, label }), store.keys.credentials(), store.keys.credentialsByProvider(OPENAI_CODEX_PROVIDER), memberIndex(store)],
      arguments: [JSON.stringify(record), OPENAI_CODEX_PROVIDER, label, accountId, memberBinding ?? ""],
    });
  } catch { throw new Error("Codex account metadata could not be registered safely."); }
  if (!["created", "unchanged"].includes(outcome)) throw new Error("This Codex label belongs to a different or unverified account identity.");
  return { outcome };
}
