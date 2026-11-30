# Claude 2.1.321 local upgrade on the M5, 2026-11-09

Status: installed and active on Amir-M5. New AIM Claude launches use 2.1.321; sessions that were already running stay on 2.1.317 until they end. 2.1.317 remains installed for rollback.

## Decision

Amir asked to upgrade the installed AI Manager's Claude to the latest release after testing it. No account uses a proxy any more (all 38 Claude accounts show proxy `none`), so the offsite rented-VM process in `$agent-upgrade-test`, which exists to keep sacrificial proxy identities separate from his own, no longer buys its main protection. Amir chose to test locally on the M5 instead ("Feels like we just try it locally" ... "yeah do it"). The exact-build lock and Mac sandbox launcher in the installed release stay in force.

## Candidate

| Item | Value |
| --- | --- |
| Version | 2.1.321, `latest` channel (stable was 2.1.311) |
| Commit / build time | `76bc735070b3499364675700dea5f5a133152e2e`, 2026-11-09T17:01:59Z |
| darwin-arm64 SHA-256 / size | `abc9feeeca8091d51b623291e044cf0528c2f6b74e0c1d6ef671d52c73f7cd3c`, 323686048 bytes (matches official manifest) |
| Signature | Developer ID Application: Anthropic PBC (Q6L2SF6YDW) |
| Artifact set | `d5f026140ed383e43da230976d75153e8bf1ec5c43bec95f21085788e2da5ea2` |
| Launcher / security adapter | Unchanged bytes from active set `5f6659f4…` (`2f8ffcca…`, `e6fa974b…`) |
| AIM release | `9766071b8b9cd0c8929f64dc216feab24941d5e4` (installed, unchanged) |
| Test OS | macOS 27.2, kernel 27.2.0 (informational) |

## Static comparison with 2.1.317 (no execution)

- Every environment variable, setting and `claude doctor` line that AIM's launch check depends on is present in 2.1.321, including the Remote Control policy receipt, `DISABLE_AUTOUPDATER`/`DISABLE_UPDATES`, `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `disableAgentView` and `CLAUDE_CODE_DISABLE_AGENT_VIEW`.
- `DISABLE_GROWTHBOOK` references fell from 21 to 9 because 2.1.319 folded it into one helper that also honors the new `CLAUDE_CODE_DISABLE_FEATURE_FLAGS`. AIM's existing switch still disables remote feature flags.
- Device-detail references (`IOPlatformUUID`, `hw.model`, `kern.osrelease`, `machine-id`, `SystemVersion.plist`) are unchanged in count; `kern.osversion` rose from 2 to 3. New hosts are `sandbox.claudemcpcontent.com` (MCP content) and a polyfill-domain blocklist. Full diff: `~/.local/share/aimgr/claude-upgrades/20261109/static-diff-317-321.json`.

## Local tests (real account, staged bundle pinned before activation)

All on `amir_elaguizy` (Max) unless noted; every transcript records version 2.1.321.

| Test | Result |
| --- | --- |
| Model turn (`-p`) | Pass |
| Read, Bash, project skill, local stdio MCP tool, Write | Pass, all four markers in reply and file |
| Resume of that session recalls the MCP marker | Pass |
| `aim claude run` started from inside a 2.1.321 session | Pass |
| Automatic `aim claude run opus` | Pass (picked `iphone_se_2`) |
| Interactive terminal session, reply, `/exit` | Pass, verified from transcript. The new folder-trust prompt starts on "No, exit". |
| After activation, fresh shell: ordinary account and automatic opus | Pass (`amir_elaguizy`, `pro23`) |
| `aim claude privacy status` from a fresh shell | Selected = approved 2.1.321, no refusal |

Receipts: `~/.local/share/aimgr/claude-upgrades/20261109/` (`smoke/results-d5f02614.json`, `post-install/`, `stage-result.txt`, `activate-result.json`, `status-after-clean.json`).

## Installation and rollback

The file-only installer staged, then activated, the bundle from the installed release; `~/.local/bin/claude` now points at the new immutable vendor image. 50 running sessions remained on `5f6659f4…` and were not signalled. Rollback: run the same installer with `--activate` on the retained 2.1.317 bundle and repoint `~/.local/bin/claude` to `/opt/aimgr-claude-runtime/artifacts/5f6659f45473d3a6bbfd14669d802898a4d38c5a2b439127c5f0ee1283dfdf4d/claude`. The exact tested bundle is retained at `~/.local/share/aimgr/claude-upgrades/20261109/bundle` and in `/opt/aimgr-claude-runtime/artifacts/d5f02614…`.

## Follow-up: Fable 5.2

AI Manager's `fable` preset pinned `claude-fable-5-1`, so sessions stayed on 5.1 under 2.1.321. [PR #26](https://github.com/aelaguiz/aimgr/pull/26) makes the Fable and Sonnet presets pass Claude Code's family names; Prime keeps `claude-fable-5-1` because Prime 0.9.5 declares no 5.2. Release `3add15d` is installed on the M5 and `aim claude run fable` answers on `claude-fable-5-2`. `pro23`'s saved `claude-fable-5-1[1m]` model setting was removed (backup in `claude-upgrades/20261109/pro23-settings-before.json`). The 2.1.321 bundle is also retained in `~/.local/share/aimgr/runtime-bundles/claude-2.1.321-darwin-arm64-normal-use`, so `install-release.sh` keeps it active.
