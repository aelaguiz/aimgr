# Tested Claude and Codex bundles for the M3 36 GB rehearsal

Status: all listed native checks pass; both complete bundles have been retained locally and verified after fresh extraction. Amir approved this exact M3 36 GB rehearsal with “sure” after the scope was restated; approval recorded 2026-11-08T18:16:21.261344+00:00. This record identifies the exact binaries for the ordinary-account rehearsal Amir requested, with no proxy testing.

## Machine and installation

Use only `aelaguiz@amir-m3-36gb`, with candidate AIM source `afa927c7fb5e3f5d76f674285d7b7579739b308e` and its locked dependencies, plus policy-installer fix `e83c661`. Both runtimes are activated. That source includes current-main integration `077acdb454ecce4884774521d772218bb3fb27bf`; the later commit changes only a synthetic scheduling fixture.

The installer creates `/opt/aimgr-claude-runtime` and `/opt/aimgr-codex-runtime`, provisions fresh machine-local environment identities and selects these immutable bundles for explicit candidate launches. Codex also creates `/etc/codex/managed_config.toml` and `requirements.toml`, disabling diagnostics, native remote control and startup update checks and selecting file-backed primary credentials. The selected machine had no running Claude/Codex app at selection; repeat the owner inventory before activation. The M3 Max's running desktop Codex is excluded from this installation.

Use the candidate entrypoint directly from `~/workspace/aimgr-backtest-2026-11-08/candidate/bin/aimgr.js`. The ordinary launcher remains the baseline for the matched tests. Each provider has its own private candidate AIM home, with fresh independent local grants. The Claude test home also links the precise ordinary GitHub, SSH, skills and agent-identity paths on that same machine.

Open the existing account-specific BrowserOS profiles for `pro28` and `coder` on the M3 36 GB for fresh local logins. The approved windows were used to complete both fresh logins. Verify each profile directory before login; credentials come from the local secrets procedure, and callbacks pass in memory to the native login. No primary grants, browser cookies or environment identities come from another machine.

## Exact tested artifacts

| Bundle | Immutable artifact ID | Retrieved archive SHA256 |
| --- | --- | --- |
| Claude 2.1.317, macOS arm64 | `3e7ea41a2a06be5c72c36f7121073e1bfffc2b7fdfb7b5691c2663c2227d9926` | `56b8f1b71ab1b7f45e3c00acc6e2ba334af1d7ec65b2a7f6eccd15535f6d4b98` |
| Codex 0.166.0, macOS arm64 | `49ea95bb12408577c94aa2295c12413e64a1fe3c5cd625b41e4ecaae66c641ec` | `d41e4da70e2eeccbcd66aea62545cfbd23f815a45ecbf275d8be2c0bd8418856` |

[Claude file-by-file verification](/Users/aelaguiz/.aimgr/audits/pod-backtest-2026-11-08/bundles/claude-darwin-arm64-3e7ea41-verification.json) covers the vendor client, native launcher, security adapter and policy. [Codex file-by-file verification](/Users/aelaguiz/.aimgr/audits/pod-backtest-2026-11-08/bundles/codex-macos-verification.json) covers eleven inventoried files: client, code-mode host, launcher, settings/worktree helpers, managed-preferences helper, process-control and MCP maintenance/keyring helpers, state IO and policy. Each archive also includes its original offsite-test approval; neither includes authentication or host/environment state.

Claude native workflows passed on Mac and Linux, including hooks, instructions, skills, tools, helpers, background work, concurrency, resume/fork and scheduled execution. Mac launchd and interactive scheduled wakeups passed. Codex passed seven paired Linux variants and four paired Mac variants: worktree/Git credential use, media/background/late temporary files, installed skills, and optional skill aliases. Mac tests use the exact exported bundles. These are scripted loopback checks using the real native clients; the matched ordinary model-driven candidate tasks also pass.

Both ordinary development and native-helper/same-account continuation baselines pass on the selected machine with Sonnet 5.5 medium and Terra 6.1 low. The services baseline ran before activation, and both matched candidate services recipes pass.

## Approval boundary

[Repository installation instructions](/Users/aelaguiz/workspace/aimgr-pod-backtest/README.md:431) require recording the user's approval of the exact retrieved artifacts for fleet-machine use: “Test-only authorization does not authorize a personal machine.” The existing manifests remain offsite-test approvals. A positive decision here authorizes these artifact bytes only for this M3 36 GB rehearsal and the account-specific BrowserOS windows needed for login; it does not approve a fleet rollout or a PR merge.

[Installation code review](/Users/aelaguiz/.aimgr/audits/pod-backtest-2026-11-08/install-cold-review.md), [execution checklist](CLAUDE_CODEX_POD_BACKTEST_PLAN_2026-11-08.md), [work log](CLAUDE_CODEX_POD_BACKTEST_WORKLOG_2026-11-08.md), and [results](CLAUDE_CODEX_POD_BACKTEST_RESULTS_2026-11-08.md) contain the evidence and remaining checks.

## Isolated Linux installation for the remaining checks

The follow-up request to test the remaining items authorized a small guest on the existing home server. Ubuntu 24.04 runs under KVM with two virtual CPUs and 4 GB RAM, a sparse 24 GB disk, no host filesystem shares, and a loopback-only SSH forward. The guest has its own Secret Service and test identities. The eight live host Claude processes were preserved; host AppArmor and client selectors were not changed.

| Linux bundle | Immutable artifact ID |
| --- | --- |
| Claude 2.1.317, x86_64 | `c5e89ac5b37d89c020195b9d6d02c71f10756e3a4a6fda3f743583ca254ee613` |
| Codex 0.166.0, x86_64 | `822c41e3ab4142fc3768f22696a8a2a6b27c560466de2048b95156b55770164d` |

Every manifest-listed file matched its original SHA-256 and size. Only software came from the retained native test machine. Original test-only provenance remains intact; fresh guest-local authorization and environment anchors apply only to this rehearsal. Both ordinary-user artifact admission checks passed.

The guest candidate source began at `e5af271`, including the policy installer fix. Fresh local OAuth completed independently for Claude and Codex using the existing account-specific BrowserOS profiles on the M3 36 GB; callbacks passed directly to the guest process in memory. No provider grant, browser cookie, machine identity, or host private key was copied between machines. First bounded login attempts expired during browser setup; new attempts completed successfully. All five task-created pages and three windows closed after CLI success, and the task-started browser process ended.

The Linux comparison uses the reviewed stock native clients with these independently issued guest grants, followed by the protected candidate path. It does not use the old AIM launcher's cross-machine credential hydration. This distinction preserves the requested ordinary-account comparison without reintroducing copied grants.

The real Mac scheduled-job test also required source fix `80b6e9c`: fresh Codex routines can select an eligible current account. Manual rotation still excludes it, and exhausted-account rejection remains enforced. The [work log](CLAUDE_CODEX_POD_BACKTEST_WORKLOG_2026-11-08.md) records the actual scheduled rerun.
