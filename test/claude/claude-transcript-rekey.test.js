import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { openRowCopy } from "../../src/io/shared-copy.js";
import { mkTempHome } from "../helpers/files.js";
import {
  rekeyClaudeTranscript,
  rekeyClaudeTranscriptFile,
  replaceClaudeTranscriptIdentifiers,
  stripClaudeTranscriptThinkingBytes,
} from "../../src/targets/claude-transcript-rekey.js";

const SESSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ENTRY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOOL = "toolu_01ReusedToolIdentifierAB";
const DOMAIN_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

test("identifier replacement preserves numeric prefixes and large non-identifier text", () => {
  const mapping = new Map([[TOOL, "toolu_newIdentifier123456"], [SESSION, "new-session"]]);
  const padding = "x".repeat(512 * 1024);
  assert.equal(replaceClaudeTranscriptIdentifiers(`${padding} 123${TOOL} /${SESSION}`, mapping),
    `${padding} 123toolu_newIdentifier123456 /new-session`);
});

test("file rekey streams large history, forward references, thinking removal and incomplete tails", (t) => {
  const home = mkTempHome();
  const sourcePath = path.join(home, "source.jsonl");
  const targetPath = path.join(home, "target.jsonl");
  const records = [
    { type: "user", sessionId: SESSION, parentUuid: ENTRY, message: { content: `Read ${TOOL}` } },
    ...Array.from({ length: 80 }, () => ({ type: "progress", sessionId: SESSION, data: "x".repeat(32 * 1024) })),
    { type: "assistant", sessionId: SESSION, uuid: ENTRY, message: { content: [
      { type: "thinking", signature: "account-bound" }, { type: "tool_use", id: TOOL, name: "Read", input: {} }] } },
  ];
  fs.writeFileSync(sourcePath, records.map(JSON.stringify).join("\n") + "\n{unfinished\n");
  const original = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args) => {
    assert.notEqual(args[0], sourcePath, "file rekey loaded the complete source");
    return original(...args);
  });
  const result = rekeyClaudeTranscriptFile({ sourcePath, targetPath, expectedSessionId: SESSION });
  const text = fs.readFileSync(targetPath, "utf8");
  const copied = text.trim().split("\n").map(JSON.parse);
  assert.equal(copied.length, records.length);
  assert.equal(copied[0].parentUuid, copied.at(-1).uuid);
  assert.equal(copied[0].message.content, `Read ${copied.at(-1).message.content[0].id}`);
  assert.equal(copied[0].sessionId, result.stagedSessionId);
  for (const old of [SESSION, ENTRY, TOOL, "account-bound", "unfinished"]) assert.equal(text.includes(old), false);
});

test("a block-sharing rekey keeps every record and holds big rows at their source offset", (t) => {
  const home = mkTempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sourcePath = path.join(home, "source.jsonl");
  const targetPath = path.join(home, "target.jsonl");
  const pictures = Array.from({ length: 4 }, () => randomBytes(200_000).toString("base64"));
  const picture = (index) => ({ type: "user", sessionId: SESSION, parentUuid: ENTRY, message: { content: pictures[index] } });
  const thought = { type: "assistant", sessionId: SESSION, uuid: ENTRY, message: { content: [
    { type: "thinking", signature: "account-bound" }, { type: "tool_use", id: TOOL, name: "Read", input: {} }] } };
  // A new ID has at least 12 characters after its prefix, so this row grows by 4.
  const longer = { type: "progress", sessionId: SESSION, taskId: "task_12345678" };
  const records = [picture(0), thought, picture(1), longer, picture(2), thought, picture(3)];
  const snapshot = records.map(JSON.stringify).join("\n") + "\n";
  fs.writeFileSync(sourcePath, snapshot);
  const statSync = fs.statSync;
  t.mock.method(fs, "statSync", (...args) => {
    const stat = statSync(...args);
    if (args[0] === sourcePath) fs.appendFileSync(sourcePath, `${JSON.stringify({ sessionId: SESSION, late: "x".repeat(9000) })}\n`);
    return stat;
  });

  const result = rekeyClaudeTranscriptFile({ sourcePath, targetPath, expectedSessionId: SESSION, shareBlocks: true });

  const text = fs.readFileSync(targetPath, "latin1");
  assert.deepEqual(pictures.map((data) => text.indexOf(data) - snapshot.indexOf(data)), [0, 0, 4, 0]);
  assert.equal(text.length, snapshot.length, "rows added after the snapshot stay out");
  assert.equal(result.copiedOffset, text.length);
  assert.equal(text.includes("account-bound"), false);
  assert.equal(statSync(targetPath).mode & 0o777, 0o600);
  const originalIds = new Map([...result.mapping].map(([before, after]) => [after, before]));
  const withoutThinking = { ...thought, message: { content: thought.message.content.slice(1) } };
  assert.deepEqual(
    replaceClaudeTranscriptIdentifiers(text, originalIds).trimEnd().split("\n").map(JSON.parse),
    records.map((record) => (record === thought ? withoutThinking : record)),
  );
});

test("a row copy has the same bytes whether or not its source could be cloned", (t) => {
  const home = mkTempHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sourcePath = path.join(home, "source");
  const rows = [10, 5000, 4096, 40, 20_000, 9000].map((size) => Buffer.from(`${randomBytes(size).toString("hex")}\n`));
  fs.writeFileSync(sourcePath, Buffer.concat([...rows, Buffer.from("past the snapshot".repeat(1000))]), { mode: 0o440 });
  const write = (name) => {
    const targetPath = path.join(home, name);
    const copy = openRowCopy(targetPath, { mode: 0o640, shareWith: sourcePath });
    let sourceEnd = 0;
    for (const [index, row] of rows.entries()) {
      sourceEnd += row.length;
      copy.write(index % 2 ? Buffer.from("short\n") : row, sourceEnd);
    }
    copy.finish();
    copy.close();
    assert.equal(fs.statSync(targetPath).mode & 0o777, 0o640);
    return fs.readFileSync(targetPath);
  };
  const expected = Buffer.concat(rows.map((row, index) => (
    index % 2 ? Buffer.from(`${"short".padEnd(row.length - 1)}\n`) : row
  )));
  assert.deepEqual(write("shared"), expected);
  const statSync = fs.statSync;
  t.mock.method(fs, "statSync", (file) => (file === home ? { dev: -1 } : statSync(file)));
  assert.deepEqual(write("another-volume"), expected);
});

test("file rekey rejects corrupt or mixed-account history without leaving output", () => {
  const home = mkTempHome();
  const sourcePath = path.join(home, "source.jsonl");
  const targetPath = path.join(home, "target.jsonl");
  const valid = JSON.stringify({ type: "user", sessionId: SESSION });
  for (const content of [`${valid}\n{broken\n${valid}\n`,
    `${valid}\n${JSON.stringify({ type: "user", sessionId: ENTRY })}\n`]) {
    fs.writeFileSync(sourcePath, content);
    assert.throws(() => rekeyClaudeTranscriptFile({ sourcePath, targetPath }), /malformed JSONL|consistent session ID/);
    assert.equal(fs.existsSync(targetPath), false);
  }
});

test("Claude transcript rekey preserves tool relationships and rewrites structured references", () => {
  const records = [
    {
      type: "assistant", sessionId: SESSION, uuid: ENTRY, parentUuid: null,
      promptId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      requestId: "req_01SourceRequestIdentifierA",
      accountId: "acct_SourceAccountIdentifierAB",
      message: {
        id: "msg_01SourceMessageIdentifierA",
        content: [{ type: "tool_use", id: TOOL, name: "Read",
          input: { projectId: DOMAIN_ID, accountId: "acct_DomainResourceIdentifierAB" } }],
      },
      wireToolInputs: { [TOOL]: { path: "file.txt" } },
    },
    {
      type: "user", sessionId: SESSION, parentUuid: ENTRY,
      sourceToolAssistantUUID: ENTRY, sourceToolUseID: TOOL,
      message: { content: [{ type: "tool_result", tool_use_id: TOOL, content: "full prior output" }] },
    },
    { type: "custom-title", sessionId: SESSION,
      customTitle: "[fork from old/aaaaaaaa] [fork from older/bbbbbbbb] Useful title" },
  ];
  const result = rekeyClaudeTranscript(`${records.map(JSON.stringify).join("\n")}\n`);
  const rewritten = result.content.trim().split("\n").map(JSON.parse);
  for (const identifier of [SESSION, ENTRY, TOOL, "req_01SourceRequestIdentifierA",
    "msg_01SourceMessageIdentifierA", "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    "acct_SourceAccountIdentifierAB"]) {
    assert.equal(result.content.includes(identifier), false, `retained ${identifier}`);
  }
  assert.equal(rewritten[0].sessionId, result.stagedSessionId);
  assert.equal(rewritten[1].sessionId, result.stagedSessionId);
  assert.equal(rewritten[0].uuid, rewritten[1].parentUuid);
  assert.equal(rewritten[0].uuid, rewritten[1].sourceToolAssistantUUID);
  const newToolId = rewritten[0].message.content[0].id;
  assert.equal(newToolId, rewritten[1].message.content[0].tool_use_id);
  assert.equal(newToolId, rewritten[1].sourceToolUseID);
  assert.deepEqual(Object.keys(rewritten[0].wireToolInputs), [newToolId]);
  assert.equal(rewritten[0].message.content[0].input.projectId, DOMAIN_ID);
  assert.equal(rewritten[0].message.content[0].input.accountId, "acct_DomainResourceIdentifierAB");
  assert.equal(rewritten[1].message.content[0].content, "full prior output");
  assert.equal(rewritten[2].customTitle, "Useful title");
});

test("Claude transcript rekey strips account-bound thinking blocks but keeps every entry", () => {
  const THINKING = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const records = [
    { type: "user", sessionId: SESSION, uuid: ENTRY, parentUuid: null, message: { content: "go" } },
    {
      type: "assistant", sessionId: SESSION, uuid: THINKING, parentUuid: ENTRY,
      message: { id: "msg_01SourceMessageIdentifierA",
        content: [{ type: "thinking", thinking: "", signature: "CAQSgQYKEAgSGAI4AUIIdGhpbmtpbmc=" }] },
    },
    {
      type: "assistant", sessionId: SESSION, uuid: DOMAIN_ID, parentUuid: THINKING,
      message: { id: "msg_01SourceMessageIdentifierA", content: [
        { type: "redacted_thinking", data: "EmwKAhgBEgy3redactedPayload" },
        { type: "tool_use", id: TOOL, name: "Read", input: { path: "file.txt" } },
      ] },
    },
  ];
  const result = rekeyClaudeTranscript(`${records.map(JSON.stringify).join("\n")}\n`);
  const rewritten = result.content.trim().split("\n").map(JSON.parse);
  assert.equal(result.content.includes("signature"), false);
  assert.equal(result.content.includes("redactedPayload"), false);
  assert.equal(rewritten.length, 3);
  assert.deepEqual(rewritten[1].message.content, []);
  assert.equal(rewritten[1].parentUuid, rewritten[0].uuid);
  assert.equal(rewritten[2].parentUuid, rewritten[1].uuid);
  assert.deepEqual(rewritten[2].message.content.map((block) => block.type), ["tool_use"]);
  assert.equal(rewritten[0].message.content, "go");
});

test("Claude companion JSONL loses thinking blocks and keeps every other byte", () => {
  const thinkingLine = JSON.stringify({ type: "assistant",
    message: { content: [{ type: "thinking", thinking: "", signature: "SIGBLOB" },
      { type: "text", text: "Résumé 日本語" }] } });
  const plainLine = Buffer.concat([Buffer.from('{"type":"user","message":{"content":"thinking about '),
    Buffer.from([0xe2, 0xff]), Buffer.from('"}}')]);
  const malformed = Buffer.from('{"thinking": broken');
  const source = Buffer.concat([Buffer.from(`${thinkingLine}\n`), plainLine, Buffer.from("\n"),
    malformed, Buffer.from("\n")]);

  const stripped = stripClaudeTranscriptThinkingBytes(source);
  const lines = stripped.toString("latin1").split("\n").map((line) => Buffer.from(line, "latin1"));
  assert.equal(stripped.includes(Buffer.from("SIGBLOB")), false);
  assert.deepEqual(JSON.parse(lines[0].toString("utf8")).message.content,
    [{ type: "text", text: "Résumé 日本語" }]);
  assert.deepEqual(lines[1], plainLine);
  assert.deepEqual(lines[2], malformed);
  const untouched = Buffer.from(`${JSON.stringify({ type: "user", message: { content: "hi" } })}\n`);
  assert.equal(stripClaudeTranscriptThinkingBytes(untouched), untouched);
});

test("Claude transcript rekey drops only an incomplete final JSONL record", () => {
  const valid = JSON.stringify({ type: "user", sessionId: SESSION, message: { content: "keep" } });
  const result = rekeyClaudeTranscript(`${valid}\n{incomplete\n`);
  assert.equal(result.content.trim().split("\n").length, 1);
  assert.match(result.content, /keep/);
  assert.throws(
    () => rekeyClaudeTranscript(`${valid}\n{broken\n${valid}\n`),
    /malformed JSONL at line 2/,
  );
});

test("Claude transcript rekey rejects inconsistent source session IDs", () => {
  const other = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  assert.throws(
    () => rekeyClaudeTranscript([
      JSON.stringify({ type: "user", sessionId: SESSION }),
      JSON.stringify({ type: "assistant", sessionId: other }),
    ].join("\n")),
    /one consistent session ID/,
  );
});
