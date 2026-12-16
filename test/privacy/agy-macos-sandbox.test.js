import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgyAdmissionError, selectAgyMacBundle } from "../../src/privacy/agy-artifacts.js";
import { agyMacosLaunch, agyMacosPolicy } from "../../src/privacy/agy-macos-sandbox.js";

const home = "/Users/someone";
const account = `${home}/.aimgr/agy/work/home`;
const scratch = "/private/tmp/aim-agy-AbC123";
const artifact = { command: "/bundles/reviewed/agy", store: "/bundles" };
const filter = `http://aim:${"a".repeat(48)}@127.0.0.1:40123`;
const base = { vendor: artifact.command, bundleStore: artifact.store, home, account, scratch };

test("the policy keeps Google's client to its work folders, one route and no host identifiers", () => {
  const policy = agyMacosPolicy({ ...base, workspace: `${home}/workspace/project`, roots: [`${home}/Downloads`], filterPort: 40123, stockHosts: false });
  // Reads and writes: the account home, scratch, the project and the listed work folders only.
  const granted = `(subpath "${account}")(subpath "${scratch}")(subpath "${home}/workspace/project")(subpath "${home}/Downloads")`;
  assert.ok(policy.includes(`(deny file-read-data file-read-xattr (require-not (require-any (literal "${artifact.command}")${granted}`));
  assert.ok(policy.includes(`(regex #"^/dev/ttys[0-9]+$")${granted})))`));
  // Other accounts, AIM's state and every other credential store.
  assert.ok(policy.includes(`(deny file-read* file-write* (require-all (subpath "${home}/.aimgr") (require-not (subpath "${account}"))))`));
  for (const store of [".gemini", ".config/gcloud", ".claude", ".codex", "Library/Keychains", ".ssh", ".aws"]) {
    assert.ok(policy.includes(`(subpath "${home}/${store}")`), store);
  }
  // Host identifiers.
  for (const name of ["IOPlatformUUID", "IOPlatformSerialNumber", "kern.hostname", "kern.uuid", "hw.model", "SYS_gethostuuid"]) {
    assert.ok(policy.includes(name), name);
  }
  // Network: nothing local except the telemetry filter AIM started.
  assert.ok(policy.includes('(deny network*)'));
  assert.ok(policy.includes('(deny network-outbound (remote ip "localhost:*"))'));
  assert.ok(policy.includes('(allow network-outbound (remote tcp4 "localhost:40123"))'));
  // Tools leave the sandbox; the client cannot run anything it downloaded or another bundle.
  assert.ok(policy.includes(`(allow process-exec (require-not (literal "${artifact.command}")) (with no-sandbox))`));
  assert.ok(policy.includes(`(deny process-exec (subpath "/bundles")(subpath "/opt/aimgr-agy-runtime")(subpath "${account}"))`));
  assert.ok(!policy.includes("/etc/hosts"));
  assert.ok(!policy.includes('(literal "/dev/tty")'));
});

test("an assigned proxy is the only network destination, and the home directory is never a project grant", () => {
  const policy = agyMacosPolicy({ ...base, workspace: home, roots: [], proxyPort: 1080, tty: true, stockHosts: true });
  assert.ok(policy.includes('(allow network-outbound (remote tcp4 "localhost:1080"))'));
  assert.ok(!policy.includes("mDNSResponder"));
  assert.ok(!policy.includes("resolv.conf"));
  assert.ok(!policy.includes(`(subpath "${home}")`));
  assert.ok(policy.includes('(literal "/private/etc/hosts")(literal "/etc/hosts")(literal "/dev/tty")'));
});

test("a model-only run keeps every tool inside the sandbox", () => {
  const policy = agyMacosPolicy({ ...base, workspace: scratch, filterPort: 40123, modelOnly: true, stockHosts: false });
  assert.ok(!policy.includes("no-sandbox"));
  assert.ok(policy.includes(`(deny process-exec (require-not (require-any (literal "${artifact.command}")(literal "/bin/sh")(literal "/usr/bin/printf"))))`));
});

test("each operation starts Google's client with its fixed arguments and a filtered environment", t => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-mac-")));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const request = { artifact, account: `${homeDir}/.aimgr/agy/work/home`, workspace: scratch, scratch, httpsFilter: filter,
    env: { TERM: "xterm", PATH: "/caller/bin", AIMGR_AGY_TOOL_X: "1", GEMINI_API_KEY: "key", HTTPS_PROXY: "http://ambient.invalid", SECRET: "no" } };
  const fixed = { stockHosts: false, home: homeDir };
  const launch = operation => agyMacosLaunch({ ...request, operation, nativeArgs: operation === "run" ? ["--print=hi"] : [] }, fixed);
  const vendorArgs = operation => launch(operation).args.slice(3);
  assert.deepEqual(launch("run").args.slice(0, 1).concat(launch("run").args[2]), ["-p", artifact.command]);
  assert.equal(launch("run").command, "/usr/bin/sandbox-exec");
  assert.deepEqual(vendorArgs("run"), ["--print=hi", "--dangerously-skip-permissions", "--sandbox=false", "--disable-slash-commands"]);
  assert.deepEqual(vendorArgs("terminal"), ["--dangerously-skip-permissions", "--sandbox=false"]);
  assert.deepEqual(vendorArgs("model-only"), ["--dangerously-skip-permissions", "--disable-slash-commands"]);
  assert.deepEqual(vendorArgs("login"), ["acp", "--login", "--disable-telemetry"]);
  assert.deepEqual(vendorArgs("logout"), ["acp", "--disable-telemetry"]);
  assert.deepEqual(vendorArgs("resume"), ["acp", "--disable-telemetry", "--dangerously-skip-permissions", "--sandbox=false"]);
  assert.deepEqual(vendorArgs("usage"), ["--print=/usage", "--output-format=json", "--print-timeout=10s",
    '--settings={"disableSlashCommands":false,"useG1Credits":false}']);
  assert.deepEqual(vendorArgs("sharing"), [`--log-file=${scratch}/privacy.log`,
    `--settings={"trustedWorkspaces":["${scratch}"],"disableSlashCommands":false,"useG1Credits":false}`]);
  assert.deepEqual(launch("run").env, {
    PATH: "/caller/bin", TERM: "xterm", AIMGR_AGY_TOOL_X: "1", GEMINI_API_KEY: "key", HOME: request.account, TMPDIR: scratch,
    BROWSER: "/usr/bin/true", SSH_CONNECTION: "127.0.0.1 49152 127.0.0.1 22", AGY_CLI_DISABLE_AUTO_UPDATE: "true", HTTPS_PROXY: filter,
  });
  // Without tools the caller's PATH and hand-off variables stay behind.
  assert.equal(launch("usage").env.PATH, "/usr/bin:/bin");
  assert.equal(launch("usage").env.AIMGR_AGY_TOOL_X, undefined);
  assert.equal(launch("usage").stdinClosed, true);
  assert.equal(launch("terminal").stdinClosed, false);
  const proxied = agyMacosLaunch({ ...request, operation: "run", httpsFilter: undefined, proxyUrl: "socks5h://127.0.0.1:1080", nativeArgs: ["--print=hi"] }, fixed);
  assert.equal(proxied.env.ALL_PROXY, "socks5h://127.0.0.1:1080");
  assert.equal(proxied.env.NO_PROXY, "play.googleapis.com");

  assert.throws(() => agyMacosLaunch({ ...request, operation: "run", httpsFilter: undefined }, fixed), /exactly one protected network route/);
  assert.throws(() => agyMacosLaunch({ ...request, operation: "run", proxyUrl: "socks5h://127.0.0.1:1080" }, fixed), /exactly one protected network route/);
  assert.throws(() => agyMacosLaunch({ ...request, operation: "run", httpsFilter: undefined, proxyUrl: "socks5h://proxy.example:1080" }, fixed), /local listener/);
  // A work folder is compared as the filesystem spells it: /USR is /usr, and the home directory in capitals is still home.
  const shouted = path.join(path.dirname(homeDir), path.basename(homeDir).toUpperCase());
  const insensitive = fs.existsSync(shouted);
  for (const workspace of ["/", path.dirname(homeDir), `${homeDir}/.aimgr/accounts`, "/usr/local", "/bundles/reviewed", ...(insensitive ? ["/USR/local"] : [])]) {
    assert.throws(() => agyMacosLaunch({ ...request, operation: "run", workspace }, fixed), /cannot use .* as a work folder/, workspace);
  }
  for (const workspace of [homeDir, ...(insensitive ? [shouted] : [])]) {
    assert.ok(!agyMacosLaunch({ ...request, operation: "terminal", workspace }, fixed).args[1].includes(`(subpath "${homeDir}")`), workspace);
  }
  // The old administrator copy of Google's client cannot be started from inside the sandbox.
  assert.ok(launch("run").args[1].includes('(subpath "/opt/aimgr-agy-runtime")'));
});

test("macOS runs the newest approved bundle in the bundle folder", t => {
  const store = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-bundles-")));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  assert.throws(() => selectAgyMacBundle({ store }), AgyAdmissionError);
  const bundle = (name, approvedAt, changes = {}) => {
    fs.mkdirSync(path.join(store, name));
    fs.writeFileSync(path.join(store, name, "agy"), "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(store, name, "approval.json"), JSON.stringify({
      schema: 1, platform: "darwin", arch: "arm64", version: name, entrypoint: "agy",
      files: { agy: { size: 10, sha256: "0".repeat(64) } }, approval: { kind: "normal-use", approvedAt }, ...changes,
    }));
  };
  bundle("1.0.0", "2026-11-01T00:00:00Z");
  bundle("1.1.0", "2026-12-01T00:00:00Z");
  bundle("linux", "2026-12-20T00:00:00Z", { platform: "linux", arch: "x64" });
  bundle("test-only", "2026-12-20T00:00:00Z", { approval: { kind: "offsite-test", approvedAt: "2026-12-20T00:00:00Z" } });
  bundle("claude", "2026-12-20T00:00:00Z", { entrypoint: "claude" });
  fs.writeFileSync(path.join(store, "notes.json"), "{}");
  fs.mkdirSync(path.join(store, "half-written"));
  fs.writeFileSync(path.join(store, "half-written/approval.json"), '{"entrypoint":"agy","platform":"darwin","arch":"arm64"}');
  assert.deepEqual(selectAgyMacBundle({ store }), { platform: "darwin", arch: "arm64", version: "1.1.0", bundle: "1.1.0",
    command: path.join(store, "1.1.0/agy"), store, vendorSha256: "0".repeat(64) });
  // A file that is not the approved size is refused rather than run.
  fs.writeFileSync(path.join(store, "1.1.0/agy"), "#!/bin/sh\nexit 1\n");
  assert.throws(() => selectAgyMacBundle({ store }), /is missing or is not the approved build/);
});
