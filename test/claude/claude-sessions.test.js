import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { captureLaunch } from "../../src/launch-evidence.js";
import { runClaudeCli } from "../../src/targets/claude-runner.js";
import {
  buildManagedClaudeSessionForkName,
  findManagedClaudeSessionFiles,
  listRecentManagedClaudeSessions,
  readManagedClaudeSessions,
  renderRecentManagedClaudeSessions,
  resolveManagedClaudeSession,
  stageManagedClaudeSessionFork,
} from "../../src/targets/claude-sessions.js";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { runCli } from "../helpers/cli-runner.js";
import { mkTempHome } from "../helpers/files.js";

const NOW_MS = Date.parse("2026-07-24T18:00:00.000Z");
const THREAD_IDS = Array.from(
  { length: 51 },
  (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
);

function writeManagedSession({
  home,
  account,
  threadId,
  cwd,
  timestamp,
  events = [],
  malformedTail = false,
  mtimeMs,
}) {
  fs.mkdirSync(cwd, { recursive: true });
  const sessionPath = path.join(
    home,
    ".aimgr",
    "claude-homes",
    account,
    ".claude",
    "projects",
    "project",
    `${threadId}.jsonl`,
  );
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  const entries = [
    {
      type: "user",
      sessionId: threadId,
      cwd,
      ...(timestamp ? { timestamp } : {}),
    },
    ...events,
  ];
  const lines = entries.map((entry) => JSON.stringify(entry));
  if (malformedTail) lines.push("{still-being-written");
  fs.writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
  if (Number.isFinite(mtimeMs)) {
    const mtime = new Date(mtimeMs);
    fs.utimesSync(sessionPath, mtime, mtime);
  }
  return sessionPath;
}

function seedFiftyOneSessions(home) {
  for (let index = 0; index < THREAD_IDS.length; index += 1) {
    const timestampMs = NOW_MS - ((index + 1) * 3_600_000);
    const timestamp = index === THREAD_IDS.length - 1
      ? null
      : new Date(timestampMs).toISOString();
    const events = [];
    if (index === 0) {
      events.push(
        {
          type: "ai-title",
          aiTitle: "Automatic title",
          timestamp,
        },
        {
          type: "custom-title",
          customTitle: "  Current\nrelease  ",
          timestamp,
        },
        {
          type: "custom-title",
          customTitle: "   ",
          timestamp,
        },
        {
          type: "assistant",
          isSidechain: false,
          message: { model: "claude-opus-4-8" },
          effort: "medium",
          timestamp,
        },
        {
          type: "assistant",
          isSidechain: true,
          message: { model: "claude-fable-5" },
          effort: "xhigh",
          timestamp,
        },
      );
    }
    if (index === 1) {
      events.push({
        type: "ai-title",
        aiTitle: "Investigate tokens",
        timestamp,
      });
    }
    writeManagedSession({
      home,
      account: index % 2 === 0 ? "pro5" : "qa",
      threadId: THREAD_IDS[index],
      cwd: path.join(home, "workspace", `project-${index + 1}`),
      timestamp,
      events,
      malformedTail: index === 0,
      mtimeMs: index === THREAD_IDS.length - 1 ? timestampMs : undefined,
    });
  }
}

test("managed Claude sessions list the newest 50 with persisted name and ID fallbacks", async () => {
  const home = mkTempHome();
  seedFiftyOneSessions(home);

  const allSessions = readManagedClaudeSessions({ homeDir: home });
  assert.equal(allSessions.length, 51);
  assert.deepEqual(allSessions.map((session) => session.threadId), THREAD_IDS);

  const sessions = listRecentManagedClaudeSessions({ homeDir: home });
  assert.equal(sessions.length, 50);
  assert.deepEqual(
    sessions.map((session) => session.rank),
    Array.from({ length: 50 }, (_, index) => index + 1),
  );
  assert.equal(sessions[0].account, "pro5");
  assert.equal(sessions[0].threadName, "Current release");
  assert.equal(sessions[0].thread, "Current release");
  assert.equal(sessions[0].model, "claude-opus-4-8");
  assert.equal(sessions[0].effort, "medium");
  assert.equal(sessions[1].threadName, "Investigate tokens");
  assert.equal(sessions[2].threadName, null);
  assert.equal(sessions[2].thread, THREAD_IDS[2]);

  const allListedSessions = listRecentManagedClaudeSessions({
    homeDir: home,
    limit: 51,
  });
  assert.equal(allListedSessions.length, 51);
  assert.equal(allListedSessions[50].rank, 51);
  assert.throws(
    () => listRecentManagedClaudeSessions({ homeDir: home, limit: 0 }),
    /positive integer/,
  );

  const rendered = renderRecentManagedClaudeSessions(sessions, {
    homeDir: home,
    nowMs: NOW_MS,
  });
  assert.match(rendered, /#\s+last_used\s+account\s+thread\s+working_directory/);
  assert.match(rendered, /1\s+1h ago\s+pro5\s+Current release\s+~\/workspace\/project-1/);
  assert.match(rendered, new RegExp(THREAD_IDS[2]));
  assert.doesNotMatch(rendered, new RegExp(THREAD_IDS[50]));

  let redisCalls = 0;
  const json = JSON.parse(await runCli(
    ["claude", "list", "--json", "--home", home],
    {
      nowImpl: () => NOW_MS,
      connectRedisStoreImpl: () => {
        redisCalls += 1;
        throw new Error("list must not connect to Redis");
      },
    },
  ));
  assert.equal(redisCalls, 0);
  assert.equal(json.sessions.length, 50);
  assert.deepEqual(json.sessions[0], {
    rank: 1,
    lastUsedAt: "2026-07-24T17:00:00.000Z",
    account: "pro5",
    threadName: "Current release",
    threadId: THREAD_IDS[0],
    cwd: path.join(home, "workspace", "project-1"),
  });

  const expandedJson = JSON.parse(await runCli(
    ["claude", "list", "51", "--json", "--home", home],
    { nowImpl: () => NOW_MS },
  ));
  assert.equal(expandedJson.sessions.length, 51);
  await assert.rejects(
    runCli(["claude", "list", "0", "--home", home]),
    /Usage: aim claude list \[count\]/,
  );
});

test("managed Claude session listing stops reading after the recent bound closes", () => {
  const home = mkTempHome();
  for (let index = 0; index < 10; index += 1) {
    const timestampMs = NOW_MS - (index * 3_600_000);
    writeManagedSession({
      home,
      account: "pro5",
      threadId: THREAD_IDS[index],
      cwd: path.join(home, "workspace", `bounded-${index}`),
      timestamp: new Date(timestampMs).toISOString(),
      mtimeMs: timestampMs,
    });
  }

  const originalOpenSync = fs.openSync;
  const reads = [];
  fs.openSync = (...args) => {
    reads.push(String(args[0]));
    return originalOpenSync(...args);
  };
  let sessions;
  try {
    sessions = listRecentManagedClaudeSessions({ homeDir: home, limit: 1 });
  } finally {
    fs.openSync = originalOpenSync;
  }

  assert.equal(sessions[0].threadId, THREAD_IDS[0]);
  assert.equal(new Set(reads).size, 4);
  assert.equal(reads.some((filePath) => filePath.endsWith(`${THREAD_IDS[9]}.jsonl`)), false);
});

test("Claude metadata streams large history and keeps old titles, latest runtime, and malformed-tail tolerance", (t) => {
  const home = mkTempHome();
  const transcript = writeManagedSession({ home, account: "pro5", threadId: THREAD_IDS[0],
    cwd: path.join(home, "workspace"), timestamp: new Date(NOW_MS).toISOString(),
    events: [{ type: "custom-title", customTitle: "Keep this old title" },
      ...Array.from({ length: 80 }, () => ({ type: "progress", data: "x".repeat(32 * 1024) })),
      { type: "assistant", message: { model: "claude-opus-4-8" }, effort: "xhigh",
        cwd: path.join(home, "workspace"), timestamp: new Date(NOW_MS + 1_000).toISOString() }],
    malformedTail: true });
  const original = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args) => {
    assert.notEqual(args[0], transcript, "metadata loaded a complete transcript");
    return original(...args);
  });
  const result = resolveManagedClaudeSession({ homeDir: home, selector: THREAD_IDS[0] });
  assert.equal(result.threadName, "Keep this old title");
  assert.equal(result.model, "claude-opus-4-8");
  assert.equal(result.effort, "xhigh");
  assert.equal(result.lastUsedMs, NOW_MS + 1_000);
});

test("untitled sessions get a short user prompt preview without tool results or injected context", () => {
  const home = mkTempHome();
  writeManagedSession({
    home, account: "pro5", threadId: THREAD_IDS[0], cwd: path.join(home, "project"),
    timestamp: new Date(NOW_MS).toISOString(),
    events: [
      { type: "user", isMeta: true, message: { content: "injected context" } },
      { type: "user", isSidechain: true, message: { content: "child task" } },
      { type: "user", message: { content: [{ type: "tool_result", content: "tool output" }] } },
      { type: "user", message: { content: [{ type: "text", text: "Fix\n the login flow " + "x".repeat(200) }] } },
      { type: "user", message: { content: "later follow-up" } },
    ],
  });
  const [session] = listRecentManagedClaudeSessions({ homeDir: home });
  assert.match(session.description, /^Fix the login flow /);
  assert.equal(session.description.length, 160);
  assert.equal(session.threadName, null);
  assert.doesNotMatch(session.description, /injected|child|tool output|later/);
});

test("picker account plus ID resolves the exact copy when the same ID exists in two homes", () => {
  const home = mkTempHome();
  for (const account of ["pro5", "pro7"]) {
    writeManagedSession({ home, account, threadId: THREAD_IDS[0], cwd: path.join(home, account), timestamp: new Date(NOW_MS).toISOString() });
  }
  assert.throws(() => resolveManagedClaudeSession({ homeDir: home, selector: THREAD_IDS[0] }), /more than one/);
  assert.equal(resolveManagedClaudeSession({ homeDir: home, selector: THREAD_IDS[0], account: "pro7" }).account, "pro7");
});

test("managed Claude recent ordering continues across equal mtime boundaries", () => {
  const home = mkTempHome();
  const tiedTimestamp = new Date(NOW_MS).toISOString();
  const laterCandidateIds = [
    "90000000-0000-4000-8000-000000000001",
    "90000000-0000-4000-8000-000000000002",
    "90000000-0000-4000-8000-000000000003",
    "90000000-0000-4000-8000-000000000004",
  ];
  for (let index = 0; index < laterCandidateIds.length; index += 1) {
    writeManagedSession({
      home,
      account: "pro5",
      threadId: laterCandidateIds[index],
      cwd: path.join(home, "workspace", `mtime-${index}`),
      timestamp: tiedTimestamp,
      mtimeMs: NOW_MS + ((laterCandidateIds.length - index) * 1_000),
    });
  }
  const winningThreadId = "10000000-0000-4000-8000-000000000001";
  writeManagedSession({
    home,
    account: "qa",
    threadId: winningThreadId,
    cwd: path.join(home, "workspace", "mtime-winner"),
    timestamp: tiedTimestamp,
    mtimeMs: NOW_MS,
  });

  assert.equal(
    listRecentManagedClaudeSessions({ homeDir: home, limit: 1 })[0].threadId,
    winningThreadId,
  );
});

test("managed Claude sessions resolve a row, thread ID, or unique exact name", () => {
  const home = mkTempHome();
  seedFiftyOneSessions(home);

  assert.equal(
    resolveManagedClaudeSession({ homeDir: home, selector: "2" }).threadId,
    THREAD_IDS[1],
  );
  assert.equal(
    resolveManagedClaudeSession({ homeDir: home, selector: THREAD_IDS[50] }).threadId,
    THREAD_IDS[50],
  );
  assert.equal(
    resolveManagedClaudeSession({ homeDir: home, selector: "51" }).threadId,
    THREAD_IDS[50],
  );
  assert.equal(
    resolveManagedClaudeSession({ homeDir: home, selector: " current RELEASE " }).threadId,
    THREAD_IDS[0],
  );
  assert.throws(
    () => resolveManagedClaudeSession({ homeDir: home, selector: "52" }),
    /was not found/,
  );
  assert.throws(
    () => resolveManagedClaudeSession({ homeDir: home, selector: "not-a-thread" }),
    /was not found/,
  );

  writeManagedSession({
    home,
    account: "pro7",
    threadId: "99999999-9999-4999-8999-999999999999",
    cwd: path.join(home, "workspace", "duplicate-name"),
    timestamp: new Date(NOW_MS - 100_000_000).toISOString(),
    events: [{
      type: "custom-title",
      customTitle: "Current release",
      timestamp: new Date(NOW_MS - 100_000_000).toISOString(),
    }],
  });
  assert.throws(
    () => resolveManagedClaudeSession({ homeDir: home, selector: "Current release" }),
    /session name "Current release" is ambiguous; use a row number or thread ID/,
  );

  fs.rmdirSync(path.join(home, "workspace", "project-2"));
  assert.throws(
    () => resolveManagedClaudeSession({ homeDir: home, selector: "2" }),
    /working directory is unavailable/,
  );
  assert.deepEqual(listRecentManagedClaudeSessions({ homeDir: mkTempHome() }), []);
});

test("managed Claude thread ID resolution ignores an invalid duplicate transcript", () => {
  const home = mkTempHome();
  const threadId = THREAD_IDS[0];
  writeManagedSession({
    home,
    account: "pro5",
    threadId,
    cwd: path.join(home, "workspace", "valid-duplicate"),
    timestamp: new Date(NOW_MS).toISOString(),
  });
  const invalidPath = path.join(
    home,
    ".aimgr",
    "claude-homes",
    "qa",
    ".claude",
    "projects",
    "project",
    `${threadId}.jsonl`,
  );
  fs.mkdirSync(path.dirname(invalidPath), { recursive: true });
  fs.writeFileSync(invalidPath, "{still-being-written\n", "utf8");

  assert.equal(
    resolveManagedClaudeSession({ homeDir: home, selector: threadId }).account,
    "pro5",
  );
});

test("exact and missing Claude IDs never open unrelated transcripts", (t) => {
  const home = mkTempHome();
  const target = writeManagedSession({ home, account: "pro5", threadId: THREAD_IDS[0],
    cwd: path.join(home, "workspace"), timestamp: new Date(NOW_MS).toISOString() });
  const unrelated = writeManagedSession({ home, account: "qa", threadId: THREAD_IDS[1],
    cwd: path.join(home, "workspace"), timestamp: new Date(NOW_MS).toISOString() });
  for (const method of ["readFileSync", "openSync"]) {
    const original = fs[method];
    t.mock.method(fs, method, (...args) => {
      assert.notEqual(args[0], unrelated, "an ID lookup opened unrelated history");
      return original(...args);
    });
  }
  assert.equal(resolveManagedClaudeSession({ homeDir: home, selector: THREAD_IDS[0] }).transcriptPath, target);
  assert.deepEqual(readManagedClaudeSessions({ homeDir: home, threadId: THREAD_IDS[2] }), []);
  assert.throws(() => resolveManagedClaudeSession({ homeDir: home, selector: THREAD_IDS[2] }), /was not found/);
});

test("native Claude ownership lookup opens no transcript bodies", (t) => {
  const home = mkTempHome();
  const target = writeManagedSession({ home, account: "pro5", threadId: THREAD_IDS[0],
    cwd: path.join(home, "workspace"), timestamp: new Date(NOW_MS).toISOString() });
  for (const method of ["readFileSync", "openSync"]) {
    const original = fs[method];
    t.mock.method(fs, method, (...args) => {
      assert.notEqual(args[0], target, "ownership lookup opened the transcript");
      return original(...args);
    });
  }
  assert.deepEqual(findManagedClaudeSessionFiles({ homeDir: home, threadId: THREAD_IDS[0] }),
    [{ transcriptPath: target, account: "pro5", threadId: THREAD_IDS[0] }]);
  assert.deepEqual(findManagedClaudeSessionFiles({ homeDir: home, threadId: THREAD_IDS[1] }), []);
});

test("managed Claude resume refuses to guess when exact runtime metadata is absent", async () => {
  const home = mkTempHome();
  const threadId = THREAD_IDS[0];
  writeManagedSession({
    home,
    account: "pro5",
    threadId,
    cwd: path.join(home, "workspace", "project"),
    timestamp: new Date(NOW_MS).toISOString(),
    events: [{
      type: "custom-title",
      customTitle: "Missing runtime metadata",
      timestamp: new Date(NOW_MS).toISOString(),
    }],
  });
  writeAimgrConfig({
    homeDir: home,
    config: { redis: { url: "redis://fake:6379", keyPrefix: "aimgr:test:" } },
  });
  let redisCalls = 0;
  for (const options of [[], ["--account", "qa"], ["--switch-account", "opus"], ["--switch-account", "fable"]]) {
    await assert.rejects(
      runCli(["claude", "resume", "Missing runtime metadata", ...options, "--home", home], {
        connectRedisStoreImpl: () => {
          redisCalls += 1;
          throw new Error("resume must fail before Redis I/O");
        },
      }),
      /does not record an exact model and effort; refusing to guess/,
    );
  }
  assert.equal(redisCalls, 0);
});

test("managed Claude session fork staging rekeys history and cleans only its destination copy", () => {
  const home = mkTempHome();
  const threadId = THREAD_IDS[0];
  const toolId = "toolu_01SourceToolUseIdentifier";
  const messageId = "msg_01SourceMessageIdentifier";
  const sourcePath = writeManagedSession({
    home,
    account: "pro10",
    threadId,
    cwd: path.join(home, "workspace", "puzzledb"),
    timestamp: new Date(NOW_MS).toISOString(),
    events: [{
      type: "custom-title",
      customTitle: "Review puzzle quality",
      timestamp: new Date(NOW_MS).toISOString(),
    }, {
      type: "assistant",
      sessionId: threadId,
      uuid: "11111111-1111-4111-8111-111111111111",
      parentUuid: "22222222-2222-4222-8222-222222222222",
      requestId: "req_01SourceRequestIdentifier",
      promptId: "33333333-3333-4333-8333-333333333333",
      message: { id: messageId, content: [{ type: "tool_use", id: toolId, name: "Read", input: {} }] },
    }, {
      type: "user",
      sessionId: threadId,
      parentUuid: "11111111-1111-4111-8111-111111111111",
      message: { content: [{ type: "tool_result", tool_use_id: toolId, content: "source tool result" }] },
    }],
  });
  const sourceCompanionPath = path.join(path.dirname(sourcePath), threadId);
  fs.mkdirSync(path.join(sourceCompanionPath, "tool-results"), { recursive: true });
  fs.writeFileSync(
    path.join(sourceCompanionPath, "tool-results", "result.txt"),
    `source tool result for ${toolId}\n`,
    "utf8",
  );
  const sourceContent = fs.readFileSync(sourcePath, "utf8");
  const session = resolveManagedClaudeSession({ homeDir: home, selector: threadId });
  const targetConfigDir = path.join(
    home,
    ".aimgr",
    "claude-homes",
    "pro11",
    ".claude",
  );

  assert.equal(
    buildManagedClaudeSessionForkName(session),
    "Review puzzle quality",
  );
  assert.equal(
    buildManagedClaudeSessionForkName({ ...session,
      threadName: "[fork from old/aaaaaaaa] [fork from older/bbbbbbbb] Review puzzle quality" }),
    "Review puzzle quality",
  );
  const staged = stageManagedClaudeSessionFork({ session, targetConfigDir });
  assert.notEqual(staged.stagedSessionId, threadId);
  assert.equal(path.basename(staged.targetTranscriptPath), `${staged.stagedSessionId}.jsonl`);
  assert.equal(fs.existsSync(staged.targetMarkerPath), true);
  const stagedContent = fs.readFileSync(staged.targetTranscriptPath, "utf8");
  const stagedReceiptPath = staged.targetTranscriptPath + ".usage-origin.json";
  const stagedReceipt = JSON.parse(fs.readFileSync(stagedReceiptPath, "utf8"));
  assert.equal(stagedReceipt.version, 1);
  assert.equal(stagedReceipt.source_path, path.relative(home, sourcePath));
  assert.equal(stagedReceipt.source_offset, Buffer.byteLength(sourceContent));
  assert.equal(stagedReceipt.copied_offset, Buffer.byteLength(stagedContent));
  assert.equal(fs.statSync(stagedReceiptPath).mode & 0o777, 0o600);
  for (const sourceId of [threadId, toolId, messageId, "req_01SourceRequestIdentifier",
    "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222",
    "33333333-3333-4333-8333-333333333333"]) {
    assert.equal(stagedContent.includes(sourceId), false, `staged transcript retained ${sourceId}`);
  }
  const stagedEntries = stagedContent.trim().split("\n").map(JSON.parse);
  assert.equal(stagedEntries[0].sessionId, staged.stagedSessionId);
  assert.equal(stagedEntries[2].message.content[0].id, stagedEntries[3].message.content[0].tool_use_id);
  assert.equal(stagedEntries[2].uuid, stagedEntries[3].parentUuid);
  assert.equal(
    fs.readFileSync(path.join(staged.targetCompanionPath, "tool-results", "result.txt"), "utf8"),
    `source tool result for ${stagedEntries[2].message.content[0].id}\n`,
  );
  assert.deepEqual(
    readManagedClaudeSessions({ homeDir: home })
      .filter((candidate) => candidate.threadId === threadId)
      .map((candidate) => candidate.account),
    ["pro10"],
  );

  staged.cleanup();
  assert.equal(fs.existsSync(staged.targetMarkerPath), false);
  assert.equal(fs.existsSync(staged.targetTranscriptPath), false);
  assert.equal(fs.existsSync(staged.targetCompanionPath), false);
  assert.equal(fs.existsSync(stagedReceiptPath), false);
  assert.equal(fs.readFileSync(sourcePath, "utf8"), sourceContent);
});

test("managed Claude session fork preserves non-UTF-8 tool output while rekeying identifiers", () => {
  const home = mkTempHome();
  const threadId = THREAD_IDS[0];
  const sourcePath = writeManagedSession({
    home,
    account: "pro15",
    threadId,
    cwd: path.join(home, "workspace", "psbrain"),
    timestamp: new Date(NOW_MS).toISOString(),
  });
  const sourceContent = fs.readFileSync(sourcePath);
  const sourceResults = path.join(path.dirname(sourcePath), threadId, "tool-results");
  fs.mkdirSync(sourceResults, { recursive: true });
  const toolOutput = (sessionId) => Buffer.concat([
    Buffer.from(`\uFEFFRésumé 日本語 ${sessionId}\n`),
    Buffer.from([0xe2, 0x0a, 0xff, 0x00, 0x80]),
    Buffer.from(`\n${sessionId} finished\n`),
  ]);
  const sourceOutput = toolOutput(threadId);
  const sourceOutputPath = path.join(sourceResults, `${threadId}.txt`);
  fs.writeFileSync(sourceOutputPath, sourceOutput);
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9]);
  fs.writeFileSync(path.join(sourceResults, "capture.jpg"), image);
  const sourceSubagents = path.join(path.dirname(sourcePath), threadId, "subagents");
  fs.mkdirSync(sourceSubagents, { recursive: true });
  fs.writeFileSync(path.join(sourceSubagents, "agent-a1.jsonl"), `${JSON.stringify({
    type: "assistant", sessionId: threadId,
    message: { content: [{ type: "thinking", thinking: "", signature: "SUBAGENTSIGBLOB" },
      { type: "text", text: "subagent answer" }] },
  })}\n`);
  const session = resolveManagedClaudeSession({ homeDir: home, selector: threadId });
  const targetConfigDir = path.join(home, ".aimgr", "claude-homes", "qa", ".claude");

  const staged = stageManagedClaudeSessionFork({ session, targetConfigDir });
  try {
    const subagent = JSON.parse(fs.readFileSync(
      path.join(staged.targetCompanionPath, "subagents", "agent-a1.jsonl"), "utf8",
    ));
    assert.deepEqual(subagent.message.content, [{ type: "text", text: "subagent answer" }]);
    assert.equal(subagent.sessionId, staged.stagedSessionId);
    const subagentPath = path.join(staged.targetCompanionPath, "subagents", "agent-a1.jsonl");
    const subagentReceipt = JSON.parse(fs.readFileSync(subagentPath + ".usage-origin.json", "utf8"));
    assert.equal(subagentReceipt.source_path, path.relative(home, path.join(sourceSubagents, "agent-a1.jsonl")));
    assert.equal(subagentReceipt.copied_offset, fs.statSync(subagentPath).size);
    const copied = fs.readFileSync(path.join(
      staged.targetCompanionPath, "tool-results", `${staged.stagedSessionId}.txt`,
    ));
    assert.deepEqual(copied, toolOutput(staged.stagedSessionId));
    assert.equal(copied.includes(Buffer.from(threadId)), false);
    assert.deepEqual(fs.readFileSync(path.join(staged.targetCompanionPath, "tool-results", "capture.jpg")), image);
  } finally {
    staged.cleanup();
  }
  assert.deepEqual(fs.readFileSync(sourcePath), sourceContent);
  assert.deepEqual(fs.readFileSync(sourceOutputPath), sourceOutput);
  assert.equal(fs.existsSync(staged.targetCompanionPath), false);
  assert.equal(fs.existsSync(staged.targetTranscriptPath), false);
});

test("managed Claude session fork staging leaves an existing destination transcript alone", () => {
  const home = mkTempHome();
  const threadId = THREAD_IDS[0];
  const sourcePath = writeManagedSession({
    home,
    account: "pro10",
    threadId,
    cwd: path.join(home, "workspace", "puzzledb"),
    timestamp: new Date(NOW_MS).toISOString(),
  });
  const session = resolveManagedClaudeSession({ homeDir: home, selector: threadId });
  const targetConfigDir = path.join(
    home,
    ".aimgr",
    "claude-homes",
    "pro11",
    ".claude",
  );
  const targetPath = path.join(
    targetConfigDir,
    "projects",
    path.basename(path.dirname(sourcePath)),
    `${threadId}.jsonl`,
  );
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, "existing destination\n", "utf8");

  const staged = stageManagedClaudeSessionFork({ session, targetConfigDir });
  assert.notEqual(staged.targetTranscriptPath, targetPath);
  staged.cleanup();
  assert.equal(fs.readFileSync(targetPath, "utf8"), "existing destination\n");
});

test("staged copies hold rows at their source offsets and the materialized copies carry no padding", (t) => {
  const home = mkTempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const [sourceId, forkedId] = THREAD_IDS;
  const thought = { type: "assistant", sessionId: sourceId, message: { content: [
    { type: "thinking", signature: "SIGBLOB" }, { type: "text", text: "answer" }] } };
  const last = { type: "user", sessionId: sourceId, message: { content: "LAST ROW" } };
  const sourcePath = writeManagedSession({
    home, account: "source", threadId: sourceId, cwd: path.join(home, "workspace"), events: [thought, last],
  });
  const helper = path.join("subagents", "agent-a1.jsonl");
  const sourceHelper = path.join(path.dirname(sourcePath), sourceId, helper);
  fs.mkdirSync(path.dirname(sourceHelper), { recursive: true });
  fs.writeFileSync(sourceHelper, [thought, last].map((row) => JSON.stringify(row) + "\n").join(""), { mode: 0o640 });
  const targetConfigDir = path.join(home, ".aimgr", "claude-homes", "target", ".claude");
  const staged = stageManagedClaudeSessionFork({ session: { transcriptPath: sourcePath, threadId: sourceId }, targetConfigDir });
  const stagedHelper = path.join(staged.targetCompanionPath, helper);
  for (const [source, copy] of [[sourcePath, staged.targetTranscriptPath], [sourceHelper, stagedHelper]]) {
    const before = fs.readFileSync(source, "utf8");
    const after = fs.readFileSync(copy, "utf8");
    assert.equal(after.length, before.length);
    assert.equal(after.indexOf("LAST ROW"), before.indexOf("LAST ROW"));
    assert.match(after, / \n/);
  }
  assert.equal(fs.statSync(stagedHelper).mode & 0o777, 0o640);

  const scratchDir = path.join(targetConfigDir, "scratch");
  fs.mkdirSync(path.join(scratchDir, "claude-501", "project", forkedId), { recursive: true });
  assert.equal(staged.materializeIfMissing({ scratchDir }), forkedId);
  staged.cleanup();
  const forkedPath = path.join(targetConfigDir, "projects", "project", `${forkedId}.jsonl`);
  const answered = { ...thought, message: { content: [{ type: "text", text: "answer" }] } };
  for (const [source, copy] of [[sourcePath, forkedPath], [sourceHelper, path.join(forkedPath.slice(0, -".jsonl".length), helper)]]) {
    const text = fs.readFileSync(copy, "utf8");
    assert.equal(text.split("\n").slice(-3).join("\n"),
      [answered, last].map((row) => JSON.stringify({ ...row, sessionId: forkedId }) + "\n").join(""));
    const receipt = JSON.parse(fs.readFileSync(copy + ".usage-origin.json", "utf8"));
    assert.equal(receipt.source_path, path.relative(home, source));
    assert.equal(receipt.source_offset, fs.statSync(source).size);
    assert.equal(receipt.copied_offset, Buffer.byteLength(text));
  }
});

test("staging clears what a killed launch left and nothing a live one may use", async (t) => {
  const home = mkTempHome();
  const [sourceId, deadId, liveId, emptyId, namedId] = THREAD_IDS;
  const homesRoot = path.join(home, ".aimgr", "claude-homes");
  const sourcePath = writeManagedSession({ home, account: "source", threadId: sourceId, cwd: path.join(home, "workspace") });
  const deadPid = String(spawnSync(process.execPath, ["--version"]).pid);
  const orphan = spawn(process.execPath, ["-e", "console.log(1); setTimeout(() => {}, 60000)", namedId]);
  t.after(() => {
    orphan.kill();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await new Promise((resolve) => orphan.stdout.once("data", resolve));
  const projectsRoot = path.join(homesRoot, "other", ".claude", "projects");
  const leave = (id, marker) => {
    const base = path.join(projectsRoot, "some-project", id);
    fs.mkdirSync(path.join(base, "subagents"), { recursive: true });
    fs.writeFileSync(path.join(base, "subagents", "agent-1.jsonl"), "{}\n");
    const files = [`${base}.jsonl`, `${base}.jsonl.usage-origin.json`, `${base}.aimgr-staged-fork`,
      path.join(projectsRoot, `${id}.aimgr-staged-fork`)];
    for (const file of files) fs.writeFileSync(file, file.endsWith("fork") ? marker : "{}\n");
    return [base, ...files];
  };
  const dead = leave(deadId, deadPid);
  const kept = [...leave(liveId, String(process.pid)), ...leave(emptyId, ""), ...leave(namedId, deadPid)];

  const staged = stageManagedClaudeSessionFork({
    session: { transcriptPath: sourcePath, threadId: sourceId }, targetConfigDir: path.join(homesRoot, "target", ".claude"),
  });
  assert.equal(fs.readFileSync(staged.targetMarkerPath, "utf8"), String(process.pid));
  assert.equal(fs.readFileSync(path.join(path.dirname(path.dirname(staged.targetMarkerPath)),
    path.basename(staged.targetMarkerPath)), "utf8"), String(process.pid));
  staged.cleanup();
  assert.deepEqual(dead.filter((file) => fs.existsSync(file)), []);
  assert.deepEqual(kept.filter((file) => !fs.existsSync(file)), []);
});

test("managed Claude session keeps starting seat cwd even after later Bash cd into pod-work (B-602)", () => {
  const home = mkTempHome();
  const threadId = THREAD_IDS[1];
  const seatDir = path.join(home, "workspace", "psbrain", "pods", "feature", "lead");
  const jobDir = path.join(home, "pod-work", "feature", "lead", "2026-12-04-job");
  fs.mkdirSync(jobDir, { recursive: true });
  writeManagedSession({
    home,
    account: "pro10",
    threadId,
    cwd: seatDir,
    timestamp: new Date(NOW_MS).toISOString(),
    events: [
      {
        type: "assistant",
        cwd: jobDir,
        message: { model: "claude-opus-4-8" },
        effort: "xhigh",
        timestamp: new Date(NOW_MS + 5_000).toISOString(),
      },
      {
        type: "custom-title",
        customTitle: "Feature lead session",
        cwd: jobDir,
        timestamp: new Date(NOW_MS + 10_000).toISOString(),
      },
    ],
  });

  const session = resolveManagedClaudeSession({ homeDir: home, selector: threadId });
  assert.equal(session.cwd, seatDir);
  assert.equal(session.model, "claude-opus-4-8");
  assert.equal(session.effort, "xhigh");
  assert.equal(session.threadName, "Feature lead session");
  assert.equal(session.lastUsedMs, NOW_MS + 10_000);
});

test("materialized Claude fork retains its copied boundary and exact launcher when native Claude appends",
  t => checkMaterializedFork(t, "fork"));
test("staged Claude resume preserves the donor when the file only materializes at exit",
  t => checkMaterializedFork(t, "resume"));

async function checkMaterializedFork(t, operation) {
  const home = mkTempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".devcluster"));
  fs.writeFileSync(path.join(home, ".devcluster", "machine"), "m5\n");
  const sourceId = THREAD_IDS[0];
  const forkedIdB = "a5c6df0b-dce0-4b7f-978e-9b79b6d97410";
  const forkedIdC = "0a813cb6-5bf8-4903-8b7f-8a9db82788b4";
  const cwd = path.join(home, "pod-homes", "pod-1107", "panelist-fable");
  const sourcePath = writeManagedSession({
    home,
    account: "marketing_merchandiser",
    threadId: sourceId,
    cwd,
    timestamp: new Date(NOW_MS).toISOString(),
    events: [
      {
        type: "assistant",
        cwd,
        message: { model: "claude-fable-1", content: [{ type: "text", text: "Tribunal analysis preserved" }] },
        effort: "medium",
        timestamp: new Date(NOW_MS + 1_000).toISOString(),
      },
    ],
  });
  const projectName = path.basename(path.dirname(sourcePath));

  const sessionA = resolveManagedClaudeSession({ homeDir: home, selector: sourceId });
  const targetB = path.join(home, ".aimgr", "claude-homes", "claude_seat_13", ".claude");
  const stagedB = stageManagedClaudeSessionFork({ session: sessionA, targetConfigDir: targetB });
  const scratchB = path.join(targetB, ".aim-private-runtime-cav9dg");
  fs.mkdirSync(path.join(scratchB, "claude-501", projectName, forkedIdB), { recursive: true });
  const freshUsage = {
    type: "assistant", sessionId: stagedB.stagedSessionId, cwd,
    message: { model: "claude-fable-1", usage: { input_tokens: 17, output_tokens: 5 } },
  };
  fs.appendFileSync(stagedB.targetTranscriptPath, JSON.stringify(freshUsage) + "\n");

  let materializeOptions;
  const parentId = THREAD_IDS[1];
  const launched = await runClaudeCli({
    preparedLaunch: {
      command: process.execPath, userHomeDir: home, homeDir: path.dirname(targetB), configDir: targetB,
    },
    cwd, noMcp: true, args: operation === "resume" ? ["-p", "--resume", stagedB.targetTranscriptPath, "--", "task"]
      : ["--fork-session", "-p", "--output-format", "json"],
    continuationOf: operation === "resume" ? sourceId : undefined,
    env: { CODEX_THREAD_ID: parentId },
    async prepareClaudeNativeInvocationImpl({ env, continuationOf }) {
      return {
        command: process.execPath, args: [], environment: {}, retainedPaths: { scratch: scratchB },
        launchEvidence: {
          configDir: targetB, persistence: true,
          context: captureLaunch({ runtime: "claude", mode: "headless", operation, continuationOf, homeDir: home, env }),
        },
        markStarted() {}, closeEnvironment() {},
      };
    },
    spawnImpl: () => ({ status: 0 }),
    onLaunchPrepared(options) { materializeOptions = options; },
  });
  assert.equal(launched.status, 0);
  assert.equal(stagedB.materializeIfMissing(materializeOptions), forkedIdB);
  stagedB.cleanup();

  // Temp staged file & marker are gone, while forkedIdB.jsonl is materialized and resumable!
  assert.equal(fs.existsSync(stagedB.targetTranscriptPath), false);
  assert.equal(fs.existsSync(stagedB.targetMarkerPath), false);
  const resolvedB = resolveManagedClaudeSession({ homeDir: home, selector: forkedIdB });
  assert.equal(resolvedB.account, "claude_seat_13");
  assert.equal(resolvedB.threadId, forkedIdB);
  assert.equal(resolvedB.cwd, cwd);
  assert.equal(resolvedB.model, "claude-fable-1");
  assert.equal(resolvedB.effort, "medium");
  assert.match(fs.readFileSync(resolvedB.transcriptPath, "utf8"), /Tribunal analysis preserved/);
  const receiptB = JSON.parse(fs.readFileSync(resolvedB.transcriptPath + ".usage-origin.json", "utf8"));
  assert.equal(receiptB.source_path, path.relative(home, sourcePath));
  assert.equal(receiptB.source_offset, fs.statSync(sourcePath).size);
  const finalStat = fs.lstatSync(resolvedB.transcriptPath, { bigint: true });
  const receiptDir = path.join(home, ".aimgr", "session-owners", "claude", "launch-evidence", forkedIdB);
  let names = [];
  for (let tries = 0; tries < 100 && names.length === 0; tries += 1) {
    try { names = fs.readdirSync(receiptDir).filter(name => name.endsWith(".json")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (!names.length) await delay(20);
  }
  assert.equal(names.length, 1);
  const launchProofPath = path.join(receiptDir, names[0]);
  const launchProof = JSON.parse(fs.readFileSync(launchProofPath, "utf8"));
  assert.equal(fs.statSync(launchProofPath).mode & 0o777, 0o600);
  assert.equal(launchProof.session_id, forkedIdB);
  assert.equal(launchProof.binding_evidence, "claude_materialized_fork");
  assert.equal(launchProof.operation, "fork");
  assert.equal(launchProof.continuation_of, operation === "resume" ? sourceId : undefined);
  assert.equal(launchProof.launch_mode, "headless");
  assert.equal(launchProof.parent_session_id, parentId);
  assert.equal(launchProof.parent_host, "m5");
  assert.equal(launchProof.parent_runtime, "codex");
  assert.equal(launchProof.file_id, `${finalStat.dev}:${finalStat.ino}`);
  assert.ok(receiptB.target_identity.startsWith(launchProof.file_id + ":"));
  const writtenB = fs.readFileSync(resolvedB.transcriptPath);
  assert.equal(writtenB[receiptB.copied_offset - 1], 10);
  assert.deepEqual(JSON.parse(writtenB.subarray(receiptB.copied_offset)), { ...freshUsage, sessionId: forkedIdB });
  const extendedSize = fs.statSync(resolvedB.transcriptPath).size;

  // Hop 2: claude_seat_13 -> pro4 (another 0-turn exit) still preserves full transcript under forkedIdC!
  const targetC = path.join(home, ".aimgr", "claude-homes", "pro4", ".claude");
  const stagedC = stageManagedClaudeSessionFork({ session: resolvedB, targetConfigDir: targetC });
  const scratchC = path.join(targetC, ".aim-private-runtime-xyz999");
  fs.mkdirSync(path.join(scratchC, "claude-501", projectName, forkedIdC), { recursive: true });

  assert.equal(stagedC.materializeIfMissing({ scratchDir: scratchC }), forkedIdC);
  stagedC.cleanup();

  const resolvedC = resolveManagedClaudeSession({ homeDir: home, selector: forkedIdC });
  assert.equal(resolvedC.account, "pro4");
  assert.equal(resolvedC.threadId, forkedIdC);
  assert.match(fs.readFileSync(resolvedC.transcriptPath, "utf8"), /Tribunal analysis preserved/);
  const receiptC = JSON.parse(fs.readFileSync(resolvedC.transcriptPath + ".usage-origin.json", "utf8"));
  assert.equal(receiptC.source_path, path.relative(home, resolvedB.transcriptPath));
  assert.equal(receiptC.source_identity, receiptB.target_identity);
  assert.equal(receiptC.source_offset, extendedSize);
  assert.equal(receiptC.copied_offset, fs.statSync(resolvedC.transcriptPath).size);
  assert.ok(receiptC.source_offset > receiptB.copied_offset);
}

test("stageManagedClaudeSessionFork materializeIfMissing does not overwrite transcript Claude already wrote", () => {
  const home = mkTempHome();
  const sourceId = THREAD_IDS[0];
  const forkedId = "b5c6df0b-dce0-4b7f-978e-9b79b6d97411";
  const cwd = path.join(home, "pod-homes", "pod-1107", "panelist-fable");
  const sourcePath = writeManagedSession({
    home,
    account: "pro10",
    threadId: sourceId,
    cwd,
    timestamp: new Date(NOW_MS).toISOString(),
  });
  const projectName = path.basename(path.dirname(sourcePath));
  const session = resolveManagedClaudeSession({ homeDir: home, selector: sourceId });
  const targetConfigDir = path.join(home, ".aimgr", "claude-homes", "pro11", ".claude");
  const staged = stageManagedClaudeSessionFork({ session, targetConfigDir });
  const scratch = path.join(targetConfigDir, ".aim-private-runtime-abc123");
  fs.mkdirSync(path.join(scratch, "claude-501", projectName, forkedId), { recursive: true });

  // Simulate Claude having flushed its own forked transcript after >=1 turns.
  const claudeWrittenPath = path.join(targetConfigDir, "projects", projectName, `${forkedId}.jsonl`);
  fs.writeFileSync(claudeWrittenPath, "claude-native-turn\n", "utf8");

  let observed = false;
  assert.equal(staged.materializeIfMissing({ scratchDir: scratch, onMaterialized() { observed = true; } }), null);
  assert.equal(observed, false);
  staged.cleanup();
  assert.equal(fs.readFileSync(claudeWrittenPath, "utf8"), "claude-native-turn\n");
});

test("native fork receipt covers ordered copied usage and excludes its new assistant reply", () => {
  const home = mkTempHome();
  const sourceId = THREAD_IDS[0];
  const forkedId = THREAD_IDS[1];
  const cwd = path.join(home, "workspace");
  const sourcePath = writeManagedSession({
    home, account: "source", threadId: sourceId, cwd, malformedTail: true,
    events: [{
      type: "assistant", uuid: THREAD_IDS[2], sessionId: sourceId,
      requestId: "req_fixture_original", timestamp: new Date(NOW_MS).toISOString(),
      message: { id: "msg_fixture_original", model: "claude-fable-1", usage: { input_tokens: 12, output_tokens: 4 } },
    }],
  });
  const targetConfigDir = path.join(home, ".aimgr", "claude-homes", "target", ".claude");
  const staged = stageManagedClaudeSessionFork({
    session: { transcriptPath: sourcePath, threadId: sourceId }, targetConfigDir,
  });
  const target = path.join(path.dirname(staged.targetTranscriptPath), `${forkedId}.jsonl`);
  const historical = fs.readFileSync(staged.targetTranscriptPath, "utf8").trimEnd().split("\n").map(JSON.parse)[1];
  const prefix = JSON.stringify({ ...historical, sessionId: forkedId, requestSessionId: staged.stagedSessionId }) + "\n";
  const newRow = {
    ...historical, sessionId: forkedId, uuid: THREAD_IDS[3],
    requestId: "req_fixture_new", timestamp: new Date(fs.statSync(staged.targetMarkerPath).mtimeMs + 1000).toISOString(),
    message: { ...historical.message, id: "msg_fixture_new" },
  };
  const transcript = prefix + JSON.stringify(newRow) + "\n";
  fs.writeFileSync(target, transcript);
  const ambiguousTarget = path.join(path.dirname(target), `${THREAD_IDS[4]}.jsonl`);
  fs.writeFileSync(ambiguousTarget, JSON.stringify({
    ...historical, sessionId: THREAD_IDS[4], requestSessionId: staged.stagedSessionId,
    message: { ...historical.message, usage: { input_tokens: 999, output_tokens: 4 } },
  }) + "\n");
  const unrelatedTarget = path.join(path.dirname(target), `${THREAD_IDS[5]}.jsonl`);
  fs.writeFileSync(unrelatedTarget, JSON.stringify({ ...newRow, sessionId: THREAD_IDS[5] }) + "\n");

  try {
    assert.equal(staged.materializeIfMissing(), null);
    const receipt = JSON.parse(fs.readFileSync(target + ".usage-origin.json", "utf8"));
    assert.equal(receipt.source_path, path.relative(home, sourcePath));
    assert.equal(receipt.source_offset, fs.statSync(sourcePath).size - Buffer.byteLength("{still-being-written\n"));
    assert.equal(receipt.copied_offset, Buffer.byteLength(prefix));
    assert.notEqual(receipt.source_identity, receipt.target_identity);
    assert.equal(fs.readFileSync(target, "utf8"), transcript);
    assert.equal(JSON.parse(fs.readFileSync(ambiguousTarget + ".usage-origin.json", "utf8")).status, "pending");
    assert.equal(fs.existsSync(unrelatedTarget + ".usage-origin.json"), false);
  } finally {
    staged.cleanup();
  }
  assert.equal(fs.existsSync(target + ".usage-origin.json"), true);
});

test("native fork receipt covers reordered and repeated zeroed copies only within the copied prefix", (t) => {
  const home = mkTempHome();
  const sourceId = THREAD_IDS[0];
  const usage = {
    input_tokens: 12,
    output_tokens: 4,
    cache_creation_input_tokens: 17,
    cache_read_input_tokens: 33,
    cache_creation: { ephemeral_5m_input_tokens: 17, ephemeral_1h_input_tokens: 0 },
    server_tool_use: null,
  };
  const sourcePath = writeManagedSession({
    home, account: "source", threadId: sourceId, cwd: path.join(home, "workspace"),
    events: [1, 2, 3].map((index) => ({
      type: "assistant", uuid: THREAD_IDS[index], sessionId: sourceId,
      requestId: `req_fixture_${index}`, timestamp: new Date(NOW_MS + index).toISOString(),
      message: { id: `msg_fixture_${index}`, model: "claude-fable-1", usage },
    })),
  });
  const targetConfigDir = path.join(home, ".aimgr", "claude-homes", "target", ".claude");
  const staged = stageManagedClaudeSessionFork({
    session: { transcriptPath: sourcePath, threadId: sourceId }, targetConfigDir,
  });
  t.after(() => {
    try {
      staged.cleanup();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  const [, first, second, third] = fs.readFileSync(staged.targetTranscriptPath, "utf8").trimEnd().split("\n").map(JSON.parse);
  const zeroedUsage = {
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    input_tokens: 0,
    server_tool_use: null,
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 17 },
  };
  const copiedFirst = { ...first, requestSessionId: staged.stagedSessionId };
  const zeroed = (row) => ({
    ...row, requestSessionId: staged.stagedSessionId, message: { ...row.message, usage: zeroedUsage },
  });
  const fresh = {
    ...third, uuid: THREAD_IDS[4], requestId: "req_fixture_fresh",
    timestamp: new Date(fs.statSync(staged.targetMarkerPath).mtimeMs + 1000).toISOString(),
    message: { ...third.message, id: "msg_fixture_fresh" },
  };
  const jsonl = (rows, sessionId) => rows.map((row) => JSON.stringify({ ...row, sessionId }) + "\n").join("");
  const writeTarget = (index, rows) => {
    const sessionId = THREAD_IDS[index];
    const targetPath = path.join(path.dirname(staged.targetTranscriptPath), `${sessionId}.jsonl`);
    fs.writeFileSync(targetPath, jsonl(rows, sessionId));
    return targetPath + ".usage-origin.json";
  };

  const copied = [zeroed(second), zeroed(first), zeroed(first), zeroed(third)];
  const usageReceipt = writeTarget(5, [...copied, fresh]);
  const noTurnReceipt = writeTarget(6, copied);
  const pending = [
    ["a nonzero copy behind the staged position", [zeroed(second), zeroed(first), copiedFirst]],
    ["a nonzero copy at a previously matched position", [zeroed(second), zeroed(first), second]],
    ["a zeroed copy after the first new reply", [zeroed(first), fresh, zeroed(second)]],
    ["changed request ID", [{ ...zeroed(first), requestId: fresh.requestId }]],
    ["changed message ID", [{ ...zeroed(first), message: { ...zeroed(first).message, id: fresh.message.id } }]],
    ["changed model", [{ ...zeroed(first), message: { ...zeroed(first).message, model: "claude-opus-4-8" } }]],
    ["changed timestamp", [{ ...zeroed(first), timestamp: fresh.timestamp }]],
    ["changed assistant UUID", [{ ...zeroed(first), uuid: fresh.uuid }]],
    ["increased input tokens", [{ ...zeroed(first), message: { ...first.message, usage: { ...zeroedUsage, input_tokens: 13 } } }]],
    ["different reasoning tokens", [{ ...zeroed(first), message: { ...first.message, usage: { ...zeroedUsage, reasoning_tokens: 1 } } }]],
    ["changed ancillary usage", [{ ...zeroed(first), message: { ...first.message, usage: { ...zeroedUsage, cache_creation: null } } }]],
  ].map(([scenario, rows], index) => [scenario, writeTarget(index + 7, rows)]);
  const missingStageLink = writeTarget(18, [{ ...zeroed(first), requestSessionId: undefined }]);

  staged.observeNativeUsage();
  const receipt = JSON.parse(fs.readFileSync(usageReceipt, "utf8"));
  assert.equal(receipt.source_path, path.relative(home, sourcePath));
  assert.equal(receipt.source_offset, fs.statSync(sourcePath).size);
  assert.equal(receipt.copied_offset, Buffer.byteLength(jsonl(copied, THREAD_IDS[5])));
  assert.equal(fs.existsSync(noTurnReceipt), false);

  assert.equal(staged.materializeIfMissing(), null);
  assert.equal(JSON.parse(fs.readFileSync(noTurnReceipt, "utf8")).copied_offset, Buffer.byteLength(jsonl(copied, THREAD_IDS[6])));
  for (const [scenario, receiptPath] of pending) {
    assert.equal(JSON.parse(fs.readFileSync(receiptPath, "utf8")).status, "pending", scenario);
  }
  assert.equal(fs.existsSync(missingStageLink), false);
});

test("native fork of an earlier native fork proves preserved request-session pointers against its chosen donor", (t) => {
  const home = mkTempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const [sourceId, donorId, targetId] = THREAD_IDS;
  const usage = { input_tokens: 12, output_tokens: 4, cache_creation_input_tokens: 17, cache_read_input_tokens: 33 };
  const sourcePath = writeManagedSession({
    home, account: "source", threadId: sourceId, cwd: path.join(home, "workspace"),
    events: [{
      type: "assistant", sessionId: sourceId, uuid: THREAD_IDS[3],
      timestamp: new Date(NOW_MS).toISOString(), requestId: "req_original_fixture",
      message: { id: "msg_original_fixture", model: "claude-fable-1", usage },
    }],
  });
  const stage = (transcriptPath, threadId, account) => stageManagedClaudeSessionFork({
    session: { transcriptPath, threadId },
    targetConfigDir: path.join(home, ".aimgr", "claude-homes", account, ".claude"), homeDir: home,
  });
  const readRows = (filePath) => fs.readFileSync(filePath, "utf8").trimEnd().split("\n").map(JSON.parse);
  const jsonl = (rows, sessionId) => rows.map((row) => JSON.stringify({ ...row, sessionId }) + "\n").join("");
  const receiptFor = (filePath) => JSON.parse(fs.readFileSync(filePath + ".usage-origin.json", "utf8"));
  const firstStage = stage(sourcePath, sourceId, "donor");
  const [, original] = readRows(firstStage.targetTranscriptPath);
  const inherited = { ...original, requestSessionId: firstStage.stagedSessionId };
  const fresh = {
    ...original, uuid: THREAD_IDS[4], requestId: "req_donor_fixture",
    timestamp: new Date(fs.statSync(firstStage.targetMarkerPath).mtimeMs + 1000).toISOString(),
    message: { ...original.message, id: "msg_donor_fixture" },
  };
  const donorPath = path.join(path.dirname(firstStage.targetTranscriptPath), `${donorId}.jsonl`);
  fs.writeFileSync(donorPath, jsonl([inherited, fresh], donorId));
  firstStage.materializeIfMissing();
  firstStage.cleanup();
  const donorReceipt = receiptFor(donorPath);
  assert.equal(donorReceipt.copied_offset, Buffer.byteLength(jsonl([inherited], donorId)));

  const secondStage = stage(donorPath, donorId, "target");
  const [stagedInherited, stagedFresh] = readRows(secondStage.targetTranscriptPath);
  assert.notEqual(stagedInherited.requestSessionId, firstStage.stagedSessionId);
  assert.notEqual(stagedInherited.requestSessionId, secondStage.stagedSessionId);
  const zeroed = {
    ...stagedInherited, message: { ...stagedInherited.message, usage: Object.fromEntries(Object.keys(usage).map(key => [key, 0])) },
  };
  const copiedFresh = { ...stagedFresh, requestSessionId: secondStage.stagedSessionId };
  const compaction = { type: "system", subtype: "compact_boundary", uuid: THREAD_IDS[5] };
  const newReply = {
    ...fresh, uuid: THREAD_IDS[6], requestId: "req_target_fixture",
    timestamp: new Date(fs.statSync(secondStage.targetMarkerPath).mtimeMs + 2000).toISOString(),
    message: { ...fresh.message, id: "msg_target_fixture" },
  };
  const writeTarget = (id, rows) => {
    const targetPath = path.join(path.dirname(secondStage.targetTranscriptPath), `${id}.jsonl`);
    fs.writeFileSync(targetPath, jsonl(rows, id));
    return targetPath;
  };
  const copied = [compaction, zeroed, copiedFresh];
  const destination = writeTarget(targetId, [...copied, newReply]);
  const wrongPointer = writeTarget(THREAD_IDS[7], [{ ...zeroed, requestSessionId: THREAD_IDS[8] }, newReply]);
  const wrongTimestamp = writeTarget(THREAD_IDS[9], [{ ...zeroed, timestamp: newReply.timestamp }, newReply]);
  const rawDonor = writeTarget(THREAD_IDS[10], [inherited, newReply]);
  const wrongOriginUuid = writeTarget(THREAD_IDS[12], [{
    ...zeroed, forkedFrom: { sessionId: zeroed.requestSessionId, messageUuid: THREAD_IDS[8] },
  }, newReply]);
  // An assistant written to the stage after the copy was published is never
  // evidence that usage was inherited from the persistent donor.
  const lateStagedRow = { ...newReply, sessionId: secondStage.stagedSessionId };
  fs.appendFileSync(secondStage.targetTranscriptPath, JSON.stringify(lateStagedRow) + "\n");
  const outsidePrefix = writeTarget(THREAD_IDS[11], [zeroed, { ...lateStagedRow, requestSessionId: secondStage.stagedSessionId }]);

  secondStage.materializeIfMissing();
  const receipt = receiptFor(destination);
  assert.equal(receipt.source_path, path.relative(home, donorPath));
  assert.equal(receipt.source_identity, donorReceipt.target_identity);
  assert.equal(receipt.source_offset, fs.statSync(donorPath).size);
  assert.equal(receipt.copied_offset, Buffer.byteLength(jsonl(copied, targetId)));
  assert.deepEqual(readRows(destination).at(-1), { ...newReply, sessionId: targetId });
  for (const unproven of [wrongPointer, wrongTimestamp, rawDonor, wrongOriginUuid]) {
    assert.equal(fs.existsSync(unproven + ".usage-origin.json"), false);
  }
  assert.equal(receiptFor(outsidePrefix).status, "pending");
  secondStage.cleanup();
  assert.equal(fs.existsSync(secondStage.targetTranscriptPath), false);
  assert.deepEqual(receiptFor(destination), receipt);
});

test("native fork cannot publish a copied boundary after its staged receipt or witnessed prefix changes", (t) => {
  const home = mkTempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sourceId = THREAD_IDS[0];
  const sourcePath = writeManagedSession({
    home, account: "source", threadId: sourceId, cwd: path.join(home, "workspace"),
    events: [{
      type: "assistant", sessionId: sourceId, uuid: THREAD_IDS[3],
      timestamp: new Date(NOW_MS).toISOString(), requestId: "req_receipt_fixture",
      message: { id: "msg_receipt_fixture", model: "claude-fable-1", usage: { input_tokens: 12, output_tokens: 4 } },
    }],
  });
  for (const change of ["missing receipt", "wrong identity", "same inode changed bytes", "replaced inode"]) {
    const targetConfigDir = path.join(home, ".aimgr", "claude-homes", change, ".claude");
    const staged = stageManagedClaudeSessionFork({ session: { transcriptPath: sourcePath, threadId: sourceId }, targetConfigDir });
    try {
      // Populate the watcher's cached witnesses before invalidating the proof.
      const targetPath = path.join(path.dirname(staged.targetTranscriptPath), `${THREAD_IDS[1]}.jsonl`);
      const [, row] = fs.readFileSync(staged.targetTranscriptPath, "utf8").trimEnd().split("\n").map(JSON.parse);
      fs.writeFileSync(targetPath, JSON.stringify({ ...row, sessionId: THREAD_IDS[1], requestSessionId: staged.stagedSessionId }) + "\n");
      staged.observeNativeUsage();
      const receiptPath = staged.targetTranscriptPath + ".usage-origin.json";
      if (change === "missing receipt") fs.unlinkSync(receiptPath);
      if (change === "wrong identity") {
        const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
        fs.writeFileSync(receiptPath, JSON.stringify({ ...receipt, target_identity: "0:0:0" }));
      }
      if (change === "same inode changed bytes") {
        const content = fs.readFileSync(staged.targetTranscriptPath, "utf8");
        fs.writeFileSync(staged.targetTranscriptPath, content.replace('"input_tokens":12', '"input_tokens":99'));
      }
      if (change === "replaced inode") {
        const replacement = staged.targetTranscriptPath + ".replacement";
        fs.copyFileSync(staged.targetTranscriptPath, replacement);
        fs.renameSync(replacement, staged.targetTranscriptPath);
      }
      staged.materializeIfMissing();
      assert.equal(JSON.parse(fs.readFileSync(targetPath + ".usage-origin.json", "utf8")).status, "pending", change);
    } finally {
      staged.cleanup();
    }
  }
});

test("Claude native and materialized forks verify the staged companion's copied prefix", (t) => {
  const home = mkTempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const [sourceId, targetId, uuid] = THREAD_IDS;
  const assistant = {
    type: "assistant", sessionId: sourceId, uuid,
    timestamp: new Date(NOW_MS).toISOString(), requestId: "req_companion_fixture",
    message: { id: "msg_companion_fixture", model: "claude-fable-1", usage: { input_tokens: 12, output_tokens: 4 } },
  };
  const sourcePath = writeManagedSession({
    home, account: "source", threadId: sourceId, cwd: path.join(home, "workspace"), events: [assistant],
  });
  const companionName = "agent-fixture.jsonl";
  const sourceCompanion = path.join(path.dirname(sourcePath), sourceId, "subagents", companionName);
  fs.mkdirSync(path.dirname(sourceCompanion), { recursive: true });
  fs.writeFileSync(sourceCompanion, JSON.stringify(assistant) + "\n");

  for (const scenario of ["native", "native changed prefix", "materialized", "materialized changed prefix", "materialized appended"]) {
    const configDir = path.join(home, ".aimgr", "claude-homes", scenario, ".claude");
    const staged = stageManagedClaudeSessionFork({ session: { transcriptPath: sourcePath, threadId: sourceId }, targetConfigDir: configDir });
    try {
      const stageCompanion = path.join(staged.targetCompanionPath, "subagents", companionName);
      const originalReceipt = JSON.parse(fs.readFileSync(stageCompanion + ".usage-origin.json", "utf8"));
      const targetPath = path.join(path.dirname(staged.targetTranscriptPath), `${targetId}.jsonl`);
      const targetCompanion = path.join(path.dirname(targetPath), targetId, "subagents", companionName);
      const scratchDir = path.join(configDir, "scratch");
      fs.mkdirSync(path.join(scratchDir, "claude-501", "project", targetId), { recursive: true });
      if (scenario.endsWith("changed prefix")) {
        const original = fs.readFileSync(stageCompanion, "utf8");
        fs.writeFileSync(stageCompanion, original.replace('"input_tokens":12', '"input_tokens":99'));
      }
      if (scenario.endsWith("appended")) {
        const newUsage = { ...assistant, sessionId: staged.stagedSessionId, uuid: THREAD_IDS[3], requestId: "req_companion_new" };
        fs.appendFileSync(stageCompanion, JSON.stringify(newUsage) + "\n");
      }
      if (scenario.startsWith("native")) {
        const [, mainRow] = fs.readFileSync(staged.targetTranscriptPath, "utf8").trimEnd().split("\n").map(JSON.parse);
        fs.writeFileSync(targetPath, JSON.stringify({ ...mainRow, sessionId: targetId, requestSessionId: staged.stagedSessionId }) + "\n");
        const companionRow = JSON.parse(fs.readFileSync(stageCompanion, "utf8"));
        fs.mkdirSync(path.dirname(targetCompanion), { recursive: true });
        fs.writeFileSync(targetCompanion, JSON.stringify({ ...companionRow, sessionId: targetId, requestSessionId: staged.stagedSessionId }) + "\n");
      }

      staged.materializeIfMissing({ scratchDir });
      const receipt = JSON.parse(fs.readFileSync(targetCompanion + ".usage-origin.json", "utf8"));
      if (scenario.endsWith("changed prefix")) {
        assert.equal(receipt.status, "pending", scenario);
      } else {
        assert.equal(receipt.source_path, path.relative(home, sourceCompanion), scenario);
        assert.equal(receipt.source_identity, originalReceipt.source_identity, scenario);
        assert.equal(receipt.source_offset, fs.statSync(sourceCompanion).size, scenario);
        const content = fs.readFileSync(targetCompanion);
        assert.equal(receipt.copied_offset, content.indexOf(10) + 1, scenario);
        assert.equal(content.length > receipt.copied_offset, scenario.endsWith("appended"), scenario);
      }
    } finally {
      staged.cleanup();
    }
  }
});

test("a log moved to the archive drive lists, resolves and forks through its link; other links stay refused", () => {
  const home = mkTempHome();
  const threadId = THREAD_IDS[1];
  const sourcePath = writeManagedSession({
    home,
    account: "pro12",
    threadId,
    cwd: path.join(home, "workspace", "website"),
    timestamp: new Date(NOW_MS).toISOString(),
    events: [{ type: "custom-title", customTitle: "Archived session", timestamp: new Date(NOW_MS).toISOString() }],
  });
  const companion = path.join(path.dirname(sourcePath), threadId, "subagents");
  fs.mkdirSync(companion, { recursive: true });
  const subagentPath = path.join(companion, "agent-1.jsonl");
  fs.writeFileSync(subagentPath, `${JSON.stringify({ sessionId: threadId, note: "subagent" })}\n`, "utf8");
  // As the nightly move leaves them: each file at <drive>/aimgr-claude-logs/<path under claude-homes>, linked back.
  const homesRoot = path.join(home, ".aimgr", "claude-homes");
  const drive = path.join(home, "Volumes", "T7", "aimgr-claude-logs");
  const archive = (file) => {
    const target = path.join(drive, path.relative(homesRoot, file));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(file, target);
    fs.symlinkSync(target, file);
  };
  archive(sourcePath);
  archive(subagentPath);
  const archived = [sourcePath, subagentPath].map((file) => fs.readFileSync(file));

  const session = resolveManagedClaudeSession({ homeDir: home, selector: threadId });
  assert.equal(session.threadId, threadId);
  assert.equal(session.account, "pro12");
  const targetConfigDir = path.join(homesRoot, "pro13", ".claude");
  const staged = stageManagedClaudeSessionFork({ session, targetConfigDir });
  assert.equal(fs.lstatSync(staged.targetTranscriptPath).isFile(), true);
  assert.equal(fs.readFileSync(staged.targetTranscriptPath, "utf8").includes("Archived session"), true);
  const copiedSubagent = path.join(staged.targetCompanionPath, "subagents", "agent-1.jsonl");
  assert.equal(fs.lstatSync(copiedSubagent).isFile(), true);
  assert.equal(fs.readFileSync(copiedSubagent, "utf8").includes("subagent"), true);
  assert.equal(fs.readFileSync(copiedSubagent, "utf8").includes(threadId), false);
  staged.cleanup();
  assert.equal(fs.lstatSync(sourcePath).isSymbolicLink(), true, "the archived link is left as it was");
  assert.deepEqual([sourcePath, subagentPath].map((file) => fs.readFileSync(file)), archived);

  // A companion link to anything but its own mirrored path is refused.
  const secret = path.join(home, "secret.txt");
  fs.writeFileSync(secret, "not a log\n", "utf8");
  fs.symlinkSync(secret, path.join(companion, "agent-2.txt"));
  assert.throws(
    () => stageManagedClaudeSessionFork({ session, targetConfigDir }),
    /companion contains a symbolic link/,
  );
  fs.unlinkSync(path.join(companion, "agent-2.txt"));
  // So is a link to another archived log's path.
  const otherTarget = path.join(drive, "pro12", ".claude", "projects", "project", "other.jsonl");
  fs.writeFileSync(otherTarget, "{}\n", "utf8");
  fs.symlinkSync(otherTarget, path.join(companion, "agent-3.jsonl"));
  assert.throws(
    () => stageManagedClaudeSessionFork({ session, targetConfigDir }),
    /companion contains a symbolic link/,
  );
  // And a transcript linked anywhere else is not listed at all.
  const strayId = THREAD_IDS[2];
  const strayPath = path.join(path.dirname(sourcePath), `${strayId}.jsonl`);
  const strayTarget = path.join(home, "elsewhere", `${strayId}.jsonl`);
  fs.mkdirSync(path.dirname(strayTarget), { recursive: true });
  fs.writeFileSync(strayTarget, `${JSON.stringify({ type: "user", sessionId: strayId, cwd: home })}\n`, "utf8");
  fs.symlinkSync(strayTarget, strayPath);
  assert.deepEqual(findManagedClaudeSessionFiles({ homeDir: home, threadId: strayId }), []);
});
