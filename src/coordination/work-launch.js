import { createHash, randomUUID } from "node:crypto";

// The Redis clock and key decide once across hosts. A host can lose the
// launch result after submitting, so the marker lives until the reservation
// expires. A reconciled retry from Pod Base has a different launch key.
const CLAIM_WORK_LAUNCH = `
-- AIMGR_WORK_LAUNCH_CLAIM_V1
local clock = redis.call("TIME")
local ttl = tonumber(ARGV[1]) - (tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000))
if ttl <= 0 then return -1 end
if redis.call("SET", KEYS[1], ARGV[2], "NX", "PX", ttl) then return 1 end
return 0
`;

const RELEASE_UNSUBMITTED_WORK_LAUNCH = `
-- AIMGR_WORK_LAUNCH_RELEASE_UNSUBMITTED_V1
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export async function claimWorkLaunch(store, binding) {
  const digest = createHash("sha256").update(JSON.stringify([binding.company, binding.launch_key])).digest("hex");
  const key = store.keys.workLaunch(digest);
  const owner = randomUUID();
  const result = await store.client.eval(CLAIM_WORK_LAUNCH, {
    keys: [key],
    arguments: [String(binding.until_ms), owner],
  });
  if (result === -1) {
    throw Object.assign(new Error("The Work reservation expired before native launch."), { code: "WORK_RESERVATION_EXPIRED" });
  }
  if (result === 0) {
    throw Object.assign(new Error("This Work launch already has an AI Manager claim."), { code: "WORK_LAUNCH_ALREADY_CLAIMED" });
  }
  if (result !== 1) throw new Error("AI Manager could not claim this Work launch.");
  return { key, owner };
}

export async function releaseUnsubmittedWorkLaunch(store, { key, owner }) {
  return await store.client.eval(RELEASE_UNSUBMITTED_WORK_LAUNCH, {
    keys: [key],
    arguments: [owner],
  }) === 1;
}
