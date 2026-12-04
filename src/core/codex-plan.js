const CODEX_PLANS = new Set([
  "free", "go", "plus", "pro", "prolite", "promax", "team", "business",
  "self_serve_business_prolite", "self_serve_business_usage_based",
  "enterprise", "hc", "ent26", "enterprise_cbp_automation", "enterprise_cbp_usage_based",
  "edu", "education", "edu_plus", "edu_pro", "sci", "sci_plus",
]);

export function normalizeCodexPlan(value) {
  const plan = typeof value === "string" ? value.trim().toLowerCase() : null;
  return CODEX_PLANS.has(plan) ? plan : null;
}
