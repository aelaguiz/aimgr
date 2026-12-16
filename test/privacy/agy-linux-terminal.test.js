import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AgyAdmissionError, inspectAgyRuntime } from "../../src/privacy/agy-artifacts.js";

const terminalHeader = fileURLToPath(new URL("../../native/agy/terminal.h", import.meta.url));
const sessionId = "af42bcee-b692-49ea-923e-3b8c864fc044";

// The Linux launcher's own argument check, built alone so it runs on any host.
function compileTerminalArguments(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aim-agy-terminal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "terminal-arguments.c");
  fs.writeFileSync(source, `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
extern char **environ;
static _Noreturn void fail(const char *reason) { fprintf(stderr, "%s\\n", reason); exit(125); }
static void restore_terminal_environment(char **, int) __attribute__((unused));
static void foreground_terminal(char *, size_t) __attribute__((unused));
#include ${JSON.stringify(terminalHeader)}
int main(int argc, char **argv) { (void)argc; terminal_arguments(argv + 1); return 0; }
`);
  const binary = path.join(root, "terminal-arguments");
  const built = spawnSync("cc", ["-std=gnu11", "-O2", "-Wall", "-Wextra", "-Werror", source, "-o", binary], { encoding: "utf8", timeout: 30_000 });
  assert.equal(built.status, 0, built.stderr);
  return (args) => spawnSync(binary, args, { encoding: "utf8", timeout: 10_000 });
}

test("the Linux terminal entry admits the session's model, effort, mode and conversation once each", t => {
  const check = compileTerminalArguments(t);
  for (const args of [
    [],
    [`--conversation=${sessionId}`],
    ["--model=gemini-4-neon", "--effort=xhigh", "--mode=auto"],
    ["--model=gemini-4-neon", "--effort=xhigh", `--conversation=${sessionId}`],
    [`--conversation=${sessionId}`, "--mode=plan_1.2", "--effort=medium", "--model=Gemini-3.1-Pro"],
  ]) {
    const result = check(args);
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
  }
});

test("the Linux terminal entry still refuses everything else", t => {
  const check = compileTerminalArguments(t);
  for (const [args, reason] of [
    [["--model=a", "--model=b"], "terminal arguments"],
    [["--effort=high", "--effort=high"], "terminal arguments"],
    [[`--conversation=${sessionId}`, `--conversation=${sessionId}`], "terminal arguments"],
    [["--model="], "terminal arguments"],
    [["--model", "gemini-4-neon"], "terminal arguments"],
    [["--model=gemini 4"], "terminal arguments"],
    [["--model=gemini/4"], "terminal arguments"],
    [["--model=gemini-4-neon", "--print=hello"], "terminal arguments"],
    [["--effort=xhigh", "--dangerously-skip-permissions"], "terminal arguments"],
    [["--sandbox=false"], "terminal arguments"],
    [["--modelx=gemini"], "terminal arguments"],
    [["--conversation=existing"], "conversation ID"],
    [[`--conversation=${sessionId.toUpperCase()}`], "conversation ID"],
  ]) {
    const result = check(args);
    assert.deepEqual([result.status, result.stderr.trim()], [125, reason], args.join(" "));
  }
});

test("Linux privacy status says the admitted runtime takes a terminal model and effort", () => {
  const linux = { platform: "linux", arch: "x64" };
  const artifactSet = "b".repeat(64);
  const admitted = inspectAgyRuntime({ ...linux, admitArtifact: options => {
    assert.deepEqual(options, linux);
    return { artifactSet, version: "1.5.18", approvalKind: "normal-use" };
  } });
  assert.equal(JSON.stringify(admitted), JSON.stringify({ supported: true, privacyAbi: "agy-privacy-v7", resumeFreshModelAndEffort: true,
    runtime: { artifactSet, version: "1.5.18", privacyAbi: "agy-privacy-v7", terminalModelAndEffort: true } }));

  const refused = inspectAgyRuntime({ ...linux, admitArtifact: () => {
    throw new AgyAdmissionError("the selected build has no compatible approval");
  } });
  assert.deepEqual(refused, { supported: true, privacyAbi: "agy-privacy-v7", runtime: null,
    refusal: "Antigravity was not started: the selected build has no compatible approval. Run AIM's privacy status to inspect the selected and approved builds." });
  assert.deepEqual(inspectAgyRuntime({ platform: "linux", arch: "arm64" }), { supported: false, runtime: null });
});
