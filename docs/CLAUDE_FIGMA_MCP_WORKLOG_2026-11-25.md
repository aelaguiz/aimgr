# Keep Figma MCP signed in across AI Manager’s Claude fleet

One Figma sign-in per machine supplied Figma’s remote MCP tools to independent Claude Code homes. The pilot verified native refresh, a protected AIM launch on Amir’s `amir_team` label, and a second Mac with its own Figma grant. The same Claude Code build also retried a tool call inside a running session after a local MCP fixture rejected the old credential.

## November 25, 2026

Amir wants any managed Claude session to use Figma’s remote MCP with his work account when it needs Figma. BrowserOS `Work` is where the Google sign-in starts. The experiment needs to prove that a new Claude session can use Figma’s tools after the initial sign-in and that a second session can do the same across Claude account boundaries.

- Checked the issue list. The related [Codex MCP storage incident](https://github.com/aelaguiz/aimgr/issues/33) describes a separate client and credential store. No existing issue covered Figma MCP across Claude accounts.
- The working checkout has unrelated local changes and trails `origin/main`. Runtime checks will use the installed launcher and isolated scratch state. Source findings will be checked against the installed version and `origin/main`.
- Figma recommends its remote MCP endpoint for the full tool set. `whoami` verifies the signed-in Figma identity without opening or modifying a file. [Remote setup](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/) · [Figma tools](https://developers.figma.com/docs/figma-mcp-server/tools-and-prompts/)

### First local measurements

- The installed AIM release is `7cbfe6b`, and its approved Claude Code version is `2.1.321`. AIM projects user-scoped MCP definitions from `~/.claude.json` into each managed launch. It points `CLAUDE_CONFIG_DIR` and `CLAUDE_SECURESTORAGE_CONFIG_DIR` at the selected label’s directory. The protected launcher stores native credentials there, including the `claudeAiOauth` and `mcpOAuth` branches. [Installed release source](https://github.com/aelaguiz/aimgr/blob/7cbfe6b88fa8260467678bd99b10f730a2a8a8fa/bin/aimgr.js) · [Claude settings](https://code.claude.com/docs/en/settings)
- On this Mac, all 24 of the 67 Claude labels that AIM’s read-only inventory marked credential-ready had a Figma discovery record with an empty access token and no refresh token. Across all 67 local label directories, 56 had discovery only, 7 had an unexpired access token and a refresh token, and 4 had no Figma OAuth record. Every token-bearing Figma record was on a Claude label outside that ready group. These counts describe the local files and AIM’s cached Claude status on November 25. Figma had yet to validate those seven grants.
- The inspected native user and managed label config files contained no direct Figma server definition. OAuth discovery records and server registration need separate checks. This session’s Figma connector returned Amir’s work identity via `whoami`.
- BrowserOS target verified as `Work` (`Default`). The login pilot will use a fresh Claude home and a read-only Figma call.
- A read-only `mcp get figma` under the existing `ads_funcountry` enrollment returned `No MCP server named "figma"`. It used the existing Claude authorization to discover configured connectors and made no model request. Amir clarified that any live Claude-account test should use his own Claude account. The remaining tests use isolated homes without Anthropic account credentials or model requests.

### First Figma authorization

- Claude Code’s `mcp login figma --no-browser` printed a Figma authorization URL and listened on localhost. BrowserOS `Work` (`Default`), page 859, opened Figma’s consent screen. The existing Work login carried through to Figma, and Figma redirected back to the waiting CLI. BrowserOS never visited a Claude sign-in page.
- The CLI reported authentication success. A fresh process reported `Needs authentication`, and the scratch credentials file contained OAuth discovery only. macOS showed Keychain popups during this experiment. The scratch command lacked AIM’s approved file-storage shim, so this attempt did not prove persistence. The retry uses the shim and prevents execution of the underlying macOS Keychain command.

### One Figma grant, two new Claude homes

- Reused BrowserOS `Work` page 859 for Figma consent in a clean, file-backed Claude home. The same Claude build used AIM’s installed security shim and macOS sandbox rules that block the Keychain command. The CLI saved a Figma access token with a 90-day lifetime and a refresh token. A fresh `mcp get figma` process reported `Connected`.
- The control Claude home had the same direct Figma server registered and reported `Needs authentication`. Two independent Claude homes then connected concurrently without browser sign-in. Both used Claude Code’s `headersHelper` to read the current access token from the file-backed owner when connecting to the exact Figma endpoint. The two homes held no Anthropic credentials or Figma refresh tokens. [Anthropic’s dynamic header documentation](https://code.claude.com/docs/en/mcp#use-dynamic-headers-for-custom-authentication)
- A full Claude session in the control home initially skipped Figma because `mcp-needs-auth-cache.json` still held the earlier failed connection. A CLI `mcp get` health check could connect while the full session skipped it. Removing the `figma` entry in that scratch cache let the session connect on its next start.
- Two fresh Claude sessions each loaded 51 Figma MCP tools, including `get_design_context`, `use_figma`, and `whoami`. Each called the real Figma `whoami` tool and returned the expected work identity. A loopback model fixture requested the tool and checked the result in memory. The sessions made no Anthropic model calls and touched no Figma files.
- Set the access-token expiry hint in the scratch owner’s local credential file to one minute in the past. A new native `mcp get figma` process refreshed it through Figma and persisted a different access token with another 90 days of local validity. The refresh token stayed the same in this exchange. Both independent sessions then passed `whoami` again with the refreshed token and no browser interaction. This tested refresh on a new connection. An already-open session reconnecting after a rejected request remains unverified on the approved build.

### Next fleet experiment

1. Give Figma one dedicated, file-backed OAuth owner per machine. Run the Figma consent flow from BrowserOS `Work` and use the CLI’s callback prompt when the machine is remote. Let that owner serialize native refresh and hand the current access token to the approved Figma endpoint through `headersHelper`. This uses one sign-in per machine and keeps Figma refresh credentials out of the label homes and Redis.
2. Add the remote Figma definition to AIM’s existing MCP configuration projection for the intended Claude labels. Check for an existing direct Figma registration or plugin before changing which server a session sees. During enrollment, clear an obsolete Figma-only authentication cache entry where it would skip the new connection.
3. Verify `whoami` through a normal, approved AIM launch on Amir’s own Claude label and verify availability on a second machine. Verify reconnect after expiry in a running session. When Figma needs new consent, report the MCP auth error in the Figma workflow so a session can recover it. BrowserOS is the Figma sign-in surface.

The initial pilot used isolated homes. Its BrowserOS consent tab and local pilot credential files were removed after the tests. The follow-up below covers launch through the AIM supervisor, a second machine, and reconnect in an open session. Live Claude use of Figma sends tool results to the Claude account serving that turn.

### Follow-up checks on Mini 3 and Mini 5

- Amir authorized the three remaining checks. AIM reported `amir_team` ready on Mini 3, with the approved Claude Code 2.1.321 runtime and protected mode. Mini 5 has the same approved build. Use Mini 3 for the normal launch on Amir’s label and Mini 5 for an independent Figma authorization and connection. BrowserOS `Work` handles Figma consent for both. The test passes the Figma definition per launch.
- BrowserOS `Work` (`Default`), pages 873 and 874, completed separate Figma authorizations over loopback SSH forwards to Mini 3 and Mini 5. Each machine saved its own file-backed Figma grant. An isolated Claude home on each machine reported `Connected` through the local access-token helper. The BrowserOS tabs closed after both grants were verified.
- Mini 3 passed the live check through `aim claude run amir_team`. The protected launcher loaded the per-run Figma MCP configuration. The session reported the server connected, made one read-only `whoami` call, and received the expected work identity. This was the only live Anthropic model test in the follow-up.
- Mini 5 passed `whoami` against Figma with its independently authorized grant. This test used a fresh Claude home and a loopback model fixture. Both machines could use their grants after the two sign-ins.
- On Mini 5, one Claude Code 2.1.321 process made a tool call in each of two turns. A loopback MCP fixture accepted the first call, rotated its credential between turns, and returned one HTTP 401 when the second call arrived with the old credential. Claude invoked `headersHelper` again, loaded the new credential, and retried successfully in the same process. This exercised the native reconnect behavior with a controlled rejection. The earlier expiry test exercised refresh against Figma itself.
- These results support a per-machine Figma grant, with one process responsible for refresh and the existing AIM MCP projection supplying the server and its access-token helper. An expired stored grant and a stale local `figma` needs-auth entry are separate failure modes. The pilot used per-run configuration. The test credential files and SSH forwards were removed after verification. A fleet rollout would need to install the shared configuration and enroll the intended machines.

### Durable implementation and rollout

- In the feature worktree, wrote the rollout plan and opened [issue #43](https://github.com/aelaguiz/aimgr/issues/43). New managed Claude launches receive the official remote server as `figma-work` when the machine has a verified grant. Existing strict MCP settings and assigned proxy routes stay in scope for the launch decisions.
- Found no general AIM auth maintainer on the pilot Mac or the Linux home server. The implementation installs a Figma-specific launchd or systemd user timer on enrollment. It checks locally every 15 minutes and invokes native refresh within 24 hours of expiry. The job uses the installed AIM wrapper so future releases take effect without reinstalling the job.
- The original workspace has unrelated changes. Release work is in the feature worktree based on main at `3cede8e`. Keep private machine evidence and account details in this work log.
- Mini 3 candidate completed Figma consent in BrowserOS `Work` (`Default`, tab 879). The CLI verified `amir@fun.country`. Native renewal moved the measured expiration from February 23, 2027 at 16:26:37 UTC to 16:26:56 UTC, and a second live Figma identity check passed. The consent tab closed after the CLI confirmed the grant.
- A normal candidate launch on Mini 3 using only Amir’s `amir_team` Claude label reported `figma-work` connected and returned the intended work identity from one actual `whoami` call. BrowserOS opened only Figma consent during rollout.
- All five focused Figma tests and both README checks passed. The candidate full suite encountered five proxy fixture failures. The same two fixture files reproduced the same five failures under the pre-change release `3cede8e`. The errors concern local SOCKS transport tests.
- [PR #44](https://github.com/aelaguiz/aimgr/pull/44) merged at 16:29 UTC as `283fd7f`. Started AIM-only devcluster convergence across the 11 configured hosts. Using existing devcluster sync jobs where one was already running.

### Fleet acceptance

- BrowserOS `Work` (`Default`) consent completed in tabs 883–886 (Mini 1, M3 Max, M3 36 GB, Studio), 889–891 (Mini 5, Mini 4, home server), and 892–894 (M5, old M1, Mini 2). Closed those tabs after each CLI confirmed the grant. Including the Mini 3 canary, that was one distinct Figma authorization for each host. The same browser session completed each consent without any Claude browser sign-in.
- Verified the installed `283fd7f56fcd` wrapper, live Figma `whoami` matching the work identity, and the renewal job on all 11 configured hosts. The Air had no AIM fleet installation.
- On the Linux home server, the installed timer was enabled and active, its service ran successfully, and a forced renewal preserved live access. The host has systemd user lingering enabled. On Mini 3, installed the scheduler through AIM after promoting the candidate grant, then verified its first run.
- On Mini 5, the installed release started a second normal managed Claude session, again only on `amir_team`. It reported `figma-work` connected, called `whoami`, and received the expected identity. Both normal sessions used Figma directly from Claude. The new release does not inject the work grant in launches with an assigned Claude proxy or explicit strict MCP settings.

| Host | Figma access expiry after live verification (UTC) | Renewal job |
| --- | --- | --- |
| mini-3 | 2027-02-23T16:26:56.020Z | launchd loaded. First run exit 0. 900-second interval. |
| mini-5 | 2027-02-23T16:30:52.761Z | launchd loaded. First run exit 0. 900-second interval. |
| m5 | 2027-02-23T16:31:40.484Z | launchd loaded. First run exit 0. 900-second interval. |
| mini-1 | 2027-02-23T16:30:09.602Z | launchd loaded. First run exit 0. 900-second interval. |
| mini-2 | 2027-02-23T16:31:40.757Z | launchd loaded. First run exit 0. 900-second interval. |
| mini-4 | 2027-02-23T16:30:52.452Z | launchd loaded. First run exit 0. 900-second interval. |
| m3-max | 2027-02-23T16:30:09.238Z | launchd loaded. First run exit 0. 900-second interval. |
| m3-36gb | 2027-02-23T16:30:09.701Z | launchd loaded. First run exit 0. 900-second interval. |
| studio | 2027-02-23T16:30:09.307Z | launchd loaded. First run exit 0. 900-second interval. |
| old-m1 | 2027-02-23T16:31:40.846Z | launchd loaded. First run exit 0. 900-second interval. |
| home | 2027-02-23T16:31:12.329Z | systemd timer enabled and active. Service exit 0. |
