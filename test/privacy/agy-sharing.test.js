import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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

test("reads only the enrolled account's welcome-card plan without sending a command or accepting setup", t => {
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
display(" ▀▀▀▀▀▀  " + email)
if mode == "partial":
    display("\n\n\r? for shortcuts\x1b[2A\x1b[34C (Google AI ")
    time.sleep(.03)
    display("Ultra)\n\n\x1b[52D")
else: display(" (Antigravity Starter Quota)\r\n")
`;
  for (const [address, mode, expected] of [
    [email, "partial", "Google AI Ultra"],
    [email.toUpperCase(), "complete", "Antigravity Starter Quota"],
    ["other@synthetic.invalid", "partial", undefined],
    [email, "unrelated", undefined],
    [email, "setup", undefined],
  ]) {
    const result = spawnSync("/usr/bin/python3", ["-I", checker, dir, "--plan", owner,
      "/usr/bin/python3", "-I", "-c", fixture, address, mode], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe", fd], timeout: 3000,
    });
    assert.equal(result.status, expected ? 0 : 1, result.stderr);
    assert.equal(result.stdout.trim(), expected ?? "");
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic|\/config/);
  }
});
