# AIM worklist

Open development work is tracked in [GitHub Issues](https://github.com/aelaguiz/aimgr/issues). This worklist is the repository's index across privacy and future development. Each linked issue owns its scope, discussion, acceptance criteria and current status.

## Current work

- **[Stop a stuck delete from locking an account](https://github.com/aelaguiz/aimgr/issues/114).** Cleaning up files from earlier Claude launches runs in a separate process with a two-second limit, so a delete that never returns can't keep new sessions off the account. [The check](test/privacy/claude-maintenance-stuck-delete.test.js) blocks that delete in a real maintenance run.

- **[Remove OpenClaw sync](https://github.com/aelaguiz/aimgr/issues/112).** AI Manager leaves OpenClaw models, sessions and login files alone.

- **[Default to Opus 5.6 across AI Manager](https://github.com/aelaguiz/aimgr/issues/110).** Personal, Poker Skill and Cratejoy launches share the same Claude Code defaults. Explicit model IDs remain available.

- **[Record one-shot Claude helpers in Token Usage](https://pods.fun.country/#/thing/ST-21323).** `aim claude run -- -p --model opus --effort medium` picks a subscription and records the native launch through the ordinary supervisor. The caller keeps control of permission flags. [CLI checks](test/cli/claude-route-selection.test.js) cover the three model aliases and an exhausted pool. Manual Claude and Codex routine dispatches preserve a verified initiating session in their private receipt before Herdr starts the worker, using the existing local-process and SSH command bindings. A staged Claude account transfer keeps the original session ID in its local launch record even when native options end at `--`. [Launch checks](test/launch-evidence.test.js) distinguish a transfer from resuming the same session.

- **[Give Pod Base's message to a Codex seat in the turn it arrives](test/privacy/codex-prompt-hook.test.js).** A seat started with `POD_CODEX_PROMPT_HOOK` and no hook-carrying plugin on (managed Work today) runs that one prompt hook and no other, so the agent reads the original words, files and reply route without a lookup command. Without the variable, on an older AIM or Codex version, or when anything else on the machine or project defines hooks, the seat keeps every hook off.

- **[Reuse unchanged release dependencies](test/scripts/release-install.test.py).** The installer uses a private APFS clone on macOS and hard links to verified read-only files on Linux ([fleet disk work](https://pods.fun.country/#/thing/I-1574)). It falls back to a clean npm install when they change or cloning is unavailable.
- **[Share disk blocks in a moved session's staged copy](src/io/shared-copy.js).** On macOS the copy AI Manager makes when a Claude session changes accounts starts as an APFS clone, and only the 4 KB blocks that differ are written. Short rows are padded with spaces to stay in line with the source. The copy written on exit stays a plain full write, because a clone keeps the creation time that token counting reads. Staging a fork also clears copies whose launcher was killed ([checks](test/claude/claude-sessions.test.js)).

- **[Count a weekly usage increase once](test/status/pool-pace.test.js).** A drop and recovery before the weekly reset used to inflate both pace readings. Each window now counts only new cumulative usage, with a fresh baseline when the week resets.

- **[Keep the verified Codex login for assigned Pod Base work](test/cli/codex-work.test.js).** A member signed in before separate member directories existed can use the same local login for assigned and interactive work. A signed-out member stays signed out.

- **[Stop repeated MCP startup during active Codex turns](test/privacy/codex-account-state.test.js).** Each account syncs its remote plugin list independently so it cannot remove another account’s plugins.

- **[Recover Codex launches when a file replaces the settings link](test/privacy/codex-native-invocation.test.js).** The launcher preserves the original file and restores shared settings for the default configuration and named profiles.

- **[Choose which installed skills a Codex launch can use](https://github.com/aelaguiz/aimgr/issues/99).** A workspace can hide retired skills for one invocation while the account keeps its usual choices elsewhere. Pod Base also supplies the skill list for direct [Codex](test/codex/resume-fresh.test.js), [Claude](test/cli/claude-route-selection.test.js) and [Antigravity](test/cli/agy.test.js) sessions in a marked pod directory.

- **[Codex sessions print "settings reload failed: Lock file is already being held" when many run on one machine — #71](https://github.com/aelaguiz/aimgr/issues/71).** Every session reloads on any file change in `~/.codex`; ignoring unrelated files ends the noise.

- **[Codex on the Mac panics when started outside its -C folder if a provider auth table has no cwd — #70](https://github.com/aelaguiz/aimgr/issues/70).** The shared settings fix covers today's `refuseless` provider; a durable launcher or AIM fix keeps a later provider from bringing the panic back.

- **[Run Antigravity on Macs without a compiled, root-installed launcher — #101](https://github.com/aelaguiz/aimgr/issues/101).** AI Manager generates the same Seatbelt policy and applies it with `sandbox-exec`; a Mac runs the approved bundle where it is, with no sudo install. Linux keeps its root launcher.

- **[Give Antigravity the same full access as Claude and Codex](https://github.com/aelaguiz/aimgr/issues/66).** Terminal commands and local MCP servers use the caller's environment and access while Google's executable uses its account's privacy policy.

- **[Measure Antigravity weekly usage per account](https://github.com/aelaguiz/aimgr/issues/63).** A private rolling history supplies a Gemini usage rate to local and fleet JSON status after two hours of same-plan, same-window readings.

- **[Show the Antigravity plan and Gemini usage limits](https://github.com/aelaguiz/aimgr/issues/59).** Provider, regular and cluster status show the signed-in plan and the Gemini quota windows Google reports.

- **[Keep Antigravity in the shell’s current directory](https://github.com/aelaguiz/aimgr/issues/57).** Account selection and continuation preserve the project folder, including launches from the user’s home.

- **[Run Antigravity from the default AI Manager on every fleet machine](https://github.com/aelaguiz/aimgr/issues/51).** Supports automatic local account selection, named launches, interactive and headless resume, account enrollment, quota status and installation on macOS and Linux. [Antigravity commands and account storage](docs/ANTIGRAVITY.md). Assigned temporary jobs can opt in to a single local subscription for status, launch and resume. The [native terminal plan and acceptance results](docs/ANTIGRAVITY_NATIVE_TERMINAL_AND_USAGE_2026-11-28.md) record the native terminal, both directions of a two-account handoff, the recovered tool output, and the independent quota and sharing checks.
- **[Support Antigravity SOCKS accounts on Macs with private system hosts entries](https://github.com/aelaguiz/aimgr/issues/56).** The native terminal needs a local listener while the account’s network route keeps host DNS and private machine names isolated.

- **[Keep Figma MCP signed in across managed Claude sessions — #43](https://github.com/aelaguiz/aimgr/issues/43).** One verified Figma grant per machine, with periodic native refresh and a managed MCP connection. See the [Figma MCP plan](docs/KEEP_FIGMA_MCP_SIGNED_IN_2026-11-25.md).

- **[Choose a Claude account with usable capacity when resuming after a rate limit — #41](https://github.com/aelaguiz/aimgr/issues/41).** Implemented. See the [account switch recovery plan](docs/CLAUDE_ACCOUNT_SWITCH_RECOVERY_PLAN_2026-11-25.md).

- **[Show weekly pool capacity by plan size — #39](https://github.com/aelaguiz/aimgr/issues/39).** Implemented on `pool-capacity-view`.

- **[Codex under AI Manager runs git twice when a git on its PATH sits in a folder its sandbox can't read — #30](https://github.com/aelaguiz/aimgr/issues/30).** Codex on macOS may now read the folders on its PATH and the executables they link to; the new exposure is the third vendor exception in the [privacy inventory](docs/AI_APP_PRIVACY_INVENTORY.md#mcp-browser-remote-control-and-ordinary-tools). Implemented on branch `fix/codex-path-exec`, release code only.

- **[Use only manual callbacks for Claude and Codex login — #24](https://github.com/aelaguiz/aimgr/issues/24).** Remove competing enrollment and browser automation paths; preserve the BrowserOS/secrets wrapper protocol. Implemented in [PR #25](https://github.com/aelaguiz/aimgr/pull/25), stacked on PR #22.

1. **[Implement per-machine Claude login and right-sized privacy — #21](https://github.com/aelaguiz/aimgr/issues/21).** Owns the Claude implementation portions of #16 and #17, with the [plan](docs/CLAUDE_PER_MACHINE_PRIVACY_AND_LOGIN_2026-11-07.md). The implementation, native acceptance and independent cold review are complete in [PR #22](https://github.com/aelaguiz/aimgr/pull/22), stacked on Codex privacy PR #14.

2. **[Right-size Claude and Codex privacy around the agreed working directories — #16](https://github.com/aelaguiz/aimgr/issues/16).** The issue compares both providers against the [allowed/disallowed list](docs/AI_APP_PRIVACY_INVENTORY.md#allowed-and-disallowed-access). It owns broad workspace, `/tmp`, Downloads and screenshot access, Claude's privacy baseline independent of proxies, and compatibility tests that preserve ordinary tools and reviewers. Claude implementation and acceptance are in #21; completed overbuild cuts stay in #18.
3. **[Remove unnecessary Codex privacy gates and recovery machinery — #18](https://github.com/aelaguiz/aimgr/issues/18).** Remove the launch vetoes, repeated checks, helper integrity restrictions and indefinite settings replay identified by the cold audit. Validate the cuts on isolated Linux and Mac machines and have the cold auditor check the resulting implementation.
4. **[Use per-machine primary authentication for Codex and Claude — #17](https://github.com/aelaguiz/aimgr/issues/17).** Track per-machine primary login for Codex and Claude; the Claude implementation and acceptance are in #21.

## Tracking work

Check [existing issues](https://github.com/aelaguiz/aimgr/issues) before creating another for the same work. Add new work here with a link to its issue, and update this index when work is completed or its scope changes. The [open-issue list](https://github.com/aelaguiz/aimgr/issues?q=is%3Aissue%20is%3Aopen) holds the current state; this document does not duplicate issue status or task checklists.

The [Claude and Codex privacy inventory](docs/AI_APP_PRIVACY_INVENTORY.md) holds the privacy findings, source evidence and accepted workflow exceptions. Privacy follow-ups are tracked here and in their GitHub issues alongside other development work.
