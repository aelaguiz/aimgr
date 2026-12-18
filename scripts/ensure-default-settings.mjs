#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { ensureNativeDefaultSettings } from "../src/privacy/default-native-settings.js";

function parseArgs(argv) {
  let mode = null;
  let homeDir = process.env.HOME || os.homedir();
  let binDir = process.env.XDG_BIN_HOME || null;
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
    } else if (arg === "--bin-dir") {
      binDir = argv[++i];
      if (!binDir) throw new Error("--bin-dir requires a directory.");
    } else if (arg.startsWith("--bin-dir=")) {
      binDir = arg.slice("--bin-dir=".length);
    } else {
      throw new Error(`Unknown option: ${arg}. Usage: ensure-default-settings.mjs (--apply | --check) [--home DIR] [--bin-dir DIR] [--json]`);
    }
  }
  if (!mode) {
    throw new Error("Usage: ensure-default-settings.mjs (--apply | --check) [--home DIR] [--bin-dir DIR] [--json]");
  }
  const resolvedHome = path.resolve(homeDir);
  return {
    apply: mode === "--apply",
    homeDir: resolvedHome,
    binDir: binDir ? path.resolve(binDir) : path.join(resolvedHome, ".local", "bin"),
    json,
  };
}

try {
  const { apply, homeDir, binDir, json } = parseArgs(process.argv.slice(2));
  const result = await ensureNativeDefaultSettings({ homeDir, binDir, apply });
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (!result.ok) {
    for (const part of [result.claude, result.codex, result.codexWrapper, result.codexLoginHook]) {
      if (part && !part.ok && part.reason) process.stderr.write(`${part.reason}\n`);
    }
  }
  if (!result.ok) process.exit(1);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
