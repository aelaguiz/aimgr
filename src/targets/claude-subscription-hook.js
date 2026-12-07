import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isSubscriptionRefusalErrorMessage } from "../core/account-block.js";
import { SUBSCRIPTION_INACTIVE_BLOCKED_REASON } from "../core/constants.js";

const hookPath = fileURLToPath(import.meta.url);

export function claudeSubscriptionHook(marker) {
  const command = [process.execPath, hookPath, marker]
    .map(value => `'${value.replaceAll("'", "'\\''")}'`).join(" ");
  return { hooks: [{ type: "command", command, timeout: 5 }] };
}

export function recordSubscriptionHookEvent(event, marker) {
  if (event?.hook_event_name === "StopFailure"
    && [event.error, event.error_details, event.last_assistant_message].some(isSubscriptionRefusalErrorMessage)) {
    fs.writeFileSync(marker, SUBSCRIPTION_INACTIVE_BLOCKED_REASON, { mode: 0o600 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === hookPath) {
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    if (Buffer.byteLength(input) > 1024 * 1024) break;
  }
  if (Buffer.byteLength(input) <= 1024 * 1024) recordSubscriptionHookEvent(JSON.parse(input), process.argv[2]);
}
