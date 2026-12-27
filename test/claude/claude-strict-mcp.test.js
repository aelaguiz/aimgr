import test from "node:test";
import assert from "node:assert/strict";
import { buildClaudeArgs, buildSupervisorArgs } from "../../src/targets/claude-runner.js";
import { parseArgs } from "../../src/cli/args.js";

const PREPARED = {
  command: "/opt/aimgr-claude-runtime/claude",
  userHooksPath: "/tmp/home/.claude/.aim-claude-settings.json",
  userMcpConfigPath: "/tmp/home/.claude/.aimgr-user-mcp.json",
  userPluginDirs: ["/tmp/plugins/a"],
};
const FIGMA_OVERLAY = "/tmp/home/.claude/.aimgr-figma-mcp.json";

test("strict-mcp-config skips injecting .aimgr-user-mcp.json and .aimgr-figma-mcp.json", () => {
  const passthrough = ["-p", "review", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'];
  const args = buildClaudeArgs(PREPARED, passthrough, FIGMA_OVERLAY);
  assert.ok(!args.includes(PREPARED.userMcpConfigPath), "must not inject .aimgr-user-mcp.json");
  assert.ok(!args.some((a) => a.includes(".aimgr-figma-mcp.json")), "must not inject .aimgr-figma-mcp.json");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(args.includes('{"mcpServers":{}}'));

  const supArgs = buildSupervisorArgs(PREPARED, passthrough);
  assert.ok(!supArgs.includes(PREPARED.userMcpConfigPath), "buildSupervisorArgs must also skip .aimgr-user-mcp.json");
});

test("noMcp skips managed MCP overlays and enforces empty strict MCP config while keeping normal tools", () => {
  const passthrough = ["-p", "review", "--allowedTools", "Bash,Read"];
  const args = buildClaudeArgs(PREPARED, passthrough, FIGMA_OVERLAY, { noMcp: true });
  assert.ok(!args.includes(PREPARED.userMcpConfigPath));
  assert.ok(!args.some((a) => a.includes(".aimgr-figma-mcp.json")));
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(args.includes('{"mcpServers":{}}'));
  assert.ok(args.includes("--allowedTools"));
  assert.ok(args.includes("Bash,Read"));
  assert.ok(!args.includes("--tools"), "must not strip built-in tools like Bash/Read");
});

test("noMcp does not duplicate --strict-mcp-config when caller already passes it", () => {
  const passthrough = ["-p", "review", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'];
  const args = buildClaudeArgs(PREPARED, passthrough, FIGMA_OVERLAY, { noMcp: true });
  assert.equal(args.filter((a) => a === "--strict-mcp-config").length, 1);
  assert.ok(!args.includes(PREPARED.userMcpConfigPath));
});

test("normal launch without strict-mcp-config or noMcp still injects managed MCP overlays", () => {
  const args = buildClaudeArgs(PREPARED, ["-p", "hello"], FIGMA_OVERLAY);
  assert.ok(args.includes(PREPARED.userMcpConfigPath));
  assert.ok(args.includes(`--mcp-config=${FIGMA_OVERLAY}`));
});

test("parseArgs supports --no-mcp on aim claude run (auto preset, explicit label, before/after)", () => {
  const a = parseArgs(["claude", "run", "opus", "--no-mcp", "--", "-p", "hi"]);
  assert.equal(a.opts.noMcp, true);
  assert.equal(a.opts.claudeAutoSelect, true);

  const b = parseArgs(["claude", "run", "--no-mcp", "pro1", "--", "-p", "hi"]);
  assert.equal(b.opts.noMcp, true);
  assert.deepEqual(b.positional, ["claude", "run", "pro1"]);

  assert.equal(parseArgs(["codex", "run", "--no-mcp", "--", "hi"]).opts.noMcp, true);
  assert.throws(() => parseArgs(["agy", "run", "--no-mcp", "--", "hi"]), /--no-mcp is only valid for `aim claude run` or `aim codex run`/);
});
