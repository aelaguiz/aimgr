import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const limit = 64 * 1024 * 1024;

function localToolResults(home, id) {
  const script = fileURLToPath(new URL("../../scripts/agy-tool-results.py", import.meta.url));
  const read = spawnSync("/usr/bin/python3", ["-I", script, home, id], {
    env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", maxBuffer: limit, timeout: 15000,
  });
  if (read.status !== 0) throw new Error("Antigravity could not verify the full local tool results for this conversation.");
  return JSON.parse(read.stdout);
}

// Use the history that Google's ACP server replays to a client. The destination
// receives visible working content. The grant, native store and protocol
// envelopes stay with the source account.
export function agyHistory(sourceId, sourceHome, readTools = localToolResults) {
  const turns = [];
  let bytes = 0;
  const calls = new Map();
  function clean(text) {
    return text.replaceAll(sourceId, "[original conversation]").replaceAll(sourceHome, "[original account home]");
  }
  function add(role, content) {
    if (!content) throw new Error("Antigravity returned a history event without its content.");
    let block;
    if (content.type === "text" && typeof content.text === "string") {
      block = { type: "text", text: content.text };
      if (!block.text) return;
    } else if (content.type === "image" && typeof content.data === "string" && /^image\/[a-z0-9.+-]+$/i.test(content.mimeType)) {
      block = { type: "image", mimeType: content.mimeType, data: content.data };
    } else {
      throw new Error("This Antigravity history contains content the new session cannot import.");
    }
    bytes += Buffer.byteLength(block.text ?? block.data);
    if (bytes > limit) throw new Error("The Antigravity history exceeds the 64 MiB transfer limit.");
    const last = turns.at(-1);
    if (last?.content && last.role === role && block.type === "text" && last.content.type === "text") last.content.text += block.text;
    else turns.push({ role, content: block });
  }
  return {
    update(update) {
      if (!update || typeof update.sessionUpdate !== "string") throw new Error("Invalid Antigravity history.");
      switch (update.sessionUpdate) {
        case "user_message_chunk": return add("User", update.content);
        case "agent_message_chunk": return add("Assistant", update.content);
        case "tool_call":
        case "tool_call_update": {
          if (update.title) add("Tool", { type: "text", text: String(update.title) + "\n" });
          if (update.sessionUpdate === "tool_call") {
            if (!update.toolCallId || calls.has(update.toolCallId)) throw new Error("Invalid Antigravity tool history.");
            const call = { name: update.name, status: update.status, visible: false };
            calls.set(update.toolCallId, call);
            turns.push({ call });
          }
          const call = calls.get(update.toolCallId);
          if (call) {
            call.status = update.status ?? call.status;
            if (update.content?.length) call.visible = true;
          }
          // Raw protocol inputs and outputs can contain non-display metadata.
          for (const item of update.content ?? []) {
            if (item.type === "content") add("Tool result", item.content);
            else if (item.type === "diff") add("File edit", { type: "text", text: JSON.stringify({ path: item.path, oldText: item.oldText, newText: item.newText }) + "\n" });
            else throw new Error("This Antigravity tool result cannot be transferred in full.");
          }
          if (!call && update.rawOutput != null && !update.content?.length) {
            throw new Error("Antigravity offered only an opaque tool result for this history.");
          }
          return;
        }
        case "plan": return add("Plan", { type: "text", text: JSON.stringify((update.entries ?? []).map(({ content, status }) => ({ content, status }))) });
        case "agent_thought_chunk":
        case "available_commands_update":
        case "current_mode_update":
        case "config_option_update":
        case "session_info_update":
        case "usage_update": return;
        default: throw new Error("This Antigravity history contains an unknown event. The original conversation is intact.");
      }
    },
    finish() {
      if (!turns.some(turn => turn.role === "User")) throw new Error("Antigravity returned no user turns for the requested conversation.");
      const ordered = [...calls.values()];
      if (ordered.some(call => !call.visible && ["completed", "failed"].includes(call.status))) {
        const results = readTools(sourceHome, sourceId);
        if (results.length !== ordered.length) throw new Error("Antigravity could not match the tool results to the original conversation.");
        for (const [index, call] of ordered.entries()) {
          const result = results[index];
          if (!call.name || call.name !== result.name) throw new Error("Antigravity could not match a tool result.");
          if (Array.isArray(result.batch)) {
            call.result = "Parallel tool results in display order:\n" + result.batch.join("\n\n");
          } else if (!call.visible) {
            call.result = result.text;
          }
          if (!call.result) continue;
          bytes += Buffer.byteLength(call.result);
          if (bytes > limit) throw new Error("The Antigravity history exceeds the 64 MiB transfer limit.");
        }
      }
      return turns.flatMap(({ role, content, call }) => {
        if (call) return call.result ? [{ type: "text", text: "\nTool result:\n" + clean(call.result) }] : [];
        return [
          { type: "text", text: "\n" + role + ":\n" },
          content.type === "text" ? { ...content, text: clean(content.text) } : content,
        ];
      });
    },
  };
}
