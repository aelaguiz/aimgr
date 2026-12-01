import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { enrollAgyConnection, readAgyConnection, watchAgyTerminalOwner } from "../../src/credentials/agy-local.js";

function grant(home, email) {
  const dir = path.join(home, ".gemini", "antigravity-cli");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "antigravity-oauth-token");
  const next = path.join(dir, "next");
  fs.writeFileSync(next, JSON.stringify({ id_token_email: email }), { mode: 0o600 });
  fs.renameSync(next, file);
  return file;
}

for (const change of ["logout", "different account", "unreadable identity"]) {
  test(`native ${change} closes only the original session and re-enrollment starts with separate history`,
    { timeout: 6000 }, async (t) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-agy-owner-"));
      t.after(() => fs.rmSync(home, { recursive: true, force: true }));
      await enrollAgyConnection(home, "first", account => grant(account, "first@example.invalid"));
      await enrollAgyConnection(home, "second", account => grant(account, "second@example.invalid"));
      const { accountHome } = readAgyConnection(home, "first");
      const history = path.join(accountHome, "private-history");
      fs.writeFileSync(history, "fixture");
      let stop;
      const ended = new Promise(resolve => {
        stop = watchAgyTerminalOwner(accountHome, resolve);
      });
      t.after(() => stop());
      const token = grant(accountHome, "FIRST@example.invalid");
      assert.deepEqual(await Promise.race([ended.then(() => false), delay(80, true)]), true);
      assert.equal(readAgyConnection(home, "first").status, "ready");
      if (change === "logout") fs.unlinkSync(token);
      else if (change === "different account") grant(accountHome, "second@example.invalid");
      else fs.writeFileSync(token, "{}");
      await ended;
      stop();
      assert.equal(readAgyConnection(home, "first").status, "needs-sign-in");
      assert.equal(readAgyConnection(home, "second").status, "ready");
      const { archiveName } = await enrollAgyConnection(home, "first", account => grant(account, "new@example.invalid"));
      assert.ok(archiveName);
      assert.equal(fs.existsSync(history), false);
      assert.equal(readAgyConnection(home, "first").status, "ready");
      assert.equal(fs.readFileSync(path.join(path.dirname(path.dirname(accountHome)), archiveName, "home/private-history"), "utf8"), "fixture");
    });
}

test("transient mid-write truncation or unlink during OAuth refresh does not close the session",
  { timeout: 6000 }, async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-agy-refresh-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    await enrollAgyConnection(home, "first", account => grant(account, "first@example.invalid"));
    const { accountHome } = readAgyConnection(home, "first");
    const token = path.join(accountHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    let revoked = false;
    const stop = watchAgyTerminalOwner(accountHome, () => { revoked = true; });
    t.after(() => stop());

    // Simulate non-atomic O_TRUNC partial write followed by valid token write.
    fs.writeFileSync(token, "{\"id_token_", { mode: 0o600 });
    await delay(100);
    grant(accountHome, "first@example.invalid");
    await delay(250);
    assert.equal(revoked, false);

    // Simulate brief unlink followed by valid token rewrite.
    fs.unlinkSync(token);
    await delay(100);
    grant(accountHome, "FIRST@example.invalid");
    await delay(250);
    assert.equal(revoked, false);
  });
