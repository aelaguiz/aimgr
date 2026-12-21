import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { acquireClaudeAssignmentLock } from "../../src/network/claude-offline-binding.js";
import { claudeOwnerBinding } from "../../src/privacy/claude-environment.js";
import { retainClaudeLaunchFiles } from "../../src/privacy/claude-launch-retention.js";
import { acquireClaudeStateGuard } from "../../src/privacy/claude-state-migration.js";
import { readLocalClaudeCredential, saveLocalClaudeLogin } from "../../src/credentials/claude-local.js";

const environment = { binding: "a".repeat(64) };
const identity = { accountUuid: "synthetic-account", organizationUuid: "synthetic-org",
  emailAddress: "synthetic@example.invalid", organizationName: "Synthetic" };
const metadata = { provider: "anthropic", label: "synthetic", identity, policy: { expect: { email: identity.emailAddress } } };
const source = file => pathToFileURL(path.resolve(import.meta.dirname, "../../src", file)).href;

async function waitFor(file, child) {
  for (let i = 0; i < 400 && !fs.existsSync(file); i += 1) {
    if (child.exitCode !== null) throw new Error(`maintenance exited ${child.exitCode} before ${path.basename(file)}`);
    await delay(25);
  }
  assert.ok(fs.existsSync(file), `${path.basename(file)} was not reached`);
}

// #114: the delete runs synchronously under EX. Block it in a real maintenance
// process, where no timer or signal handler of that process can end it.
test("a delete that never returns frees the account while a slow maintenance run still finishes", { timeout: 40_000 }, async t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aim-stuck-delete-")));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const command = path.join(homeDir, "synthetic-claude");
  fs.writeFileSync(command, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const local = { homeDir, label: "synthetic", metadata, environment };
  const { configDir } = await saveLocalClaudeLogin({ ...local, command, assertStopped: async () => {},
    nativeClaudeBundle: { oauthAccount: identity, claudeAiOauth: { accessToken: "access", refreshToken: "refresh",
      expiresAt: Date.now() + 3_600_000, scopes: ["user:profile", "user:inference"], subscriptionType: "max", rateLimitTier: "default_claude_max_20x" } } });
  const settings = path.join(homeDir, ".aim-claude-settings-00000000-0000-4000-8000-000000000001.json");
  fs.writeFileSync(settings, "{}", { mode: 0o600 });
  retainClaudeLaunchFiles({ configDir, settings, scratch: fs.mkdtempSync(path.join(configDir, ".aim-private-runtime-")) });

  const file = name => path.join(homeDir, name);
  fs.writeFileSync(file("block.mjs"), `import fs from "node:fs";
for (const name of ["unlinkSync", "rmSync"]) {
  const original = fs[name];
  fs[name] = (target, ...rest) => {
    if (target !== ${JSON.stringify(settings)}) return original(target, ...rest);
    fs.writeFileSync(${JSON.stringify(file("blocked"))}, String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
}`);
  fs.writeFileSync(file("maintain.mjs"), `import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { maintainLocalClaudeCredential } from ${JSON.stringify(source("credentials/claude-local-maintenance.js"))};
const { environment, metadata, homeDir, command } = JSON.parse(process.argv[2]);
const resolve = () => command; resolve.prepareClaudeCliLaunchImpl = async () => ({});
const result = await maintainLocalClaudeCredential({ homeDir, env: {}, resolveExecutableOnPathImpl: resolve,
  runClaudeCliNoninteractiveImpl: async () => {
    fs.writeFileSync(${JSON.stringify(file("refreshing"))}, "");
    while (!fs.existsSync(${JSON.stringify(file("finish"))})) await delay(25);
    return { status: 0 };
  } }, { metadata, environment, force: true, state: { accounts: { synthetic: { provider: "anthropic", expect: { email: metadata.identity.emailAddress } } } } });
fs.writeFileSync(${JSON.stringify(file("result.json"))}, JSON.stringify(result));`);
  const maintenance = spawn(process.execPath, [file("maintain.mjs"), JSON.stringify({ environment, metadata, homeDir, command })], {
    stdio: "ignore", env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(file("block.mjs"))}` } });
  const exited = new Promise(resolve => maintenance.once("exit", (code, signal) => resolve({ code, signal })));
  t.after(async () => { maintenance.kill("SIGKILL"); await exited; });

  await waitFor(file("blocked"), maintenance);
  const session = await acquireClaudeStateGuard({ homeDir, label: "synthetic", configDir, command,
    readBinding: async () => {
      const now = readLocalClaudeCredential(local);
      return { protected: true, accountUuid: identity.accountUuid, organizationUuid: identity.organizationUuid,
        environmentBinding: claudeOwnerBinding(environment, identity), credential: now.credential, expectedEmail: identity.emailAddress };
    } });
  t.after(() => session.release());
  session.assertOwned(); assert.equal(session.exclusive, false);

  // The stuck delete's process is gone, but the slow refresh is left alone.
  await waitFor(file("refreshing"), maintenance);
  assert.throws(() => process.kill(Number(fs.readFileSync(file("blocked"), "utf8")), 0), { code: "ESRCH" });
  await delay(2_500);
  assert.equal(maintenance.exitCode, null); assert.equal(fs.existsSync(file("result.json")), false);
  fs.writeFileSync(file("finish"), "");
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.deepEqual(JSON.parse(fs.readFileSync(file("result.json"))), { outcome: "unchanged", reason: "tokens_unchanged" });

  // The session in use still owns the account, and its launch files remain.
  session.assertOwned(); assert.ok(fs.existsSync(settings));
  await assert.rejects(acquireClaudeAssignmentLock(homeDir, "synthetic", { exclusive: true }), { code: "AIMGR_CLAUDE_ASSIGNMENT_BUSY" });
});
