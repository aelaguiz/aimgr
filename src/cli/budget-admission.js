import fs from "node:fs";
import path from "node:path";
import { readApiCredentialRecord } from "../coordination/redis-store.js";
import { resolveAimgrRoutineLogsDir } from "../io/paths.js";
import { resolveBudgetMoney } from "../pool/money.js";
import { normalizeApiBudget, normalizeApiKey } from "../providers/api-budget.js";
import { isPodMember } from "./args.js";

export async function admitBudgetLaunch({ homeDir, store, record, member, readSpend, fetchImpl, nowMs }) {
  const { label, provider } = record;
  if (!isPodMember(member)) {
    throw new Error(`Budget account "${label}" starts only through its pod (pass --member <pod>/<member>).`);
  }
  if (record.budget.dollars === null) return normalizeApiKey(record.credential?.apiKey, provider);
  let current;
  let budget;
  try {
    await readSpend(store, record, { fresh: true, fetchImpl, nowMs });
    current = await readApiCredentialRecord(store, { provider, label });
    if (current?.createdAt !== record.createdAt || !current?.budget?.spend) {
      throw new Error("The API budget account changed while reading spend.");
    }
    budget = normalizeApiBudget(current.budget);
  } catch (error) {
    throw new Error(`Budget account "${label}" could not read spend. ${error.message}`);
  }
  const { money } = resolveBudgetMoney({ budget });
  const { spent } = money.budget;
  if (money.state === "budget_spent") {
    const message = `Budget account "${label}" is spent ($${spent.toFixed(2)} of $${budget.dollars.toFixed(2)} budget).`;
    try {
      const directory = resolveAimgrRoutineLogsDir({ homeDir });
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.appendFileSync(path.join(directory, "budget-refusals.jsonl"),
        JSON.stringify({ timestamp: new Date(nowMs).toISOString(), label, member, spent,
          budget: budget.dollars, currency: budget.currency }) + "\n",
        { flag: fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, mode: 0o600 });
    } catch {
      throw new Error(`${message} Could not write the budget refusal log.`);
    }
    throw new Error(message);
  }
  return normalizeApiKey(current.credential?.apiKey, provider);
}
