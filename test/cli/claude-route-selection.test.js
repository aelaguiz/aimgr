import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { writeAimgrConfig } from '../../src/config/aimgr-config.js';
import { connectRedisStore, createApiCredential, importCredentialsSnapshot, writeAccountNote } from '../../src/coordination/redis-store.js';
import { acquireRedisCredentialLease } from '../../src/coordination/redis-credential-lease.js';
import { resolveClaudeAuthFilePath } from '../../src/io/paths.js';
import { runAutomaticClaudeSession } from '../../src/cli/commands/claude.js';
import { ANTHROPIC_API_PROVIDER } from '../../src/core/constants.js';
import { FakeRedisClient } from '../helpers/fake-redis.js';
import { buildAnthropicClaudeCredential } from '../helpers/claude.js';
import { mkTempHome } from '../helpers/files.js';
import { runCli } from '../helpers/cli-runner.js';
import { localClaudeFixture, readClaudeTestEnvironment } from '../helpers/claude-local.js';

const keyPrefix = 'aimgr:route-selection-test';
const badProfiles = { office: { socksPort: 0, expectedExits: ['127.0.0.2'] } };
function record(label, policy = {}, credentialOptions = {}) {
  const credential = buildAnthropicClaudeCredential({
    access: `ACCESS_${label}`, emailAddress: `${label}@example.test`, organizationUuid: `org_${label}`,
    ...credentialOptions,
  });
  credential.nativeClaudeBundle.oauthAccount.accountUuid = `acct_${label}`;
  return { provider: 'anthropic', label, credential,
    identity: { accountUuid: `acct_${label}`, emailAddress: `${label}@example.test`, organizationUuid: `org_${label}` },
    policy: { expect: { email: `${label}@example.test` }, pool: { enabled: true }, ...policy },
  };
}
async function fixture(t, records, profiles = {}, skipLocal = []) {
  const homeDir = mkTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const client = new FakeRedisClient();
  const store = await connectRedisStore({ client, keyPrefix });
  const configure = claudeProxyProfiles => writeAimgrConfig({ homeDir,
    config: { redis: { url: 'redis://fake:6379', keyPrefix }, claudeProxyProfiles },
  });
  configure(profiles);
  await importCredentialsSnapshot(store, { credentials: records });
  for (const entry of records) if (!skipLocal.includes(entry.label)) await localClaudeFixture(homeDir, entry);
  return { homeDir, store, configure, connect: () => connectRedisStore({ client, keyPrefix }) };
}
async function ordinaryUsage(_url, options) {
  assert.equal(options.headers.Authorization, 'Bearer ACCESS_ordinary');
  return { ok: true, status: 200, json: async () => ({
    five_hour: { utilization: 10, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
    seven_day: { utilization: 20, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
  }) };
}

test('native persisted Claude print selects the same subscription as automatic opus and preserves native arguments', async t => {
  const lane = await fixture(t, [record('preferred'), record('other'), record('disabled', { pool: { enabled: false } })]);
  const note = 'Fixture subscription note';
  assert.equal((await writeAccountNote(lane.store, { provider: 'anthropic', label: 'preferred', note, expectedVersion: null })).ok, true);
  const resolve = () => process.execPath;
  resolve.prepareClaudeCliLaunchImpl = async input => input;
  const launches = [];
  const stderr = [];
  const deps = {
    cwd: lane.homeDir,
    env: { HOME: lane.homeDir },
    connectRedisStoreImpl: lane.connect,
    readClaudeEnvironmentImpl: readClaudeTestEnvironment,
    resolveExecutableOnPathImpl: resolve,
    keepHerdrPaneNameImpl: () => ({ stop() {} }),
    stderr: { write: value => stderr.push(value) },
    fetchImpl: () => assert.fail('Unexpected network request'),
    fetchJsonWithTimeoutImpl: async (_url, options) => {
      const token = options.headers.Authorization;
      const utilization = { 'Bearer ACCESS_preferred': 10, 'Bearer ACCESS_other': 75, 'Bearer ACCESS_disabled': 0 }[token];
      assert.notEqual(utilization, undefined);
      return { ok: true, status: 200, json: async () => ({
        five_hour: { utilization, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
        seven_day: { utilization, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
      }) };
    },
    runClaudeCliImpl: ({ configDir, args, modelOnly, noMcp, budgetApiKey }) => {
      launches.push({ label: path.basename(path.dirname(configDir)), args, modelOnly, noMcp, budgetApiKey });
      return { status: 0 };
    },
  };
  await runCli(['claude', 'run', 'opus'], deps);
  assert.equal(launches[0].label, 'preferred');

  const nativeRuns = [
    ['-p', '--model', 'opus', '--effort', 'medium', '--tools', 'Read,Glob', '--strict-mcp-config',
      '--mcp-config', '{"mcpServers":{}}', '--output-format', 'json', '--', '--model=sonnet'],
    ['--print', '--model=sonnet', '--effort', 'low', 'fixture'],
    ['-p', '--model', 'fable', 'fixture'],
  ];
  for (const args of nativeRuns) {
    stderr.length = 0;
    assert.equal(await runCli(['claude', 'run', '--', ...args], deps), '');
    assert.match(stderr.join(''), /Fixture subscription note/);
    assert.deepEqual(launches.at(-1), { label: launches[0].label, args, modelOnly: false, noMcp: false, budgetApiKey: undefined });
  }
  assert.equal(launches.length, nativeRuns.length + 1);
});

test('native Claude print with an exhausted subscription pool does not fall back to an API key', async t => {
  const lane = await fixture(t, [record('capped')]);
  assert.equal((await createApiCredential(lane.store, {
    provider: ANTHROPIC_API_PROVIDER, label: 'atlas', apiKey: 'sk-ant-api03-synthetic-workspace-key',
    budget: { dollars: null, scopeType: 'workspace', scopeId: 'wrkspc_atlas' },
  })).ok, true);
  await assert.rejects(runCli(['claude', 'run', '--', '-p', '--model', 'opus'], {
    cwd: lane.homeDir,
    env: { HOME: lane.homeDir },
    connectRedisStoreImpl: lane.connect,
    readClaudeEnvironmentImpl: readClaudeTestEnvironment,
    fetchImpl: () => assert.fail('API spend or generation must not be called'),
    fetchJsonWithTimeoutImpl: async (_url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer ACCESS_capped');
      return { ok: true, status: 200, json: async () => ({
        five_hour: { utilization: 100, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
        seven_day: { utilization: 100, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
      }) };
    },
    runClaudeCliImpl: () => assert.fail('No subscription is eligible to launch'),
  }), /No unlocked Claude account with usage left/);
});

test('unlabelled Claude run accepts only a persisted native print with exactly one model alias', async t => {
  const lane = await fixture(t, [record('ordinary')]);
  const print = ['-p', '--model', 'opus'];
  const ineligible = [
    [],
    ['--', '-p'],
    ['--', '--model', 'opus'],
    ['--', '-p', '--model', 'claude-opus-5-5'],
    ['--', ...print, '--model', 'opus'],
    ['--', ...print, '--model=sonnet'],
    ['--model-only', '--', ...print],
    ['--member', 'architect/builder', '--', ...print],
    ['--', ...print, '--bare'],
    ['--', ...print, '--resume', '33333333-3333-4333-8333-333333333333'],
    ['--', ...print, '--continue'],
    ['--', ...print, '-c'],
    ['--', ...print, '--fork-session'],
    ['--', ...print, '--session-id', '33333333-3333-4333-8333-333333333333'],
    ['--', ...print, '--no-session-persistence'],
    ['--', '-p', '--', '--model=opus'],
  ];
  for (const args of ineligible) {
    await assert.rejects(runCli(['claude', 'run', ...args], {
      cwd: lane.homeDir,
      env: { HOME: lane.homeDir },
      connectRedisStoreImpl: () => assert.fail('Ineligible print must be refused before Redis'),
      fetchImpl: () => assert.fail('Ineligible print must be refused before network access'),
      runClaudeCliImpl: () => assert.fail('Ineligible print must not launch'),
    }), /Usage: aim claude run -- -p --model opus\|fable\|sonnet/, JSON.stringify(args));
  }
});

function recordSession(homeDir) {
  const thread = '33333333-3333-4333-8333-333333333333';
  const cwd = path.join(homeDir, 'project');
  const project = path.join(homeDir, '.aimgr/claude-homes/source/.claude/projects/project');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, `${thread}.jsonl`);
  const contents = [
    { type: 'user', sessionId: thread, cwd, timestamp: new Date().toISOString() },
    { type: 'assistant', isSidechain: false, message: { model: 'claude-opus-4-6' }, effort: 'xhigh', timestamp: new Date().toISOString() },
  ].map(JSON.stringify).join('\n') + '\n';
  fs.writeFileSync(file, contents);
  return { thread, cwd, file, contents };
}

test('Claude CLI projects skills for marked sessions and preserves existing projections and inspection', async t => {
  const lane = await fixture(t, [record('source')]);
  const { cwd, thread } = recordSession(lane.homeDir);
  fs.writeFileSync(path.join(cwd, '.pod-skills.json'), '{}');
  const renderer = path.join(lane.homeDir, '.devcluster/pod-dashboard/fleet/pod_claude_skills.py');
  fs.mkdirSync(path.dirname(renderer), { recursive: true });
  fs.writeFileSync(renderer, `from pathlib import Path

def launch_args(cwd):
    assert Path.home() == Path(${JSON.stringify(lane.homeDir)})
    return ['--setting-sources', 'project,local', '--project-config-root', str(Path(cwd) / 'projection')]
`);
  const resolve = () => process.execPath;
  resolve.prepareClaudeCliLaunchImpl = async input => input;
  const calls = [];
  const launch = (args, directory = cwd) => runCli(['claude', ...args], {
    cwd: directory,
    env: { HOME: lane.homeDir },
    connectRedisStoreImpl: lane.connect,
    readClaudeEnvironmentImpl: readClaudeTestEnvironment,
    resolveExecutableOnPathImpl: resolve,
    keepHerdrPaneNameImpl: () => ({ stop() {} }),
    runClaudeCliImpl: ({ args, cwd, modelOnly }) => { calls.push({ args, cwd, modelOnly }); return { status: 0 }; },
  });
  const projection = ['--setting-sources', 'project,local', '--project-config-root', path.join(fs.realpathSync(cwd), 'projection')];
  const lint = ['-p', '--model', 'sonnet', '--tools', 'Read', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--output-format', 'json', '--', '--project-config-root'];
  const run = ['run', 'source'];
  const native = args => [...run, '--', ...args];
  await launch(native(lint));
  assert.deepEqual(calls.at(-1), { args: [...projection, ...lint], cwd, modelOnly: false });
  const explicitSettings = ['--setting-sources=user,project,local', '--project-config-root', path.join(cwd, 'other'),
    '--name', '--setting-sources', ...lint];
  await launch(native(explicitSettings));
  assert.deepEqual(calls.at(-1).args, explicitSettings);
  await launch(native(['--setting-sources', 'project', ...lint]));
  assert.deepEqual(calls.at(-1).args, [...projection.slice(2), '--setting-sources', 'project', ...lint]);
  await launch(native(['--setting-sources', 'local', ...lint]));
  assert.deepEqual(calls.at(-1).args, [...projection.slice(2), '--setting-sources', 'local', ...lint]);

  const scratch = path.join(cwd, 'scratch');
  fs.mkdirSync(scratch);
  await launch(native(lint), scratch);
  assert.deepEqual(calls.at(-1), { args: [...projection, ...lint], cwd: scratch, modelOnly: false });
  const unmarked = path.join(lane.homeDir, 'unmarked');
  fs.mkdirSync(unmarked);
  await launch(['resume', thread], unmarked);
  assert.equal(calls.at(-1).cwd, cwd);
  assert.deepEqual(calls.at(-1).args.slice(0, projection.length), projection);

  fs.unlinkSync(renderer);
  const existingRoot = path.join(fs.realpathSync(cwd), '.claude/pod-skill-projects', 'a'.repeat(64));
  fs.mkdirSync(existingRoot, { recursive: true });
  const existing = ['--setting-sources=project,local', `--project-config-root=${existingRoot}`];
  for (const args of [existing, ['--help'], ['mcp', 'list'], ['--version']]) {
    await launch(native(args));
    assert.deepEqual(calls.at(-1).args, args);
  }
  await launch(native(['--setting-sources', 'user,local', existing[1]]));
  assert.deepEqual(calls.at(-1).args, ['--setting-sources', 'user,local', existing[1]]);
  await launch(run);
  assert.deepEqual(calls.at(-1), { args: [], cwd, modelOnly: false });
  await launch([...run, '--model-only']);
  assert.deepEqual(calls.at(-1), { args: [], cwd, modelOnly: true });
  await launch(run, unmarked);
  assert.deepEqual(calls.at(-1), { args: [], cwd: unmarked, modelOnly: false });
});

for (const scenario of ['fresh resume', 'excluded source']) {
  test(`automatic ${scenario} cannot filter away a configured proxy failure`, async t => {
    const sourcePolicy = scenario === 'fresh resume'
      ? { reauth: { blockedReason: 'oauth_reauth_required' } }
      : { egress: { profileRef: 'office' } };
    const records = [record('source', sourcePolicy), record('ordinary')];
    if (scenario === 'fresh resume') records.push(record('protected', { egress: { profileRef: 'office' } }));
    const lane = await fixture(t, records, badProfiles, scenario === 'fresh resume' ? ['source'] : []);
    const { thread } = recordSession(lane.homeDir);
    let launches = 0;
    await assert.rejects(runCli(['claude', 'resume', thread, '--home', lane.homeDir,
      ...(scenario === 'excluded source' ? ['--switch-account', 'opus'] : [])], {
      env: { HOME: lane.homeDir }, connectRedisStoreImpl: lane.connect, readClaudeEnvironmentImpl: readClaudeTestEnvironment,
      fetchJsonWithTimeoutImpl: ordinaryUsage,
      runClaudeCliImpl: () => { launches += 1; return { status: 0, signal: null }; },
    }), { code: 'invalid_proxy_profile' });
    assert.equal(launches, 0);
  });
}

const HOUR = 3_600_000;
function meter(utilization, resetAt) {
  return { utilization, resets_at: new Date(resetAt).toISOString() };
}

async function switchFixture(t, records) {
  const lane = await fixture(t, [record('source'), ...records]);
  const source = recordSession(lane.homeDir);
  const clock = { now: Date.now() };
  const responses = new Map();
  const requests = [];
  const resolve = () => process.execPath;
  resolve.prepareClaudeCliLaunchImpl = async input => input;
  const cli = {
    env: { HOME: lane.homeDir },
    nowImpl: () => clock.now,
    readClaudeEnvironmentImpl: readClaudeTestEnvironment,
    connectRedisStoreImpl: lane.connect,
    resolveExecutableOnPathImpl: resolve,
    fetchJsonWithTimeoutImpl: async (_url, options) => {
      const token = options.headers.Authorization.replace(/^Bearer /, '');
      requests.push(token);
      const response = responses.get(token);
      assert.ok(response, `Unexpected usage check for ${token}`);
      if (typeof response === 'number') return { ok: false, status: response };
      return { ok: true, status: 200, json: async () => response };
    },
    runClaudeCliImpl: () => assert.fail('Claude should not launch'),
  };
  return {
    source, clock, responses, requests,
    status: (...labels) => runCli(['claude', 'status', ...labels, '--fresh', '--home', lane.homeDir], cli),
    resume: (overrides = {}) => runCli(['claude', 'resume', source.thread, '--switch-account', 'opus',
      '--home', lane.homeDir], { ...cli, ...overrides }),
  };
}

test('Claude switch checks three plausible accounts and forks once after the stale first choice hits its cap', async t => {
  const lane = await switchFixture(t, ['preferred', 'alternative', 'unknown-a', 'unknown-b'].map(label => record(label)));
  const { source, clock, requests, responses } = lane;
  const sessionReset = clock.now + HOUR;
  const weekReset = clock.now + 24 * HOUR;
  responses.set('ACCESS_preferred', { five_hour: meter(2, sessionReset), seven_day: meter(12, weekReset) });
  responses.set('ACCESS_alternative', { five_hour: meter(60, sessionReset), seven_day: meter(75, weekReset) });
  await lane.status('preferred', 'alternative');
  requests.length = 0;
  clock.now += 10 * 60_000;
  responses.set('ACCESS_preferred', { five_hour: meter(100, sessionReset) });
  responses.set('ACCESS_alternative', {
    seven_day: meter(60, weekReset), seven_day_sonnet: meter(100, weekReset),
  });
  responses.set('ACCESS_unknown-a', 503);

  let launches = 0;
  const out = await lane.resume({ runClaudeCliImpl: ({ configDir, cwd, args }) => {
    launches += 1;
    assert.equal(path.basename(path.dirname(configDir)), 'alternative');
    assert.equal(cwd, source.cwd);
    assert.deepEqual(args.slice(0, 6), ['--dangerously-skip-permissions', '--model', 'opus', '--effort', 'xhigh', '--resume']);
    const staged = args[6];
    assert.deepEqual(args.slice(7, 8), ['--fork-session']);
    assert.deepEqual(fs.readdirSync(path.dirname(staged)).filter(name => name.endsWith('.jsonl')), [path.basename(staged)]);
    const firstEntry = JSON.parse(fs.readFileSync(staged, 'utf8').split('\n')[0]);
    assert.notEqual(firstEntry.sessionId, source.thread);
    return { status: 0 };
  } });
  assert.deepEqual(requests.toSorted(), ['ACCESS_alternative', 'ACCESS_preferred', 'ACCESS_unknown-a']);
  assert.match(out, /Switching session from source to alternative using opus/);
  assert.equal(launches, 1);
  assert.equal(fs.readFileSync(source.file, 'utf8'), source.contents);
});

test('Claude switch uses the recent account with room without checking the stale leader', async t => {
  const lane = await switchFixture(t, ['preferred', 'recent'].map(label => record(label)));
  const { clock, responses, requests } = lane;
  const sessionReset = clock.now + HOUR;
  const weekReset = clock.now + 24 * HOUR;
  responses.set('ACCESS_preferred', { five_hour: meter(2, sessionReset), seven_day: meter(12, weekReset) });
  await lane.status('preferred');
  clock.now += 10 * 60_000;
  responses.set('ACCESS_recent', { five_hour: meter(60, sessionReset), seven_day: meter(75, weekReset) });
  await lane.status('recent');
  requests.length = 0;

  const labels = [];
  await lane.resume({ runClaudeCliImpl: ({ configDir }) => {
    labels.push(path.basename(path.dirname(configDir)));
    return { status: 0 };
  } });
  assert.deepEqual(labels, ['recent']);
  assert.deepEqual(requests, []);
});

test('Claude switch rechecks recent near-limit usage before forking', async t => {
  const lane = await switchFixture(t, [record('near-limit')]);
  const { clock, responses, requests } = lane;
  const reset = clock.now + HOUR;
  responses.set('ACCESS_near-limit', { five_hour: meter(97, reset) });
  await lane.status('near-limit');
  requests.length = 0;
  responses.set('ACCESS_near-limit', { five_hour: meter(98, reset) });

  const out = await lane.resume({ runClaudeCliImpl: ({ configDir }) => {
    assert.equal(path.basename(path.dirname(configDir)), 'near-limit');
    return { status: 0 };
  } });
  assert.deepEqual(requests, ['ACCESS_near-limit']);
  assert.match(out, /^Claude near-limit has 2% left in its tightest usage window for opus\.\nSwitching session/);
});

test('Claude switch reports the first account to clear all its blockers', async t => {
  const lane = await switchFixture(t, ['later', 'sooner'].map(label => record(label)));
  const { clock, requests, responses, source } = lane;
  const firstReset = clock.now + 6 * HOUR;
  responses.set('ACCESS_source', { five_hour: meter(100, clock.now + HOUR / 2) });
  responses.set('ACCESS_later', {
    five_hour: meter(100, clock.now + HOUR), seven_day: meter(100, clock.now + 48 * HOUR),
  });
  responses.set('ACCESS_sooner', {
    five_hour: meter(100, clock.now + 2 * HOUR), seven_day_opus: meter(100, firstReset),
  });
  await lane.status('source', 'later', 'sooner');
  requests.length = 0;

  await assert.rejects(lane.resume(), {
    message: `All other eligible Claude accounts are at their usage limits for opus. Earliest known reset is ${new Date(firstReset).toISOString()} on Claude sooner.`,
  });
  assert.deepEqual(requests, []);
  assert.equal(fs.readFileSync(source.file, 'utf8'), source.contents);
});

test('Claude switch does not fork on stale positive usage after a failed check or retry a recent 429', async t => {
  const lane = await switchFixture(t, ['throttled', 'capped'].map(label => record(label)));
  const { clock, requests, responses, source } = lane;
  const reset = clock.now + HOUR;
  responses.set('ACCESS_throttled', { five_hour: meter(20, reset), seven_day: meter(20, clock.now + 24 * HOUR) });
  responses.set('ACCESS_capped', { five_hour: meter(100, reset) });
  await lane.status('throttled', 'capped');
  requests.length = 0;
  clock.now += 10 * 60_000;
  responses.set('ACCESS_throttled', 429);
  const expected = {
    message: `Could not verify another Claude account with usage left for opus. Earliest known reset is ${new Date(reset).toISOString()} on Claude capped.`,
  };

  await assert.rejects(lane.resume(), expected);
  assert.deepEqual(requests, ['ACCESS_throttled']);
  await assert.rejects(lane.resume(), expected);
  assert.deepEqual(requests, ['ACCESS_throttled']);
  assert.equal(fs.readFileSync(source.file, 'utf8'), source.contents);
});

test('Claude switch renews a shortlisted idle login before checking usage', async t => {
  const lane = await switchFixture(t, [record('expired', {}, { expiresAtMs: Date.now() - 60_000 })]);
  const { clock, requests, responses } = lane;
  responses.set('ACCESS_renewed', { five_hour: meter(12, clock.now + HOUR) });
  const maintenance = [];
  const launches = [];
  await lane.resume({
    runClaudeCliNoninteractiveImpl: ({ configDir, timeoutMs, deadlineMs, args }) => {
      maintenance.push(path.basename(path.dirname(configDir)));
      assert.ok(timeoutMs > 0 && timeoutMs <= 5_000);
      assert.ok(deadlineMs <= Date.now() + timeoutMs);
      assert.ok(args.includes('--no-session-persistence'));
      assert.equal(args.at(-1), '/usage');
      assert.deepEqual(requests, []);
      const file = resolveClaudeAuthFilePath(configDir);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      saved.claudeAiOauth.accessToken = 'ACCESS_renewed';
      saved.claudeAiOauth.expiresAt = Date.now() + HOUR;
      fs.writeFileSync(file, JSON.stringify(saved));
      return { status: 0 };
    },
    runClaudeCliImpl: ({ configDir }) => {
      launches.push(path.basename(path.dirname(configDir)));
      return { status: 0 };
    },
  });
  assert.deepEqual(maintenance, ['expired']);
  assert.deepEqual(requests, ['ACCESS_renewed']);
  assert.deepEqual(launches, ['expired']);
});

test('scheduled Claude uses the local grant despite a remote legacy credential lease', async t => {
  const lane = await fixture(t, [record('ordinary')]);
  await acquireRedisCredentialLease(lane.store, { provider: 'anthropic', label: 'ordinary' });
  const resolve = () => process.execPath;
  resolve.prepareClaudeCliLaunchImpl = async input => input;
  const launches = [];
  await runAutomaticClaudeSession({
    homeDir: lane.homeDir, nowMs: Date.now(), env: { HOME: lane.homeDir }, opts: { afterDoubleDash: [] },
    readClaudeEnvironmentImpl: readClaudeTestEnvironment,
    connectRedisStoreImpl: lane.connect, fetchJsonWithTimeoutImpl: ordinaryUsage,
    resolveExecutableOnPathImpl: resolve, setExitCode: code => assert.fail(`unexpected exit ${code}`),
  }, { cwd: lane.homeDir, runSession: launch => { launches.push(launch.label); return { status: 0 }; } });
  assert.deepEqual(launches, ['ordinary']);
});
