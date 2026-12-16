const CODEX_PLANS = new Set([
  "free", "go", "plus", "pro", "prolite", "promax", "team", "business",
  "self_serve_business_prolite", "self_serve_business_usage_based",
  "enterprise", "hc", "ent26", "enterprise_cbp_automation", "enterprise_cbp_usage_based",
  "edu", "education", "edu_plus", "edu_pro", "sci", "sci_plus",
]);

// Free and Go ChatGPT tiers do not support Codex Pro/Plus/Team models (e.g. gpt-6.2-sol)
// and must never be auto-selected for Codex routines, runs, or standing seats.
const NON_POOL_CODEX_PLANS = new Set(["free", "go"]);

export function normalizeCodexPlan(value) {
  const plan = typeof value === "string" ? value.trim().toLowerCase() : null;
  return CODEX_PLANS.has(plan) ? plan : null;
}

export function isCodexPoolSupportedPlan(value) {
  const plan = normalizeCodexPlan(value);
  return plan === null || !NON_POOL_CODEX_PLANS.has(plan);
}

// The same subscription contract is reported by status and checked at the
// final managed Work launch. Credits and provider permission remain separate.
const WORK_SUBSCRIPTION_PLANS = new Set(["promax", "pro", "team", "self_serve_business_prolite"]);

export function isCodexWorkSubscriptionPlan(plan) {
  return WORK_SUBSCRIPTION_PLANS.has(plan);
}
