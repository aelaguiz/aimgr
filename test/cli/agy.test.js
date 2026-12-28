import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { ensureAgyAccountMetadata, readAgyAccountMetadata } from "../../src/coordination/agy-metadata.js";
import { connectRedisStore, createApiCredential, readApiCredentialRecord, writeGeminiReading } from "../../src/coordination/redis-store.js";
import { supportsAgyPlatform } from "../../src/privacy/agy-artifacts.js";
import { readLocalAgyStatus } from "../../src/status/agy-view.js";
import { runCli, runCliWithExitCode } from "../helpers/cli.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";

const grantPath = (home) => path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
const runtime = supportsAgyPlatform() ? "supported" : "unsupported";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aim-agy-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return {
    env: { HOME: home },
    root: path.join(fs.realpathSync(home), ".aimgr", "agy"),
    stderr: { write() {} },
    fetchImpl: () => assert.fail("Antigravity used wrapper networking"),
    runAgyNativeImpl: () => assert.fail("Antigravity launched unexpectedly"),
    readLocalAgyStatusImpl: (homeDir, options) => readLocalAgyStatus(homeDir, { ...options, runtimeRoot: path.join(home, "runtime") }),
  };
}

function markAgyProject(homeDir, cwd) {
  fs.writeFileSync(path.join(cwd, ".pod-skills.json"), '{}');
  const renderer = path.join(homeDir, ".devcluster/pod-dashboard/fleet/pod_agy_skills.py");
  fs.mkdirSync(path.dirname(renderer), { recursive: true });
  fs.writeFileSync(renderer, `from pathlib import Path

def prepare(cwd):
    assert Path.home() == Path(${JSON.stringify(homeDir)})
    manifest = Path(cwd) / '.agents' / 'skills.json'
    manifest.parent.mkdir(exist_ok=True)
    manifest.write_text('{"exclude":["test-global-skill"]}')
    return True
`);
  return path.join(cwd, ".agents", "skills.json");
}

function writeFakeGrant(accountHome, token = "synthetic private native grant") {
  const grant = grantPath(accountHome);
  fs.mkdirSync(path.dirname(grant), { recursive: true, mode: 0o700 });
  fs.writeFileSync(grant, token, { mode: 0o600 });
}

const enroll = ({ accountHome, label }) => {
  writeFakeGrant(accountHome);
  return { exitCode: 0, account: `${label}@synthetic.invalid` };
};

function logout({ operation, accountHome }) {
  assert.equal(operation, "logout");
  fs.unlinkSync(grantPath(accountHome));
  return { exitCode: 0 };
}

test("refresh stores only the selected connection's native quota and exposes it in both local status views", async (t) => {
  const deps = fixture(t);
  const calls = [];
  let now = Date.parse("2026-11-20T17:00:00Z");
  const native = (name, data, numTurns = 0) => ({ exitCode: 0, statusReport: JSON.stringify({
    status: "SUCCESS", conversation_id: "", num_turns: numTurns,
    response: "private@synthetic.invalid /private/transcript", command: { name, data },
  }) });
  const quota = { groups: [{ name: "Gemini Models", description: "private@synthetic.invalid", buckets: [
    { id: "provider-specific", window: "weekly", remaining_fraction: 0.82, reset_time: "2026-11-23T17:00:00Z" },
    { window: "5h", remaining_amount: 0 },
  ] }, { name: "Claude and GPT Models", buckets: [
    { window: "5h", remaining_fraction: 0.91 }, { window: "weekly", remaining_fraction: 0.99 },
  ] }, { name: "private@synthetic.invalid", buckets: [{ window: "weekly", remaining_fraction: 0.2 }] }] };
  let usageTurns = 0;
  let creditsPlan = "Google AI Pro";
  let bannerPlan;
  const runAgyNativeImpl = (invocation) => {
    const { operation, accountHome, label, args } = invocation;
    calls.push(operation);
    if (operation === "login") return enroll(invocation);
    assert.equal(label, "first");
    assert.deepEqual(args, []);
    if (operation === "usage") return native(operation, quota, usageTurns);
    if (operation === "credits") return creditsPlan === null ? { exitCode: 1 } : native(operation, {
      plan_name: creditsPlan, remaining_credits: 100, upgrade_uri: "https://private.invalid",
    });
    if (operation === "plan") return { exitCode: bannerPlan ? 0 : 1, statusReport: bannerPlan };
    assert.equal(operation, "logout");
    fs.unlinkSync(grantPath(accountHome));
    return { exitCode: 0 };
  };
  const connected = { ...deps, runAgyNativeImpl, nowImpl: () => now };
  await runCli(["agy", "login", "first"], connected);
  await runCli(["agy", "login", "second"], connected);
  const output = await runCli(["agy", "refresh", "first"], connected);
  assert.match(output, /Pro.*82% left.*0 left/s);
  assert.doesNotMatch(output, /synthetic|transcript|private\.invalid/);
  const statusPath = path.join(deps.root, "first", "status.json");
  const snapshot = fs.readFileSync(statusPath, "utf8");
  assert.equal(fs.statSync(statusPath).mode & 0o7777, 0o600);
  const { lastAttemptAtMs, ...observation } = JSON.parse(snapshot);
  assert.equal(lastAttemptAtMs, now);
  assert.deepEqual(observation, { observedAtMs: now, plan: "Pro", buckets: [
    { id: "gemini-weekly", remainingFraction: 0.82, resetAtMs: Date.parse("2026-11-23T17:00:00Z") },
    { id: "gemini-5h", remainingAmount: 0 },
  ] });
  assert.equal(fs.existsSync(path.join(deps.root, "second", "status.json")), false);
  // Older installs persisted all four groups. A warm read normalizes that
  // existing cache even when no native refresh is due.
  fs.writeFileSync(statusPath, JSON.stringify({ ...observation, lastAttemptAtMs, buckets: [
    ...observation.buckets, { id: "claude-gpt-weekly", disabled: true }, { id: "claude-gpt-5h", remainingAmount: 9 },
  ] }));
  const detail = JSON.parse(await runCli(["agy", "status", "first", "--json"], connected));
  const general = JSON.parse(await runCli(["status", "--json"], connected));
  assert.deepEqual(detail.connections[0].observation, observation);
  assert.deepEqual(general.agy.connections[0].observation, observation);
  assert.ok(!general.agy.connections[1].observation);
  assert.deepEqual(calls, ["login", "login", "usage", "credits"]);
  const planStart = now;
  for (const [credits, banner, expected] of [
    [undefined, "Google AI Ultra", "Ultra"],
    [null, "Antigravity Starter Quota", "Starter"],
    [null, undefined, "Starter"],
    [null, undefined, "Starter"],
    [undefined, "Unknown private plan", undefined],
    [null, undefined, undefined],
  ]) {
    now += 6 * 60_000;
    creditsPlan = credits;
    bannerPlan = banner;
    await runCli(["agy", "refresh", "first"], connected);
    const row = JSON.parse(await runCli(["agy", "status", "first", "--json"], connected)).connections[0];
    assert.equal(row.observation.plan, expected);
    assert.deepEqual(row.observation.buckets, observation.buckets);
    if (!banner && expected === "Starter") {
      assert.equal(row.observation.planObservedAtMs, planStart + 12 * 60_000);
      assert.match(await runCli(["agy", "status", "first"], connected), /Starter \(last seen (6|12)m ago\)/);
    } else assert.equal(row.observation.planObservedAtMs, undefined);
    assert.deepEqual(calls.slice(-3), ["usage", "credits", "plan"]);
  }
  const lastGood = fs.readFileSync(statusPath, "utf8");
  usageTurns = 1;
  await assert.rejects(runCli(["agy", "refresh", "first"], connected), /did not return supported status fields/);
  assert.equal(fs.readFileSync(statusPath, "utf8"), lastGood);
  await assert.rejects(runCli(["agy", "refresh", "first", "--", "other"], connected), /native Antigravity arguments/);
  await runCli(["agy", "logout", "first"], connected);
  assert.equal(fs.existsSync(statusPath), false);
});

test("Antigravity launches each connection in its own private home with the original working directory and argv", async (t) => {
  const deps = fixture(t);
  const cwd = process.cwd();
  const calls = [];
  const env = deps.env;
  const nativeArgs = ["--model", "gemini-4-carbon", "--print=two words", "--", "-literal"];
  const runAgyNativeImpl = ({ operation, label, accountHome, cwd: nativeCwd, env: nativeEnv, args }) => {
    assert.equal(nativeCwd, cwd);
    assert.equal(nativeEnv, env);
    assert.equal(fs.statSync(accountHome).mode & 0o777, 0o700);
    calls.push({ operation, label, accountHome, args });
    if (operation === "login") return enroll({ accountHome, label });
    return { exitCode: label === "first" ? 17 : 0 };
  };
  for (const label of ["first", "second"]) {
    const output = await runCli(["agy", "login", label], { ...deps, runAgyNativeImpl });
    assert.match(output, new RegExp(`Enrolled Antigravity connection ${label}`));
    assert.doesNotMatch(output, /@synthetic|private native grant/);
    const marker = path.join(deps.root, label, "connection.json");
    assert.deepEqual(JSON.parse(fs.readFileSync(marker, "utf8")), { version: 1, label });
    assert.equal(fs.statSync(marker).mode & 0o777, 0o600);

    const result = await runCliWithExitCode(["agy", "run", label, "--", ...nativeArgs], { ...deps, runAgyNativeImpl });
    assert.equal(result.exitCode, label === "first" ? 17 : 0);
  }
  for (const { operation, label, accountHome, args } of calls) {
    assert.ok(accountHome.startsWith(`${deps.root}${path.sep}`));
    if (operation === "login") assert.deepEqual(args, []);
    else {
      assert.equal(accountHome, path.join(deps.root, label, "home"));
      assert.deepEqual(args, nativeArgs);
    }
  }
  assert.deepEqual(fs.readdirSync(deps.root).sort(), ["first", "second"]);
  const status = JSON.parse(await runCli(["agy", "status", "--json"], deps));
  assert.equal(status.runtime, runtime);
  assert.deepEqual(status.connections.map(({ label, status }) => ({ label, status })), [
    { label: "first", status: "ready" },
    { label: "second", status: "ready" },
  ]);
});

test("Antigravity prepares skills only for marked project sessions", async t => {
  const deps = fixture(t);
  const homeDir = deps.env.HOME;
  const cwd = fs.mkdtempSync(path.join(homeDir, "pod project-"));
  const manifest = markAgyProject(homeDir, cwd);
  await runCli(["agy", "login", "work"], { ...deps, cwd, runAgyNativeImpl: enroll });
  assert.equal(fs.existsSync(manifest), false);
  const sessionId = "53395568-650d-41c5-88d2-4c1d6b079c9a";
  const nativeArgs = ["--model", "gemini-4-carbon", "--print=hello"];
  for (const command of [["run", "work"], ["resume", "work", sessionId]]) {
    await runCli(["agy", ...command, "--", ...nativeArgs], { ...deps, cwd, runAgyNativeImpl(request) {
      assert.equal(request.cwd, cwd);
      assert.deepEqual(request.args, nativeArgs);
      assert.deepEqual(JSON.parse(fs.readFileSync(manifest, "utf8")), { exclude: ["test-global-skill"] });
      fs.unlinkSync(manifest);
      return { exitCode: 0 };
    } });
  }
  const helper = path.join(cwd, "scratch");
  const files = path.join(cwd, ".agents/skills/selected");
  fs.mkdirSync(files, { recursive: true });
  fs.writeFileSync(path.join(files, "SKILL.md"), "from this seat");
  fs.mkdirSync(helper);
  const local = path.join(helper, ".agents");
  await runCli(["agy", "run", "work", "--", ...nativeArgs], { ...deps, cwd: helper, runAgyNativeImpl(request) {
    assert.equal(request.cwd, helper);
    assert.equal(fs.readFileSync(path.join(local, "skills/selected/SKILL.md"), "utf8"), "from this seat");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(local, "skills.json"))), { exclude: ["test-global-skill"] });
    return { exitCode: 0 };
  } });
  assert.equal(fs.existsSync(local), false);
  await runCli(["agy", "run", "work", "--", ...nativeArgs], { ...deps, cwd: helper, runAgyNativeImpl() {
    fs.renameSync(local, path.join(helper, "saved"));
    fs.mkdirSync(path.join(local, "skills"), { recursive: true });
    fs.writeFileSync(path.join(local, "skills/mine"), "keep this");
    return { exitCode: 0 };
  } });
  assert.equal(fs.readFileSync(path.join(local, "skills/mine"), "utf8"), "keep this");
  fs.unlinkSync(manifest);
  for (const [directory, options] of [[cwd, ["--model-only"]], [homeDir, []]]) {
    await runCli(["agy", "run", "work", ...options, "--", ...nativeArgs], { ...deps, cwd: directory,
      runAgyNativeImpl(request) {
        assert.equal(request.modelOnly, options.length > 0);
        assert.equal(fs.existsSync(manifest), false);
        return { exitCode: 0 };
      },
    });
  }
});

test("Antigravity enrollment requires a successful, verified native login and is idempotent without Redis", async (t) => {
  const deps = fixture(t);
  for (const result of [{ exitCode: 130, account: "canceled@synthetic.invalid" }, { exitCode: 0 }]) {
    await assert.rejects(runCli(["agy", "login", "first"], {
      ...deps,
      runAgyNativeImpl: ({ accountHome }) => {
        writeFakeGrant(accountHome);
        return result;
      },
    }), /did not verify a Google account/);
    assert.deepEqual(fs.readdirSync(deps.root), []);
    assert.match(await runCli(["agy", "status", "first"], deps), /not enrolled here/);
  }
  await runCli(["agy", "login", "first"], { ...deps, runAgyNativeImpl: enroll });
  assert.match(await runCli(["agy", "login", "first"], deps), /already enrolled locally/);
  assert.match(await runCli(["agy", "status", "first"], deps), /local grant present/);
  fs.unlinkSync(grantPath(path.join(deps.root, "first", "home")));
  assert.match(await runCli(["agy", "status", "first"], deps), /sign-in required/);
  await assert.rejects(runCli(["agy", "run", "first"], deps), /aim agy login first/);
});

test("Antigravity signs in again under the same label without exposing the previous home's conversations", async (t) => {
  const deps = fixture(t);
  const connection = path.join(deps.root, "first");
  const activeHome = path.join(connection, "home");
  const transcript = path.join(".gemini", "antigravity-cli", "conversation");
  await runCli(["agy", "login", "first"], { ...deps, runAgyNativeImpl: enroll });
  await runCli(["agy", "login", "second"], { ...deps, runAgyNativeImpl: enroll });
  fs.writeFileSync(path.join(activeHome, transcript), "previous conversation", { mode: 0o600 });
  const oldHomeInode = fs.statSync(activeHome).ino;
  const otherGrant = grantPath(path.join(deps.root, "second", "home"));
  const otherGrantInode = fs.statSync(otherGrant).ino;
  await runCli(["agy", "logout", "first"], { ...deps, runAgyNativeImpl: logout });

  await assert.rejects(runCli(["agy", "login", "first"], {
    ...deps,
    runAgyNativeImpl: (invocation) => ({ ...enroll(invocation), exitCode: 130 }),
  }), /did not verify a Google account/);
  assert.equal(fs.statSync(activeHome).ino, oldHomeInode);
  assert.deepEqual(fs.readdirSync(deps.root).sort(), ["first", "second"]);

  const renewed = await runCli(["agy", "login", "first"], {
    ...deps,
    runAgyNativeImpl({ accountHome, label }) {
      assert.notEqual(accountHome, activeHome);
      assert.deepEqual(fs.readdirSync(accountHome), []);
      assert.equal(fs.statSync(activeHome).ino, oldHomeInode);
      writeFakeGrant(accountHome, "fresh grant canary");
      return { exitCode: 0, account: `${label}@synthetic.invalid` };
    },
  });
  const archiveName = renewed.match(/\.aimgr\/agy\/(\.signed-out-first-[a-zA-Z0-9]{6})/)?.[1];
  assert.ok(archiveName);
  assert.match(renewed, /Signed in to Antigravity connection first/);
  assert.doesNotMatch(renewed, /@synthetic|grant canary|previous conversation/);
  const archive = path.join(deps.root, archiveName);
  assert.equal(fs.statSync(archive).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(archive, "home")).ino, oldHomeInode);
  assert.equal(fs.readFileSync(path.join(archive, "home", transcript), "utf8"), "previous conversation");
  assert.equal(fs.existsSync(grantPath(path.join(archive, "home"))), false);
  assert.equal(fs.statSync(otherGrant).ino, otherGrantInode);
  assert.equal(fs.readFileSync(grantPath(activeHome), "utf8"), "fresh grant canary");
  assert.equal(fs.existsSync(path.join(activeHome, transcript)), false);
  assert.match(await runCli(["agy", "login", "first"], deps), /already enrolled locally/);
  const status = JSON.parse(await runCli(["agy", "status", "--json"], deps));
  assert.deepEqual(status.connections.map(({ label, status }) => [label, status]), [["first", "ready"], ["second", "ready"]]);

  await runCli(["agy", "logout", "first"], { ...deps, runAgyNativeImpl: logout });
  const replacement = await runCli(["agy", "login", "first"], {
    ...deps,
    runAgyNativeImpl: (invocation) => ({ ...enroll(invocation), account: "different@synthetic.invalid" }),
  });
  assert.doesNotMatch(replacement, /@synthetic/);
  assert.equal(fs.readdirSync(deps.root).filter(name => name.startsWith(".signed-out-first-")).length, 2);
  assert.equal(fs.statSync(path.join(archive, "home")).ino, oldHomeInode);
  assert.equal(fs.existsSync(path.join(activeHome, transcript)), false);
});

test("Antigravity can retry an interrupted replacement before or after the fresh home was published", async (t) => {
  const deps = fixture(t);
  const connection = path.join(deps.root, "first");
  const pending = path.join(deps.root, ".reauth-first");
  await runCli(["agy", "login", "first"], { ...deps, runAgyNativeImpl: enroll });
  const oldConnection = fs.statSync(connection).ino;
  await runCli(["agy", "logout", "first"], { ...deps, runAgyNativeImpl: logout });

  const rename = fs.renameSync;
  const simulatedFailure = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === connection && path.basename(from).startsWith(".login-")) throw new Error("fixture publication failure");
    return rename(from, to);
  });
  await assert.rejects(runCli(["agy", "login", "first"], { ...deps, runAgyNativeImpl: enroll }), /state is unsafe/);
  simulatedFailure.mock.restore();
  assert.equal(fs.statSync(connection).ino, oldConnection);
  assert.deepEqual(fs.readdirSync(deps.root), ["first"]);

  fs.renameSync(connection, pending);

  await assert.rejects(runCli(["agy", "login", "first"], {
    ...deps,
    runAgyNativeImpl() {
      assert.equal(fs.statSync(connection).ino, oldConnection);
      return { exitCode: 130 };
    },
  }), /did not verify a Google account/);
  assert.equal(fs.existsSync(pending), false);
  assert.match(await runCli(["agy", "status", "first"], deps), /sign-in required/);

  fs.renameSync(connection, pending);
  fs.mkdirSync(connection, { mode: 0o700 });
  fs.copyFileSync(path.join(pending, "connection.json"), path.join(connection, "connection.json"));
  writeFakeGrant(path.join(connection, "home"));
  const activeConnection = fs.statSync(connection).ino;
  const result = await runCli(["agy", "login", "first"], deps);
  assert.match(result, /already enrolled locally.*Previous local history was kept/);
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.statSync(connection).ino, activeConnection);
  const archive = fs.readdirSync(deps.root).find(name => name.startsWith(".signed-out-first-"));
  assert.equal(fs.statSync(path.join(deps.root, archive)).ino, oldConnection);
});

test("Antigravity publishes only a verified, durable connection label and can retry after a Redis outage", async (t) => {
  const deps = fixture(t);
  const keyPrefix = "aimgr:test:agy:";
  writeAimgrConfig({ homeDir: deps.env.HOME, config: {
    redis: { url: "redis://fake.invalid:6379", keyPrefix },
    agyProxyAssignments: { first: "private-route" },
  } });
  const client = new FakeRedisClient();
  const store = await connectRedisStore({ client, keyPrefix });
  let sharedAvailable = false;
  let redisAttempts = 0;
  const grantModesAtPublish = [];
  const add = client.sAdd.bind(client);
  client.sAdd = (key, label) => {
    if (key === store.keys.agyAccountLabels()) {
      grantModesAtPublish.push(fs.statSync(grantPath(path.join(deps.root, label, "home"))).mode & 0o777);
    }
    return add(key, label);
  };
  deps.connectRedisStoreImpl = async (config) => {
    redisAttempts += 1;
    assert.equal(config.keyPrefix, keyPrefix);
    if (!sharedAvailable) throw new Error("Redis failure with sensitive connection details");
    return store;
  };

  await assert.rejects(runCli(["agy", "login", "first"], {
    ...deps,
    runAgyNativeImpl: (invocation) => ({ ...enroll(invocation), exitCode: 130 }),
  }), /did not verify a Google account/);
  await assert.rejects(runCli(["agy", "login", "first"], {
    ...deps,
    runAgyNativeImpl: () => ({ exitCode: 0, account: "first@synthetic.invalid" }),
  }), /state is unsafe/);
  assert.equal(redisAttempts, 2); // Shared key collision checks, no roster writes.
  assert.deepEqual(await readAgyAccountMetadata(store), []);

  const output = await runCli(["agy", "login", "first"], { ...deps, runAgyNativeImpl: enroll });
  assert.match(output, /Enrolled Antigravity connection first locally\. The shared roster is unavailable/);
  assert.doesNotMatch(output, /sensitive|@synthetic|private-route/);
  assert.deepEqual(await readAgyAccountMetadata(store), []);
  assert.match(await runCli(["agy", "status", "first"], deps), /local grant present/);
  assert.equal(redisAttempts, 5);
  assert.match(await runCli(["agy", "login", "first"], deps), /already enrolled locally\. The shared roster is unavailable/);

  sharedAvailable = true;
  for (let count = 0; count < 2; count += 1) {
    assert.match(await runCli(["agy", "login", "first"], deps), /already enrolled locally\. The label is in the shared roster/);
  }
  assert.match(await runCli(["agy", "login", "second"], { ...deps, runAgyNativeImpl: enroll }), /Enrolled Antigravity connection second locally\. The label is in the shared roster/);
  assert.equal(redisAttempts, 13);
  assert.deepEqual(grantModesAtPublish, [0o600, 0o600, 0o600]);
  assert.deepEqual(await readAgyAccountMetadata(store), [{ label: "first" }, { label: "second" }]);
  assert.deepEqual([...client.sets], [[`${keyPrefix}agy:accountLabels`, new Set(["first", "second"])]]);
  assert.equal(client.values.size, 0);
});

test("Antigravity roster rejects malformed labels at the Redis boundary", async () => {
  const client = new FakeRedisClient();
  const store = await connectRedisStore({ client, keyPrefix: "aimgr:test:agy:" });
  await assert.rejects(ensureAgyAccountMetadata(store, { label: "first@synthetic.invalid" }), /requires a valid label/);
  assert.equal(client.sets.size, 0);
  await client.sAdd(store.keys.agyAccountLabels(), "first@synthetic.invalid");
  await assert.rejects(readAgyAccountMetadata(store), { message: "Antigravity roster contains an invalid label." });
});

test("Antigravity respects named labels and status stays read-only for an empty or unsafe local store", async (t) => {
  const deps = fixture(t);
  assert.deepEqual(JSON.parse(await runCli(["agy", "status", "--json"], deps)).connections, []);
  assert.match(await runCli(["agy", "status"], deps), new RegExp(`runtime platform ${runtime}.*quota unavailable`));
  assert.equal(fs.existsSync(path.dirname(deps.root)), false);
  await assert.rejects(runCli(["agy", "run"], deps), /No Antigravity account is available/);
  await assert.rejects(runCli(["agy", "run", "first", "--json"], deps), /after `--`/);
  await assert.rejects(runCli(["agy", "login", "../personal"], deps), /Use an Antigravity label/);
  await runCli(["agy", "login", "first"], { ...deps, runAgyNativeImpl: enroll });
  await assert.rejects(runCli(["agy", "run"], deps), /No Antigravity account is available/);
  await assert.rejects(runCli(["agy", "run", "other"], deps), /aim agy login other/);

  const first = path.join(deps.root, "first");
  fs.symlinkSync(first, path.join(deps.root, "other"));
  await assert.rejects(runCli(["agy", "login", "other"], deps), /state is unsafe/);
  const grant = grantPath(path.join(first, "home"));
  fs.linkSync(grant, `${grant}.linked`);
  assert.match(await runCli(["agy", "status", "first"], deps), /invalid local state/);
  fs.unlinkSync(`${grant}.linked`);
  fs.writeFileSync(path.join(first, "connection.json"), '{"version":1,"label":"first","account":"private@synthetic.invalid"}');
  const output = await runCli(["agy", "status", "--json"], deps);
  assert.deepEqual(JSON.parse(output).connections.map(({ label, status }) => ({ label, status })), [
    { label: "first", status: "invalid-state" },
    { label: "other", status: "invalid-state" },
  ]);
  await assert.rejects(runCli(["agy", "run", "first"], deps), /invalid local state/);
});

test("Antigravity enrollment serializes attempts for the same label", async (t) => {
  const deps = fixture(t);
  let onEntered;
  let onProceed;
  const entered = new Promise((resolve) => { onEntered = resolve; });
  const proceed = new Promise((resolve) => { onProceed = resolve; });
  const enrollment = runCli(["agy", "login", "first"], {
    ...deps,
    runAgyNativeImpl: async (invocation) => {
      onEntered();
      await proceed;
      return enroll(invocation);
    },
  });
  try {
    await Promise.race([entered, enrollment]);
    await assert.rejects(runCli(["agy", "login", "first"], deps), /sign-in, sign-out or quota check is already in progress/);
    assert.match(await runCli(["agy", "status", "first"], deps), /not enrolled here/);
  } finally {
    onProceed();
    await enrollment;
  }
});

test("passes the native conversation UUID only with the selected connection", async t => {
  const deps = fixture(t);
  const sessionId = "af42bcee-b692-49ea-923e-3b8c864fc044";
  await runCli(["agy", "login", "first"], { ...deps, runAgyNativeImpl: enroll });
  await assert.rejects(runCli(["agy", "resume", "first", "invalid", "--", "--print=hi"], deps), /conversation UUID/);
  await runCli(["agy", "resume", "first", sessionId, "--", "--print=hi"], {
    ...deps,
    runAgyNativeImpl(invocation) {
      assert.equal(invocation.operation, "resume");
      assert.equal(invocation.accountHome, path.join(deps.root, "first", "home"));
      assert.equal(invocation.sessionId, sessionId);
      assert.deepEqual(invocation.args, ["--print=hi"]);
      return { exitCode: 0 };
    },
  });
});

test("dispatches a bare Antigravity run under the selected local connection", async t => {
  const deps = fixture(t);
  await runCli(["agy", "login", "first"], { ...deps, runAgyNativeImpl: enroll });
  await runCli(["agy", "run", "first"], {
    ...deps,
    runAgyNativeImpl(invocation) {
      assert.equal(invocation.operation, "run");
      assert.equal(invocation.accountHome, path.join(deps.root, "first", "home"));
      assert.deepEqual(invocation.args, []);
      return { exitCode: 0 };
    },
  });
});

test("several sessions run on one account at once, and logout confirms only its native grant was removed", async t => {
  const deps = fixture(t);
  for (const label of ["first", "second"]) {
    await runCli(["agy", "login", label], { ...deps, runAgyNativeImpl: enroll });
  }
  const sessionId = "af42bcee-b692-49ea-923e-3b8c864fc044";
  const running = [];
  let allEntered, finish;
  const entered = new Promise(resolve => { allEntered = resolve; });
  const release = new Promise(resolve => { finish = resolve; });
  const held = {
    ...deps,
    async runAgyNativeImpl({ label, operation }) {
      running.push(`${operation} ${label}`);
      if (running.length === 4) allEntered();
      await release;
      return { exitCode: 0 };
    },
  };
  const sessions = Promise.all([
    runCli(["agy", "run", "first"], held),
    runCli(["agy", "run", "first", "--", "--print=hi"], held),
    runCli(["agy", "resume", "first", sessionId, "--", "--print=hi"], held),
    runCli(["agy", "run", "second"], held),
  ]);
  try {
    await Promise.race([entered, sessions.then(() => assert.fail("Expected four sessions running together"))]);
    assert.deepEqual(running.toSorted(), ["resume first", "run first", "run first", "run second"]);
    assert.doesNotMatch(await runCli(["agy", "status", "first"], deps), /in use/);
  } finally {
    finish();
    await sessions;
  }
  await assert.rejects(runCli(["agy", "logout", "first"], {
    ...deps, runAgyNativeImpl: () => ({ exitCode: 0 }),
  }), /did not clear the local grant/);
  assert.match(await runCli(["agy", "logout", "first"], {
    ...deps,
    runAgyNativeImpl({ operation, accountHome }) {
      assert.equal(operation, "logout");
      fs.unlinkSync(grantPath(accountHome));
      return { exitCode: 0 };
    },
  }), /first signed out/);
  assert.match(await runCli(["agy", "logout", "first"], deps), /signed out locally/);
  assert.match(await runCli(["agy", "status", "second"], deps), /local grant present/);
});

test("Antigravity keeps an enrolled route across config edits", async (t) => {
  const deps = fixture(t);
  const config = path.join(path.dirname(deps.root), "config.yaml");
  fs.mkdirSync(path.dirname(config), { mode: 0o700 });
  fs.writeFileSync(config, "agyProxyAssignments:\n  first: private-route\n", { mode: 0o600 });
  await runCli(["agy", "login", "first"], {
    ...deps,
    runAgyNativeImpl(invocation) {
      assert.equal(invocation.profileRef, "private-route");
      return enroll(invocation);
    },
  });
  fs.writeFileSync(config, "agyProxyAssignments: {}\n");
  await runCli(["agy", "run", "first"], {
    ...deps,
    runAgyNativeImpl({ profileRef }) {
      assert.equal(profileRef, "private-route");
      return { exitCode: 0 };
    },
  });
  fs.writeFileSync(config, "agyProxyAssignments:\n  first: different-route\n");
  await assert.rejects(runCli(["agy", "run", "first"], deps), /Restore its private-route assignment/);
  fs.writeFileSync(config, "agyProxyAssignments: {}\n");
  await runCli(["agy", "logout", "first"], { ...deps, runAgyNativeImpl: logout });
  fs.writeFileSync(config, "agyProxyAssignments:\n  first: different-route\n");
  await assert.rejects(runCli(["agy", "login", "first"], deps), /Restore its private-route assignment/);
  fs.writeFileSync(config, "agyProxyAssignments: {}\n");
  await runCli(["agy", "login", "first"], {
    ...deps,
    runAgyNativeImpl(invocation) {
      assert.equal(invocation.profileRef, "private-route");
      return enroll(invocation);
    },
  });
});

test("simultaneous automatic launches all start and a named launch stays pinned", async t => {
  const deps = fixture(t);
  for (const label of ["work", "personal"]) {
    await runCli(["agy", "login", label], { ...deps, runAgyNativeImpl: enroll });
  }
  const entered = [];
  // Return the same ready snapshot to both launches to exercise the acquisition race.
  const ready = { connections: ["work", "personal"].map(label => ({ label, availability: "ready" })) };
  let allEntered, finish;
  const started = new Promise(resolve => { allEntered = resolve; });
  const release = new Promise(resolve => { finish = resolve; });
  const parallel = {
    ...deps, cwd: deps.env.HOME, readLocalAgyStatusImpl: () => ready,
    async runAgyNativeImpl({ label, operation, accountHome, cwd }) {
      assert.equal(cwd, deps.env.HOME);
      assert.equal(operation, "run");
      assert.equal(accountHome, path.join(deps.root, label, "home"));
      entered.push(label);
      if (entered.length === 4) allEntered();
      await release;
      return { exitCode: 0 };
    },
  };
  const runs = Promise.all([
    runCli(["agy", "run"], parallel), runCli(["agy", "run"], parallel), runCli(["agy", "run"], parallel),
    runCli(["agy", "run", "personal"], parallel),
  ]);
  try {
    await Promise.race([started, runs.then(() => assert.fail("Expected four held sessions"))]);
    assert.equal(entered.length, 4);
    assert.ok(entered.every(label => ["work", "personal"].includes(label)));
    assert.ok(entered.includes("personal"));
  } finally {
    finish();
    await runs;
  }
  const launched = [];
  await assert.rejects(runCli(["agy", "run", "--", "--print", "hello"], {
    ...parallel, runAgyNativeImpl({ label, args }) {
      launched.push(label);
      assert.deepEqual(args, ["--print", "hello"]);
      throw new Error("native launch failed");
    },
  }), /native launch failed/);
  assert.equal(launched.length, 1);
});

for (const fromHome of [false, true]) test(`resume-fresh from ${fromHome ? "home" : "a project"} preserves the source and reuses the imported conversation on retry`, async t => {
  const deps = fixture(t);
  const { resumeFreshAgy } = await import("../../src/cli/commands/agy-resume-fresh.js");
  const { enrollAgyConnection, withAgyConnection } = await import("../../src/credentials/agy-local.js");
  const source = "53395568-650d-41c5-88d2-4c1d6b079c9a";
  const target = "0947b33d-987c-42b2-84de-0698b7b4f4ee";
  const homeDir = deps.env.HOME;
  const cwd = fs.realpathSync(fromHome ? homeDir : fs.mkdtempSync(path.join(homeDir, "project-")));
  for (const [label, email] of [["a", "a"], ["alias", "a"], ["b", "b"]]) {
    await enrollAgyConnection(homeDir, label, home => writeFakeGrant(home, JSON.stringify({ id_token_email: email + "@example.invalid" })));
  }
  const seen = [];
  const options = { label: "a", sessionId: source, invocation: { cwd, homeDir, config: {}, stderr: deps.stderr, env: deps.env }, isInteractive: true,
    async runNative({ operation, sessionId, label, history, onCreated, cwd: project, accountHome, args }) {
      assert.equal(accountHome, path.join(deps.root, label, "home"));
      seen.push([operation, label, sessionId, args]);
      assert.equal(project, cwd);
      if (operation === "export") return { exitCode: 0, history: [{ type: "text", text: "Use teal. Fix the footer next." }] };
      if (operation === "import") {
        assert.equal(label, "b");
        assert.match(history[0].text, /teal/);
        onCreated(target);
        return { exitCode: 0, sessionId: target };
      }
      assert.equal(operation, "resume");
      assert.equal(sessionId, target);
      await withAgyConnection(homeDir, "a", connection => assert.equal(connection.status, "ready"));
      return { exitCode: 0 };
    },
  };
  await assert.rejects(resumeFreshAgy({ ...options, destination: "alias" }), /same Google account/);
  // Only the session's own model, level and mode pass, and a refusal comes before the history leaves its account.
  const before = seen.length;
  await assert.rejects(resumeFreshAgy({ ...options, args: ["--print", "hello"] }), /Unsupported managed Antigravity argument/);
  await assert.rejects(resumeFreshAgy({ ...options, args: ["--model"] }), /--model requires a value/);
  assert.equal(seen.length, before);
  // Running sessions on either account do not block a move. A second move of
  // the same conversation waits for the first one's receipt.
  let seeding, seeded;
  const importing = new Promise(resolve => { seeding = resolve; });
  const imported = new Promise(resolve => { seeded = resolve; });
  const first = resumeFreshAgy({ ...options, async runNative(args) {
    if (args.operation === "import") { seeding(); await imported; }
    return options.runNative(args);
  } });
  await withAgyConnection(homeDir, "b", async () => {
    await importing;
    await assert.rejects(resumeFreshAgy(options), /already moving this conversation/);
    seeded();
    assert.deepEqual(await first, { exitCode: 0 });
  });
  await assert.rejects(resumeFreshAgy({ ...options, isInteractive: false }), /interactive terminal/);
  assert.deepEqual(await resumeFreshAgy(options), { exitCode: 0 });
  assert.deepEqual(await resumeFreshAgy({ ...options, destination: "b" }), { exitCode: 0 });
  assert.equal(seen.filter(([op]) => op === "import").length, 1);
  assert.equal(seen.filter(([op]) => op === "resume").length, 3);
  assert.equal(fs.existsSync(path.join(homeDir, "workspace", "antigravity")), false);
  // The moved conversation opens on this session's own model and level. Export and import take none.
  const choice = ["--model", "gemini-4-neon", "--effort", "xhigh"];
  seen.length = 0;
  assert.deepEqual(await resumeFreshAgy({ ...options, destination: "b", args: choice }), { exitCode: 0 });
  assert.deepEqual(seen.map(([op, , , args]) => [op, args]), [["export", []], ["resume", choice]]);
  seen.length = 0;
  await runCli(["agy", "resume-fresh", "a", source, "--to", "b", "--", ...choice], {
    ...deps, cwd, isInteractive: true, runAgyNativeImpl: options.runNative,
  });
  assert.deepEqual(seen.at(-1), ["resume", "b", target, choice]);
  let attempts = 0;
  const interrupted = { ...options, sessionId: "49705f31-a6a0-4eb0-9f2f-a20c504d61bd", destination: "b", async runNative(args) {
    if (args.operation === "import") { attempts++; args.onCreated(target); return { exitCode: 1 }; }
    return options.runNative(args);
  } };
  assert.deepEqual(await resumeFreshAgy(interrupted), { exitCode: 1 });
  await assert.rejects(resumeFreshAgy(interrupted), /interrupted/);
  assert.equal(attempts, 1);
  // Exercise the normal argument parser and command dispatch, including --to.
  await assert.rejects(runCli(["agy", "resume-fresh", "a", source, "--to", "alias"], {
    ...deps, cwd, isInteractive: true, runAgyNativeImpl: options.runNative,
  }), /same Google account/);
});

test("shared Gemini keys join Antigravity status and rotation, with lazy homes and cap-based availability", async t => {
  const deps = fixture(t);
  const homeDir = deps.env.HOME;
  const keyPrefix = "aimgr:test:gemini-rotation";
  writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake.invalid:6379", keyPrefix } } });
  const store = await connectRedisStore({ client: new FakeRedisClient(), keyPrefix });
  deps.connectRedisStoreImpl = async () => store;
  const label = "gemini_test";
  const provider = "gemini-api";
  const apiKey = "AIza-synthetic-rotation-1234";
  const observedAt = "2026-12-11T12:00:00.000Z";
  await createApiCredential(store, { provider, label, apiKey, observedAt,
    gemini: { project: "fixture-project", billingAccount: "fixture-billing", googleAccount: "owner@example.test" } });
  const accountHome = path.join(deps.root, label, "home");
  const status = async () => JSON.parse(await runCli(["agy", "status", "--json"], deps)).connections[0];
  // Without a runtime this release can launch, a key is no more ready than a sign-in.
  assert.equal((await status()).availability, "runtime-missing");
  await assert.rejects(runCli(["agy", "run", "--", "--print=hello"], deps), /No Antigravity account is available/);
  const readStatus = deps.readLocalAgyStatusImpl;
  deps.readLocalAgyStatusImpl = (...args) => ({ ...readStatus(...args), runtimeInstalled: true });
  assert.deepEqual(await status(), { label, provider, kind: "api-key", status: "ready", availability: "ready",
    room: null, accountHome, reading: null });
  assert.equal(fs.existsSync(accountHome), false);
  await assert.rejects(runCli(["agy", "login", label], deps), /do not use Antigravity sign-in/);
  await assert.rejects(runCli(["agy", "logout", label], deps), /do not use Antigravity sign-in/);
  await assert.rejects(runCli(["agy", "refresh", label], deps), /keys balance gemini/);
  const sessionId = "af42bcee-b692-49ea-923e-3b8c864fc044";
  const settingsPath = path.join(accountHome, ".gemini", "antigravity-cli", "settings.json");
  const settings = { model: "Gemini test", trustedWorkspaces: ["/test/workspace"] };
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
  // The caller's umask can leave a prepared home readable by others until its first launch.
  for (const dir of [path.join(deps.root, label), accountHome]) fs.chmodSync(dir, 0o755);
  const launches = [];
  const runAgyNativeImpl = async request => {
    launches.push(request.operation);
    assert.equal(request.geminiApiKey, apiKey);
    for (const dir of [path.join(deps.root, label), accountHome]) assert.equal(fs.statSync(dir).mode & 0o7777, 0o700);
    assert.equal(request.accountHome, accountHome);
    // A key stays ready while a session runs on it, like a sign-in.
    assert.equal((await status()).availability, "ready");
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath)), { ...settings, modelProvider: "gemini" });
    return { exitCode: 0 };
  };
  await runCli(["agy", "run", "--", "--print=hello"], { ...deps, runAgyNativeImpl });
  await runCli(["agy", "resume", label, sessionId, "--", "--print=hello"], { ...deps, runAgyNativeImpl });
  assert.deepEqual(launches, ["run", "resume"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(deps.root, label, "connection.json"))), {
    version: 1, label, kind: "api-key", provider,
  });
  assert.equal((await status()).availability, "ready");
  const { createdAt } = await readApiCredentialRecord(store, { provider, label });
  const reading = { provider: "gemini", tier: "Paid 1", tierCap: 500, eligibleCredits: 1234,
    monthSpent: 25, currency: "USD", readAt: observedAt, readOn: "test-machine" };
  await writeGeminiReading(store, { label, createdAt, reading, projectSpend: { spent: 25 } });
  await store.client.set(store.keys.geminiConsoleBalance("fixture-billing"), JSON.stringify(reading));
  assert.deepEqual(await status(), { label, provider, kind: "api-key", status: "ready", availability: "ready",
    room: 95, accountHome, reading });
  assert.match(await runCli(["agy", "status"], deps), /API key.*95\.00% room.*test-machine/);
  const capped = { ...reading, monthSpent: reading.tierCap, readAt: "2026-12-11T13:00:00.000Z" };
  await store.client.set(store.keys.geminiConsoleBalance("fixture-billing"), JSON.stringify(capped));
  assert.equal((await status()).availability, "limited");
  assert.equal((await status()).room, 0);
  await assert.rejects(runCli(["agy", "run", "--", "--print=hello"], deps), /No Antigravity account is available/);
});

test("a key Google refuses for credit is skipped on every machine until Google takes it again", async t => {
  const keyPrefix = "aimgr:test:gemini-credit";
  const store = await connectRedisStore({ client: new FakeRedisClient(), keyPrefix });
  const keys = { dry: "AIza-synthetic-dry-key-1234", live: "AIza-synthetic-live-key-1234" };
  for (const [label, apiKey] of Object.entries(keys)) {
    await createApiCredential(store, { provider: "gemini-api", label, apiKey,
      gemini: { project: `${label}-project`, billingAccount: `${label}-billing`, googleAccount: "owner@example.test" } });
  }
  let now = Date.parse("2026-12-28T15:00:00Z");
  const answers = { dry: 402, live: 200 };
  const asked = [];
  // Two machines share nothing but Redis.
  const [first, second] = [0, 1].map(() => {
    const deps = fixture(t);
    writeAimgrConfig({ homeDir: deps.env.HOME, config: { redis: { url: "redis://fake.invalid:6379", keyPrefix } } });
    const readStatus = deps.readLocalAgyStatusImpl;
    return { ...deps, nowImpl: () => now, connectRedisStoreImpl: async () => store,
      readLocalAgyStatusImpl: (...args) => ({ ...readStatus(...args), runtimeInstalled: true }),
      fetchImpl: async (url, { headers }) => {
        const label = Object.keys(keys).find(name => keys[name] === headers["x-goog-api-key"]);
        asked.push(label);
        if (answers[label] === "offline") throw new Error("offline");
        return new Response("{}", { status: answers[label] });
      } };
  });
  const availability = async deps => Object.fromEntries(JSON.parse(await runCli(["agy", "status", "--json"], deps))
    .connections.map(row => [row.label, row.availability]));
  const picks = async deps => {
    const picked = new Set();
    for (let i = 0; i < 12; i += 1) {
      await runCli(["agy", "run", "--", "--print=hello"], { ...deps, runAgyNativeImpl: ({ label }) => { picked.add(label); return { exitCode: 0 }; } });
    }
    return [...picked].sort();
  };
  assert.deepEqual(await picks(first), ["live"]);
  const before = asked.length;
  assert.deepEqual(await availability(second), { dry: "limited", live: "ready" });
  assert.equal(asked.length, before, "the second machine reads the first one's answer");
  assert.match(await runCli(["agy", "status"], second), /dry.*limited · no prepaid credit left/);
  // Someone who names the key still gets it.
  let named;
  await runCli(["agy", "run", "dry", "--", "--print=hello"], { ...second, runAgyNativeImpl: ({ label }) => { named = label; return { exitCode: 0 }; } });
  assert.equal(named, "dry");
  // A busy or unreachable Google says nothing about credit.
  now += 31 * 60_000;
  Object.assign(answers, { dry: 503, live: 429 });
  assert.deepEqual(await availability(first), { dry: "limited", live: "ready" });
  answers.live = "offline";
  assert.deepEqual(await availability(first), { dry: "limited", live: "ready" });
  // Credit returns, and the other key runs dry during a session.
  Object.assign(answers, { dry: 200, live: 200 });
  assert.deepEqual(await availability(second), { dry: "ready", live: "ready" });
  answers.live = 402;
  await runCliWithExitCode(["agy", "run", "live", "--", "--print=hello"], { ...first, runAgyNativeImpl: () => ({ exitCode: 1 }) });
  now = Date.now();
  assert.deepEqual(await availability(second), { dry: "ready", live: "limited" });
});

test("resume-fresh transfers a conversation between a Gemini key and a distinct signed-in account", async t => {
  const deps = fixture(t);
  const homeDir = deps.env.HOME;
  const keyPrefix = "aimgr:test:gemini-handoff";
  writeAimgrConfig({ homeDir, config: { redis: { url: "redis://fake.invalid:6379", keyPrefix } } });
  const store = await connectRedisStore({ client: new FakeRedisClient(), keyPrefix });
  deps.connectRedisStoreImpl = async () => store;
  const apiKey = "AIza-synthetic-handoff-1234";
  await createApiCredential(store, { provider: "gemini-api", label: "key", apiKey,
    gemini: { project: "example-project", billingAccount: "example-billing", googleAccount: "key@example.test" } });
  await runCli(["agy", "login", "signed-in"], {
    ...deps, runAgyNativeImpl({ accountHome }) {
      writeFakeGrant(accountHome, JSON.stringify({ id_token_email: "other@example.test" }));
      return { exitCode: 0, account: "other@example.test" };
    },
  });
  const source = "53395568-650d-41c5-88d2-4c1d6b079c9a";
  const destination = "0947b33d-987c-42b2-84de-0698b7b4f4ee";
  const project = fs.mkdtempSync(path.join(homeDir, "pod project-"));
  const linked = path.join(homeDir, "linked-project");
  fs.symlinkSync(project, linked);
  const manifest = markAgyProject(homeDir, project);
  const seen = [];
  const runner = {
    ...deps, cwd: linked, isInteractive: true,
    runAgyNativeImpl({ label, operation, geminiApiKey, history, onCreated, sessionId, cwd }) {
      seen.push([label, operation]);
      assert.equal(cwd, fs.realpathSync(project));
      assert.equal(fs.existsSync(manifest), operation === "resume");
      assert.equal(geminiApiKey, label === "key" ? apiKey : undefined);
      if (operation === "export") return { exitCode: 0, history: [{ type: "text", text: "Continue the fixture." }] };
      if (operation === "import") {
        assert.equal(history[0].text, "Continue the fixture.");
        onCreated(destination);
        return { exitCode: 0, sessionId: destination };
      }
      assert.equal(sessionId, destination);
      fs.unlinkSync(manifest);
      return { exitCode: 0 };
    },
  };
  await runCli(["agy", "resume-fresh", "key", source, "--to", "signed-in"], runner);
  await runCli(["agy", "resume-fresh", "signed-in", source, "--to", "key"], runner);
  assert.deepEqual(seen, [
    ["key", "export"], ["signed-in", "import"], ["signed-in", "resume"],
    ["signed-in", "export"], ["key", "import"], ["key", "resume"],
  ]);
});

test("set-plans updates only verified enrolled Ultra tiers, independently of grants", async t => {
  const deps = fixture(t);
  const keyPrefix = "aimgr:test:agy:plans";
  const client = new FakeRedisClient();
  const store = await connectRedisStore({ client, keyPrefix });
  deps.connectRedisStoreImpl = async () => store;
  writeAimgrConfig({ homeDir: deps.env.HOME, config: { redis: { url: "redis://fixture", keyPrefix } } });
  for (const label of ["first", "second"]) await ensureAgyAccountMetadata(store, { label });
  const plans = path.join(deps.env.HOME, "tiers.json");
  const set = async tiers => {
    fs.writeFileSync(plans, JSON.stringify(tiers));
    return runCli(["agy", "set-plans", plans], deps);
  };
  assert.match(await set({ first: "Ultra 20x", second: "Ultra 5x" }), /Verified Antigravity tiers for 2/);
  await set({ second: "Ultra 20x" });
  await assert.rejects(set({ first: "Ultra 5x", absent: "Ultra 5x" }), /enrolled subscription/);
  await assert.rejects(set({ second: "Ultra" }), /enrolled subscription/);
  assert.deepEqual(await readAgyAccountMetadata(store), [
    { label: "first", tier: "Ultra 20x" }, { label: "second", tier: "Ultra 20x" },
  ]);
  assert.equal(fs.existsSync(deps.root), false);
});

test("the local subscription report keeps its verified Ultra tier even with Redis unavailable", async t => {
  const deps = fixture(t);
  const keyPrefix = "aimgr:test:local-plans";
  const client = new FakeRedisClient();
  const store = await connectRedisStore({ client, keyPrefix });
  deps.connectRedisStoreImpl = async () => store;
  writeAimgrConfig({ homeDir: deps.env.HOME, config: { redis: { url: "redis://fixture", keyPrefix } } });
  const now = Date.now();
  deps.nowImpl = () => now;
  deps.runAgyNativeImpl = invocation => {
    if (invocation.operation === "login") return enroll(invocation);
    const data = invocation.operation === "usage" ? { groups: [{ name: "Gemini Models", buckets: [
      { window: "weekly", remaining_fraction: .5, reset_time: new Date(now + 3600000).toISOString() },
      { window: "5h", remaining_fraction: .6, reset_time: new Date(now + 1800000).toISOString() },
    ] }] } : { plan_name: "Google AI Ultra" };
    return { exitCode: 0, statusReport: JSON.stringify({ status: "SUCCESS", num_turns: 0, conversation_id: "",
      command: { name: invocation.operation, data } }) };
  };
  await runCli(["agy", "login", "first"], deps);
  await store.client.hSet(store.keys.agyPlanTiers(), { first: "Ultra 5x" });
  // The fixture's native CLI is provided by the test.
  const local = deps.readLocalAgyStatusImpl;
  deps.readLocalAgyStatusImpl = (home, options) => {
    const report = local(home, options);
    return { ...report, runtime: "supported", runtimeInstalled: true,
      connections: report.connections.map(row => ({ ...row, availability: "ready" })) };
  };
  const enrolled = JSON.parse(await runCli(["agy", "status", "first", "--json"], deps)).connections[0];
  assert.equal(enrolled.observation.plan, "Ultra");
  assert.equal(enrolled.plan, "Ultra 5x");
  assert.equal(enrolled.weight, .25);
  assert.equal(enrolled.weekUsedPercent, 50);
  deps.connectRedisStoreImpl = () => assert.fail("local subscription checks must not depend on Redis");
  const offline = JSON.parse(await runCli(["agy", "status", "first", "--subscription-only", "--json"], deps)).connections[0];
  assert.equal(offline.observedAtMs, now);
  assert.equal(offline.subscriptionVerified, true);
  assert.equal(offline.weight, .25);
  assert.equal(offline.plan, "Ultra 5x");
});
