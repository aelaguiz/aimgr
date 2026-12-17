#!/usr/bin/env node
import { formatCliError } from "../src/cli/error.js";

try {
  const args = process.argv.slice(2);
  if (args[0] === "--emit-ssh-launch-context") {
    const { sshLaunchContext } = await import("../src/launch-evidence.js");
    const context = await sshLaunchContext({ targetHost: args[1], requestId: args[2] });
    if (context) process.stdout.write(JSON.stringify(context) + "\n");
  } else {
    const { main } = await import("../src/cli.js");
    await main(args);
  }
} catch (error) {
  process.stderr.write(`${formatCliError(error)}\n`);
  process.exitCode = 1;
}
