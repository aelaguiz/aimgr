# Codex 0.173.0 and Claude 2.1.334: what an upgrade brings and what it sends

December 2, 2026. **Neither release sends anything new about the person, machine or account under our settings, both pass local tests on the M5, and both are worth installing.** Both are staged on the M5 without activation; every machine checked (M5, M3 Max, Studio, M3 36 GB) still runs the approved Claude 2.1.321 (installed November 9) and Codex 0.169.0 (installed November 17). Amir asked whether we were behind, what an upgrade would bring, and, for Codex, for a read of the source for new privacy leaks.

## Candidates

| | Approved today | Candidate |
| --- | --- | --- |
| Codex | 0.169.0, `rust-v0.169.0`, commit `d32063f96c2d` | 0.173.0 (npm `latest`, December 2), `rust-v0.173.0`, commit `fcff6f6317b5`; 560 commits, about 172,000 added lines |
| Claude | 2.1.321, darwin-arm64 SHA-256 `abc9feee…7cd3c` | 2.1.334 (`latest`, December 1; `stable` is 2.1.331), commit `7b0da60fc41d`, darwin-arm64 SHA-256 `99400f510692e6ff7ce1a5b816c2e88ad5ac8f67e4aac6dfca57d3ac6f6a127d`, 401,383,040 bytes (matches the official manifest), signed by Anthropic PBC (Q6L2SF6YDW), `codesign --verify --strict` passes |

Neither upgrade brings model access we lack: Codex 0.169 already receives GPT-6.2 Sol and Astra from OpenAI's catalog, and Claude 2.1.321 already runs Opus 5.5 and Fable 5.2.

## Codex 0.169.0 to 0.173.0: source review

The local checkout (`~/workspace/codex`, tracking `openai/codex`) was fast-forwarded to upstream `main` and its tags fetched. Three reviewers (GPT-6.2 Sol, high) each read the tag-to-tag diff through git only, for one area: identity and request metadata; telemetry and diagnostics; remote control, daemons, cloud and background processes. Their briefs carried a neutral checklist of our settings, not our privacy documents. Their flagged items were then checked against source and this repository's [privacy inventory](../AI_APP_PRIVACY_INVENTORY.md). A separate grep of added production Rust for host-identity readers (`IOPlatform`, `ioreg`, `gethostname`, `sysinfo`, `machine-id`, `sw_vers`, `scutil`, `kern.os*`, `hw.model`, `os_info`, `TERM_PROGRAM`, `uname`, `getpwuid`, `whoami::`) found only the moved voice-name reader below, a home-directory path helper, and a local Herdr terminal probe.

| Area | Finding | Our coverage |
| --- | --- | --- |
| Host identity (hostname, hardware UUID or serial, MAC, machine-id, OS release, terminal version) | No new reader | Existing Seatbelt denials and terminal-variable stripping |
| Analytics, Statsig, OTel, feedback | New events and fields (dictation use, exec timing, subagent lifecycle, native USD cost, MCP OAuth lock timing, critical-path reasons, Guardian origin), a host-pluggable analytics transport and refreshable OTLP headers | `analytics.enabled=false`, `feedback.enabled=false` and the three `none` exporters; their names and defaults are unchanged, and auth rebinding and OTel reload keep them in force |
| Remote control | `/rc` and `/remote` screens added (#62121) | `allow_remote_control=false` still covers every entry to the hosted relay; `--no-daemon` keeps the TUI from starting or attaching a daemon |
| Daemon updates | New managed `features.daemon_updates` (default true) gates daemon update work (#62690) | `--no-daemon`: AIM never starts or attaches a daemon, so the daemon updater does not run |
| Git metadata in model requests (#61488, #61939, #62437) | Repository root, HEAD, remote URLs and dirty state are now kept when the Git lookup is slow, and whole remote URLs are fitted into oversized metadata | Already sent in 0.169 and listed as an accepted channel in the inventory; no new field |
| Plugin recommendations and installed-plugin sync (#61374, #61387, #62610, #61865) | The existing `GET /backend-api/ps/plugins/suggested/codex` is refetched after tooling changes; a conflicting local receipt can cause one more package download | Existing requests with the account's normal credentials; no new identifier |
| Account change (#62274, #62496, #62585, #62614) | Can start the existing managed-config bundle fetch again under the new account | Same request the process makes at startup |
| Voice (#61172) | Starting a voice call sends the first word of the Mac account's full name (username as fallback) in the realtime instructions. The reader (`whoami::realname`) is already in 0.169 (`core/src/realtime_prompt.rs`); 0.170 moved it and connected it to the TUI's WebRTC voice call | Not covered. Only on a deliberate voice start. `in_app_voice` has no reader and `realtime_conversation` is a retired key, so no setting disables voice. Now recorded in the inventory |
| Off by default and unused here | Cloud conversations and titles, Guardian V2/V3 evidence, restored-history prewarm, connector passthrough, custom MCP status lines, SPIFFE, enterprise MCP ID-token exchange, remote executors, config-server OAuth discovery (only with a configured `[config_server]`) | Not enabled by any of Amir's settings |
| Explicit commands | `codex exec --remote`, `codex exec-server --listen`, Portals SSH tunnel changes, Bedrock selection | Deliberate use only; outside `allow_remote_control` |

Two reviewers labelled the Git-metadata, plugin and account-change items "new leak"; on checking, each is an existing flow carrying data the inventory already accepts, sent in more cases. Herdr detection (#61919) is a local Kitty-graphics probe for image previews; Herdr-aware clipboard handling already existed in 0.169.

Not established: the live Guardian policy OpenAI's catalog supplies, and whether every new local diagnostic log excludes sensitive content. No traffic capture was made and no Codex code ran.

## Claude 2.1.321 to 2.1.334: binary comparison

Strings from the approved 2.1.321 vendor image and the 2.1.334 download were compared without executing either (`static-diff-321-334.json` method as on November 9). All 42 environment variables and settings AIM relies on are still present. The `claude doctor` footer AIM's validator matches (`src/privacy/claude-settings-validator.js`) now ends "…in a Claude Code session on this machine.", so the validator needs to accept the new wording before 2.1.334 can launch.

References to hardware identity rose: `IOPlatformUUID` 2 to 4, `ioreg` 2 to 5, `machineId` 7 to 21, `SystemVersion.plist` 2 to 7. Each new use was read in context:

| New code | What it does | Our coverage |
| --- | --- | --- |
| Device-hooks consent | Runs `/usr/sbin/ioreg -rd1 -c IOPlatformExpertDevice`, hashes the IOPlatformUUID, and stores it with the hostname in `<config>/state/device-hooks-consent.json` so a consent to run hooks for cloud sessions is bound to this Mac. Called only when a consent decision is checked or written | Part of the cloud-session device-hooks feature, which runs only with Remote Control or cloud attach. **Gap:** the vendor Seatbelt denies IOKit reads only inside the vendor process; programs it executes drop the policy (deliberate since November 3), so this `ioreg` would read the real UUID. Denying vendor execution of `/usr/sbin/ioreg`, as for `/usr/bin/sw_vers`, closes it |
| Remote Control bridge registration | `getOrCreateRemoteControlMachineId`, machine name, branch, git remote URL, a host profile of installed tools (Xcode, Python, CUDA and others, gated by flag `tengu_bridge_host_profile`, default off) and a device UUID go to Anthropic when the bridge registers | Remote Control off (AIM's launch check requires the policy receipt) |
| OTel resource host attributes | `host.name` and `host.id` (ioreg on macOS, machine-id on Linux) behind `OTEL_RESOURCE_INCLUDE_HOST`, default off | Telemetry and OTel off |
| Bun runtime | More copies of the runtime's own `SystemVersion.plist` reader | Vendor read of that file is denied |

Changelog items that add automatic requests with the account's normal credentials and no new identifier: subagent progress summaries by the small model even with telemetry off (2.1.328; `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES=1` stops them), and a per-model settings fetch before the first subagent (2.1.327).

## What each upgrade brings

**Claude 2.1.334**, for many sessions per machine:

- Settings lost when several Claude processes save at once, and `~/.claude.json` reset to defaults after a file lock or network stall (2.1.329, 2.1.330, 2.1.332).
- Shells left running on a full CPU core after Claude exits, and idle background sessions never retired, left running for days (2.1.333).
- Runaway memory and freezes when a hook, MCP server or status line floods output; MCP calls hanging up to 30 minutes; the first prompt waiting up to 10 minutes on a slow `git status` (2.1.329 to 2.1.334).
- Resumed sessions losing turns after a crash or kill; `ExitWorktree` deleting a worktree another session was using; resuming a worktree dropping an unpushed commit (2.1.325 to 2.1.334).
- Lower memory per session (2.1.332, 2.1.333).

Behavior change: with telemetry off, auto-compact on 1M-context models moves to about 400K tokens at once (2.1.334). `autoCompactWindow` sets it back.

**Codex 0.173.0:**

- Terminal fixes: a mouse scroll split across reads no longer types stray characters into the prompt, the caret stops jumping, redraws stop using stale terminal sizes (0.171).
- Optional MCP servers start on first use instead of at launch (0.172), connections are shared across chats in a session, and completed MCP results are released from memory (0.173).
- Provider errors show as they arrive and name the spend limit reached (0.172); stalled WebSocket uploads recover (0.173); `codex exec resume` restores saved sandbox permissions and working directory (0.172); interrupting a parent keeps child agents' queued replies (0.172).
- Visible change: the TUI workspace sidebar (document and image previews, subagent transcripts) is on by default (0.171).

## Claude 2.1.334 local test on the M5

Amir approved testing both releases on the M5 with nobody switched over until they pass (December 2: "yes"). Branch `upgrade/claude-2.1.334-codex-0.173`:

- `ccb402c` denies the vendor executing `/usr/sbin/ioreg` beside `/usr/bin/sw_vers`, and accepts 2.1.334's doctor footer ("… in a Claude Code session on this machine.") beside 2.1.321's.
- `16b0ac5` lets the managed-policy doctor pass skip the "API connectivity" section 2.1.331 added before the settings notices. The first launch attempt was refused because that section's "- " lines sat where only settings notices used to appear. The section runs from its heading to its blank line; any other "- " line before Remote Control still refuses, and a test covers a settings notice placed after the new section. The real 2.1.334 doctor output passes both the managed-policy and ordinary checks.

The bundle is the verified vendor binary, a launcher built from `ccb402c`'s source (`/usr/bin/clang -O2 -Wall -Wextra -Werror`, ad hoc signed with the hardened runtime; launcher SHA-256 `f76e18c645bcc33a720d78781cba2d8f039cced62969a8ff5566855bad772328`), and the unchanged security adapter (`e6fa974b…`). Rebuilding the unchanged launcher source on this M5 gives 36,528 bytes, the same as the new one, against 54,528 for the installed launcher, so the size difference is this machine's SDK (26.2), not the change. `install-claude-runtime.py` staged it as artifact set `7543f60b7f442523c8b1f6d8cde4023a8e6526291a45b26e5046f2e8cb9c2302` without activation; `active.json` still selects `2d03cd27…` (2.1.321). The bundle folder is outside `~/.local/share/aimgr/runtime-bundles`, so a release install cannot pick it up.

Tests ran through the branch's `aim`, pinned with `AIMGR_CLAUDE_ARTIFACT_SET` and the artifact on `PATH`. `amir_elaguizy` and `claude_seat_12_cratejoy` were at their weekly limits, so the account cases ran on `exec_head_of_growth_cratejoy`, the account the automatic Opus pick chose. Every transcript records version 2.1.334.

| Test | Result |
| --- | --- |
| Automatic `aim claude run opus` | Pass |
| Model turn (`-p`, Sonnet) | Pass |
| Read, Bash, project skill, local stdio MCP tool, Write | Pass, all four markers in reply and file |
| Resume of that session recalls the MCP marker | Pass, same account |
| `aim claude run` started from inside a 2.1.334 session | Pass |
| Interactive session in a Herdr pane: folder trust, reply, `/exit` | Pass. Trust still starts on "No, exit" |
| Vendor launching `ioreg` directly (as an MCP server command) | Refused with EPERM on 2.1.334; on today's 2.1.321 bundle `ioreg` starts. `sw_vers` is refused on both, and an ordinary node MCP server connects on both |
| `ioreg` from the Bash tool | Works (finds the `IOPlatformUUID` line): tools are unaffected |

Seen in the interactive session: 2.1.334 announces auto mode as the default permission mode, and compaction near 400K tokens. AIM's Opus, Fable and Sonnet presets, resumes and routines pass `--dangerously-skip-permissions`, so only a launch that names an account without a preset starts in auto mode.

Receipts: `results-7543f60b.json` and per-case output in the session scratch `claude-334/smoke/`; debug logs of the `ioreg` probe under `exec_head_of_growth_cratejoy`'s `.claude/debug/` (`fe43c296…` on 2.1.334, `1e72d0da…` on 2.1.321).

## Codex 0.173.0 local test on the M5

`b5118c0` rebuilds the config-state and worktree helpers against rust-v0.173.0 (archive SHA-256 `752ec1791e3303173fcd7d144a6fe22d7a6a63e1905bbed0f8d6a65749ad849e`) with upstream's patch pins and Rust 1.99.1. Every external package in the trimmed lock is at upstream's version (1,151 of upstream's 1,502). The only source change beyond revision strings is `included_thread_ids: None` in three thread-list queries, a field 0.173 added. ConfigToml and profile path fields are unchanged, and skills discovery keeps its bounds. Launch accepts helpers from 0.166, 0.169 or 0.173. The worktree helper shrank from 6.8 MB to 1.4 MB because `codex-protocol` now depends on the small `codex-execpolicy-rules` crate instead of the full policy engine (upstream #62615). The build ran on the M5, against Amir's standing rule that Rust builds stay off his main laptop (October 27); later builds go through `machines run`.

The bundle takes `codex` (`c1b28ffe0db1902e6b4e0c8c7df8c028cd0f4509e248ed13e0008bd3923df6f2`) and `codex-code-mode-host` (`755edf56bbeae75078388b6d23bd4bf9520ae200b26a1f73116d02a98f1b3d40`) from `@openai/codex@0.173.0-darwin-arm64` (integrity `sha512-9Xiqrm1bVDOBQUfJudKTVQZDVZeCtiDUuShI0donyHGffi6aGMZZsf/FnSkvLyg6sL5SoVCBXpQ4dKremESHPw==`, matches the registry; both images pass `codesign --verify --strict`, team 2DC432GLL2; the package's 43-file layout is unchanged from 0.169), the two new helpers, and the six other AIM helpers byte-identical to the 0.169 fleet bundle (their Mac sources are unchanged since). Staged as artifact set `d6a58edc305ed5c1ae75c097f0ddcc1ce7c55b56fc264bb608e242f9a4bf8260`, not activated; `aim codex privacy status` pinned to it reports the runtime checks passed.

Tests ran through the branch's `aim` with `AIMGR_CODEX_ARTIFACT_SET` pinned, on account `pro7` throughout, so the resume stayed on the account that made the thread.

| Test | 0.173.0 | 0.169.0 (same account, same check) |
| --- | --- | --- |
| `exec` model turn | Pass | |
| Read a file, run a shell command, write a file | Pass | |
| HTTP MCP tool (`aimgr-m5` `aim_machine_info`) | Completed | Completed |
| Local (stdio) MCP servers from Homebrew (a node test server, mobile-mcp, herdr) | Fail: "Operation not permitted"; answer after `608644e` | Same, before and after |
| `exec resume` of the tools thread recalls the file marker | Pass | |
| Interactive TUI in a Herdr pane: launch, reply, `/quit` | Pass | |

Homebrew-installed MCP servers failed in every AIM-launched Codex session on the Mac, on 0.169 as well, because the vendor could not read `/opt/homebrew/bin` or the Cellar files its links point to. `608644e` on main fixes it for both versions ([#69](https://github.com/aelaguiz/aimgr/issues/69)); the inventory's PATH entry records the new grants. In the same runs, ps-admin-staging and ps-admin-production lacked their token variables in the test shell, and fly's OAuth token had expired; neither is a launch problem. Also unchanged between versions: the i-have-adhd plugin's hook shows as changed and needing review, since the plugin updated after it was approved (the legacy `reject-gpt54.py` hooks were removed from all ten machines on December 2 at Amir's word); and both versions warn that four `[features]` keys are ignored and `multi_agent` is deprecated. 0.173's interactive start opens on the new agent command center after Escape.

Receipts: `results-d6a58edc.json`, `results-df825569.json` and per-case output in the session scratch `codex-173/smoke/`.

## Fleet rollout

Amir approved the rollout to every machine on December 2, 2026 ("go"), keeping Claude's new auto-compact point near 400K tokens. The AIM changes reach every machine through main, and accept both the old and new runtimes, so no machine breaks between its AIM update and its runtime switch. The Mac bundles carry the exact vendor and helper bytes tested above; only their policy and approval records name the fleet scope and the merged revision, which gives them new artifact sets beside the M5's test sets. The Linux bundles are built and checked on the home server, the only Linux machine. A machine switches when its release install finds the approved bundle in `~/.local/share/aimgr/runtime-bundles`; running Mac sessions keep the runtime they started on. 
| Machine | Claude | Codex | How it switched |
| --- | --- | --- | --- |
| Mini 2 | 2.1.334 (`f635fbd6…`) | 0.173.0 (`87d1ca3a…`) | First; a real Opus turn and a Codex shell command afterwards |
| M3 Max, M3 36 GB, Studio, Mini 1, Mini 3, Mini 5 | 2.1.334 | 0.173.0 | Release install run by hand after the bundles arrived |
| M5 | 2.1.334 | 0.173.0 | Its release install ran before the bundles arrived; run again |
| Mini 4, Old M1 | 2.1.334 | 0.173.0 | See below |
| Home server (Linux) | 2.1.321, with 2.1.334 (`4687c0c5…`) staged and tested | 0.173.0 (`92a2a1ba…`) | See below |

Every Mac passes `check-install.sh` and reports both versions from a clean login shell.

**Mini 4 and Old M1 lost Codex for about 20 minutes (18:05 to about 18:25 Central).** Devcluster tried to install `9c149c3` there while the bundles were still copying, so its Claude activation found a half-copied bundle and failed, and it went back to `608644e`. By then Codex 0.173 was active, and `608644e` does not accept the 0.173 helper, so every `aim codex run` failed with "Codex returned an invalid native input inventory" (the machine steward on Mini 5 reported it); Claude 2.1.334 would have failed its check the same way. Running the install by hand fixed both, but devcluster's two-minute runs kept reinstalling `608644e` because it waits an hour before retrying a failed commit. Clearing that failed-install record (the same fields devcluster's fixer clears) and running its `aimgr` step put both on `9c149c3` with its check passing; a real Codex launch then worked on each. Lesson for the next rollout: put every machine's bundles in place before the AIM commit reaches main.

**Home server.** The Linux bundles were built and tested there: Claude 2.1.334 is the official linux-x64 binary (manifest checksum checked) with the unchanged launcher and settings validator of `fleet-claude-321-linux`; Codex 0.173.0 is the official linux-x64 package (registry integrity checked) with config-state and worktree helpers built there from `9c149c3` (glibc 2.39) and the other helpers unchanged from `fleet-codex-f04bd64e`. Its Linux launcher was built from the source before `b79bbdb`, which only moved the profile cleanup into a shared header. A pinned Claude turn ran a shell command on Opus 5.5; a pinned Codex turn read a file and ran a shell command. Codex switched through the release install (the checkout's own `node_modules` lacks `toml-eslint-parser`, so the policy step must run from the release). Claude cannot switch on Linux until every Claude session there has ended, because activation unloads the old AppArmor profiles: a three-day `boss` session in `~/workspace/rustai`, an eight-day `iphone_se_3` session and the login keeper are running. The bundle waits in `~/aimgr-0173-linux-pkg/fleet-claude-334-linux` and goes into `runtime-bundles` when those end.

**Codex would not start from a folder other than its `-C` folder (reported December 3, fixed 06:32 to about 06:50 Central).** The machine steward on Mini 5 and the core dev tech lead on the Studio reported that `aim codex run ... -C <checkout>` panicked with "provider auth cwd must resolve: Operation not permitted". The trigger is the start folder, not Git: starting in `~` or in a work folder with `-C` pointing elsewhere panics, and starting inside the `-C` folder works. The shared Codex settings (devcluster's `codex-config`, copied from the M5) have carried a `refuseless` model provider whose `auth` command names no `cwd` since at least November 17. When Codex looks for settings it ignores, it reads the whole config again without a base folder, so it fills that missing `cwd` from the process's current folder. The Mac sandbox grants only metadata on folders above the granted roots and nothing on others, and macOS `getcwd` needs to read the folder itself, so the lookup fails and Codex panics (`codex_config::strict_config::ignored_config_warning` → `default_provider_auth_cwd`). This is not the upgrade: Codex 0.169 under the AIM release from before December 2 panics the same way, and an offline test with all network blocked showed that the removed `reject-gpt54` hook block did not hide the panic before. The fix gives that `auth` table an explicit `cwd = "{{home}}"` on the M5. Devcluster published it and every machine pulled it. The steward's failing case on Mini 5 and a start from a plain work folder on the M5 now answer. Linux is not affected, because its `getcwd` needs no read access to the folder. A provider `auth` table added later without a `cwd` brings the panic back for starts outside `-C`.

Not rolled out: Codex's `features.daemon_updates` requirement, since AIM's `--no-daemon` already keeps the daemon updater from running.
