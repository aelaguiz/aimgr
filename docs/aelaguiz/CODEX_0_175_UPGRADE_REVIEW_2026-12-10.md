# Codex 0.175.0: what it sends, and a local test on the M5

December 10, 2026. **Codex 0.175.0 sends nothing new about the person or the machine under our settings, and it passes the same local tests on the M5 as 0.173.0.** It is staged on the M5 and not activated; every machine still runs 0.173.0 (approved December 2). Amir asked to get ready for a Codex release expected with OpenAI's model launch today by testing the newest Codex we don't have installed and reading its source. The source of what follows (0.175 to 0.177.0-alpha.7) was read as well, so the release that comes today needs only a short additional read.

## Candidate

| | Approved today | Candidate |
| --- | --- | --- |
| Release | 0.173.0, `rust-v0.173.0`, commit `fcff6f6317b5` | 0.175.0 (published December 8), `rust-v0.175.0`, commit `e238de1bcd10`; 663 commits, about 168,000 added lines (0.174.0 shipped December 3 between them) |
| Mac package | `@openai/codex@0.173.0-darwin-arm64` | `@openai/codex@0.175.0-darwin-arm64`, integrity `sha512-+v4q0Nr+JAyyqrJGOcQGmJ64Tqcg7FK7bw2XnMNQQ6AGRxwaMUuXi4p9HUjfuC9C31ddnGrfVuiYftQq/QEQ1g==` (matches the registry); same 43-file layout |
| `codex` | `c1b28ffe…3df6f2` | `6cfdeff82cf52e5495ccb87d4a319c212f8e1f547c80eb085fba5845598a28b8`, 279,833,984 bytes |
| `codex-code-mode-host` | `755edf56…3d40` | `11fd2919782f46e83848918fa8acb1850530f74cb944dfa8b4b16132587b153e`, 59,658,864 bytes |
| Signature | OpenAI OpCo, LLC (2DC432GLL2) | Same team; `codesign --verify --strict` passes on both images |

At the time of writing, npm's `alpha` tag is 0.177.0-alpha.7 and no 0.176.0 release exists.

## Source review, 0.173.0 to 0.175.0

The local checkout (`~/workspace/codex`) was fast-forwarded to upstream `main` with tags. Three reviewers (GPT-6.2 Sol, high) each read the tag-to-tag diff through git only, for one area: identity and request metadata; telemetry and diagnostics; remote control, daemons, cloud and background work. Their briefs carried a neutral list of our settings and Seatbelt denials, not our privacy documents. Their findings were then checked against source. A grep of added production Rust for host-identity readers (`IOPlatform`, `ioreg`, `gethostname`, `sysinfo`, `machine-id`, `sw_vers`, `scutil`, `kern.os*`, `hw.model`, `os_info`, `TERM_PROGRAM`, `uname`, `getpwuid`, `whoami::`, `getifaddrs`) found one new reader, the Statsig `os_info` call below.

| Area | Finding | Our coverage |
| --- | --- | --- |
| Installation ID (#65183) | The existing per-home random installation ID, already in every model request's body metadata, is now also sent as the `x-codex-installation-id` header on authenticated Responses requests and WebSocket handshakes to OpenAI | Same value, same destination. Each AIM account home has its own ID, so it links nothing new |
| Statsig feature flags (#63780, #64001, #64016) | New feature-flag fetch that would send the installation ID, locale, OS name and OS version (`os_info`) to `chatgpt.com/backend-api/wham/statsig/bootstrap` or `ab.chatgpt.com/v1/initialize`, refreshed every ten minutes. Release builds carry the client key | Off: `features.statsig_gates` is `default_enabled: false` (still off in 0.177.0-alpha.7). `analytics.enabled=false` would not stop the fetch if it were turned on, only its exposure logging. The vendor Seatbelt already denies the OS-version reads `os_info` uses; the model test logs `os_info::uname: Failed to invoke native uname: EPERM` on both 0.173 and 0.175 |
| Workspace kind (#63545) | TUI composer turns add `workspace_kind` = `project` or `projectless` to model request metadata | Not covered; a two-value label about the thread, not the person or machine |
| Thread start (#65241) | `GET /backend-api/wham/settings/user` (Git attribution setting) now runs when a thread opens rather than at the first turn | Existing request, account's normal credentials |
| Git metadata (#65158) | Repository root, remotes, HEAD and dirty state are refreshed before WebSocket frames | Already sent and accepted in the inventory |
| Command sessions (#64993) | Up to 16 Codex-assigned command-session IDs and their status go into model context, no longer behind an off-by-default feature | Codex-internal IDs, sent to the model only |
| Plugins (#63489) | Signed plugin archives fetch `GET /backend-api/ps/plugins/signing-keys` on a key-cache miss | Existing plugin sync, normal credentials |
| Analytics, OTel, feedback | New fields and events (Guardian, provider error reasons, CLI override key names, catalog lookups, daemon start failures) and an OTLP HTTP exporter for approved destinations (#65070) | `analytics.enabled=false`, `feedback.enabled=false` and the three `none` exporters; names, defaults and gates unchanged. Override-key tracking (#65578) returns early when analytics is off |
| Cloud (#65063, #65586, #65173) | `codex --cloud` and `codex exec --cloud` run a chat on OpenAI's cloud; `codex cloud` and `codex apply` are removed | Only on a typed flag, and Codex itself refuses: our requirements make it stop with "Cloud cannot enforce managed execution requirements" |
| Remote control, daemon, updates | Unchanged entry points | `allow_remote_control=false`, `--no-daemon`, `check_for_update_on_startup=false` |
| Off by default or needs configuration | MCP header-helper environment variables, encrypted context from MCP session-start hooks, plugin-declared hooks, managed gateway enrollment, custom-provider usage reads, rollout traces under `CODEX_ROLLOUT_TRACE_ROOT` | None of Amir's settings enable them |

`-c`/`--config` change (#65357): `-c` is now limited to a frozen list of existing keys, and an unknown key stops Codex from starting where it used to be ignored. Every key AIM passes (`mcp_oauth_credentials_store`) and the keys our briefs pass (`model_reasoning_effort`, `service_tier`, `mcp_servers.*`) are on the list. The help text now marks `-c` deprecated.

Not established: what dependency libraries read under the sandbox beyond the `uname` refusal seen; what OpenAI keeps of any of it. No traffic capture was made.

## Preview: 0.175.0 to 0.177.0-alpha.7

The same three briefs ran on this range (370 commits) so the release expected today needs only its remaining delta read.

- **Nothing new about the person or machine** is sent to OpenAI by default; the three settings above keep their keys and effects.
- **Dot conversations** (#66228): a ChatGPT messaging view in the TUI with presence, read receipts and typing heartbeats. Off (`tui_dots` defaults false).
- **Custom MCP status lines on by default** (#66774): only sends status (thread, working directory, model, usage) to an MCP status-line provider someone has chosen; none is chosen here.
- **Plugin recommendations** (#66742): the existing `GET /ps/plugins/suggested/codex` can be repeated at startup.
- **Terminal resume** (#66383): a compatible terminal receives the process ID, thread ID, executable path and folder. AIM's `-c` turns the reporter off, and it stays on the machine either way.
- **Sidebar file previews** (#66293): files the model opens in the TUI sidebar now use the viewer's access rather than the thread's; still inside the vendor sandbox, and shown locally only.
- **Turn metadata database**: the app server now keeps `turn_metadata_1.sqlite` (present since 0.175, written automatically from 0.177). AIM's Seatbelt already grants every `*.sqlite` in a database root.

## What 0.174 and 0.175 bring

- `codex exec` honors configured approvals and inherits the saved policy when resuming or forking (0.174).
- Reasoning summaries default to Auto in the terminal, and `/status` becomes a tabbed report with live usage and rate limits (0.174).
- `/diff` shows the whole worktree from a subdirectory; local `codex exec` can be interrupted when its output pipe blocks; `--add-dir` survives new local chats (0.175).
- Signed remote plugin archives are verified before extraction (0.174).
- `-c` restricted to known keys, as above (0.175).

Neither adds model access: the model catalog comes from OpenAI with `client_version` in the request, and OpenAI decides per model which client versions see it. Whether today's model needs a newer client is settled by checking the catalog once it ships.

## AIM changes (branch `upgrade/codex-0.175`, `7cab665`)

The config-state and worktree helpers are rebuilt against the official `rust-v0.175.0` archive (SHA-256 `d728fdbd333ac35c8534b280ce9fede3b6bec0482d7e70cb06af31b79bfd2e44`) with Rust 1.99.1 and upstream's patch pins (crossterm moved). Every external package in the trimmed lock is at upstream's version (1,056 external of upstream's 1,519). Two upstream changes needed source edits:

- 0.175 removed `latest_owned_thread_settings` from the app server's resume settings; the helper now calls its replacement, `InitialHistory::resumed_thread_settings`, unchanged.
- The upstream `resume_permissions.rs` the helper compiles verbatim gained a resume-update builder over app-server protocol types. The helper names those crates (already linked through `codex-core`) so the file compiles unchanged; it never calls the builder.

ConfigToml and profile path fields are unchanged, and the skills discovery code (`ext/skills/src/loader/{mod,discovery}.rs`, `exec-server/src/local_file_system.rs`) has no diff. Launch accepts a helper from 0.166, 0.169, 0.173 or 0.175. The helpers built on Mini 7 through `machines run` (config-state `039bc349bfeffee8dfa4b7e8558a30ad45c83c0ce9b3eab65e616f4b97a37529`, 45,919,184 bytes; worktree `5c13c0dfad0ecd9ed339dce0a0433c8ac5b6397a01364659a301e6215ab269a3`, 1,416,784 bytes); their own tests pass (7), as do AIM's Codex privacy tests (36, one skipped).

The bundle takes `codex` and `codex-code-mode-host` from the verified package, the two new helpers, and the six other AIM helpers byte-identical to the active 0.173 fleet bundle (`fleet-codex-87d1ca3`; their sources are unchanged since). Staged as artifact set `167b5b91cf7204ae3c6e85319095f9996258820482b9b998d5ef121f4923c7e8`, not activated; `active.json` still selects `87d1ca3a…`. Its approval record admits these bytes for testing on the M5 only. `aim codex privacy status` pinned to it reports "Codex privacy runtime checks passed. Codex 0.175.0: approved runtime."

## Local test on the M5

Through the branch's `aim` with `AIMGR_CODEX_ARTIFACT_SET` pinned, on account `pro7`, so the resume stayed on the account that made the thread.

| Test | 0.175.0 | 0.173.0 (same check) |
| --- | --- | --- |
| `exec` model turn | Pass | Pass |
| Read a file, run a shell command, call a local stdio MCP tool, write a file | Pass, all three markers in reply and file | |
| `exec resume` of that thread recalls the MCP marker | Pass | |
| HTTP MCP tool (`aimgr-m5` `aim_machine_info`) and Homebrew stdio MCP (`herdr` `list_workspaces`) | Both completed | Both completed |
| Figma `whoami` | Not available on `pro7` | Same |
| Interactive TUI in a Herdr pane: launch, reply, `/quit` | Pass | |

Same on both versions: the four ignored `[features]` keys and the `multi_agent` deprecation warning, and the plugin hook that needs review. 0.175 logs MCP servers that fail to start (circleci, figma, fly, ps-admin) where 0.173 is silent; the servers behave the same. The TUI opens with focus in the Command Center, where single letters are task shortcuts (`a` archive, `x` stop, `n` new, `delete` asks to delete), so text typed before the composer has focus acts on tasks; in this test it opened a new task and one delete prompt, which was cancelled, and no thread was archived, pinned or deleted.

Receipts in the session scratch `codex-175/`: `smoke/results-167b5b91.json`, `smoke/results-87d1ca3a.json`, per-case output, and the six reviewer reports in `review/`.

## Not done

- No machine is switched. A fleet rollout needs Amir's go, the Linux bundle built and checked on the home server, and every machine's bundle in place before the AIM commit reaches main (the December 2 lesson).

## Addendum: 0.176.0, released the same day

OpenAI tagged `rust-v0.176.0` (commit `131c5624e2f3`) at 9:48 Central on December 10. **0.176.0 sends nothing new about the person or the machine under our settings.** Its code is OpenAI's `main` as of December 8 ([#66512](https://github.com/openai/codex/pull/66512)) plus the version number: 244 commits after 0.175.0, every one of them but the version bump inside the 0.177.0-alpha.7 range read above. Its release notes name no model change.

The 127 preview commits that 0.176 lacks were checked for fixes it ships without. None removes a disclosure that reaches OpenAI under our settings: [#66700](https://github.com/openai/codex/pull/66700) drops an MCP catalog-size metric (our metrics exporter is `none`), and [#66517](https://github.com/openai/codex/pull/66517) stops echoing hook-blocked shell and patch arguments, which the model itself wrote, back in model metadata.

| From the preview | In 0.176.0 | Our coverage |
| --- | --- | --- |
| Statsig feature-flag fetch | Yes | Still `default_enabled: false` |
| Dot conversations ([#66228](https://github.com/openai/codex/pull/66228)) | Yes | `tui_dots` still off |
| Terminal resume record ([#66383](https://github.com/openai/codex/pull/66383)) | Yes | AIM's `-c` clears the reporter (`startup_orchestration.rs:306`); local terminal only |
| Sidebar file previews, turn metadata database | Yes | Local display; `*.sqlite` grant covers the database |
| Cloud requirement check relaxed ([#66328](https://github.com/openai/codex/pull/66328)) | Yes | Sandbox and web-search requirements no longer block Cloud. Under AIM Codex still refuses `--cloud` twice over. Tested: it stops at the command line with "--cloud cannot enforce the local config override mcp_oauth_credentials_store", because AIM always passes that `-c`. Behind that, `allow_remote_control` and `check_for_update_on_startup` in our requirements make it refuse with "Cloud cannot enforce managed execution requirements" (`app-server-client/src/cloud_backend/auth.rs:71`) |
| MCP status lines on by default, plugin recommendation refetch, OTel gateway exporter | No | |

Helpers rebuilt against the `rust-v0.176.0` archive (SHA-256 `c7ef2e74ba4e9d05c153cc013369a7c6a44c2baaff72b80770e2172620a93921`) with no source change; upstream's patch pins and toolchain are unchanged from 0.175, and every external package in the trimmed lock is at upstream's version. Built on Mini 7: config-state `241a63a9693339cd4e35f6b6d9e00797dfb497a78a149a99642be7f60d488469` (46,070,224 bytes), worktree `8a3ad4a5fc5fa03774e94b23263cbfa0f329d699d46c7e74c961b92ad7c5039a` (1,416,784 bytes); their 7 tests and AIM's Codex privacy tests (36, one skipped) pass. Branch `upgrade/codex-0.176`, commit `79b79e3`.

### 0.176.0 on the M5

npm published `@openai/codex@0.176.0-darwin-arm64` at 20:03 UTC on December 10. The tarball matches the registry's SHA-512 and has SHA-256 `c9bb2f2eb8be9413151785a33ad59665fb895cbcaff402d2f5c28fe72e07c2b8`; its file list is the same as 0.175's. `codex` (`1f79b78fa59b919b67ad481e587946ae2f41eec32b1dec64bc59e4be406333d1`, 286,138,768 bytes) and `codex-code-mode-host` (`1f391624c1ef8b43c630f4bd2676b9da749a89491655ef038973b8ab06f42420`, 59,679,024 bytes) carry OpenAI's Developer ID signature (team `2DC432GLL2`), which verifies. The bundle is built the same way as 0.175's, with the 0.176 helpers. Staged as artifact set `e5f048c3e4aa5ede756141f3ba92146c628efb84d2d7d5a628ad3ae8c7c80e42`, not activated; `active.json` still selects `87d1ca3a…`. `aim codex privacy status` pinned to it reports "Codex privacy runtime checks passed. Codex 0.176.0: approved runtime."

| Test, account `pro7` | 0.176.0 |
| --- | --- |
| `exec` model turn | Pass |
| Read a file, run a shell command, call a local stdio MCP tool, write a file | Pass |
| `exec resume` of that thread recalls the MCP marker | Pass |
| HTTP MCP tool (`aimgr-m5` `aim_machine_info`) and Homebrew stdio MCP (`herdr` `list_workspaces`) | Both completed |
| `exec --cloud` | Refused before any chat (see the Cloud row above) |
| Interactive TUI in a Herdr pane: launch, reply, `/quit` | Pass; it opened with the message box focused |

The same as 0.175: the four ignored `[features]` keys, the `multi_agent` deprecation warning, the plugin hook that needs review (left untrusted, so it reports "Hook failed") and the Seatbelt denial of `uname`. The interactive screen also lists the `db` (BigQuery Toolbox through `mcp-remote`) and `freecad` MCP servers as failing to start. 0.173, the version every machine runs, shows the identical `db` handshake error ("expect initialized result, but received CallToolResult"), so 0.176 did not cause it.

Receipts in the session scratch `codex-176/`: `smoke/results-e5f048c3.json`, per-case output, `smoke/mcp-176.*` and `smoke/cloud-176.err`.
