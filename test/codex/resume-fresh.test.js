import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { connectRedisStore, importCredentialsSnapshot } from "../../src/coordination/redis-store.js";
import { activeCodexAuthFile, localCodexFixture, readCodexTestEnvironment } from "../helpers/codex-local.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";
import { makeFakeJwt, mkTempHome } from "../helpers/files.js";
import { registerCliRedisFixture, runCli, runCliWithExitCode } from "../helpers/cli-runner.js";

const KEY_PREFIX = "aimgr:codex-resume-fresh-test";
const SOURCE_THREAD = "01a0b222-95ce-7fa3-96d8-680acb15cbcc";
const TURN = "01a0b222-96ae-7241-8dfc-c8c63bebf91b";

function codexRecord(label, accountId, nowMs) {
  const token = makeFakeJwt({
    exp: Math.floor((nowMs + 4 * 60 * 60_000) / 1000),
    "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: "pro" },
  });
  return {
    provider: "openai-codex",
    label,
    identity: { accountId },
    credential: {
      access: token,
      refresh: `REFRESH_${label}`,
      idToken: token,
      accountId,
      expiresAt: new Date(nowMs + 4 * 60 * 60_000).toISOString(),
    },
    policy: { pool: { enabled: true }, reauth: { mode: "manual-callback" } },
    health: { status: "ready", reason: null },
  };
}

function usage(usedPercent) {
  return {
    provider: "openai-codex",
    ok: true,
    windows: [
      { label: "Week", usedPercent, resetAt: Date.now() + 6 * 24 * 60 * 60_000 },
      { label: "Legacy", usedPercent, resetAt: Date.now() + 24 * 60 * 60_000 },
    ],
  };
}

function rolloutLines({ withSpawnEvent = false, compacted = false, spawnItemType = null, creatorAccountId } = {}) {
  return [
    {
      timestamp: "2026-09-17T10:00:00.000Z",
      ordinal: 0,
      type: "session_meta",
      payload: {
        session_id: SOURCE_THREAD,
        id: SOURCE_THREAD,
        timestamp: "2026-09-17T09:59:59.000Z",
        cwd: process.cwd(),
        originator: "codex-tui",
        cli_version: "0.154.0-alpha.3",
        source: "cli",
        thread_source: "user",
        creator_account_id: creatorAccountId,
        model_provider: "openai",
        history_mode: "paginated",
        context_window: { window_id: "01a0b222-95ce-7fa3-96d8-680acb15cb01" },
      },
    },
    {
      timestamp: "2026-09-17T10:00:02.000Z",
      ordinal: 1,
      type: "response_item",
      payload: {
        type: "message",
        id: "msg_01a0b222-95ce-7fa3-96d8-680acb15c111",
        role: "user",
        content: [{ type: "input_text", text: "carry me across accounts" }],
        internal_chat_message_metadata_passthrough: { turn_id: TURN, create_time: 1789695001.5 },
      },
    },
    {
      timestamp: "2026-09-17T10:00:02.500Z",
      ordinal: 2,
      type: "token_usage_record",
      payload: {
        session_id: SOURCE_THREAD,
        thread_id: SOURCE_THREAD,
        turn_id: TURN,
        root_turn_id: TURN,
        response_id: "resp_abc123def456",
        usage: { input_tokens: 1, output_tokens: 2 },
        turn_token_usage: { input_tokens: 1, output_tokens: 2 },
        thread_token_usage: { input_tokens: 1, output_tokens: 2 },
      },
    },
    ...(withSpawnEvent
      ? [{
          timestamp: "2026-09-17T10:00:03.000Z",
          ordinal: 3,
          type: "event_msg",
          payload: { type: "sub_agent_activity", agent_thread_id: "01a0b222-95ce-7fa3-96d8-680acb15cbc1", thread_id: SOURCE_THREAD },
        }]
      : []),
    ...(spawnItemType
      ? [{
          timestamp: "2026-09-17T10:00:03.500Z",
          ordinal: 4,
          type: "event_msg",
          payload: { type: "item_completed", thread_id: SOURCE_THREAD, turn_id: TURN, item: { type: spawnItemType, id: "call_child" } },
        }]
      : []),
    ...(compacted
      ? [{
          timestamp: "2026-09-17T10:00:04.000Z",
          ordinal: 5,
          type: "compacted",
          payload: {
            message: "",
            replacement_history: [
              {
                type: "message",
                id: "msg_01a0b222-95ce-7fa3-96d8-680acb15c333",
                role: "developer",
                content: [{ type: "input_text", text: "instructions" }],
                internal_chat_message_metadata_passthrough: { turn_id: TURN },
              },
              { type: "compaction", id: "cmp_085e491022de5600016aac9421ad3487d193d5a151e24a2780", encrypted_content: "ENCRYPTED_COMPACTION_BLOB" },
            ],
            window_number: 0,
            window_id: "01a0b222-95ce-7fa3-96d8-680acb15cb02",
            latest_token_usage_record: {
              session_id: SOURCE_THREAD,
              thread_id: SOURCE_THREAD,
              turn_id: TURN,
              root_turn_id: TURN,
              response_id: "resp_abc123def456",
              usage: { input_tokens: 1, output_tokens: 2 },
              turn_token_usage: { input_tokens: 1, output_tokens: 2 },
              thread_token_usage: { input_tokens: 1, output_tokens: 2 },
            },
          },
        }]
      : []),
  ];
}

function writeRollout({ codexHome, threadId = SOURCE_THREAD, options = {} }) {
  const dir = path.join(codexHome, "sessions", "2026", "09", "17");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-09-17T10-00-00-${threadId}.jsonl`);
  fs.writeFileSync(file, `${rolloutLines(options).map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
  return file;
}

async function setup(labels = ["boss", "writer"], options = {}) {
  const home = mkTempHome();
  const client = new FakeRedisClient();
  const nowMs = Date.now();
  writeAimgrConfig({
    homeDir: home,
    config: { redis: { url: "redis://fake:6379", keyPrefix: KEY_PREFIX } },
  });
  const store = await connectRedisStore({ client, keyPrefix: KEY_PREFIX });
  await importCredentialsSnapshot(store, {
    credentials: labels.map((label, index) => codexRecord(label, `acct_${index + 1}`, nowMs)),
  }, { updatedBy: "test", observedAt: new Date(nowMs).toISOString() });
  for (const [index, label] of labels.entries()) {
    const record = codexRecord(label, `acct_${index + 1}`, nowMs);
    localCodexFixture(home, record.identity.accountId, record.credential);
  }
  registerCliRedisFixture(home, { readCodexEnvironmentImpl: readCodexTestEnvironment });
  const codexHome = path.join(home, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, "yolo.config.toml"), "model = \"gpt-6-astra\"\n\n[features]\ngoals = true\n", "utf8");
  const sourcePath = writeRollout({ codexHome, options });
  return {
    home,
    codexHome,
    sourcePath,
    connectRedisStoreImpl: () => connectRedisStore({ client, keyPrefix: KEY_PREFIX }),
    probeUsageSnapshotsByProviderImpl: async () => ({
      // Least-used selection must land on `writer` first, like the use/watch tests.
      "openai-codex": Object.fromEntries(labels.map((label, index) => [label, usage(label === "writer" ? 10 : 20 + index)])),
      anthropic: {},
    }),
  };
}

function listCopiedRollouts({ codexHome, exclude }) {
  const root = path.join(codexHome, "sessions");
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(entryPath);
      else if (entry.isFile() && entry.name.endsWith(".jsonl") && entryPath !== exclude) found.push(entryPath);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return found;
}

test("resume-fresh rotates, copies the thread into a new id, scrubs it, and resumes the copy", async () => {
  const { home, codexHome, sourcePath, connectRedisStoreImpl, probeUsageSnapshotsByProviderImpl } = await setup();
  const sourceBytes = fs.readFileSync(sourcePath, "utf8");
  let launched = null;
  const out = await runCli(["codex", "resume-fresh", SOURCE_THREAD, "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl,
    env: { CODEX_THREAD_ID: SOURCE_THREAD, HERDR_PANE_ID: "w1:p1" },
    stdout: { isTTY: true },
    spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
    runCodexInteractiveImpl: async (request) => {
      launched = request;
      return { code: 0, signal: null };
    },
  });

  const copies = listCopiedRollouts({ codexHome, exclude: sourcePath });
  assert.equal(copies.length, 1);
  const copiedLines = fs.readFileSync(copies[0], "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const newId = copiedLines[0].payload.id;
  assert.equal(copiedLines[0].payload.session_id, newId);
  assert.notEqual(newId, SOURCE_THREAD);
  assert.equal(launched.resumeFreshThreadId, newId);
  assert.deepEqual(launched.args, ["-c", 'service_tier="default"', "-p", "yolo", "resume", newId]);
  assert.equal(launched.env.CODEX_THREAD_ID, undefined);
  assert.equal(launched.env.HERDR_PANE_ID, "w1:p1");
  assert.equal(copiedLines[0].payload.forked_from_id, undefined);
  assert.equal(copiedLines[0].payload.history_base, undefined);
  assert.equal(fs.readFileSync(copies[0], "utf8").includes(SOURCE_THREAD), false);
  assert.equal(fs.readFileSync(copies[0], "utf8").includes(TURN), false);
  assert.equal(copiedLines[1].payload.internal_chat_message_metadata_passthrough.create_time, undefined);

  // The source thread is untouched.
  assert.equal(fs.readFileSync(sourcePath, "utf8"), sourceBytes);
  assert.equal(fs.existsSync(sourcePath), true);

  // Receipts name the rotation, the new thread, and the untouched source.
  assert.match(out, /\[aim\] Codex account: writer/);
  assert.match(out, new RegExp(`\\[aim\\] new thread ${newId} from ${SOURCE_THREAD}`));
  assert.match(out, /\[aim\] source thread untouched/);

  // Launch admission owns privacy policy; thread copying leaves shared settings alone.
  assert.equal(fs.readFileSync(path.join(codexHome, "yolo.config.toml"), "utf8"),
    'model = "gpt-6-astra"\n\n[features]\ngoals = true\n');
  const installationId = fs.readFileSync(path.join(launched.prepared.accountRoot, "installation_id"), "utf8").trim();
  assert.equal(installationId, launched.prepared.installationId);
  assert.match(installationId, /^[a-f0-9-]{36}$/);

});

test("resume-fresh archives through the recorded creator, even when a third account was active", async (t) => {
  const { home, codexHome, sourcePath, connectRedisStoreImpl } = await setup(
    ["boss", "writer", "coder"], { creatorAccountId: "acct_1" },
  );
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  await runCli(["codex", "use", "coder", "--home", home], { connectRedisStoreImpl, env: {} });
  const launches = [];
  const { exitCode } = await runCliWithExitCode(["codex", "resume-fresh", SOURCE_THREAD, "--archive-source", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({
      "openai-codex": { boss: usage(100), writer: usage(10), coder: usage(20) }, anthropic: {},
    }),
    env: { CODEX_THREAD_ID: SOURCE_THREAD },
    spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
    runCodexInteractiveImpl: async (request) => {
      launches.push(request);
      return { code: 0, signal: null };
    },
  });
  assert.equal(exitCode, 0);
  assert.equal(launches.length, 2);
  const [copy, archive] = launches;
  assert.equal(copy.prepared.accountId, "acct_2");
  assert.equal(copy.args.includes(SOURCE_THREAD), false);
  assert.equal(archive.prepared.accountId, "acct_1");
  assert.equal(archive.env.CODEX_HOME, archive.prepared.codexHome);
  assert.equal(archive.env.CODEX_THREAD_ID, undefined);
  assert.notEqual(archive.env.CODEX_HOME, copy.env.CODEX_HOME);
  assert.deepEqual(archive.args, ["archive", SOURCE_THREAD]);
  assert.equal(JSON.parse(fs.readFileSync(activeCodexAuthFile(home), "utf8")).tokens.account_id, "acct_2");
  const [copiedRollout] = listCopiedRollouts({ codexHome, exclude: sourcePath });
  const copiedMeta = JSON.parse(fs.readFileSync(copiedRollout, "utf8").split("\n")[0]);
  assert.equal(copiedMeta.payload.creator_account_id, undefined);
});

for (const [creatorAccountId, reason] of [
  [undefined, /does not record the creating account/],
  ["unavailable-creator", /creating account needs a healthy local login/],
]) {
  test(`resume-fresh never guesses the archive account (${creatorAccountId ?? "missing creator"})`, async (t) => {
    const { home, connectRedisStoreImpl, probeUsageSnapshotsByProviderImpl } = await setup(
      ["boss", "writer"], { creatorAccountId },
    );
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl, env: {} });
    const launches = [];
    const warnings = [];
    const { exitCode } = await runCliWithExitCode(["codex", "resume-fresh", SOURCE_THREAD, "--archive-source", "--home", home], {
      connectRedisStoreImpl,
      probeUsageSnapshotsByProviderImpl,
      env: {},
      stderr: { write: (line) => warnings.push(line) },
      spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
      runCodexInteractiveImpl: async (request) => {
        launches.push(request);
        return { code: 0, signal: null };
      },
    });
    assert.equal(exitCode, 0);
    assert.deepEqual(launches.map((request) => request.prepared.accountId), ["acct_2"]);
    assert.equal(launches[0].args.includes(SOURCE_THREAD), false);
    assert.match(warnings.join(""), reason);
  });
}

test("resume-fresh chains: the copy becomes the next source and the account rotates again", async () => {
  const { home, codexHome, sourcePath, connectRedisStoreImpl, probeUsageSnapshotsByProviderImpl } = await setup();
  const launches = [];
  const run = (sourceId) => runCli(["codex", "resume-fresh", sourceId, "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl,
    env: {},
    spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
    runCodexInteractiveImpl: async (request) => {
      launches.push(request.args[5]);
      return { code: 0, signal: null };
    },
  });

  await run(SOURCE_THREAD);
  await run(launches[0]);
  assert.equal(new Set(launches).size, 2);
  assert.equal(launches[0] !== SOURCE_THREAD, true);
  const copied = listCopiedRollouts({ codexHome, exclude: sourcePath });
  assert.equal(copied.length, 2);
  for (const file of copied) {
    const header = JSON.parse(fs.readFileSync(file, "utf8").split("\n")[0]);
    assert.equal(header.payload.session_id, header.payload.id);
    assert.equal(fs.readFileSync(file, "utf8").includes(SOURCE_THREAD), false);
  }
});

test("resume-fresh does not copy or launch when no alternate account exists", async () => {
  const { home, codexHome, sourcePath, connectRedisStoreImpl } = await setup(["boss"]);
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl, env: {} });
  const result = await runCliWithExitCode(["codex", "resume-fresh", SOURCE_THREAD, "--home", home], {
    connectRedisStoreImpl,
    env: {},
    probeUsageSnapshotsByProviderImpl: async () => ({ "openai-codex": { boss: usage(10) }, anthropic: {} }),
    spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
    runCodexInteractiveImpl: async () => assert.fail("must not launch without a rotated account"),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.stdout).activated.receipt.blockers[0].reason, "no_alternate_pool_account");
  assert.deepEqual(listCopiedRollouts({ codexHome, exclude: sourcePath }), []);
});

test("resume-fresh --dry-run is side-effect free: no rotation, no copy, no profile or install-id write", async () => {
  const { home, codexHome, sourcePath, connectRedisStoreImpl, probeUsageSnapshotsByProviderImpl } = await setup();
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl, env: {} });
  const authBefore = fs.readFileSync(activeCodexAuthFile(home), "utf8");
  const profileBefore = fs.readFileSync(path.join(codexHome, "yolo.config.toml"), "utf8");
  const installBefore = fs.existsSync(path.join(codexHome, "installation_id"))
    ? fs.readFileSync(path.join(codexHome, "installation_id"), "utf8")
    : null;

  const out = await runCli(["codex", "resume-fresh", SOURCE_THREAD, "--dry-run", "--archive-source", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl,
    env: {},
    spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
    runCodexInteractiveImpl: async () => assert.fail("dry run must not launch"),
  });
  const plan = JSON.parse(out);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.rotated, false);
  assert.equal(plan.source.id, SOURCE_THREAD);
  assert.equal(plan.scrub.dropReasoning, true);
  assert.equal(plan.scrub.dropCompaction, false);
  assert.equal(plan.source.childThreads, 0);
  assert.equal(Object.hasOwn(plan, "analytics"), false);
  assert.equal(plan.scan.ids > 0, true);
  assert.ok(plan.target.id);

  assert.deepEqual(listCopiedRollouts({ codexHome, exclude: sourcePath }), []);
  assert.equal(fs.readFileSync(activeCodexAuthFile(home), "utf8"), authBefore);
  assert.equal(fs.readFileSync(path.join(codexHome, "yolo.config.toml"), "utf8"), profileBefore);
  assert.equal(
    fs.existsSync(path.join(codexHome, "installation_id")) ? fs.readFileSync(path.join(codexHome, "installation_id"), "utf8") : null,
    installBefore,
  );
});

test("compacted sources copy by default with the memory intact; --drop-compaction is the opt-out", async (t) => {
  await t.test("default copies with the compaction blob intact and launches", async () => {
    const { home, codexHome, sourcePath, connectRedisStoreImpl, probeUsageSnapshotsByProviderImpl } = await setup(["boss", "writer"], { compacted: true });
    let launched = null;
    const out = await runCli(["codex", "resume-fresh", SOURCE_THREAD, "--home", home], {
      connectRedisStoreImpl,
      probeUsageSnapshotsByProviderImpl,
      env: {},
      stdout: { isTTY: true },
      spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
      runCodexInteractiveImpl: async (request) => {
        launched = request;
        return { code: 0, signal: null };
      },
    });
    const copies = listCopiedRollouts({ codexHome, exclude: sourcePath });
    assert.equal(copies.length, 1);
    const text = fs.readFileSync(copies[0], "utf8");
    assert.equal(text.includes("ENCRYPTED_COMPACTION_BLOB"), true, "memory survives by default");
    assert.equal(text.includes(SOURCE_THREAD), false);
    assert.equal(text.includes(TURN), false);
    assert.equal(launched.args[5], JSON.parse(text.split("\n")[0]).payload.id);
    assert.match(out, /1 compaction blob\(s\) kept/);
    assert.match(out, /still shared with the old account by design/);
  });

  await t.test("--keep-reasoning also keeps reasoning blobs", async () => {
    const { home, codexHome, sourcePath, connectRedisStoreImpl, probeUsageSnapshotsByProviderImpl } = await setup(["boss", "writer"], { compacted: true });
    let launched = null;
    await runCli(["codex", "resume-fresh", SOURCE_THREAD, "--keep-reasoning", "--home", home], {
      connectRedisStoreImpl,
      probeUsageSnapshotsByProviderImpl,
      env: {},
      spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
      runCodexInteractiveImpl: async (request) => {
        launched = request;
        return { code: 0, signal: null };
      },
    });
    const copies = listCopiedRollouts({ codexHome, exclude: sourcePath });
    assert.equal(copies.length, 1);
    const text = fs.readFileSync(copies[0], "utf8");
    assert.equal(text.includes("ENCRYPTED_COMPACTION_BLOB"), true);
    assert.equal(text.includes(SOURCE_THREAD), false);
    assert.equal(text.includes(TURN), false);
    assert.equal(launched.args[5], JSON.parse(text.split("\n")[0]).payload.id);
  });

  await t.test("--drop-compaction copies without the blob", async () => {
    const { home, codexHome, sourcePath, connectRedisStoreImpl, probeUsageSnapshotsByProviderImpl } = await setup(["boss", "writer"], { compacted: true });
    await runCli(["codex", "resume-fresh", SOURCE_THREAD, "--drop-compaction", "--home", home], {
      connectRedisStoreImpl,
      probeUsageSnapshotsByProviderImpl,
      env: {},
      spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
      runCodexInteractiveImpl: async () => ({ code: 0, signal: null }),
    });
    const copies = listCopiedRollouts({ codexHome, exclude: sourcePath });
    assert.equal(copies.length, 1);
    const text = fs.readFileSync(copies[0], "utf8");
    assert.equal(text.includes("ENCRYPTED_COMPACTION_BLOB"), false);
    assert.equal(text.includes(SOURCE_THREAD), false);
  });
});

test("resume-fresh refuses bad ids but copies threads that spawned subagents", async (t) => {
  const { home, connectRedisStoreImpl } = await setup();
  await assert.rejects(
    () => runCli(["codex", "resume-fresh", "not-a-uuid", "--home", home], { connectRedisStoreImpl, env: {} }),
    /needs a Codex thread id/,
  );
  await assert.rejects(
    () => runCli(["codex", "resume-fresh", "--home", home], { connectRedisStoreImpl, env: {} }),
    /Usage: aim codex resume-fresh/,
  );

  await t.test("a thread that spawned subagents is copied and its child ids are retired", async () => {
    const spawned = await setup(["boss", "writer"], { withSpawnEvent: true, spawnItemType: "SubAgentActivity" });
    const child = "01a0b222-95ce-7fa3-96d8-680acb15cbc1";
    let launched = null;
    const out = await runCli(["codex", "resume-fresh", SOURCE_THREAD, "--home", spawned.home], {
      connectRedisStoreImpl: spawned.connectRedisStoreImpl,
      probeUsageSnapshotsByProviderImpl: spawned.probeUsageSnapshotsByProviderImpl,
      env: {},
      stdout: { isTTY: true },
      spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
      runCodexInteractiveImpl: async (request) => {
        launched = request;
        return { code: 0, signal: null };
      },
    });
    const copies = listCopiedRollouts({ codexHome: spawned.codexHome, exclude: spawned.sourcePath });
    assert.equal(copies.length, 1);
    const text = fs.readFileSync(copies[0], "utf8");
    assert.equal(text.includes(child), false, "the child thread id is retired");
    assert.equal(text.includes(SOURCE_THREAD), false);
    assert.equal(launched.args[4], "resume");
    assert.match(out, /1 child thread id\(s\) retired/);
  });
});

test("direct Codex sessions in a pod use its installed skill selection once", async (t) => {
  const { home, connectRedisStoreImpl, probeUsageSnapshotsByProviderImpl } = await setup();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const seat = path.join(home, "seat");
  const fleet = path.join(home, ".devcluster", "pod-dashboard", "fleet");
  fs.mkdirSync(seat);
  fs.mkdirSync(fleet, { recursive: true });
  fs.writeFileSync(path.join(seat, ".pod-skills.json"), JSON.stringify({ names: ["example"] }));
  fs.writeFileSync(path.join(fleet, "pod_codex_skills.py"), `
import json, pathlib
def launch_args(home):
    assert json.loads((pathlib.Path(home)/".pod-skills.json").read_text())["names"] == ["example"]
    return ["-c", "skills.config=[{name='outside',enabled=false}]"]
`);
  async function launch(action, args) {
    let flags;
    await runCli(["codex", ...action, "--home", home, "--", ...args], {
      connectRedisStoreImpl, probeUsageSnapshotsByProviderImpl,
      env: {},
      spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
      runCodexInteractiveImpl: async request => {
        flags = request.args;
        return { code: 0, signal: null };
      },
    });
    assert.ok(flags);
    return flags;
  }
  const standardTier = ["-c", 'service_tier="default"'];
  const selection = "skills.config=[{name='outside',enabled=false}]";
  const podFlags = [...standardTier, "-c", selection];

  await t.test("resumes replace stale selection", async () => {
    for (const action of ["resume-fresh", "resume"]) {
      const flags = await launch([action, SOURCE_THREAD], ["-C", seat, "-c", "skills.config=[]"]);
      assert.ok(flags.includes("resume"));
      assert.deepEqual(flags.filter(arg => arg.startsWith("skills.config=")), [selection]);
    }
  });

  await t.test("fresh exec finds the pod marker in its current directory", async () => {
    const previousCwd = process.cwd();
    process.chdir(seat);
    try {
      const args = ["exec", "--skip-git-repo-check", "prompt with spaces\nand a newline"];
      assert.deepEqual(await launch(["run"], args), [...podFlags, ...args]);
      const ordinary = ["-C", home, "--config=skills.config=[]", ...args];
      assert.deepEqual(await launch(["run"], ordinary), [...standardTier, ...ordinary]);
    } finally {
      process.chdir(previousCwd);
    }
  });

  await t.test("a scratch helper uses the containing seat and keeps its own working directory", async () => {
    const scratch = path.join(seat, "scratch", "job");
    fs.mkdirSync(scratch, { recursive: true });
    const args = ["exec", "--skip-git-repo-check", "-C", scratch, "read brief.md"];
    assert.deepEqual(await launch(["run"], args),
      [...podFlags, "-c", 'project_root_markers=[".git",".pod-skills.json"]', ...args]);
    const elsewhere = path.join(seat, "other");
    fs.symlinkSync(home, elsewhere, "dir");
    const outside = ["-C", elsewhere, "exec", "ordinary"];
    assert.deepEqual(await launch(["run"], outside), [...standardTier, ...outside]);
    fs.mkdirSync(path.join(scratch, ".git"));
    assert.deepEqual(await launch(["run"], args), [...standardTier, ...args]);
  });

  await t.test("fresh interactive and review use the effective directory and replace stale flags", async () => {
    for (const args of [["-m", "gpt-6.3-astra", "prompt"], ["review", "--uncommitted"], ["e", "review", "--uncommitted"]]) {
      const effective = [`--cd=${seat}`, ...args];
      assert.deepEqual(await launch(["run"], ["--config=skills.config=[]", ...effective]), [...podFlags, ...effective]);
    }
  });

  await t.test("inspection, non-session and model-only requests preserve their arguments", async () => {
    for (const args of [["exec", "--help"], ["features", "list"]]) {
      const effective = ["-C", seat, ...args];
      assert.deepEqual(await launch(["run"], effective), [...standardTier, ...effective]);
    }
    const args = ["-C", seat, "exec", "prompt"];
    assert.deepEqual(await launch(["run", "--model-only"], args), [...standardTier, ...args]);
  });
});

test("resume-fresh carries a dated Pod Base assignment locally before the new thread runs", async () => {
  const { home, sourcePath, connectRedisStoreImpl, probeUsageSnapshotsByProviderImpl } = await setup();
  const directory = path.join(home, ".aimgr", "session-scopes", "codex");
  const fleet = path.join(home, ".devcluster", "pod-dashboard", "fleet");
  fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(fleet, { recursive: true });
  fs.writeFileSync(path.join(directory, SOURCE_THREAD + ".jsonl"), "local scope");
  fs.writeFileSync(path.join(fleet, "session_scope.py"), [
    "from pathlib import Path",
    "def carry_codex_assignment(source, target, *, home):",
    "    Path(home, 'called').write_text(source + '\\n' + target)",
  ].join("\n"));
  let carried = false;
  await runCli(["codex", "resume-fresh", SOURCE_THREAD, "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl,
    env: {},
    spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
    runCodexInteractiveImpl: async ({ resumeFreshThreadId, env }) => {
      const [source, target] = fs.readFileSync(path.join(home, "called"), "utf8").split("\n");
      assert.equal(source, path.basename(sourcePath, ".jsonl"));
      assert.equal(target.endsWith("-" + resumeFreshThreadId), true);
      assert.equal(env.PD_FOR, undefined);
      carried = true;
      return { code: 0, signal: null };
    },
  });
  assert.equal(carried, true);
});
