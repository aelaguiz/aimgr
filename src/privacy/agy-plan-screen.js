import { createHash } from "node:crypto";

// Google's terminal paints the account and its entitlement separately. Only
// trust a tier rendered on the signed-in account's own welcome-card line.
function signedInPlan(terminal, owner) {
  const screen = terminal.buffer.active;
  for (let row = 0; row + 1 < terminal.rows; row++) {
    const title = screen.getLine(screen.baseY + row)?.translateToString(true);
    if (!/Antigravity CLI v?\d+\.\d+\.\d+\s*$/.test(title ?? "")) continue;
    const line = screen.getLine(screen.baseY + row + 1)?.translateToString(true) ?? "";
    const account = /([^\s@()]+@[^\s@()]+)\s+\(([A-Za-z][A-Za-z0-9 +_-]{0,62})\)\s*$/.exec(line);
    if (account && createHash("sha256").update(account[1].toLowerCase()).digest("hex") === owner) return account[2];
  }
  return null;
}

export async function readAgyPlanScreen(stream, owner) {
  const { default: { Terminal } } = await import("@xterm/headless");
  // Match the private PTY size in agy-account-sharing.py. Keep no scrollback.
  const terminal = new Terminal({ rows: 42, cols: 140, scrollback: 0, allowProposedApi: true });
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > 256 * 1024) break;
      await new Promise(resolve => terminal.write(chunk, resolve));
      const plan = signedInPlan(terminal, owner);
      if (plan) return plan;
    }
    return null;
  } finally {
    terminal.dispose();
  }
}
