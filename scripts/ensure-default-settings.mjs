#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { ensureNativeDefaultSettings } from "../src/privacy/default-native-settings.js";

function parseArgs(argv) {
  let mode = null;
  let homeDir = process.env.HOME || os.homedir();
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply" || arg === "--check") {
      if (mode && mode !== arg) throw new Error("Choose either --apply or --check.");
      mode = arg;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--home") {
      homeDir = argv[++i];
      if (!homeDir) throw new Error("--home requires a directory.");
    } else if (arg.startsWith("--home=")) {
      homeDir = arg.slice("--home=".length);
    } else {
      throw new Error(`Unknown option: ${arg}. Usage: ensure-default-settings.mjs (--apply | --check) [--home DIR] [--json]`);
    }
  }
  if (!mode) {
    throw new Error("Usage: ensure-default-settings.mjs (--apply | --check) [--home DIR] [--json]");
  }
  return { apply: mode === "--apply", homeDir: path.resolve(homeDir), json };
}

try {
  const { apply, homeDir, json } = parseArgs(process.argv.slice(2));
  const result = await ensureNativeDefaultSettings({ homeDir, apply });
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (!result.ok) {
    for (const part of [result.claude, result.codex]) {
      if (!part.ok && part.reason) process.stderr.write(`${part.reason}\n`);
    }
  }
  if (!result.ok) process.exit(1);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
