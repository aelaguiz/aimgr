import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { agyGrantOwner, assertAgyRouteMatches, listAgyConnections, readAgyConnection, validateAgyLabel, withAgyHandoffLock } from "../../credentials/agy-local.js";
import { agyProfileRef } from "../../network/agy-native-route.js";
import { parseAgyLaunchArguments } from "../../privacy/agy-native-invocation.js";

const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = value => createHash("sha256").update(value).digest("hex");

function owner(connection, config) {
  if (connection.status !== "ready") throw new Error(`Antigravity account ${connection.label} needs a local sign-in.`);
  assertAgyRouteMatches(connection.label, agyProfileRef(config, connection.label), connection.profileRef);
  // A Gemini project is its own credential account, even when the same
  // Google user owns another project or a signed-in account. Rotation of the
  // key material within that project does not change the continuation owner.
  const identity = connection.kind === "api-key"
    ? hash(JSON.stringify(["gemini-api", connection.gemini.project, connection.gemini.googleAccount.trim().toLowerCase()]))
    : agyGrantOwner(connection.accountHome);
  if (!identity) throw new Error(`Antigravity could not verify the Google identity for ${connection.label}.`);
  return identity;
}

function readReceipt(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1 || stat.size > 4096) {
      throw new Error("Unsafe Antigravity continuation record.");
    }
    const receipt = JSON.parse(fs.readFileSync(fd, "utf8"));
    validateAgyLabel(receipt.label);
    if (!uuid.test(receipt.id) || !/^[0-9a-f]{64}$/.test(receipt.owner) || !["created", "complete"].includes(receipt.state)) {
      throw new Error("Invalid Antigravity continuation record.");
    }
    return receipt;
  } finally { fs.closeSync(fd); }
}

function writeReceipt(file, value) {
  const directory = fs.mkdtempSync(path.join(path.dirname(file), ".handoff-"));
  try {
    const staged = path.join(directory, "receipt");
    fs.writeFileSync(staged, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    fs.renameSync(staged, file);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

// Both accounts keep running their other sessions. Only the move of this one
// conversation is serialized, so a retry reuses the first move's receipt.
export async function resumeFreshAgy({ label, sessionId, destination, args = [], runNative, invocation, isInteractive, readConnection, listConnections }) {
  if (!isInteractive) throw new Error("Antigravity resume-fresh requires an interactive terminal.");
  // The new conversation's terminal takes this session's own model and level.
  // Refuse anything else before the history leaves its account.
  parseAgyLaunchArguments(args, "resume", { interactive: true });
  if (!uuid.test(sessionId)) throw new Error("Antigravity resume-fresh needs a native conversation UUID.");
  if (destination) validateAgyLabel(destination);
  if (destination === label) throw new Error("Choose a different Google account for Antigravity resume-fresh.");
  const { homeDir, config, cwd, stderr } = invocation;
  readConnection ??= label => readAgyConnection(homeDir, label);
  listConnections ??= () => listAgyConnections(homeDir);
  const project = fs.realpathSync(cwd);
  const native = (connection, options) => runNative({ ...invocation, label: connection.label, accountHome: connection.accountHome,
    profileRef: connection.profileRef, cwd: project, args: [], ...options });

  const source = readConnection(label);
  const sourceOwner = owner(source, config);
  const exported = await native(source, { operation: "export", sessionId });
  if (exported.exitCode !== 0) return exported;
  const fingerprint = hash(JSON.stringify([sourceOwner, sessionId, project, exported.history]));
  const directory = path.dirname(source.accountHome);
  const firstFile = path.join(directory, `handoff-${fingerprint}.json`);
  const handoff = await withAgyHandoffLock(firstFile, async () => {
    let file = firstFile;
    const first = readReceipt(file);
    if (first) {
      if (!destination || first.label === destination) return first;
      file = path.join(directory, `handoff-${hash(fingerprint + destination)}.json`);
      const named = readReceipt(file);
      if (named) return named;
    }
    const labels = destination ? [destination] : listConnections()
      .filter(c => c.status === "ready" && c.label !== label).map(c => c.label);

    for (const targetLabel of labels) {
      const target = readConnection(targetLabel);
      const targetOwner = owner(target, config);
      if (targetOwner === sourceOwner) {
        if (destination) throw new Error("Both labels use the same Google account.");
        continue;
      }
      let receipt;
      const seeded = await native(target, { operation: "import", sessionId, history: exported.history,
        onCreated(id) {
          receipt = { label: targetLabel, owner: targetOwner, id, state: "created" };
          writeReceipt(file, receipt);
        },
      });
      if (seeded.exitCode !== 0) {
        if (receipt) stderr.write(`Google created a conversation on ${targetLabel}. Its history transfer is unconfirmed. Existing work is intact.\n`);
        return seeded;
      }
      if (!receipt || receipt.id !== seeded.sessionId) throw new Error("Antigravity did not confirm the new conversation.");
      receipt.state = "complete";
      writeReceipt(file, receipt);
      return receipt;
    }
    throw new Error("No other enrolled Google account is available for this continuation.");
  });
  if (handoff.exitCode !== undefined) return handoff;
  if (handoff.state !== "complete") {
    throw new Error(`The history transfer was interrupted. Inspect the existing thread in this workspace with ` +
      `\`aim agy resume ${handoff.label} ${handoff.id}\`. The original is intact.`);
  }
  const target = readConnection(handoff.label);
  if (owner(target, config) !== handoff.owner) throw new Error("The destination label has been enrolled to a different Google account.");
  stderr.write(`Continuing on Antigravity account ${target.label} in new conversation ${handoff.id}.\n`);
  return native(target, { operation: "resume", sessionId: handoff.id, args });
}
