import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL, fileURLToPath } from "node:url";

const activation = /(spawn_agent|resume_agent|send_input|followup_task|send_message)$/;
const hookKey = "/<session-flags>/config.toml:pre_tool_use:0:0";
const hookHash = "sha256:a7f5af59f52fae94b4b709b7ca1610f74c6644ebccacb8433fa13f8797aff4e0";
const hookCommand = 'exec /opt/homebrew/bin/node "$AIMGR_WORK_HOOK_EXEC"';
const stockRoles = {
  default: "Default agent.",
  explorer: "Use for specific, well-scoped codebase questions.",
  worker: "Use for implementation, testing or independent production work.",
};
const roleFile = fileURLToPath(new URL("./work-helper-role.toml", import.meta.url));
export const workHelperHookFile = fileURLToPath(import.meta.url);

export function workHelperArgs(model, effort) {
  return [
    "-c", "features.hooks=true",
    "-c", `agents.default_subagent_model=${JSON.stringify(model)}`,
    "-c", `agents.default_subagent_reasoning_effort=${JSON.stringify(effort)}`,
    "-c", `hooks.PreToolUse=[{matcher="${activation.source}",hooks=[{type="command",command='${hookCommand}',onFailure="block",timeout=8}]}]`,
    "-c", `hooks.state={"${hookKey}"={enabled=true,trusted_hash="${hookHash}"}}`,
    // Role config is applied after requested model and effort in Codex. Use
    // profiles without overrides for the three native role names.
    ...Object.entries(stockRoles).flatMap(([name, description]) => [
      "-c", `agents.${name}={description=${JSON.stringify(description)},config_file=${JSON.stringify(roleFile)}}`,
    ]),
  ];
}

function safeActivation(input, { model, effort }) {
  if (!input || input.model !== model || !input.tool_input ||
      typeof input.tool_input !== "object" || Array.isArray(input.tool_input)) return false;
  const tool = activation.exec(input.tool_name)?.[1];
  if (!tool) return false;
  const args = input.tool_input;
  // The built-in V2 send_message wakes a worker only under V3. Check it in
  // either mode so a model/catalog update cannot change whether it is fenced.
  if (tool !== "spawn_agent") return true;
  return (args.model == null || args.model === model) &&
    (args.reasoning_effort == null || args.reasoning_effort === effort) &&
    (args.service_tier == null || args.service_tier === "default") &&
    (args.agent_type == null || (typeof args.agent_type === "string" &&
      Object.hasOwn(stockRoles, args.agent_type.trim())));
}

async function readJson(stream) {
  const parts = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error("Invalid Work helper request");
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

export async function startWorkHelperHook({ model, effort, current }) {
  const secret = randomBytes(32).toString("hex");
  const authorization = Buffer.from(`Bearer ${secret}`);
  const server = createServer(async (request, response) => {
    const presented = Buffer.from(request.headers.authorization ?? "");
    if (request.method !== "POST" || request.url !== "/current" ||
        presented.length !== authorization.length ||
        !timingSafeEqual(presented, authorization)) {
      response.writeHead(403).end();
      return;
    }
    try {
      const input = await readJson(request);
      const allowed = safeActivation(input, { model, effort }) && await current();
      response.writeHead(allowed === true ? 204 : 403).end();
    } catch {
      response.writeHead(403).end();
    }
  });
  server.requestTimeout = 6000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    env: {
      AIMGR_WORK_HOOK_EXEC: workHelperHookFile,
      AIMGR_WORK_HOOK_PORT: String(server.address().port),
      AIMGR_WORK_HOOK_SECRET: secret,
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function runWorkHelperHook(stdin = process.stdin, env = process.env, fetchImpl = fetch) {
  const input = await readJson(stdin);
  if (typeof input?.tool_name !== "string") return false;
  // Namespaced MCP tools can use the same verb. The stock dispatcher gives
  // their hook names an mcp__ prefix, so their existing permissions still apply.
  if (input.tool_name.startsWith("mcp__")) return true;
  if (!activation.test(input.tool_name) || !/^[1-9][0-9]{0,4}$/.test(env.AIMGR_WORK_HOOK_PORT ?? "") ||
      !/^[a-f0-9]{64}$/.test(env.AIMGR_WORK_HOOK_SECRET ?? "")) return false;
  if (!input.tool_input || typeof input.tool_input !== "object" || Array.isArray(input.tool_input)) return false;
  const { model, reasoning_effort, service_tier, agent_type } = input.tool_input;
  const response = await fetchImpl(`http://127.0.0.1:${env.AIMGR_WORK_HOOK_PORT}/current`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${env.AIMGR_WORK_HOOK_SECRET}`, "Content-Type": "application/json" },
    body: JSON.stringify({ tool_name: input.tool_name, model: input.model,
      tool_input: { model, reasoning_effort, service_tier, agent_type } }),
  });
  return response.status === 204;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const allowed = await runWorkHelperHook().catch(() => false);
  if (!allowed) {
    process.stderr.write("Use the assigned model, effort and subscription on a current Work assignment.\n");
    process.exitCode = 2;
  }
}
