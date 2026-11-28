import assert from "node:assert/strict";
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
