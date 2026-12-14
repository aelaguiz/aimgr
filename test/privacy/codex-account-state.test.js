import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { readCodexEnvironment } from "../../src/privacy/codex-environment.js";
import { prepareCodexAccountState, prepareCodexBuildHome, syncCodexBuildSkills, superviseCodexBuildSkills, codexAccountPaths, linkCodexMcpCredentials } from "../../src/privacy/codex-account-state.js";

const environment = { binding: "a".repeat(64) };
function fixture(t) {
  const homeDir=fs.mkdtempSync(path.join(os.tmpdir(),"codex-accounts-"));
  t.after(()=>fs.rmSync(homeDir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(homeDir,".codex"));
  return {homeDir,environment,accountId:"fixture-account"};
}

test("account identity survives label changes, while label reuse cannot reuse private state", t=>{
  const options=fixture(t);
  const first=prepareCodexAccountState({...options,label:"old"});
  const renamed=prepareCodexAccountState({...options,label:"new"});
  const replacement=prepareCodexAccountState({...options,label:"old",accountId:"another-account"});
  assert.equal(renamed.accountRoot,first.accountRoot);
  assert.equal(renamed.installationId,first.installationId);
  assert.notEqual(replacement.accountRoot,first.accountRoot);
  assert.notEqual(replacement.installationId,first.installationId);
});

test("custom settings origins share one local account auth target and refresh lock", t=>{
  const options=fixture(t);
  const first=prepareCodexAccountState(options);
  const second=prepareCodexAccountState({...options,env:{CODEX_HOME:path.join(options.homeDir,"custom")}});
  assert.notEqual(second.codexHome,first.codexHome);
  assert.equal(second.accountRoot,first.accountRoot);
  assert.equal(fs.readlinkSync(path.join(first.codexHome,"auth.json")),fs.readlinkSync(path.join(second.codexHome,"auth.json")));
  const lock = path.join(first.accountRoot, "auth.lock");
  fs.writeFileSync(lock, "", { mode: 0o600 });
  for (const prepared of [first, second]) {
    assert.equal(fs.realpathSync(path.join(prepared.codexHome, "auth.lock")), fs.realpathSync(lock));
    assert.equal(fs.statSync(path.join(prepared.codexHome, "auth.lock")).ino, fs.statSync(lock).ino);
  }
  const nested=codexAccountPaths({...options,env:{CODEX_HOME:first.codexHome},accountId:"nested-other-account"});
  assert.equal(nested.sharedHome,first.sharedHome);
  assert.notEqual(nested.codexHome,first.codexHome);
});

test("explicit home aliases use native canonical origins without changing account ownership", t => {
  const options = fixture(t), shared = path.join(options.homeDir, ".codex");
  const canonical = prepareCodexAccountState({ ...options, env: { CODEX_HOME: shared } });
  for (const name of ["alias one", "alias 日本語"]) {
    const alias = path.join(options.homeDir, name); fs.symlinkSync(shared, alias);
    const prepared = prepareCodexAccountState({ ...options, env: { CODEX_HOME: alias } });
    assert.equal(prepared.sharedHome, fs.realpathSync(shared));
    assert.equal(prepared.codexHome, canonical.codexHome);
    assert.equal(prepared.accountRoot, canonical.accountRoot);
    const nested = codexAccountPaths({ ...options, env: { CODEX_HOME: prepared.codexHome }, accountId: "another-account" });
    assert.equal(nested.sharedHome, prepared.sharedHome);
    assert.notEqual(nested.accountRoot, canonical.accountRoot);
  }
});

test("new explicit homes beneath a directory alias keep the same origin on later launches", t => {
  const options = fixture(t), parent = path.join(options.homeDir, "actual parent"), alias = path.join(options.homeDir, "parent alias");
  fs.mkdirSync(parent); fs.symlinkSync(parent, alias);
  const env = { CODEX_HOME: path.join(alias, "new settings") };
  const first = prepareCodexAccountState({ ...options, env }), second = prepareCodexAccountState({ ...options, env });
  assert.equal(first.sharedHome, path.join(fs.realpathSync(parent), "new settings"));
  for (const key of ["sharedHome", "codexHome", "accountRoot"]) assert.equal(first[key], second[key]);
});

test("all accounts and settings origins share native default-home MCP lock inodes", t => {
  const options = fixture(t), locks = path.join(options.homeDir, ".codex", "mcp-oauth-locks");
  fs.mkdirSync(locks);
  const lock = path.join(locks, "synthetic-key.lock");
  fs.writeFileSync(lock, "existing native lock");
  const inode = fs.statSync(lock).ino;
  const cases = [options, { ...options, env: { CODEX_HOME: path.join(options.homeDir, "custom") } },
    { ...options, accountId: "another-account", env: { CODEX_HOME: path.join(options.homeDir, "third") } }];
  for (const input of cases) {
    const prepared = prepareCodexAccountState(input);
    assert.equal(fs.realpathSync(path.join(prepared.codexHome, "mcp-oauth-locks")), fs.realpathSync(locks));
    assert.equal(fs.statSync(path.join(prepared.codexHome, "mcp-oauth-locks", "synthetic-key.lock")).ino, inode);
  }
  assert.equal(fs.readFileSync(lock, "utf8"), "existing native lock");
});

test("first-use shared capabilities remain shared across accounts and later launches", t => {
  const options = fixture(t);
  const first = prepareCodexAccountState(options);
  const names = ["skills", "agents", "rules", "memory", "memories", "plugins", "marketplaces", "prompts"];
  // Native system-skill installation and ordinary installers create a directory
  // beneath CODEX_HOME. No shared source existed before this account launched.
  for (const name of names) {
    const installed = path.join(first.codexHome, name, "first-install");
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(installed, "content"), name);
    const authored = path.join(first.sharedHome, name);
    fs.mkdirSync(authored, { recursive: true });
    fs.writeFileSync(path.join(authored, "later-shared-edit"), "shared");
  }
  const reopened = prepareCodexAccountState(options);
  const second = prepareCodexAccountState({ ...options, accountId: "second-account" });
  for (const prepared of [reopened, second]) for (const name of names) {
    assert.equal(fs.realpathSync(path.join(prepared.codexHome, name)), fs.realpathSync(path.join(first.sharedHome, name)));
    assert.equal(fs.readFileSync(path.join(prepared.codexHome, name, "first-install/content"), "utf8"), name);
    assert.equal(fs.readFileSync(path.join(prepared.codexHome, name, "later-shared-edit"), "utf8"), "shared");
  }
  assert.equal(fs.existsSync(path.join(first.sharedHome, "AGENTS.override.md")), false);
});

test("absent instructions preserve fallback and later shared edits in existing homes", t => {
  const options = fixture(t), first = prepareCodexAccountState(options);
  const second = prepareCodexAccountState({ ...options, accountId: "second-account" });
  for (const name of ["AGENTS.md", "AGENTS.override.md", "instructions.md"]) {
    for (const prepared of [first, second]) assert.throws(() => fs.statSync(path.join(prepared.codexHome, name)), { code: "ENOENT" });
    fs.writeFileSync(path.join(first.sharedHome, name), "later shared instruction");
    for (const prepared of [first, second]) assert.equal(fs.readFileSync(path.join(prepared.codexHome, name), "utf8"), "later shared instruction");
    fs.unlinkSync(path.join(first.sharedHome, name));
    for (const prepared of [first, second]) assert.equal(fs.existsSync(path.join(prepared.codexHome, name)), false);
  }
});

test("first-use preparation preserves authored optional directory links", t => {
  const options = fixture(t), shared = path.join(options.homeDir, ".codex");
  const missing = path.join(options.homeDir, "not-installed");
  fs.symlinkSync(missing, path.join(shared, "agents"));
  const prepared = prepareCodexAccountState(options);
  assert.equal(fs.readlinkSync(path.join(shared, "agents")), missing);
  assert.equal(fs.readlinkSync(path.join(prepared.codexHome, "agents")), path.join(shared, "agents"));
  assert.equal(fs.existsSync(missing), false);
});

test("a destination anchor rejects copied private-home ownership and does not adopt copied auth or IDs", t=>{
  const options=fixture(t);
  const source=prepareCodexAccountState(options);
  fs.writeFileSync(path.join(source.accountRoot,"auth.json"),'{"tokens":{"account_id":"fixture-account","refresh_token":"SYNTHETIC_SOURCE_ONLY"}}');
  const destination={...fixture(t),environment:{binding:"b".repeat(64)}};
  fs.cpSync(options.homeDir,destination.homeDir,{recursive:true});
  const copiedPrivateHome=path.join(destination.homeDir,path.relative(options.homeDir,source.codexHome));
  assert.throws(()=>prepareCodexAccountState({...destination,env:{CODEX_HOME:copiedPrivateHome}}),/another environment/);
  const fresh=prepareCodexAccountState(destination);
  assert.notEqual(fresh.accountRoot,source.accountRoot);
  assert.notEqual(fresh.installationId,source.installationId);
  assert.equal(fs.existsSync(path.join(fresh.accountRoot,"auth.json")),false);
  assert.ok(fs.readFileSync(path.join(source.accountRoot,"auth.json"),"utf8").includes("SYNTHETIC_SOURCE_ONLY"));
  assert.equal(prepareCodexAccountState(options).installationId,source.installationId);
});

test("catch-all home sharing cannot import auth, IDs, sockets or unknown state",t=>{
  const options=fixture(t), shared=path.join(options.homeDir,".codex");
  for(const name of ["auth.json","installation_id","daemon.sock","unknown-private","AGENTS.md","history.jsonl"]) fs.writeFileSync(path.join(shared,name),"synthetic\n");
  const prepared=prepareCodexAccountState(options);
  assert.equal(fs.existsSync(path.join(prepared.codexHome,"unknown-private")),false);
  assert.equal(fs.existsSync(path.join(prepared.codexHome,"daemon.sock")),false);
  assert.equal(fs.readlinkSync(path.join(prepared.codexHome,"AGENTS.md")),path.join(shared,"AGENTS.md"));
  assert.equal(fs.readlinkSync(path.join(prepared.codexHome,"auth.json")),path.join(prepared.accountRoot,"auth.json"));
  assert.equal(fs.existsSync(path.join(prepared.codexHome,"auth.json")),false);
});

test("machine provisioning identity is opaque, user scoped and requires protected input",()=>{
  const inspect=()=>({kind:"file",bytes:Buffer.from(JSON.stringify({schema:1,id:"b752cd1c-f542-418b-a9c3-f0f9dc309c34"}))});
  assert.equal(readCodexEnvironment({inspect,uid:1001}).binding,readCodexEnvironment({inspect,uid:1001}).binding);
  assert.notEqual(readCodexEnvironment({inspect,uid:1001}).binding,readCodexEnvironment({inspect,uid:1002}).binding);
  assert.throws(()=>readCodexEnvironment({inspect:()=>null,uid:1001}),/provisioned/);
  assert.throws(()=>readCodexEnvironment({inspect:()=>{throw new Error("unsafe ACL");},uid:1001}),/provisioned/);
});

// Codex rewrites $CODEX_HOME/.credentials.json in place (O_NOFOLLOW, truncate,
// write) when mcp_oauth_credentials_store="file". Simulate that write exactly.
function nativeMcpWrite(file, text) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  try { fs.ftruncateSync(fd, 0); fs.writeSync(fd, text); } finally { fs.closeSync(fd); }
}

test("every account home shares one MCP File store without the OS keychain", t => {
  const options = fixture(t), shared = path.join(options.homeDir, ".codex", ".credentials.json");
  nativeMcpWrite(shared, '{"figma":1}');
  const first = prepareCodexAccountState(options);
  const second = prepareCodexAccountState({ ...options, accountId: "another-account" });
  const own = home => path.join(home.codexHome, ".credentials.json");
  for (const home of [first, second]) {
    assert.equal(fs.lstatSync(own(home)).isFile(), true, "a hard link, not a symlink native would refuse to write");
    assert.equal(fs.statSync(own(home)).ino, fs.statSync(shared).ino);
  }
  nativeMcpWrite(own(first), '{"figma":2}');
  assert.equal(fs.readFileSync(own(second), "utf8"), '{"figma":2}', "a refresh in one home reaches every account");
  assert.equal(fs.readFileSync(shared, "utf8"), '{"figma":2}');
  assert.equal(fs.statSync(shared).mode & 0o777, 0o600);
});

test("a first MCP sign-in inside any account home reaches every account", t => {
  const options = fixture(t), shared = path.join(options.homeDir, ".codex", ".credentials.json");
  const first = prepareCodexAccountState(options);
  const second = prepareCodexAccountState({ ...options, accountId: "another-account" });
  assert.equal(fs.readFileSync(shared, "utf8"), "{}", "native's empty store is created before any sign-in");
  assert.equal(fs.statSync(shared).mode & 0o777, 0o600);
  nativeMcpWrite(path.join(first.codexHome, ".credentials.json"), '{"fly":1}');
  assert.equal(fs.readFileSync(path.join(second.codexHome, ".credentials.json"), "utf8"), '{"fly":1}');
  // Native deletes the file in one home when its last MCP login is removed;
  // that home's next launch publishes a sign-in made there in the meantime.
  fs.unlinkSync(shared);
  fs.unlinkSync(path.join(second.codexHome, ".credentials.json"));
  nativeMcpWrite(path.join(first.codexHome, ".credentials.json"), '{"fly":2}');
  prepareCodexAccountState(options);
  prepareCodexAccountState({ ...options, accountId: "another-account" });
  assert.equal(fs.readFileSync(path.join(second.codexHome, ".credentials.json"), "utf8"), '{"fly":2}');
});

test("MCP File store linking follows a linked shared file, replaces home symlinks and keeps diverged stores", t => {
  const options = fixture(t), real = path.join(options.homeDir, "real-credentials.json");
  nativeMcpWrite(real, '{"real":1}');
  const legacy = path.join(options.homeDir, "legacy-home");
  fs.mkdirSync(legacy);
  fs.symlinkSync(real, path.join(legacy, ".credentials.json"));
  const codexHome = path.join(options.homeDir, "private");
  fs.mkdirSync(codexHome);
  fs.symlinkSync(real, path.join(codexHome, ".credentials.json"));
  linkCodexMcpCredentials({ sharedHome: legacy, codexHome });
  assert.equal(fs.lstatSync(path.join(codexHome, ".credentials.json")).isFile(), true);
  assert.equal(fs.statSync(path.join(codexHome, ".credentials.json")).ino, fs.statSync(real).ino);
  const diverged = path.join(options.homeDir, "diverged");
  fs.mkdirSync(diverged);
  nativeMcpWrite(path.join(diverged, ".credentials.json"), '{"own":1}');
  linkCodexMcpCredentials({ sharedHome: legacy, codexHome: diverged });
  assert.equal(fs.readFileSync(path.join(diverged, ".credentials.json"), "utf8"), '{"own":1}');
  assert.equal(fs.readFileSync(real, "utf8"), '{"real":1}');
});

test("build-scoped Codex homes isolate skills/.system per artifact while preserving direct user skill paths and cross-build installs", t => {
  const options = fixture(t);
  const shared = path.join(options.homeDir, ".codex");
  fs.mkdirSync(path.join(shared, "skills", "brand"), { recursive: true });
  fs.writeFileSync(path.join(shared, "skills", "brand", "SKILL.md"), "---\nname: brand\n---\n");
  fs.mkdirSync(path.join(shared, "skills", ".system"), { recursive: true });
  fs.writeFileSync(path.join(shared, "skills", ".system", ".codex-system-skills.marker"), "legacy-marker\n");
  fs.writeFileSync(path.join(shared, "AGENTS.md"), "standing instructions\n");
  nativeMcpWrite(path.join(shared, ".credentials.json"), '{"mcp":1}');

  const account = prepareCodexAccountState(options);
  const buildA = prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "1".repeat(64) });
  // Simulate legacy skills/shared -> sharedHome/skills link from an earlier revision.
  fs.symlinkSync(path.join(account.sharedHome, "skills"), path.join(buildA.codexHome, "skills", "shared"));
  const buildARefreshed = prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "1".repeat(64) });
  assert.equal(fs.existsSync(path.join(buildARefreshed.codexHome, "skills", "shared")), false, "legacy skills/shared wrapper is removed");

  const buildB = prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "2".repeat(64) });

  assert.notEqual(buildA.codexHome, buildB.codexHome);
  assert.notEqual(buildA.codexHome, account.codexHome);
  assert.equal(fs.lstatSync(path.join(account.codexHome, "skills")).isSymbolicLink(), true, "legacy home stays intact for already-running sessions");

  for (const [build, marker] of [[buildA, "marker-a"], [buildB, "marker-b"]]) {
    const skillsDir = path.join(build.codexHome, "skills");
    assert.equal(fs.lstatSync(skillsDir).isDirectory(), true);
    assert.equal(fs.lstatSync(skillsDir).isSymbolicLink(), false);
    assert.equal(fs.readlinkSync(path.join(skillsDir, "brand")), path.join(account.sharedHome, "skills", "brand"));
    assert.equal(fs.readFileSync(path.join(skillsDir, "brand", "SKILL.md"), "utf8"), "---\nname: brand\n---\n");
    fs.mkdirSync(path.join(skillsDir, ".system"), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, ".system", ".codex-system-skills.marker"), marker);
    assert.equal(fs.readlinkSync(path.join(build.codexHome, "auth.json")), path.join(account.accountRoot, "auth.json"));
    assert.equal(fs.readlinkSync(path.join(build.codexHome, "installation_id")), path.join(account.accountRoot, "installation_id"));
    assert.equal(fs.readFileSync(path.join(build.codexHome, "AGENTS.md"), "utf8"), "standing instructions\n");
    assert.equal(fs.readlinkSync(path.join(build.codexHome, "sessions")), path.join(account.sharedHome, "sessions"));
    assert.equal(fs.statSync(path.join(build.codexHome, ".credentials.json")).ino, fs.statSync(path.join(shared, ".credentials.json")).ino);
    // Child processes inheriting CODEX_HOME resolve back to the same sharedHome.
    const child = codexAccountPaths({ ...options, env: { CODEX_HOME: build.codexHome } });
    assert.equal(child.sharedHome, account.sharedHome);
  }
  assert.equal(fs.readFileSync(path.join(buildA.codexHome, "skills", ".system", ".codex-system-skills.marker"), "utf8"), "marker-a");
  assert.equal(fs.readFileSync(path.join(buildB.codexHome, "skills", ".system", ".codex-system-skills.marker"), "utf8"), "marker-b");
  assert.equal(fs.readFileSync(path.join(shared, "skills", ".system", ".codex-system-skills.marker"), "utf8"), "legacy-marker\n");

  // Installing a new skill directly into buildA/skills/test-add promotes it to sharedHome/skills and exposes it in buildB.
  fs.mkdirSync(path.join(buildA.codexHome, "skills", "test-add"), { recursive: true });
  fs.writeFileSync(path.join(buildA.codexHome, "skills", "test-add", "SKILL.md"), "---\nname: test-add\n---\n");
  prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "2".repeat(64) });
  assert.equal(fs.readFileSync(path.join(shared, "skills", "test-add", "SKILL.md"), "utf8"), "---\nname: test-add\n---\n");
  assert.equal(fs.readlinkSync(path.join(buildA.codexHome, "skills", "test-add")), path.join(account.sharedHome, "skills", "test-add"));
  assert.equal(fs.readlinkSync(path.join(buildB.codexHome, "skills", "test-add")), path.join(account.sharedHome, "skills", "test-add"));
  assert.equal(fs.readFileSync(path.join(buildB.codexHome, "skills", "test-add", "SKILL.md"), "utf8"), "---\nname: test-add\n---\n");

  // Reverse direction: adding a skill in sharedHome/skills reaches buildA and buildB, and deleting it prunes dangling links.
  fs.mkdirSync(path.join(shared, "skills", "from-common"), { recursive: true });
  fs.writeFileSync(path.join(shared, "skills", "from-common", "SKILL.md"), "---\nname: from-common\n---\n");
  prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "1".repeat(64) });
  assert.equal(fs.readFileSync(path.join(buildA.codexHome, "skills", "from-common", "SKILL.md"), "utf8"), "---\nname: from-common\n---\n");

  // Cross-account: a skill installed in account 1 build A promotes to sharedHome/skills and reaches account 2 build B.
  fs.mkdirSync(path.join(buildA.codexHome, "skills", "cross-account-skill"), { recursive: true });
  fs.writeFileSync(path.join(buildA.codexHome, "skills", "cross-account-skill", "SKILL.md"), "---\nname: cross-account-skill\n---\n");
  const account2 = prepareCodexAccountState({ ...options, accountId: "second-account" });
  const account2BuildB = prepareCodexBuildHome({ account: account2, homeDir: options.homeDir, artifactSet: "2".repeat(64) });
  assert.equal(fs.readFileSync(path.join(shared, "skills", "cross-account-skill", "SKILL.md"), "utf8"), "---\nname: cross-account-skill\n---\n");
  assert.equal(fs.readFileSync(path.join(account2BuildB.codexHome, "skills", "cross-account-skill", "SKILL.md"), "utf8"), "---\nname: cross-account-skill\n---\n");

  fs.rmSync(path.join(shared, "skills", "from-common"), { recursive: true, force: true });
  prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "1".repeat(64) });
  assert.equal(fs.existsSync(path.join(buildA.codexHome, "skills", "from-common")), false);
  // .system stays isolated throughout.
  assert.equal(fs.readFileSync(path.join(shared, "skills", ".system", ".codex-system-skills.marker"), "utf8"), "legacy-marker\n");
});

test("live Codex build skills supervisor syncs new installs in both directions without touching .system", async t => {
  const options = fixture(t);
  const shared = path.join(options.homeDir, ".codex");
  fs.mkdirSync(path.join(shared, "skills", "brand"), { recursive: true });
  fs.writeFileSync(path.join(shared, "skills", "brand", "SKILL.md"), "---\nname: brand\n---\n");
  const account = prepareCodexAccountState(options);
  const buildA = prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "1".repeat(64) });
  const buildB = prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "2".repeat(64) });
  const supA = superviseCodexBuildSkills({ account: buildA, debounceMs: 25 });
  const supB = superviseCodexBuildSkills({ account: buildB, debounceMs: 25 });
  t.after(() => { supA.close(); supB.close(); });
  const waitFor = async (predicate, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  };

  // Build A -> common + Build B
  fs.mkdirSync(path.join(buildA.codexHome, "skills", "live-add"), { recursive: true });
  fs.writeFileSync(path.join(buildA.codexHome, "skills", "live-add", "SKILL.md"), "---\nname: live-add\n---\n");
  await waitFor(() => fs.existsSync(path.join(shared, "skills", "live-add", "SKILL.md"))
    && fs.existsSync(path.join(buildB.codexHome, "skills", "live-add", "SKILL.md")));
  assert.equal(fs.readFileSync(path.join(shared, "skills", "live-add", "SKILL.md"), "utf8"), "---\nname: live-add\n---\n");
  assert.equal(fs.readFileSync(path.join(buildB.codexHome, "skills", "live-add", "SKILL.md"), "utf8"), "---\nname: live-add\n---\n");

  // Common -> Build A + Build B
  fs.mkdirSync(path.join(shared, "skills", "live-common"), { recursive: true });
  fs.writeFileSync(path.join(shared, "skills", "live-common", "SKILL.md"), "---\nname: live-common\n---\n");
  await waitFor(() => fs.existsSync(path.join(buildA.codexHome, "skills", "live-common", "SKILL.md"))
    && fs.existsSync(path.join(buildB.codexHome, "skills", "live-common", "SKILL.md")));
  assert.equal(fs.readFileSync(path.join(buildA.codexHome, "skills", "live-common", "SKILL.md"), "utf8"), "---\nname: live-common\n---\n");
  assert.equal(fs.readFileSync(path.join(buildB.codexHome, "skills", "live-common", "SKILL.md"), "utf8"), "---\nname: live-common\n---\n");
});

test("promoting new relative and absolute user skill links preserves their targets across build depths and siblings", t => {
  // 1. Shallow build depth: builds/one/skills/linked -> ../../../user/linked
  const archive = fs.mkdtempSync(path.join(os.tmpdir(), "codex-rel-skill-"));
  t.after(() => fs.rmSync(archive, { recursive: true, force: true }));
  const userLinked = path.join(archive, "user", "linked");
  const shallowBuild = path.join(archive, "builds", "one");
  const shallowShared = path.join(archive, "shared");
  fs.mkdirSync(userLinked, { recursive: true });
  fs.writeFileSync(path.join(userLinked, "SKILL.md"), "---\nname: linked\n---\n");
  fs.mkdirSync(path.join(shallowBuild, "skills"), { recursive: true });
  fs.mkdirSync(path.join(shallowShared, "skills"), { recursive: true });
  const shallowLink = path.join(shallowBuild, "skills", "linked");
  fs.symlinkSync("../../../user/linked", shallowLink);
  assert.equal(fs.realpathSync(shallowLink), fs.realpathSync(userLinked), "shallow relative link resolves before sync");

  syncCodexBuildSkills({
    account: { codexHome: shallowBuild, sharedHome: shallowShared, accountRoot: archive },
    includeSiblings: false,
  });

  const shallowSharedLink = path.join(shallowShared, "skills", "linked");
  assert.equal(fs.readlinkSync(shallowSharedLink), "../../user/linked");
  assert.equal(fs.realpathSync(shallowSharedLink), fs.realpathSync(userLinked));
  assert.equal(fs.readFileSync(path.join(shallowSharedLink, "SKILL.md"), "utf8"), "---\nname: linked\n---\n");
  assert.equal(fs.readlinkSync(shallowLink), shallowSharedLink);
  assert.equal(fs.realpathSync(shallowLink), fs.realpathSync(userLinked));
  assert.equal(fs.readFileSync(path.join(shallowLink, "SKILL.md"), "utf8"), "---\nname: linked\n---\n");

  // 2. Real prepareCodexBuildHome depth + sibling projection and sibling promotion
  const options = fixture(t);
  const shared = path.join(options.homeDir, ".codex");
  const account = prepareCodexAccountState(options);
  const buildA = prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "1".repeat(64) });
  const buildB = prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "2".repeat(64) });

  const deepTarget = path.join(options.homeDir, "user", "linked-deep");
  fs.mkdirSync(deepTarget, { recursive: true });
  fs.writeFileSync(path.join(deepTarget, "SKILL.md"), "---\nname: linked-deep\n---\n");
  const buildADeepLink = path.join(buildA.codexHome, "skills", "linked-deep");
  const deepRel = path.relative(path.join(buildA.codexHome, "skills"), deepTarget);
  assert.equal(path.isAbsolute(deepRel), false);
  fs.symlinkSync(deepRel, buildADeepLink);
  assert.equal(fs.realpathSync(buildADeepLink), fs.realpathSync(deepTarget), "deep relative link resolves before sync");

  syncCodexBuildSkills({ account: buildA, includeSiblings: true });

  for (const dir of [shared, buildA.codexHome, buildB.codexHome]) {
    const entry = path.join(dir, "skills", "linked-deep");
    assert.equal(fs.realpathSync(entry), fs.realpathSync(deepTarget));
    assert.equal(fs.readFileSync(path.join(entry, "SKILL.md"), "utf8"), "---\nname: linked-deep\n---\n");
  }
  assert.equal(fs.readlinkSync(path.join(shared, "skills", "linked-deep")), "../../user/linked-deep");

  // 3. Relative link created in sibling buildA is promoted when buildB syncs
  const siblingTarget = path.join(options.homeDir, "user", "linked-sibling");
  fs.mkdirSync(siblingTarget, { recursive: true });
  fs.writeFileSync(path.join(siblingTarget, "SKILL.md"), "---\nname: linked-sibling\n---\n");
  const buildASiblingLink = path.join(buildA.codexHome, "skills", "linked-sibling");
  const siblingRel = path.relative(path.join(buildA.codexHome, "skills"), siblingTarget);
  assert.equal(path.isAbsolute(siblingRel), false);
  fs.symlinkSync(siblingRel, buildASiblingLink);
  assert.equal(fs.realpathSync(buildASiblingLink), fs.realpathSync(siblingTarget));

  prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "2".repeat(64) });

  for (const dir of [shared, buildA.codexHome, buildB.codexHome]) {
    const entry = path.join(dir, "skills", "linked-sibling");
    assert.equal(fs.realpathSync(entry), fs.realpathSync(siblingTarget));
    assert.equal(fs.readFileSync(path.join(entry, "SKILL.md"), "utf8"), "---\nname: linked-sibling\n---\n");
  }
  assert.equal(fs.readlinkSync(path.join(shared, "skills", "linked-sibling")), "../../user/linked-sibling");

  // 4. Absolute symlink promoted from build home keeps its target intact
  const absTarget = path.join(options.homeDir, "user", "linked-abs");
  fs.mkdirSync(absTarget, { recursive: true });
  fs.writeFileSync(path.join(absTarget, "SKILL.md"), "---\nname: linked-abs\n---\n");
  fs.symlinkSync(absTarget, path.join(buildA.codexHome, "skills", "linked-abs"));
  prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "2".repeat(64) });
  assert.equal(fs.readlinkSync(path.join(shared, "skills", "linked-abs")), absTarget);
  for (const dir of [shared, buildA.codexHome, buildB.codexHome]) {
    const entry = path.join(dir, "skills", "linked-abs");
    assert.equal(fs.realpathSync(entry), fs.realpathSync(absTarget));
    assert.equal(fs.readFileSync(path.join(entry, "SKILL.md"), "utf8"), "---\nname: linked-abs\n---\n");
  }
});

test("one account pruning its remote plugin cache cannot change another account's MCP plugins", t => {
  const options = fixture(t);
  const account = prepareCodexAccountState(options);
  const shared = path.join(account.sharedHome, "plugins");
  const markets = ["openai-curated-remote", "created-by-me-remote", "workspace-directory",
    "workspace-shared-with-me", "workspace-shared-with-me-private", "workspace-shared-with-me-unlisted"];
  for (const market of [...markets, "user-market"]) {
    fs.mkdirSync(path.join(shared, "cache", market), { recursive: true });
    fs.writeFileSync(path.join(shared, "cache", market, "installed"), "original");
  }
  fs.writeFileSync(path.join(shared, "cache", "registry.json"), "{}");
  fs.mkdirSync(path.join(account.sharedHome, "marketplaces", "new-local"));
  const build = account => prepareCodexBuildHome({ account, homeDir: options.homeDir, artifactSet: "b".repeat(64) });
  const first = build(account);
  const plugins = path.join(first.codexHome, "plugins");
  fs.unlinkSync(plugins);
  fs.symlinkSync(shared, plugins); // earlier releases pointed the whole tree here
  build(account);
  const second = build(prepareCodexAccountState({ ...options, accountId: "second" }));
  const other = path.join(second.codexHome, "plugins");
  for (const market of markets) {
    const local = path.join(plugins, "cache", market);
    const remote = path.join(other, "cache", market);
    assert.equal(fs.existsSync(local), false);
    fs.mkdirSync(local);
    fs.mkdirSync(remote);
    fs.writeFileSync(path.join(local, "installed"), "one");
    fs.writeFileSync(path.join(remote, "installed"), "two");
    fs.rmSync(remote, { recursive: true });
    build(account);
    assert.equal(fs.readFileSync(path.join(local, "installed"), "utf8"), "one");
    assert.equal(fs.readFileSync(path.join(shared, "cache", market, "installed"), "utf8"), "original");
  }
  for (const dir of ["cache/user-market", "cache/openai-bundled", "cache/new-local", "data"]) {
    assert.equal(fs.realpathSync(path.join(plugins, dir)), fs.realpathSync(path.join(other, dir)));
  }
  fs.unlinkSync(plugins);
  fs.symlinkSync("unexpected", plugins);
  assert.throws(() => build(account), /different owner/);
  assert.equal(fs.readlinkSync(plugins), "unexpected");
});
