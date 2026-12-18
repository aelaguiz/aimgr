#!/usr/bin/env node
import {
  codexProfileDefinesApprovalPolicy,
  parseCodexProfileConfigOverride,
} from "../src/privacy/codex-profile-policy.js";

const [settingsDir, mode, rawValue] = process.argv.slice(2);
if (!settingsDir || !mode || rawValue === undefined) process.exit(1);

let profile = null;
if (mode === "name") {
  profile = rawValue;
} else if (mode === "config") {
  const parsed = parseCodexProfileConfigOverride(rawValue);
  if (!parsed.matched) process.exit(1);
  profile = parsed.profile;
} else {
  process.exit(1);
}

process.exit(codexProfileDefinesApprovalPolicy({ settingsDir, profile }) ? 1 : 0);
