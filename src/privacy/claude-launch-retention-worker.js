import { retireClaudeLaunchFiles } from "./claude-launch-retention.js";

// Started only by retireClaudeLaunchFilesBounded. This process does not hold
// the account lock, so it stops as soon as the parent that does is gone.
const [configDir, owner] = process.argv.slice(2);
try {
  retireClaudeLaunchFiles({ configDir, guard: { exclusive: true,
    assertOwned() { if (process.ppid !== Number(owner)) throw new Error("the account lock owner exited"); } } });
} catch { process.exitCode = 1; }
