import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { agyHistory } from "../../src/privacy/agy-history.js";

test("recovers the visible result missing from native replay without importing system, clock, thinking or grant fields", t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-source-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = "4a6865bc-dece-4b9f-8e4b-82da4c62d87d";
  const logs = path.join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  const file = path.join(logs, "transcript_full.jsonl");
  const rows = [
    { source: "SYSTEM", content: "secret-system" },
    { source: "MODEL", type: "PLANNER_RESPONSE", thinking: "secret-thought", tool_calls: [{ name: "read_file", args: { token: "secret-grant" } }] },
    { source: "MODEL", type: "GENERIC", content: "Created At: 2026-11-28T10:00:00Z\nThe old label was bronze." },
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n"));
  const history = agyHistory(id, home);
  history.update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Read the note." } });
  history.update({ sessionUpdate: "tool_call", toolCallId: "fixture-id", name: "read_file", title: "File note.txt", status: "completed" });
  history.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recorded." } });
  const text = JSON.stringify(history.finish());
  assert.match(text, /Read the note.*File note.txt.*The old label was bronze.*Recorded\./);
  assert.doesNotMatch(text, /fixture-id|Created At|secret-|4a6865bc/);
  fs.renameSync(logs, logs + "-elsewhere");
  fs.symlinkSync(logs + "-elsewhere", logs);
  assert.throws(() => history.finish(), /verify the full local tool results/);
});
