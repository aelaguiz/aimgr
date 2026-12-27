import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { writeAimgrConfig } from "../../src/config/aimgr-config.js";
import { connectRedisStore, importCredentialsSnapshot } from "../../src/coordination/redis-store.js";
import { activeCodexAuthFile, localCodexFixture, readCodexTestEnvironment } from "../helpers/codex-local.js";
import { FakeRedisClient } from "../helpers/fake-redis.js";
import { makeFakeJwt, mkTempHome, withEnv } from "../helpers/files.js";
import { registerCliRedisFixture, runCli, runCliWithExitCode } from "../helpers/cli-runner.js";

const KEY_PREFIX = "aimgr:codex-command-test";

function codexRecord(label, accountId, nowMs, { expiresAtMs = nowMs + 4 * 60 * 60_000, poolEnabled = true } = {}) {
  const token = makeFakeJwt({
    exp: Math.floor(expiresAtMs / 1000),
    "https://api.openai.com/auth": {
      chatgpt_account_id: accountId,
      chatgpt_plan_type: "pro",
    },
  });
  return {
    provider: "openai-codex",
    label,
    identity: { accountId },
    credential: {
      access: token,
      refresh: `REFRESH_${label}`,
      idToken: token,
      accountId,
      expiresAt: new Date(expiresAtMs).toISOString(),
    },
    policy: { pool: { enabled: poolEnabled }, reauth: { mode: "manual-callback" } },
    health: { status: "ready", reason: null },
  };
}

async function setup(labels = ["boss", "writer"], { recordOptionsByLabel = {} } = {}) {
  const home = mkTempHome();
  const client = new FakeRedisClient();
  const nowMs = Date.now();
  writeAimgrConfig({
    homeDir: home,
    config: { redis: { url: "redis://fake:6379", keyPrefix: KEY_PREFIX } },
  });
  const store = await connectRedisStore({ client, keyPrefix: KEY_PREFIX });
  await importCredentialsSnapshot(store, {
    credentials: labels.map((label, index) => codexRecord(
      label,
      `acct_${index + 1}`,
      nowMs,
      recordOptionsByLabel[label],
    )),
  }, { updatedBy: "test", observedAt: new Date(nowMs).toISOString() });
  for (const [index, label] of labels.entries()) {
    if (recordOptionsByLabel[label]?.localLogin === false) continue;
    const record = codexRecord(label, `acct_${index + 1}`, nowMs, recordOptionsByLabel[label]);
    localCodexFixture(home, record.identity.accountId, record.credential);
  }
  registerCliRedisFixture(home, { readCodexEnvironmentImpl: readCodexTestEnvironment,
    fetchJsonWithTimeoutImpl: async () => ({ ok: true, json: async () => ({ error: "invalid_grant" }) }) });
  return {
    home,
    nowMs,
    connectRedisStoreImpl: () => connectRedisStore({ client, keyPrefix: KEY_PREFIX }),
  };
}

function usage(label, usedPercent, weeklyUsedPercent = Math.min(99, usedPercent + 5)) {
  return {
    provider: "openai-codex",
    ok: true,
    windows: [
      { label: "Week", usedPercent, resetAt: Date.now() + 6 * 24 * 60 * 60_000 },
      { label: "Legacy", usedPercent: weeklyUsedPercent, resetAt: Date.now() + 24 * 60 * 60_000 },
    ],
  };
}

function teamUsage(fiveHour, week, fields = {}) {
  return {
    provider: "openai-codex",
    ok: true,
    plan: "team",
    windows: [{ label: "5h", usedPercent: fiveHour }, { label: "Week", usedPercent: week }],
    credits: { hasCredits: true, unlimited: false, overageLimitReached: false, balance: null },
    ...fields,
  };
}

test("CLI fixtures never inherit the developer's managed Codex auth directory", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  const outsideHome = mkTempHome();
  const outsideAuth = path.join(outsideHome, "auth.json");
  fs.writeFileSync(outsideAuth, "developer credentials must remain untouched");
  await withEnv({ CODEX_HOME: outsideHome }, async () => {
    await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });
  });
  assert.equal(fs.readFileSync(outsideAuth, "utf8"), "developer credentials must remain untouched");
  const fixtureAuth = activeCodexAuthFile(home);
  assert.equal(JSON.parse(fs.readFileSync(fixtureAuth, "utf8")).tokens.account_id, "acct_1");
});

test("explicit Codex use selects its local authorization without usage or global-token reconciliation", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  let probes = 0;
  const out = await runCli(["codex", "use", "boss", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => {
      probes += 1;
      throw new Error("explicit use must not probe");
    },
  });
  const result = JSON.parse(out);

  assert.equal(result.ok, true);
  assert.equal(result.activated.receipt.label, "boss");
  assert.equal(probes, 0);
  assert.equal(Object.hasOwn(result, "reconciliation"), false);
  assert.equal(JSON.parse(fs.readFileSync(activeCodexAuthFile(home), "utf8")).tokens.account_id, "acct_1");
});

test("codex run rotates before launching the default yolo command", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  await runCli(["note", "set", "writer", "Reserved for Mac Mini 1", "--home", home], { connectRedisStoreImpl });
  let launch;
  const output = await runCli(["codex", "run", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({
      "openai-codex": { boss: usage("boss", 20), writer: usage("writer", 10) },
      anthropic: {},
    }),
    runCodexInteractiveImpl: async (request) => {
      launch = request;
      return { code: 0, signal: null };
    },
  });

  assert.deepEqual(launch.args, ["-c", 'service_tier="default"', "-p", "yolo"]);
  assert.match(output, /writer: "Reserved for Mac Mini 1"/);
  assert.equal(JSON.parse(fs.readFileSync(activeCodexAuthFile(home), "utf8")).tokens.account_id, "acct_2");
});

test("codex run --no-mcp switches off every tool server in the settings by name", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(home, ".codex", "config.toml"),
    '[mcp_servers.db]\nurl = "https://tools.invalid/db"\n[mcp_servers."two words"]\ncommand = "tool"\n');
  let launch;
  await runCli(["codex", "run", "--no-mcp", "--home", home, "--", "exec", "hi"], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({
      "openai-codex": { boss: usage("boss", 20), writer: usage("writer", 10) },
      anthropic: {},
    }),
    runCodexInteractiveImpl: async (request) => {
      launch = request;
      return { code: 0, signal: null };
    },
  });
  assert.deepEqual(launch.args, ["-c", "mcp_servers.db.enabled=false", "-c", 'mcp_servers."two words".enabled=false',
    "-c", 'service_tier="default"', "exec", "hi"]);
});

test("codex run leaves the desktop app's ~/.codex login alone and launches from AIM's linked home", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  const nativeHome = path.join(home, ".codex");
  fs.mkdirSync(path.join(nativeHome, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(nativeHome, "config.toml"), 'cli_auth_credentials_store = "file"\n');
  const desktopAuth = `${JSON.stringify({ tokens: { account_id: "acct_desktop" } })}\n`;
  fs.writeFileSync(path.join(nativeHome, "auth.json"), desktopAuth);
  let launch;
  await runCli(["codex", "run", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({
      "openai-codex": { boss: usage("boss", 20), writer: usage("writer", 10) },
      anthropic: {},
    }),
    runCodexInteractiveImpl: async (request) => {
      launch = request;
      return { code: 0, signal: null };
    },
  });

  const managedHome = launch.prepared.codexHome;
  assert.equal(launch.env.CODEX_HOME, managedHome);
  assert.equal(fs.readFileSync(path.join(nativeHome, "auth.json"), "utf8"), desktopAuth);
  assert.equal(JSON.parse(fs.readFileSync(path.join(managedHome, "auth.json"), "utf8")).tokens.account_id, "acct_2");
  assert.equal(launch.prepared.sharedHome, nativeHome);
  assert.equal(fs.readlinkSync(path.join(managedHome, "sessions")), path.join(nativeHome, "sessions"));
});

test("codex run with an explicit label preserves selection and exact Codex arguments", async (t) => {
  const cases = [
    { name: "default command", initialLabel: "writer", args: [], expected: ["-c", 'service_tier="default"', "-p", "yolo"] },
    { name: "exec after explicit use", initialLabel: "boss", args: ["exec", "--model", "gpt-6-astra", "-c", 'model_reasoning_effort="xhigh"', "--json", "prompt with spaces\nand a newline"] },
    { name: "resume passthrough", initialLabel: "boss", args: ["exec", "resume", "thread-123", "--json", "continue"] },
    { name: "a tier the caller names is kept", initialLabel: "boss", args: ["-p", "yolo", "-c", 'service_tier="fast"'], expected: ["-p", "yolo", "-c", 'service_tier="fast"'] },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      const { home, connectRedisStoreImpl } = await setup();
      await runCli(["codex", "use", scenario.initialLabel, "--home", home], { connectRedisStoreImpl });
          t.after(() => assert.equal(JSON.parse(fs.readFileSync(activeCodexAuthFile(home), "utf8")).tokens.account_id, "acct_1"));
      let launch;
      let probes = 0;
      await runCli(["codex", "run", "boss", "--home", home, "--", ...scenario.args], {
        connectRedisStoreImpl,
        probeUsageSnapshotsByProviderImpl: async () => {
          probes += 1;
          return {
            "openai-codex": { boss: usage("boss", 20), writer: usage("writer", 10) },
            anthropic: {},
          };
        },
        runCodexInteractiveImpl: async (request) => {
          launch = request;
          assert.equal(JSON.parse(fs.readFileSync(activeCodexAuthFile(home), "utf8")).tokens.account_id, "acct_1");
          return { code: 0, signal: null };
        },
      });

      assert.deepEqual(launch.args, scenario.expected ?? ["-c", 'service_tier="default"', ...scenario.args]);
      assert.equal(probes, 0);
    });
  }
});

test("codex run rejects an unknown explicit label without rotating or launching", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });
  const before = fs.readFileSync(activeCodexAuthFile(home), "utf8");
  let launches = 0;
  const result = await runCliWithExitCode(["codex", "run", "missing", "--home", home, "--", "exec", "hello"], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => {
      throw new Error("explicit run must not probe the pool");
    },
    runCodexInteractiveImpl: async () => {
      launches += 1;
      return { code: 0, signal: null };
    },
  });
  assert.equal(result.exitCode, 1);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.activated.status, "blocked");
  assert.equal(parsed.activated.receipt.label, "missing");
  assert.equal(launches, 0);
  assert.equal(fs.readFileSync(activeCodexAuthFile(home), "utf8"), before);
});

test("codex resume rotates before launching a yolo resume", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  let launch;
  await runCli(["codex", "resume", "thread-123", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({
      "openai-codex": { boss: usage("boss", 20), writer: usage("writer", 10) },
      anthropic: {},
    }),
    runCodexInteractiveImpl: async (request) => {
      launch = request;
      return { code: 0, signal: null };
    },
  });

  assert.deepEqual(launch.args, ["-c", 'service_tier="default"', "-p", "yolo", "resume", "thread-123"]);
});

test("back-to-back Codex resumes launch with different accounts and show the selection", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  const launchedAccounts = [];
  const outputs = [];
  for (let i = 0; i < 3; i += 1) {
    outputs.push(await runCli(["codex", "resume", "same-thread", "--home", home], {
      connectRedisStoreImpl,
      env: {},
      stdout: { isTTY: true },
      probeUsageSnapshotsByProviderImpl: async () => ({
        "openai-codex": { boss: usage("boss", 20), writer: usage("writer", 10) },
        anthropic: {},
      }),
      runCodexInteractiveImpl: async ({ args }) => {
        assert.deepEqual(args, ["-c", 'service_tier="default"', "-p", "yolo", "resume", "same-thread"]);
        launchedAccounts.push(JSON.parse(fs.readFileSync(activeCodexAuthFile(home), "utf8")).tokens.account_id);
        return { code: 0, signal: null };
      },
    }));
  }
  assert.deepEqual(launchedAccounts, ["acct_2", "acct_1", "acct_2"]);
  assert.match(outputs[0], /WARNING: thread same-thread will continue under account writer\. Codex will send this thread id and session id under the new account/);
  assert.match(outputs[1], /WARNING: thread same-thread will continue under account boss \(was writer\)/);
  assert.match(outputs[0], /Codex account: writer/);
  assert.match(outputs[1], /Codex account: boss \(previous: writer\)/);
  assert.match(outputs[2], /Codex account: writer \(previous: boss\)/);
});

test("manual resume picker and passthrough warn without matching prompt text", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  for (const [args, warning] of [
    [["codex", "resume", "--home", home], true],
    [["codex", "run", "--home", home, "--", "resume", "same-thread"], true],
    [["codex", "run", "--home", home, "--", "exec", "resume", "same-thread"], true],
    [["codex", "run", "--home", home, "--", "explain resume usage"], false],
  ]) {
    const output = await runCli(args, {
      connectRedisStoreImpl, env: {},
      probeUsageSnapshotsByProviderImpl: async () => ({
        "openai-codex": { boss: usage("boss", 20), writer: usage("writer", 10) }, anthropic: {},
      }),
      runCodexInteractiveImpl: async () => ({ code: 0, signal: null }),
    });
    assert.equal(output.includes("WARNING:"), warning);
    if (warning) assert.match(output, /resume-fresh/);
  }
});

test("Codex resume paths do not launch when no different eligible account exists", async () => {
  const { home, connectRedisStoreImpl } = await setup(["boss"]);
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl, env: {} });
  const before = fs.readFileSync(activeCodexAuthFile(home), "utf8");
  for (const args of [
    ["resume", "same-thread", "--home", home],
    ["run", "resume", "same-thread", "--home", home],
    ["run", "--home", home, "--", "exec", "resume", "same-thread"],
  ]) {
    const result = await runCliWithExitCode(["codex", ...args], {
      connectRedisStoreImpl,
      env: {},
      probeUsageSnapshotsByProviderImpl: async () => ({
        "openai-codex": { boss: usage("boss", 20) },
        anthropic: {},
      }),
      runCodexInteractiveImpl: async () => assert.fail("must not launch on the same account"),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(JSON.parse(result.stdout).activated.receipt.blockers[0].reason, "no_alternate_pool_account");
    assert.equal(fs.readFileSync(activeCodexAuthFile(home), "utf8"), before);
  }
});

test("automatic Codex use rotates on every call while reusing fresh credential-bound usage", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  let probes = 0;
  const probeUsageSnapshotsByProviderImpl = async (state) => {
    probes += 1;
    assert.deepEqual(Object.keys(state.credentials["openai-codex"]).sort(), ["boss", "writer"]);
    return {
      "openai-codex": { boss: usage("boss", 60), writer: usage("writer", 10) },
      anthropic: {},
    };
  };

  const first = JSON.parse(await runCli(["codex", "use", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl,
  }));
  assert.equal(first.activated.receipt.label, "writer");
  assert.equal(JSON.parse(fs.readFileSync(activeCodexAuthFile(home), "utf8")).tokens.account_id, "acct_2");

  const second = JSON.parse(await runCli(["codex", "use", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl,
  }));

  assert.equal(second.activated.receipt.previousLabel, "writer");
  assert.equal(second.activated.receipt.label, "boss");
  assert.equal(second.activated.status, "activated");
  assert.equal(second.activated.wrote, false);
  assert.equal(JSON.parse(fs.readFileSync(activeCodexAuthFile(home), "utf8")).tokens.account_id, "acct_1");

  const third = JSON.parse(await runCli(["codex", "use", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl,
  }));
  assert.equal(third.activated.receipt.previousLabel, "boss");
  assert.equal(third.activated.receipt.label, "writer");
  assert.equal(JSON.parse(fs.readFileSync(activeCodexAuthFile(home), "utf8")).tokens.account_id, "acct_2");
  assert.equal(probes, 1);
});

test("automatic Codex use rotates even when usage is equal", async () => {
  const { home, connectRedisStoreImpl } = await setup(["writer", "boss"]);
  const probeUsageSnapshotsByProviderImpl = async () => ({
    "openai-codex": { writer: usage("writer", 10, 20), boss: usage("boss", 10, 20) },
    anthropic: {},
  });

  const first = JSON.parse(await runCli(["codex", "use", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl,
  }));
  const second = JSON.parse(await runCli(["codex", "use", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl,
  }));

  assert.equal(first.activated.receipt.label, "boss");
  assert.equal(second.activated.receipt.label, "writer");
});

test("automatic Codex use chooses the lowest-usage eligible alternative", async () => {
  const { home, connectRedisStoreImpl } = await setup(["boss", "writer", "editor"]);
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });

  const result = JSON.parse(await runCli(["codex", "use", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({
      "openai-codex": { boss: usage("boss", 1), writer: usage("writer", 60), editor: usage("editor", 10) },
      anthropic: {},
    }),
  }));

  assert.equal(result.activated.receipt.previousLabel, "boss");
  assert.equal(result.activated.receipt.label, "editor");
});

test("automatic Codex use fails without changing auth when no eligible alternate exists", async (t) => {
  for (const labels of [["boss"], ["boss", "writer"]]) {
    await t.test(labels.length === 1 ? "only one account" : "alternate is exhausted", async () => {
      const { home, connectRedisStoreImpl } = await setup(labels);
      await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });
          const before = fs.readFileSync(activeCodexAuthFile(home), "utf8");

      const result = await runCliWithExitCode(["codex", "use", "--home", home], {
        connectRedisStoreImpl,
        probeUsageSnapshotsByProviderImpl: async () => ({
          "openai-codex": { boss: usage("boss", 10), writer: usage("writer", 1, 100) },
          anthropic: {},
        }),
      });
      const parsed = JSON.parse(result.stdout);

      assert.equal(result.exitCode, 1);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.activated.status, "blocked");
      assert.equal(parsed.activated.receipt.previousLabel, "boss");
      assert.deepEqual(parsed.activated.receipt.blockers, [{ reason: "no_alternate_pool_account" }]);
      assert.equal(parsed.activated.wrote, false);
      assert.equal(fs.readFileSync(activeCodexAuthFile(home), "utf8"), before);
    });
  }
});

test("automatic Codex use excludes expired credentials", async () => {
  const nowMs = Date.now();
  const { home, connectRedisStoreImpl } = await setup(["boss", "writer"], {
    recordOptionsByLabel: { boss: { expiresAtMs: nowMs - 60_000 } },
  });
  const result = JSON.parse(await runCli(["codex", "use", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({
      "openai-codex": { boss: usage("boss", 1, 1), writer: usage("writer", 40, 50) },
      anthropic: {},
    }),
  }));

  assert.equal(result.activated.receipt.label, "writer");
});

test("automatic Codex use excludes weekly-exhausted accounts", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  const result = JSON.parse(await runCli(["codex", "use", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({
      "openai-codex": { boss: usage("boss", 1, 96), writer: usage("writer", 40, 50) },
      anthropic: {},
    }),
  }));

  assert.equal(result.activated.receipt.label, "writer");
});

test("Codex watch noops while the active account remains above the threshold", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });

  const result = JSON.parse(await runCli(["codex", "watch", "--once", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({
      "openai-codex": { boss: usage("boss", 20, 30), writer: usage("writer", 10, 20) },
      anthropic: {},
    }),
  }));

  assert.equal(result.watched.status, "noop");
  assert.equal(result.watched.receipt.currentLabelAfter, "boss");
  assert.equal(result.watched.receipt.weeklyRemainingPctBefore, 80);
  assert.equal(result.watched.receipt.triggeredSelection, false);
});

test("Codex watch rotates when the active account falls below the threshold", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });

  const result = JSON.parse(await runCli(["codex", "watch", "--once", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({
      "openai-codex": { boss: usage("boss", 85, 70), writer: usage("writer", 10, 20) },
      anthropic: {},
    }),
  }));

  assert.equal(result.watched.status, "activated");
  assert.equal(result.watched.receipt.currentLabelBefore, "boss");
  assert.equal(result.watched.receipt.currentLabelAfter, "writer");
  assert.equal(result.watched.receipt.weeklyRemainingPctBefore, 15);
  assert.equal(result.watched.receipt.triggeredSelection, true);
});

test("Codex watch preserves its local authorization when telemetry is unavailable", async () => {
  const { home, connectRedisStoreImpl } = await setup(["boss"]);
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });
  const before = JSON.parse(fs.readFileSync(activeCodexAuthFile(home), "utf8"));

  const result = await runCliWithExitCode(["codex", "watch", "--once", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => {
      throw new Error("telemetry unavailable");
    },
  });
  const parsed = JSON.parse(result.stdout);

  assert.equal(result.exitCode, 1);
  assert.equal(Object.hasOwn(parsed, "reconciliation"), false);
  assert.equal(parsed.watched.status, "blocked");
  const after = JSON.parse(fs.readFileSync(activeCodexAuthFile(home), "utf8"));
  assert.deepEqual(after.tokens, before.tokens);
});

test("Codex credential commands fail quickly when Redis is unconfigured", async () => {
  const home = mkTempHome();
  await assert.rejects(
    runCli(["codex", "use", "boss", "--home", home]),
    /AIM is not attached to Redis/,
  );
});


test("scheduled Codex selection reuses its sole eligible local account while manual use still rotates", async () => {
  const { home, connectRedisStoreImpl } = await setup(["boss"]);
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });
  const deps = { connectRedisStoreImpl, probeUsageSnapshotsByProviderImpl: async () => ({ "openai-codex": { boss: usage("boss", 5) } }) };
  const selected = JSON.parse(await runCli(["codex", "__routine-use", "--home", home], deps));
  assert.equal(selected.ok, true);
  assert.equal(selected.activated.receipt.label, "boss");
  assert.equal(selected.activated.prepared.accountId, "acct_1");
  const manual = await runCliWithExitCode(["codex", "use", "--home", home], deps);
  assert.equal(manual.exitCode, 1);
  assert.equal(JSON.parse(manual.stdout).activated.receipt.blockers[0].reason, "no_alternate_pool_account");
});

test("scheduled Codex selection does not admit an exhausted sole current account", async () => {
  const { home, connectRedisStoreImpl } = await setup(["boss"]);
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });
  const result = await runCliWithExitCode(["codex", "__routine-use", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({ "openai-codex": { boss: usage("boss", 100, 100) } }),
  });
  const parsed = JSON.parse(result.stdout);
  assert.equal(result.exitCode, 1);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.activated.status, "blocked");
  assert.equal(parsed.activated.prepared, undefined);
});

test("Codex run uses the lone current allowance before any workspace credits", async () => {
  const { home, connectRedisStoreImpl } = await setup();
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });
  const lockPath = path.join(home, ".aimgr", "codex-selection.lock.lock");
  const deps = {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => {
      assert.equal(fs.statSync(lockPath).isDirectory(), true);
      return { "openai-codex": { boss: usage("boss", 94, 20), writer: teamUsage(100, 1) } };
    },
  };
  let launchedAccount;
  const result = await runCliWithExitCode(["codex", "run", "--home", home], {
    ...deps,
    runCodexInteractiveImpl: async ({ prepared }) => {
      launchedAccount = prepared.accountId;
      return { code: 0 };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(launchedAccount, "acct_1");
  assert.equal(fs.existsSync(lockPath), false);

  const use = await runCliWithExitCode(["codex", "use", "--home", home], deps);
  assert.equal(use.exitCode, 1);
  assert.deepEqual(JSON.parse(use.stdout).activated.receipt.blockers, [{ reason: "no_alternate_pool_account" }]);
});

test("Codex use falls back to credits without bypassing local sign-in or pool settings", async () => {
  const { home, connectRedisStoreImpl } = await setup(["boss", "writer", "signed-out", "disabled"], {
    recordOptionsByLabel: {
      "signed-out": { localLogin: false },
      disabled: { poolEnabled: false },
    },
  });
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });
  const result = JSON.parse(await runCli(["codex", "use", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({
      "openai-codex": {
        boss: usage("boss", 100, 100),
        writer: teamUsage(95, 70),
        "signed-out": teamUsage(100, 1),
        disabled: teamUsage(100, 2),
      },
    }),
  }));
  assert.equal(result.activated.receipt.label, "writer");
  assert.deepEqual(result.activated.receipt.reasons, ["workspace_credits"]);
  assert.equal(result.activated.prepared.accountId, "acct_2");
});

test("Codex routine and a new run can keep their sole current account on credits", async () => {
  const { home, connectRedisStoreImpl } = await setup(["boss"]);
  await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });
  const deps = {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({ "openai-codex": { boss: teamUsage(100, 10) } }),
  };
  const routine = JSON.parse(await runCli(["codex", "__routine-use", "--home", home], deps));
  assert.equal(routine.activated.prepared.accountId, "acct_1");
  assert.deepEqual(routine.activated.receipt.reasons, ["workspace_credits"]);
  let launchedAccount;
  const result = await runCliWithExitCode(["codex", "run", "--home", home], {
    ...deps,
    runCodexInteractiveImpl: async ({ prepared }) => {
      launchedAccount = prepared.accountId;
      return { code: 0 };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(launchedAccount, "acct_1");
});

test("Codex least-used selection compares named weeks across plans", async () => {
  const { home, connectRedisStoreImpl } = await setup(["boss", "writer", "short-only"]);
  const result = JSON.parse(await runCli(["codex", "use", "--home", home], {
    connectRedisStoreImpl,
    probeUsageSnapshotsByProviderImpl: async () => ({
      "openai-codex": {
        boss: teamUsage(1, 50),
        writer: usage("writer", 20),
        "short-only": { ok: true, windows: [{ label: "5h", usedPercent: 0 }] },
      },
    }),
  }));
  assert.equal(result.activated.receipt.label, "writer");
});

test("Codex watch keeps an active credit account only until allowance has room", async (t) => {
  for (const { alternate, after, triggered } of [
    { alternate: teamUsage(100, 1), after: "boss", triggered: false },
    { alternate: usage("writer", 50), after: "writer", triggered: true },
  ]) {
    await t.test(after, async () => {
      const { home, connectRedisStoreImpl } = await setup();
      await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });
      const result = JSON.parse(await runCli(["codex", "watch", "--once", "--home", home], {
        connectRedisStoreImpl,
        probeUsageSnapshotsByProviderImpl: async () => ({
          "openai-codex": { boss: teamUsage(100, 40), writer: alternate },
        }),
      }));
      assert.equal(result.watched.status, triggered ? "activated" : "noop");
      assert.equal(result.watched.receipt.currentLabelAfter, after);
      assert.equal(result.watched.receipt.weeklyRemainingPctBefore, 60);
      assert.equal(result.watched.receipt.triggeredSelection, triggered);
    });
  }
});

test("Codex watch and routine do not retain stopped credits without windows as missing telemetry", async (t) => {
  for (const command of ["watch", "__routine-use"]) {
    await t.test(command, async () => {
      const { home, connectRedisStoreImpl } = await setup(["boss"]);
      await runCli(["codex", "use", "boss", "--home", home], { connectRedisStoreImpl });
      const result = await runCliWithExitCode(
        ["codex", command, ...(command === "watch" ? ["--once"] : []), "--home", home],
        {
          connectRedisStoreImpl,
          probeUsageSnapshotsByProviderImpl: async () => ({
            "openai-codex": { boss: teamUsage(100, 40, { windows: [], spendControl: { reached: true } }) },
          }),
        },
      );
      const selected = JSON.parse(result.stdout);
      const receipt = (selected.watched ?? selected.activated).receipt;
      assert.equal(result.exitCode, 1);
      assert.equal(receipt.status, "blocked");
      assert.deepEqual(receipt.selectionReceipt?.blockers ?? receipt.blockers, [{ reason: "no_eligible_pool_account" }]);
      if (selected.watched) assert.equal(receipt.currentLabelAfter, null);
    });
  }
});
