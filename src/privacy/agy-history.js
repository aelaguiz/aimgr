// Use the history that Google's ACP server replays to a client. The destination
// receives visible working content. The grant, native store and protocol
// envelopes stay with the source account.
export function agyHistory(sourceId, sourceHome) {
  const turns = [];
  let bytes = 0;
  const maxBytes = 64 * 1024 * 1024;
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
    if (bytes > maxBytes) throw new Error("The Antigravity history exceeds the 64 MiB transfer limit.");
    const last = turns.at(-1);
    if (last?.role === role && block.type === "text" && last.content.type === "text") last.content.text += block.text;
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
          // Raw protocol inputs and outputs can contain non-display metadata.
          for (const item of update.content ?? []) {
            if (item.type === "content") add("Tool result", item.content);
            else if (item.type === "diff") add("File edit", { type: "text", text: JSON.stringify({ path: item.path, oldText: item.oldText, newText: item.newText }) + "\n" });
            else throw new Error("This Antigravity tool result cannot be transferred in full.");
          }
          if (update.rawOutput != null && !update.content?.length) {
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
      return turns.flatMap(({ role, content }) => [
        { type: "text", text: "\n" + role + ":\n" },
        content.type === "text" ? { ...content, text: clean(content.text) } : content,
      ]);
    },
  };
}
