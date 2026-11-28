import { createInterface } from "node:readline";
import { isObject } from "../core/normalize.js";

const requestTimeoutMs = 30_000;
const promptTimeoutMs = 15 * 60_000;

class AcpError extends Error {}

export async function runAgyAcp(child, {
  operation, sessionId, cwd, args = [], stdout = process.stdout, stderr = process.stderr, signalChild = signal => child.kill(signal),
}) {
  let pending;
  let failure;
  let nextId = 1;
  let lastOutputCharacter;
  let closed = false;
  let completed = false;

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
      } else if (message.method === "session/update" && pending?.method === "session/prompt") {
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
    const lookup = operation === "lookup";
    if (!lookup && operation !== "resume" && operation !== "logout") throw new AcpError("Unsupported Antigravity operation.");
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
    if (operation === "logout") {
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
      if (!lookup) {
        const resumed = await request("session/resume", { sessionId, cwd, mcpServers: [] });
        if (resumed.sessionId !== sessionId) throw new AcpError("Antigravity did not confirm the requested session.");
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
