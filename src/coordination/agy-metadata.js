import { isAgyLabel } from "../credentials/agy-local.js";

export async function readAgyAccountMetadata(store) {
  const labels = await store.client.sMembers(store.keys.agyAccountLabels());
  if (!labels.every(isAgyLabel)) throw new Error("Antigravity roster contains an invalid label.");
  const tiers = labels.length ? await store.client.hGetAll(store.keys.agyPlanTiers()).catch(() => ({})) : {};
  return labels.sort().map(label => ({ label, ...(isUltraTier(tiers[label]) ? { tier: tiers[label] } : {}) }));
}

export const isUltraTier = tier => tier === "Ultra 20x" || tier === "Ultra 5x";

// The purchase inventory can disambiguate a generic Ultra report. Updating
// the tier of one enrolled subscription cannot enroll it or change any grant.
export async function setAgyPlanTiers(store, tiers) {
  const roster = new Set((await readAgyAccountMetadata(store)).map(({ label }) => label));
  const labels = Object.keys(tiers ?? {});
  if (!labels.length || labels.some(label => !roster.has(label) || !isUltraTier(tiers[label]))) {
    throw new Error("Provide enrolled subscription labels mapped to Ultra 20x or Ultra 5x.");
  }
  const key = store.keys.agyPlanTiers();
  await store.client.hSet(key, tiers);
  const saved = await store.client.hGetAll(key);
  if (!labels.every(label => saved[label] === tiers[label])) throw new Error("Antigravity plan verification failed.");
  return labels.length;
}

export async function ensureAgyAccountMetadata(store, { label }) {
  if (!isAgyLabel(label)) throw new Error("Antigravity roster requires a valid label.");
  await store.client.sAdd(store.keys.agyAccountLabels(), label);
}
