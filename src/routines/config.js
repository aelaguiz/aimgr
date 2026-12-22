import path from "node:path";
import { readAimgrConfig } from "../config/aimgr-config.js";
import { isObject } from "../core/normalize.js";
import { resolveCodexModel } from "../core/codex-models.js";
import {
  ANTHROPIC_PROVIDER,
  DEFAULT_CLAUDE_MODEL,
  OPENAI_CODEX_PROVIDER,
  PRIME_KEY_BACKED_PROVIDERS,
} from "../core/constants.js";

export const ROUTINE_PROVIDERS = new Set([
  ANTHROPIC_PROVIDER,
  OPENAI_CODEX_PROVIDER,
  ...PRIME_KEY_BACKED_PROVIDERS,
  "deepseek",
]);
export const ROUTINE_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);
const CODEX_THINKING_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh"]);
const CLAUDE_THINKING_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

export const DEFAULT_ROUTINE_TIME_LIMIT_MINUTES = 120;
// Node fires a timer longer than this at once, which would cut the run off at its start.
const MAX_ROUTINE_TIME_LIMIT_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);

function requiredString(value, field, id) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Routine ${id} requires non-empty ${field}.`);
  }
  return value.trim();
}

function validateCalendar(value, id) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Routine ${id} requires at least one calendar entry.`);
  }
  return value.map((entry, index) => {
    if (!isObject(entry)) {
      throw new Error(`Routine ${id} calendar[${index}] must be an object.`);
    }
    const hour = Number(entry.hour);
    const minute = Number(entry.minute);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
      throw new Error(`Routine ${id} calendar[${index}].hour must be an integer from 0 to 23.`);
    }
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
      throw new Error(`Routine ${id} calendar[${index}].minute must be an integer from 0 to 59.`);
    }
    if (entry.weekday === undefined || entry.weekday === null) {
      return { hour, minute };
    }
    const weekday = Number(entry.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
      throw new Error(`Routine ${id} calendar[${index}].weekday must be an integer from 0 (Sunday) to 6 (Saturday).`);
    }
    return { hour, minute, weekday };
  });
}

function validateTimeLimitMinutes(value, id) {
  if (value === undefined) return DEFAULT_ROUTINE_TIME_LIMIT_MINUTES;
  if (!Number.isInteger(value) || value < 1 || value > MAX_ROUTINE_TIME_LIMIT_MINUTES) {
    throw new Error(`Routine ${id} timeLimitMinutes must be a whole number from 1 to ${MAX_ROUTINE_TIME_LIMIT_MINUTES}.`);
  }
  return value;
}

function validateNotifyCommand(value, id) {
  if (!Array.isArray(value) || value.length === 0 || value.some((part) => typeof part !== "string" || !part)) {
    throw new Error(`Routine ${id} notifyCommand must be a list of non-empty strings: a command and its arguments.`);
  }
  return [...value];
}

export function validateRoutineDefinition(id, value, { homeDir } = {}) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(id ?? ""))) {
    throw new Error(`Invalid routine id: ${String(id ?? "") || "<empty>"}.`);
  }
  if (!isObject(value)) {
    throw new Error(`Routine ${id} must be an object.`);
  }

  const agent = value.agent === undefined ? "prime" : requiredString(value.agent, "agent", id);
  if (!["prime", "codex", "claude"].includes(agent)) {
    throw new Error(`Routine ${id} has unsupported agent=${agent}.`);
  }
  if (agent !== "codex" && value.profile !== undefined) {
    throw new Error(`Routine ${id} profile is supported only with agent=codex.`);
  }
  const provider = requiredString(value.provider ?? (agent === "codex" ? "openai-codex" : agent === "claude" ? "anthropic" : undefined), "provider", id);
  if (!ROUTINE_PROVIDERS.has(provider)) {
    throw new Error(`Routine ${id} has unsupported provider=${provider}.`);
  }
  if (agent === "codex" && !["openai-codex", "deepseek"].includes(provider)) {
    throw new Error(`Routine ${id} agent=codex requires provider=openai-codex or deepseek.`);
  }
  if (provider === "deepseek" && agent !== "codex") {
    throw new Error(`Routine ${id} provider=deepseek requires agent=codex.`);
  }
  if (agent === "claude" && provider !== "anthropic") {
    throw new Error(`Routine ${id} agent=claude requires provider=anthropic.`);
  }
  const thinking = requiredString(value.thinking ?? (agent !== "prime" ? "xhigh" : undefined), "thinking", id);
  const thinkingLevels = agent === "codex" ? CODEX_THINKING_LEVELS : agent === "claude" ? CLAUDE_THINKING_LEVELS : ROUTINE_THINKING_LEVELS;
  if (!thinkingLevels.has(thinking)) {
    throw new Error(`Routine ${id} has unsupported thinking=${thinking}.`);
  }
  const cwd = requiredString(value.cwd, "cwd", id);
  const promptFile = requiredString(value.promptFile, "promptFile", id);
  if (!path.isAbsolute(cwd) || !path.isAbsolute(promptFile)) {
    throw new Error(`Routine ${id} cwd and promptFile must be absolute paths.`);
  }
  const spaceTitleFormat = requiredString(value.spaceTitleFormat, "spaceTitleFormat", id);
  const marker = "{scheduled_local}";
  if (spaceTitleFormat.split(marker).length !== 2 || /\{[^}]*\}/.test(spaceTitleFormat.replace(marker, ""))) {
    throw new Error(`Routine ${id} spaceTitleFormat must contain exactly one {scheduled_local} token.`);
  }

  return Object.freeze({
    id,
    agent,
    ...(agent === "codex" ? { profile: requiredString(value.profile ?? "yolo", "profile", id) } : {}),
    calendar: validateCalendar(value.calendar, id),
    cwd,
    promptFile,
    provider,
    model: agent === "codex"
      ? resolveCodexModel(requiredString(value.model ?? "astra", "model", id), { homeDir })
      : requiredString(value.model ?? (agent === "claude" ? DEFAULT_CLAUDE_MODEL : undefined), "model", id),
    thinking,
    herdrSession: requiredString(value.herdrSession, "herdrSession", id),
    spaceTitleFormat,
    timeLimitMinutes: validateTimeLimitMinutes(value.timeLimitMinutes, id),
    ...(value.notifyCommand === undefined ? {} : { notifyCommand: validateNotifyCommand(value.notifyCommand, id) }),
  });
}

export function readRoutineDefinition({ homeDir, id }) {
  const read = readAimgrConfig({ homeDir });
  if (!Object.hasOwn(read.config.routines, id)) {
    throw new Error(`Unknown routine: ${id}.`);
  }
  return {
    ...read,
    routine: validateRoutineDefinition(id, read.config.routines[id], { homeDir }),
  };
}

export function readAllRoutineDefinitions({ homeDir }) {
  const read = readAimgrConfig({ homeDir });
  return {
    ...read,
    routines: Object.entries(read.config.routines)
      .map(([id, value]) => validateRoutineDefinition(id, value, { homeDir })),
  };
}
