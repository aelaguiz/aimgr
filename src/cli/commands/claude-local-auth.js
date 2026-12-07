import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { promptLine } from '../../io/prompts.js';
import { fileURLToPath } from 'node:url';
import { normalizeLabel } from '../../core/normalize.js';
import { loadClaudeRuntime } from '../../coordination/claude-runtime.js';
import { ensureClaudeAccountMetadata, readClaudeAccountMetadata } from '../../coordination/claude-metadata.js';
import { getBlockedReason } from '../../core/account-block.js';
import { readLocalAccountBlock, setRedisAccountBlock, writeLocalAccountBlock } from '../../coordination/account-block.js';
import { acquireClaudeAssignmentLock, writeClaudeOfflineBinding } from '../../network/claude-offline-binding.js';
import { closeRedisRuntime } from '../../coordination/runtime.js';
import { buildCoordinationView } from '../../coordination/snapshot.js';
import { resolveNativeAccountProfile } from '../../network/claude-native-route.js';
import { localClaudePaths, saveLocalClaudeLogin, logoutLocalClaudeCredential, assertLocalClaudeLoginTransitionAllowed } from '../../credentials/claude-local.js';
import { buildManagedClaudeNativeStorageDescriptor, ensureSafeManagedClaudeStorage, readManagedClaudeNativeBundleFromFiles } from '../../credentials/claude-native-storage.js';
import { writeJsonFileIfChanged } from "../../io/json-store.js";
import { prepareClaudeCliLaunch, runClaudeCli } from '../../targets/claude-runner.js';

// Native owns PKCE, exchange and storage. This bridge only carries its URL and
// its own manual code#state input; it never implements an OAuth exchange.
// From Claude 2.1.334 the manual URL is claude.ai/oauth/authorize?<packed value>,
// with no named parameters: native keeps state and checks the pasted code#state.
const NATIVE_CALLBACK_HOSTS = ['console.anthropic.com','platform.claude.com'];
function isPackedNativeAuthorize(url) {
  return url.origin === 'https://claude.ai' && url.pathname === '/oauth/authorize' && /^\?[A-Za-z0-9_-]{20,256}$/.test(url.search);
}

export function validateClaudeManualCallback(input, advertised) {
  const authorize = new URL(advertised);
  const packed = isPackedNativeAuthorize(authorize);
  let state = packed ? null : authorize.searchParams.get('state');
  if (!packed && !state) throw new Error('Claude authorization URL has no state.');
  let code;
  if (typeof input?.url === 'string' && !input.code) {
    const callback = new URL(input.url);
    let expected;
    if (packed) {
      expected = callback.protocol === 'https:' && NATIVE_CALLBACK_HOSTS.includes(callback.hostname) && callback.pathname === '/oauth/code/callback';
      state = callback.searchParams.get('state');
    } else {
      const redirect = new URL(authorize.searchParams.get('redirect_uri'));
      expected = callback.origin === redirect.origin && callback.pathname === redirect.pathname;
    }
    if (!expected || !state || callback.searchParams.get('state') !== state || callback.searchParams.has('error')) throw new Error('Claude callback does not match its native login.');
    code = callback.searchParams.get('code');
  } else if (typeof input?.code === 'string' && !input.url) {
    const parts = input.code.split('#');
    if (packed) state = parts[1];
    if (parts.length !== 2 || !state || parts[1] !== state) throw new Error('Claude callback does not match its native login.');
    code = parts[0];
  }
  if (typeof code !== 'string' || !code || code.length > 8192 || /[\r\n\0#]/.test(code)
    || state.length > 8192 || /[\r\n\0#]/.test(state)) throw new Error('Claude callback is invalid.');
  return `${code}#${state}`;
}

// A stream chunk is not a complete URL token. Wait for native's delimiter;
// otherwise state/redirect can precede a still-unwritten PKCE challenge.
export function extractNativeClaudeManualUrl(text) {
  for (const match of text.matchAll(/https:\/\/[^\s\x07\x1b<>"']+(?=[\s\x07\x1b<>"'])/g)) {
    let url, redirect;
    try { url = new URL(match[0]); } catch { continue; }
    if (isPackedNativeAuthorize(url)) return url.href;
    try { redirect = new URL(url.searchParams.get('redirect_uri')); } catch { continue; }
    const nativeAuthorize = url.origin === 'https://claude.com' && url.pathname === '/cai/oauth/authorize'
      || ['https://claude.ai','https://console.anthropic.com','https://platform.claude.com'].includes(url.origin) && url.pathname === '/oauth/authorize';
    if (!nativeAuthorize || !url.searchParams.get('state')
      || !url.searchParams.get('code_challenge') || !url.searchParams.get('client_id')
      || url.searchParams.get('code_challenge_method') !== 'S256'
      || redirect.protocol !== 'https:' || !['console.anthropic.com','platform.claude.com'].includes(redirect.hostname)
      || redirect.pathname !== '/oauth/code/callback') continue;
    return url.href;
  }
  return null;
}

export function buildClaudeLoginEnvironment({ env }) {
  const result = { ...env };
  for (const key of ['AIMGR_CLAUDE_LOGIN_PROFILE','AIMGR_CLAUDE_LOGIN_TABS','AIMGR_CLAUDE_LOGIN_STDIO','DISPLAY','WAYLAND_DISPLAY']) delete result[key];
  result.BROWSER = fileURLToPath(new URL('../../../scripts/claude-login-no-browser.mjs', import.meta.url));
  return result;
}

export async function handleLocalClaudeAuth(context) {
  const { homeDir, opts, positional, stdout, stdin, env } = context;
  const label = normalizeLabel(positional[2]);
  if (positional.length !== 3) throw new Error('Usage: aim claude login <label> [--email <email>] [--proxy <profileRef>] [--manual-callback-stdio] | aim claude logout <label>');
  const jsonl = opts.manualCallbackStdio === true;
  const emit = value => stdout.write(`${JSON.stringify(value)}\n`);
  let runtime, stagingHome, input, timeout, child;
  try {
    runtime = await loadClaudeRuntime({ homeDir, connectRedisStoreImpl: context.connectRedisStoreImpl,
      readClaudeEnvironmentImpl: context.readClaudeEnvironmentImpl, allowOffline: positional[1] === 'logout' });
    let metadata = runtime.snapshot.credentials.find(item => item.label === label);
    const command = context.resolveExecutableOnPathImpl?.('claude');
    if (positional[1] === 'logout') {
      if (!metadata) throw new Error(`Claude ${label}: local account metadata is unavailable; sign-out was not performed.`);
      if (metadata) await logoutLocalClaudeCredential({ homeDir, label, metadata, environment: runtime.environment, command,
        ...(context.assertClaudeNativeOwnersStoppedImpl ? { assertStopped: context.assertClaudeNativeOwnersStoppedImpl } : {}) });
      const result = { type: 'result', ok: true, label, provider: 'anthropic', authority: 'environment-local' };
      if (jsonl || opts.json) emit(result); else stdout.write(`Claude ${label} is signed out on this machine.\n`);
      return;
    }
    const existingMetadata=metadata;
    if (existingMetadata && opts.claudeLoginProxyRef && opts.claudeLoginProxyRef!==existingMetadata.policy?.egress?.profileRef) throw new Error('An existing Claude proxy assignment must be changed with `aim claude proxy set`.');
    const requestedEmail=opts.claudeLoginEmail?.trim().toLowerCase();
    const boundEmail=metadata?.policy?.expect?.email ?? metadata?.identity?.emailAddress;
    if(requestedEmail && boundEmail && requestedEmail!==boundEmail.toLowerCase()) throw new Error('Claude login email differs from its account assignment.');
    const expectedEmail = boundEmail ?? requestedEmail
      ?? (jsonl ? null : String(await (context.promptLineImpl ?? promptLine)(`Expected Claude email for "${label}":`)).trim().toLowerCase());
    if (!expectedEmail) throw new Error('Claude login requires an expected email; use --email for a new label.');
    metadata ??= { provider: 'anthropic', label, policy: { expect: { email: expectedEmail }, ...(opts.claudeLoginProxyRef ? {egress:{profileRef:opts.claudeLoginProxyRef}} : {}) }, identity: {}, credential: {} };
    const state = buildCoordinationView({ credentials: [metadata] }, { localState: runtime.localState, provider: 'anthropic' });
    const profile = resolveNativeAccountProfile({ homeDir, state, label });
    await assertLocalClaudeLoginTransitionAllowed({homeDir,label,metadata,environment:runtime.environment,command,
      ...(context.assertClaudeNativeOwnersStoppedImpl ? {assertStopped:context.assertClaudeNativeOwnersStoppedImpl} : {})});
    const loginEnvironment=runtime.environment;
    await closeRedisRuntime(runtime); runtime=null;
    const paths = localClaudePaths({ homeDir, label, metadata });
    fs.mkdirSync(paths.claudeHome, { recursive: true, mode: 0o700 });
    const candidateStaging = path.join(paths.claudeHome, `.login-staging-${randomUUID()}`);
    fs.mkdirSync(candidateStaging, { mode: 0o700 });
    stagingHome = candidateStaging;
    const configDir = path.join(stagingHome, '.claude');
    const descriptor = buildManagedClaudeNativeStorageDescriptor({ configDir, expectedEmail,
      defaultConfigDir: path.join(homeDir, '.claude'), managedRootDir: path.join(homeDir, '.aimgr') });
    ensureSafeManagedClaudeStorage({ descriptor });
    const prepare = context.resolveExecutableOnPathImpl?.prepareClaudeCliLaunchImpl ?? prepareClaudeCliLaunch;
    const preparedLaunch = await prepare({ command, userHomeDir: homeDir, homeDir: stagingHome, configDir });
    const loginEnv = buildClaudeLoginEnvironment({ env });
    const abort = new AbortController();
    let callbackFailure, advertised, received = false;
    input = readline.createInterface({ input: stdin, crlfDelay: Infinity, terminal: false });
    input.on('line', line => {
      if (!jsonl && !line.trim()) return;
      try {
        if (received || !advertised || Buffer.byteLength(line) > 16384) throw new Error();
        received = true;
        const value = validateClaudeManualCallback(jsonl ? JSON.parse(line) : (line.trim().startsWith('https://') ? {url:line.trim()} : {code:line.trim()}), advertised);
        child.stdin.write(value + '\n');
      } catch { callbackFailure = new Error('Claude callback did not match the current native login.'); abort.abort(callbackFailure); }
    });
    input.on('close', () => { if (!received) { callbackFailure = new Error('Claude callback input closed.'); abort.abort(callbackFailure); } });
    const spawnImpl = (binary, args, options) => {
      child = spawn(binary, args, { ...options, stdio: ['pipe', 'pipe', 'pipe', ...options.stdio.slice(3)] });
      // Native prompts may contain URL/code. Only the explicit manual bridge
      // crosses stdout; discard all vendor text from automation receipts.
      let nativeText = '';
      child.stdout.on('data', bytes => {
        if (advertised) return;
        nativeText = (nativeText + bytes.toString('utf8')).slice(-65536);
        // Native prints its MANUAL URL before opening the loopback URL.
        // A code issued for the browser's loopback redirect cannot be fed to
        // its manual exchange. Capture exactly the native manual URL.
        advertised = extractNativeClaudeManualUrl(nativeText);
        if (advertised) {
          if (jsonl) emit({type:'auth_url',provider:'anthropic',label,url:advertised});
          else stdout.write(`Open this URL in the account's existing BrowserOS profile, then paste the full callback URL or code#state here:\n${advertised}\n`);
        }
      });
      child.stderr.resume();
      return child;
    };
    timeout = setTimeout(() => abort.abort(new Error('Claude login timed out.')), 5 * 60_000);
    const launched = await (context.runClaudeCliImpl ?? runClaudeCli)({ command: preparedLaunch.command, preparedLaunch,
        userHomeDir: homeDir, homeDir: stagingHome, configDir, cwd: process.cwd(), egressProfile: profile,
        args: ['auth', 'login', '--claudeai'], env: loginEnv, signal: abort.signal, spawnImpl });
    if (callbackFailure) throw callbackFailure;
    if (launched?.status !== 0 || launched?.signal) throw new Error('Claude native login was cancelled or failed.');
    const staged = readManagedClaudeNativeBundleFromFiles({ descriptor });
    if (!staged.ok || !staged.nativeClaudeBundle.oauthAccount.organizationUuid) throw new Error('Claude native login did not produce a complete verified account and organization.');
    const identity = staged.nativeClaudeBundle.oauthAccount;
    runtime=await loadClaudeRuntime({homeDir,connectRedisStoreImpl:context.connectRedisStoreImpl,readClaudeEnvironmentImpl:context.readClaudeEnvironmentImpl});
    if(runtime.environment.binding!==loginEnvironment.binding) throw new Error('Claude environment changed during login; sign in again on this machine.');
    const latest=runtime.snapshot.credentials.find(item=>item.label===label);
    if(existingMetadata && (!latest || latest.identity?.accountUuid!==existingMetadata.identity?.accountUuid
      || latest.identity?.organizationUuid!==existingMetadata.identity?.organizationUuid)) throw new Error('Claude account changed during login.');
    const currentState=buildCoordinationView({credentials:[latest ?? metadata]},{localState:runtime.localState,provider:'anthropic'});
    const currentProfile=resolveNativeAccountProfile({homeDir,state:currentState,label});
    if(JSON.stringify(currentProfile)!==JSON.stringify(profile)) throw new Error('Claude route changed during login.');
    await ensureClaudeAccountMetadata(runtime.store, { label, identity, policy: metadata.policy });
    metadata = { ...metadata, identity };
    await saveLocalClaudeLogin({ homeDir, label, metadata, environment: runtime.environment, command,
      nativeClaudeBundle: staged.nativeClaudeBundle,
      ...(context.assertClaudeNativeOwnersStoppedImpl ? { assertStopped: context.assertClaudeNativeOwnersStoppedImpl } : {}) });
    // A local proxy setter uses EX and invalidates offline admission. Publish
    // the newly verified route under SH, after enrollment's possible EX bind.
    const cacheGuard=await acquireClaudeAssignmentLock(homeDir,label,{waitForTransition:true});
    try {
      let records=await readClaudeAccountMetadata(runtime.store);
      const confirmed=records.find(item=>item.label===label);
      if(!confirmed || confirmed.identity?.accountUuid!==identity.accountUuid || confirmed.identity?.organizationUuid!==identity.organizationUuid) throw new Error('Claude account changed before login completed.');
      const confirmedState=buildCoordinationView({credentials:[confirmed]},{localState:runtime.localState,provider:'anthropic'});
      if(JSON.stringify(resolveNativeAccountProfile({homeDir,state:confirmedState,label}))!==JSON.stringify(profile)) throw new Error('Claude route changed before login completed.');
      cacheGuard.assertOwned();
      if (getBlockedReason(confirmed.policy?.reauth) || readLocalAccountBlock({ homeDir, provider: 'anthropic', label })) {
        const block = await setRedisAccountBlock(runtime.store, { providers: ['anthropic'], label, reason: '' });
        writeLocalAccountBlock({ homeDir, label, ...block });
        records=await readClaudeAccountMetadata(runtime.store);
      }
      writeJsonFileIfChanged(path.join(homeDir,'.aimgr','claude-account-metadata.json'), {schema:1,environmentBinding:runtime.environment.binding,credentials:records}, {mode:0o600});
      writeClaudeOfflineBinding(homeDir,label,{identity:confirmed.identity,...(confirmed.policy?.egress?{egress:confirmed.policy.egress}:{}),version:confirmed.version});
    } finally {await cacheGuard.release();}
    if (jsonl || opts.json) emit({ type: 'result', ok: true, label, provider: 'anthropic', authority: 'environment-local' });
    else stdout.write(`Claude ${label} is signed in on this machine.\n`);
  } catch (error) {
    if (!jsonl) throw error;
    const stoppedOwner = error.code === 'AIMGR_CLAUDE_LOCAL_LOGIN_REQUIRES_STOPPED_OWNER';
    emit({ type: 'error', ok: false, label, provider: 'anthropic',
      ...(stoppedOwner ? {code:error.code,error:`Stop this account's Claude sessions and background work on this machine, then run aim claude login ${label} again.`} : {error:'Claude local login failed.'}) });
    context.setExitCode(1);
  } finally {
    if (timeout) clearTimeout(timeout);
    input?.removeAllListeners(); input?.close();
    if (stagingHome) fs.rmSync(stagingHome, { recursive: true, force: true });
    if (runtime) await closeRedisRuntime(runtime);
  }
}
