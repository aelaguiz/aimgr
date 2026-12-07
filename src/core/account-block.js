export function getBlockedReason(reauth) {
  return typeof reauth?.blockedReason === "string" ? reauth.blockedReason.trim() : "";
}

export function isSubscriptionRefusalErrorMessage(text) {
  return typeof text === "string"
    && /\b(?:can['’]?t use your claude subscription|payment is past due|subscription_inactive|subscription has expired|subscription is inactive|billing_past_due)\b/i.test(text);
}
