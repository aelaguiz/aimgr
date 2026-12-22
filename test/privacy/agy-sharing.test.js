import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readAgyPlanScreen } from "../../src/privacy/agy-plan-screen.js";

const checker = fileURLToPath(new URL("../../scripts/agy-account-sharing.py", import.meta.url));
test("waits for the signed-in result, turns optional sharing off, and reopens the client to confirm the write", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-setting-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "fixture.py");
  fs.writeFileSync(script, `import os,sys,time,tty
from pathlib import Path
root=Path(sys.argv[1])
tty.setraw(0)
def show(text): print(text,flush=True)
def key(count): return os.read(0,count)
def until(word):
 data=b''
 while not data.endswith(word): data+=key(1)
def mark(value):
 with (root/'privacy.log').open('a') as output:output.write(value+'\\n')
with (root/'opened').open('a') as output:output.write('open\\n')
os.write(1,b'\\x1b[')
time.sleep(.03)
os.write(1,b'>c')
until(b'\\x1b[>0;0;0c')
mark('OAuth: authenticated successfully as fixture')
show('? for shortcuts')
time.sleep(.25)
mark('Experiments refreshed after login')
until(b'/config\\r')
if (root/'denied').exists():
 mark('Failed to read telemetry setting from server, defaulting to disabled')
 show('Enable Telemetry    off')
elif (root/'on').exists():
 show('Enable Telemetry    on')
 until(b'Enable Telemetry')
 show('> Enable Telemetry    on')
 until(b'\\x1b[D')
 (root/'on').unlink()
 show('> Enable Telemetry    off')
else:show('Enable Telemetry    off')
time.sleep(10)
`);
  const fd = fs.openSync("/dev/null", "r");
  t.after(() => fs.closeSync(fd));
  const invoke = () => spawnSync("/usr/bin/python3", ["-I", checker, dir, "/usr/bin/python3", "-I", script, dir], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe", fd], timeout: 8000,
  });
  fs.writeFileSync(path.join(dir, "on"), "");
  const confirmed = invoke();
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(fs.readFileSync(path.join(dir, "opened"), "utf8"), "open\nopen\n");
  assert.equal(fs.existsSync(path.join(dir, "on")), false);
  fs.writeFileSync(path.join(dir, "denied"), "");
  const denied = invoke();
  assert.equal(denied.status, 1, denied.stderr);
  assert.match(denied.stderr, /could not confirm/);
});

test("closing the terminal ends a client that ignores the hangup, even when a second signal follows", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hangup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fd = fs.openSync("/dev/null", "r");
  t.after(() => fs.closeSync(fd));
  const fixture = `import os,signal,sys,time
signal.signal(signal.SIGHUP,signal.SIG_IGN)
signal.signal(signal.SIGTERM,signal.SIG_IGN)
with open(sys.argv[1]+'/part','w') as output:output.write(str(os.getpid()))
os.rename(sys.argv[1]+'/part',sys.argv[1]+'/pid')
time.sleep(20)
`;
  const child = spawn("/usr/bin/python3", ["-I", checker, dir, "--plan-screen", "/usr/bin/python3", "-I", "-c", fixture, dir], {
    stdio: ["ignore", "ignore", "ignore", fd],
  });
  const exited = new Promise(resolve => child.once("exit", resolve));
  const pidFile = path.join(dir, "pid");
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i += 1) await new Promise(resolve => setTimeout(resolve, 50));
  const client = Number(fs.readFileSync(pidFile, "utf8"));
  t.after(() => { try { process.kill(client, "SIGKILL"); } catch {} });
  child.kill("SIGHUP");
  await new Promise(resolve => setTimeout(resolve, 300)); // The checker is now waiting for the client to stop.
  child.kill("SIGTERM");
  await exited;
  assert.throws(() => process.kill(client, 0), { code: "ESRCH" });
});

test("reads only the enrolled account's welcome-card plan without sending a command or accepting setup", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-plan-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fd = fs.openSync("/dev/null", "r");
  t.after(() => fs.closeSync(fd));
  const email = "paid@synthetic.invalid";
  const owner = createHash("sha256").update(email).digest("hex");
  const fixture = String.raw`import os, sys, time, tty
tty.setraw(0)
def display(data):
    os.write(1, data.encode())
email, mode = sys.argv[1:]
display("\x1b[>c")
assert os.read(0, 32) == b"\x1b[>0;0;0c"
if mode == "setup": display("Choose your color scheme\r\n")
if mode != "unrelated": display("  \x1b[1mAntigravity CLI 1.5.18\x1b[m\r\n")
display("  " + email)
if mode == "partial":
    display("\r\n\r\n? for shortcuts\r\x1b[2A\x1b[" + str(2+len(email)) + "C (Google AI ")
    time.sleep(.03)
    display("Ultra)\n\n\x1b[52D")
elif mode == "wrong-row": display("\r\n  (Google AI Ultra)\r\n")
else: display(" (Antigravity Starter Quota)\r\n")
`;
  for (const [address, mode, expected] of [
    [email, "partial", "Google AI Ultra"],
    [email.toUpperCase(), "complete", "Antigravity Starter Quota"],
    ["other@synthetic.invalid", "partial", undefined],
    [email, "unrelated", undefined],
    [email, "wrong-row", undefined],
    [email, "setup", undefined],
  ]) {
    const child = spawn("/usr/bin/python3", ["-I", checker, dir, "--plan-screen",
      "/usr/bin/python3", "-I", "-c", fixture, address, mode], { stdio: ["ignore", "pipe", "ignore", fd] });
    const exited = new Promise((resolve, reject) => child.once("error", reject).once("close", resolve));
    const reading = readAgyPlanScreen(child.stdout, owner).finally(() => child.kill("SIGTERM"));
    const [plan] = await Promise.all([reading, exited]);
    assert.equal(plan, expected ?? null, mode);
  }
});

test("unattended Gemini key setup unticks sharing and selects Done through the actual PTY", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-key-setting-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fd = fs.openSync("/dev/null", "r");
  t.after(() => fs.closeSync(fd));
  const client = String.raw`import os, sys, time, tty
from pathlib import Path
root=Path(sys.argv[1])
tty.setraw(0)
def screen(text):
 print(text, flush=True)
def expect(expected):
 actual=b''
 while len(actual)<len(expected): actual+=os.read(0,len(expected)-len(actual))
 with (root/'keys').open('a') as out: out.write(actual.hex()+'\n')
 assert actual==expected,(actual,expected)
if not (root/'setup').exists():
 screen('Choose your color scheme')
 expect(b'\r')
 screen('Terms of Service & Data Use\n> [x] Yes, I agree to help improve Antigravity CLI ...')
 expect(b'\r')
 # Client 1.5.18 redraws only the changed cells, as recorded on December 11.
 screen('\x1b[15;6H ]')
 expect(b'\t')
 screen('\x1b[26;3H> \x1b[34;7m Previous \x1b[m')
 expect(b'\x1b[C')
 screen('\x1b[26;3H  \x1b[34;1m[Previous]\x1b[m    > \x1b[32;7m Done \x1b[m')
 expect(b'\r')
 (root/'setup').touch()
(root/'privacy.log').write_text('OAuth: authenticated successfully as \nExperiments refreshed after login\n')
screen('? for shortcuts')
expect(b'/config\r')
screen('Enable Telemetry off')
time.sleep(10)
`;
  const invoke = flags => spawnSync("/usr/bin/python3", ["-I", checker, dir, ...flags, "/usr/bin/python3", "-I", "-c", client, dir], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe", fd], timeout: 8000,
  });
  const signedIn = invoke([]);
  assert.equal(signedIn.status, 1);
  assert.match(signedIn.stderr, /Finish Google’s first-run setup once/);
  assert.equal(fs.existsSync(path.join(dir, "setup")), false);
  const key = invoke(["--api-key"]);
  assert.equal(key.status, 0, key.stderr);
  assert.equal(fs.readFileSync(path.join(dir, "keys"), "utf8"),
    ["0d", "0d", "09", "1b5b43", "0d", "2f636f6e6669670d", "2f636f6e6669670d", ""].join("\n"));
});
