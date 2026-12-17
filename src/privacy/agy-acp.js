import { createInterface } from "node:readline";
import { agyHistory } from "./agy-history.js";
import { isObject } from "../core/normalize.js";

const requestTimeoutMs = 30_000;
const promptTimeoutMs = 15 * 60_000;

class AcpError extends Error {}

export async function runAgyAcp(child, {
  operation, sessionId, cwd, accountHome, history, onCreated, onResumed, args = [], stdout = process.stdout,
  stderr = process.stderr, signalChild = signal => child.kill(signal),
}) {
  let pending;
  let failure;
  let nextId = 1;
  let lastOutputCharacter;
  let closed = false;
  let completed = false;
  const replay = operation === "export" ? agyHistory(sessionId, accountHome) : undefined;

  function settle(error, result) {
    if (!pending) return;
    const { timer, resolve, reject } = pending;
    pending = undefined;
    clearTimeout(timer);
    if (error) reject(error);
    else resolve(result);
  }

  function fail(message) {
    failure ??= new AcpError(message);
    settle(failure);
  }

  const disconnected = () => fail("Antigravity closed its session protocol before replying.");
  const malformed = () => fail("Antigravity sent an invalid session protocol message.");
  const closedPromise = new Promise(resolve => {
    child.once("close", () => {
      closed = true;
      disconnected();
      resolve();
    });
  });
  child.once("error", disconnected);
  child.stdin.on("error", disconnected);
  child.stderr.on("error", disconnected);
  // The native process can write authentication details to stderr. Drain it
  // without copying any of that output into AIM's result.
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("error", disconnected);
  lines.on("close", disconnected);

  function send(payload) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  }

  lines.on("line", line => {
    if (failure || !line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      malformed();
      return;
    }
    if (!isObject(message) || message.jsonrpc !== "2.0") {
      malformed();
      return;
    }
    if (typeof message.method === "string") {
      if (Object.hasOwn(message, "id")) {
        send(message.method === "session/request_permission"
          ? { id: message.id, result: { outcome: { outcome: "cancelled" } } }
          : { id: message.id, error: { code: -32601, message: "Method not supported" } });
      } else if (message.method === "session/update" && pending?.method === "session/load" && replay) {
        if (message.params?.sessionId !== sessionId) return fail("Antigravity returned history for another session.");
        try { replay.update(message.params.update); }
        catch (error) { fail(error.message); }
      } else if (message.method === "session/update" && pending?.method === "session/prompt" && operation === "resume") {
        const { sessionId: updateId, update } = message.params ?? {};
        const content = update?.content;
        if (updateId === sessionId && update?.sessionUpdate === "agent_message_chunk"
            && content?.type === "text" && typeof content.text === "string" && content.text) {
          stdout.write(content.text);
          lastOutputCharacter = content.text.at(-1);
        }
      }
      return;
    }
    if (!pending || message.id !== pending.id) return;
    if (Object.hasOwn(message, "error")) {
      settle(new AcpError(`Antigravity rejected ${pending.method}.`));
    } else if (!isObject(message.result)) {
      malformed();
    } else {
      settle(undefined, message.result);
    }
  });

  function request(method, params, timeout = requestTimeoutMs) {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => fail(`Antigravity timed out during ${method}.`), timeout);
      pending = { id, method, timer, resolve, reject };
      send({ id, method, params });
    });
  }

  async function listsRequestedSession() {
    const deadline = Date.now() + requestTimeoutMs;
    const cursors = new Set();
    let cursor;
    for (;;) {
      const timeout = deadline - Date.now();
      if (timeout <= 0) throw new AcpError("Antigravity timed out listing this workspace's sessions.");
      const { sessions, nextCursor } = await request("session/list", { cwd, cursor }, timeout);
      if (!Array.isArray(sessions)) throw new AcpError("Antigravity returned an invalid session list.");
      if (sessions.some(entry => entry?.sessionId === sessionId && entry.cwd === cwd)) return true;
      if (nextCursor == null) return false;
      if (typeof nextCursor !== "string" || !nextCursor || cursors.has(nextCursor)) {
        throw new AcpError("Antigravity returned an invalid session list cursor.");
      }
      cursors.add(nextCursor);
      cursor = nextCursor;
    }
  }

  try {
    const lookup = operation === "lookup" || operation === "export";
    if (!lookup && operation !== "resume" && operation !== "logout" && operation !== "import") throw new AcpError("Unsupported Antigravity operation.");
    const printPrefix = "--print=";
    const [printArg] = args;
    if (lookup || operation === "resume") {
      if (typeof sessionId !== "string" || !sessionId || typeof cwd !== "string" || !cwd) {
        throw new AcpError("Antigravity resume requires a session ID and working directory.");
      }
      if (!lookup && (args.length !== 1 || !printArg.startsWith(printPrefix) || printArg.length === printPrefix.length)) {
        throw new AcpError("Antigravity resume requires one --print prompt.");
      }
    }
    const initialized = await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    if (initialized.protocolVersion !== 1) throw new AcpError("Antigravity did not negotiate session protocol version 1.");
    if (operation === "import") {
      if (!Array.isArray(history) || !history.length || typeof onCreated !== "function") throw new AcpError("No Antigravity history to transfer.");
      const fresh = await request("session/new", { cwd, mcpServers: [] });
      const id = fresh.sessionId;
      if (typeof id !== "string" || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) || id === sessionId) {
        throw new AcpError("Antigravity did not create a fresh conversation.");
      }
      onCreated(id);
      const previousMode = fresh.modes?.currentModeId;
      if (typeof previousMode !== "string" || !fresh.modes?.availableModes?.some(mode => mode.id === "plan")) {
        throw new AcpError("Antigravity cannot prepare working context in planning mode.");
      }
      if (previousMode !== "plan") await request("session/set_mode", { sessionId: id, modeId: "plan" });
      const prompt = [
        { type: "text", text: "This is the working history the user chose to bring into this conversation. Read it as past conversation. Keep its decisions and corrections. Acknowledge receipt and wait for the user's next instruction. Do not run tools." },
        ...history,
      ];
      const result = await request("session/prompt", { sessionId: id, prompt }, promptTimeoutMs);
      if (previousMode !== "plan") await request("session/set_mode", { sessionId: id, modeId: previousMode });
      if (result.stopReason !== "end_turn") throw new AcpError("Antigravity stopped while importing the previous conversation.");
      completed = true;
      return { exitCode: 0, sessionId: id };
    } else if (operation === "logout") {
      if (!isObject(initialized.agentCapabilities?.auth?.logout)) throw new AcpError("Antigravity does not offer native logout.");
      const result = await request("logout", {});
      if (Object.keys(result).length) throw new AcpError("Antigravity did not confirm native logout.");
    } else {
      if (!isObject(initialized.agentCapabilities?.sessionCapabilities?.resume)) {
        throw new AcpError("Antigravity does not offer native session resume.");
      }
      if (!await listsRequestedSession()) {
        throw new AcpError("Antigravity could not find the session in this account and working directory.");
      }
      if (replay) {
        if (initialized.agentCapabilities?.loadSession !== true) throw new AcpError("This Antigravity client cannot export visible history.");
        const loaded = await request("session/load", { sessionId, cwd, mcpServers: [] });
        if (loaded.sessionId !== sessionId) throw new AcpError("Antigravity did not confirm the source conversation.");
        let history;
        try { history = replay.finish(); } catch (error) { throw new AcpError(error.message); }
        completed = true;
        return { exitCode: 0, history };
      }
      if (!lookup) {
        const resumed = await request("session/resume", { sessionId, cwd, mcpServers: [] });
        if (resumed.sessionId !== sessionId) throw new AcpError("Antigravity did not confirm the requested session.");
        onResumed?.(resumed.sessionId);
        const prompt = [{ type: "text", text: printArg.slice(printPrefix.length) }];
        const result = await request("session/prompt", { sessionId, prompt }, promptTimeoutMs);
        if (result.stopReason !== "end_turn") throw new AcpError("Antigravity stopped before completing the prompt.");
      }
    }
    completed = true;
    return { exitCode: 0 };
  } catch (error) {
    stderr.write(`${error instanceof AcpError ? error.message : "Antigravity session protocol failed."}\n`);
    return { exitCode: 1 };
  } finally {
    if (lastOutputCharacter && lastOutputCharacter !== "\n") stdout.write("\n");
    lines.close();
    child.stdin.end();
    if (!closed) {
      if (!completed) signalChild("SIGTERM");
      let forceExit;
      await Promise.race([closedPromise, new Promise(resolve => {
        forceExit = setTimeout(() => {
          signalChild("SIGKILL");
          resolve();
        }, 1000);
      })]);
      clearTimeout(forceExit);
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
