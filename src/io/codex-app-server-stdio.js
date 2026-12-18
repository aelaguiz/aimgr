import path from "node:path";
import { createInterface } from "node:readline";
import { prepareCodexSettingsRequest, settleCodexSettingsRequest } from "./codex-settings-intents.js";
import {
  codexProfileDefinesApprovalPolicy,
  isExplicitCodexApprovalPolicyConfigKey,
} from "../privacy/codex-profile-policy.js";

const idKey = id => JSON.stringify([typeof id, id]);
const threadOperations = new Map([["thread/start", "start"], ["thread/resume", "resume"], ["thread/fork", "fork"]]);
const defaultApprovalPolicyMethods = new Set(["thread/resume", "thread/fork"]);
const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

function hasExplicitPolicyOrProfilePolicyConfig(config, settingsDir) {
  if (!isPlainObject(config)) return false;
  for (const [key, value] of Object.entries(config)) {
    const normalized = key.trim().replace(/^["']|["']$/g, "");
    if (isExplicitCodexApprovalPolicyConfigKey(key)) return true;
    if (normalized === "profiles" && isPlainObject(value)) {
      if (Object.values(value).some(profileConfig =>
        isPlainObject(profileConfig) && Object.hasOwn(profileConfig, "approval_policy"))) {
        return true;
      }
    }
    if (normalized === "profile") {
      if (value === null || value === undefined) continue;
      if (typeof value !== "string") return true;
      const profileName = value.trim();
      if (profileName.length > 0 && codexProfileDefinesApprovalPolicy({ settingsDir, profile: profileName })) {
        return true;
      }
    }
  }
  return false;
}

function applyDefaultApprovalPolicy(request, { defaultApprovalPolicy, settingsDir }) {
  if (!defaultApprovalPolicy || !isPlainObject(request)) return request;
  if (!defaultApprovalPolicyMethods.has(request.method)) return request;
  const params = request.params;
  if (params !== undefined && !isPlainObject(params)) return request;
  if (params?.approvalPolicy !== undefined && params?.approvalPolicy !== null) return request;
  if (params?.profile !== undefined && params?.profile !== null) {
    if (typeof params.profile !== "string") return request;
    const profileName = params.profile.trim();
    if (profileName.length > 0 && codexProfileDefinesApprovalPolicy({ settingsDir, profile: profileName })) {
      return request;
    }
  }
  if (hasExplicitPolicyOrProfilePolicyConfig(params?.config, settingsDir)) return request;
  return {
    ...request,
    params: { ...(params ?? {}), approvalPolicy: defaultApprovalPolicy },
  };
}
function send(stream, line, signal) {
  return new Promise((resolve, reject) => {
    const closed = () => finish(Object.assign(new Error("Codex stdio destination closed."), { code: "ERR_STREAM_PREMATURE_CLOSE" }));
    const finish = error => {
      stream.removeListener("error", finish); stream.removeListener("close", closed);
      signal.removeEventListener("abort", closed);
      error ? reject(error) : resolve();
    };
    if (stream.destroyed || stream.writableEnded || signal.aborted) return closed();
    stream.once("error", finish); stream.once("close", closed);
    signal.addEventListener("abort", closed, { once: true });
    try { stream.write(line + "\n", finish); } catch (error) { finish(error); }
  });
}
function decode(line) { try { return JSON.parse(line); } catch { return null; } }

/** Invocation-owned JSONL forwarding. No listener, synthetic responses,
 * additional RPCs or replay. Unrelated protocol messages pass unchanged. */
export function superviseCodexAppServerStdio({
  input, output, child, entry, flush, onError = () => {}, onThread,
  defaultApprovalPolicy = null,
  settingsDir = entry?.origin ? path.dirname(entry.origin) : null,
}) {
  const pending = new Map();
  const threads = new Map();
  const unresolved = [];
  const shutdown = new AbortController();
  const requests = createInterface({ input, crlfDelay: Infinity });
  const responses = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let closed = false;
  const inputTask = (async () => {
    try {
      for await (const line of requests) {
        const original = decode(line);
        if (onThread && original && ["number", "string"].includes(typeof original.id) && typeof original.method === "string") {
          const key = idKey(original.id), operation = threadOperations.get(original.method);
          threads.set(key, threads.has(key) || !operation ? null : { operation, requestedAtMs: Date.now(),
            requestedId: operation === "resume" && !original.params?.path ? original.params?.threadId : undefined,
          });
        }
        const prepared = prepareCodexSettingsRequest(original, entry);
        if (prepared.intent) {
          const key = idKey(original.id), queue = pending.get(key) ?? [];
          queue.push(prepared.intent); pending.set(key, queue);
        }
        const outgoing = applyDefaultApprovalPolicy(prepared.request, { defaultApprovalPolicy, settingsDir });
        await send(child.stdin, outgoing !== original ? JSON.stringify(outgoing) : line, shutdown.signal);
      }
    } finally { child.stdin.end(); }
  })();
  const outputTask = (async () => {
    try {
      for await (const line of responses) {
        const response = decode(line);
        if (response && !response.method && Object.hasOwn(response, "id")) {
          const key = idKey(response.id), queue = pending.get(key);
          const thread = threads.get(key);
          threads.delete(key);
          if (thread && !response.error) {
            const sessionId = response.result?.thread?.id;
            const matched = typeof thread.requestedId !== "string" || !thread.requestedId
              || sessionId === thread.requestedId;
            if (matched && typeof sessionId === "string") {
              try { onThread({ ...thread, sessionId }); }
              catch { /* Thread attribution cannot change transport. */ }
            }
          }
          if (queue?.length) {
            const intent = queue.shift(); if (!queue.length) pending.delete(key);
            try {
              settleCodexSettingsRequest(intent, response);
            } catch (error) { unresolved.push(intent); onError(error); }
            try { await flush(); } catch (error) { onError(error); }
          }
        }
        await send(output, line, shutdown.signal);
      }
    } finally { shutdown.abort(); requests.close(); }
  })();
  const finished = Promise.allSettled([inputTask, outputTask]).then(async results => {
    for (const intent of [...unresolved, ...[...pending.values()].flat()]) {
      try { settleCodexSettingsRequest(intent); } catch (error) { onError(error); }
    }
    pending.clear();
    threads.clear();
    for (const result of results) if (result.status === "rejected" && !["EPIPE", "ERR_STREAM_PREMATURE_CLOSE"].includes(result.reason?.code)) onError(result.reason);
    await flush();
  });
  finished.catch(onError); // Report now; close() still observes the same failure.
  // Handle child-stdin EPIPE before a backpressured write has installed drain.
  const stdinError = error => { if (error.code !== "EPIPE") onError(error); requests.close(); };
  const outputError = error => { if (error.code !== "EPIPE") onError(error); shutdown.abort(); requests.close(); responses.close(); };
  child.stdin.on("error", stdinError);
  output.on("error", outputError);
  return { finished, async close() {
    if (closed) return; closed = true;
    shutdown.abort();
    requests.close(); responses.close();
    await finished;
    child.stdin.removeListener("error", stdinError);
    output.removeListener("error", outputError);
  } };
}
