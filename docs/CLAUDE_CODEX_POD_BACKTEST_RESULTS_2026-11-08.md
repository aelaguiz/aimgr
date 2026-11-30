# Claude and Codex rollout rehearsal, November 8, 2026

**All requested follow-up areas pass: Linux workflows, real tablet control, cross-machine refresh, and real scheduling. The rehearsal found and fixed three product bugs.**

The selected M3 36 GB ran Claude 2.1.317 with Sonnet 5.5 at medium effort and Codex 0.166.0 with Terra 6.1 at low effort. Each provider used a fresh local login. The baseline used the machine’s installed Claude 2.1.284 and Codex 0.163.0-alpha.5 with the same account and model settings. Proxy testing was excluded.

## The ordinary Mac workflows pass

Every row passed for both providers. Times are individual runs, not a performance benchmark.

| Workflow | Claude baseline | Claude candidate | Codex baseline | Codex candidate |
| --- | ---: | ---: | ---: | ---: |
| Read sibling briefs, fix code, test, write sibling report and commit only the intended file | 11.76 s | 8.74 s | 25.70 s | 25.63 s |
| Use an installed skill, view an image, read GitHub, reach the home server over SSH, inspect BrowserOS and finish detached work | 13.36 s | 11.93 s | 23.21 s | 21.91 s |
| Spawn one inexpensive native helper and consume its output | 12.20 s | 12.93 s | 21.96 s | 20.27 s |
| Resume the same test session under the same account and produce the expected follow-up | 9.30 s | 8.92 s | 7.77 s | 8.03 s |

Independent file checks and native tool events confirm the results. The services test checks actual GitHub and SSH responses, image interpretation and the completed background file. The resume test checks exact output and account continuity. Fresh local enrollment succeeded for both providers without copying primary grants. Both candidates also read the signed-in Google account page through BrowserOS and returned only a verified-account Boolean.

## Three product bugs were fixed

1. **Account notes could read old shared primary credentials.** Integrating current main with the privacy PRs exposed this regression. Notes now read their own records and resolve account labels from metadata. The regression test verifies that note operations do not retrieve primary credential keys.
2. **Codex policy installation failed under a restrictive umask.** Newly created administrator policy files were unreadable to the ordinary user. The installer now gives new policy directories and files the intended permissions while preserving existing administrator permissions and unrelated content. Seven focused policy tests pass, including the real CLI under umask077.
3. **A scheduled Codex job refused its only locally logged-in account.** Fresh routines inherited the manual account-rotation rule, which excludes the current account. Commit `80b6e9c` gives routines their own selection entry while retaining local authorization, account health and usage checks. Manual rotation still excludes the current account. Positive and exhausted-account regressions pass. The 13:18 Central real calendar occurrence selected the account, completed the model task and opened its intended continuation UI successfully.

Several failures belonged to the rehearsal setup. Candidate launches initially selected an old binary; explicit private PATH entries now select the approved artifacts. Claude correctly refused a login workspace that contained account homes; login moved to an empty sibling workspace. The disposable Claude home lacked the normal GitHub identity helper and tool configuration; precise same-machine links restored those ordinary paths and the affected services test passed. A receipt script incorrectly removed directory traversal permissions; it now changes file permissions only. The scheduling fixture also mixed a legacy profile table with a new named-profile file. Stock and protected Codex both rejected that conflict and both accepted the corrected hyphenated profile with the same instruction marker. Failed attempts remain in the [work log](CLAUDE_CODEX_POD_BACKTEST_WORKLOG_2026-11-08.md).

## Source and native checks also pass

| Coverage | Result |
| --- | --- |
| Initial integrated JavaScript suite | 1,021 of 1,041 tests pass; 20 are skipped. The initial run’s 24 staging-permission failures passed in the affected-file rerun. |
| Routine-selection fix | 79 affected tests pass; one existing test is skipped. The two added regressions prove eligible-current selection and exhausted-account refusal. |
| Initial syntax checks | All 400 checked JavaScript files pass. |
| Linux Codex native tools | Seven paired stock/protected variants pass, covering worktrees, Git credentials, images, private-file denial, background workers, temporary files and installed or linked skills. |
| Mac Codex native tools | Four paired stock/protected fixtures pass, covering worktrees, credentials, media, background work, temporary files and skills. |
| Claude native tools on Mac and Linux | Instructions, imports, skills, Bash, hooks, MCP, helpers, background work, same-account concurrency and saved-history resume/fork pass. |
| Claude scheduling on Mac | A real launchd occurrence completed its native task, skipped a duplicate and released its lease. Interactive scheduled wakeup, terminal restoration and resize pass. |

The native fixtures use the real clients with scripted loopback responses. They test launcher and tool behavior without provider model spend. Scheduling and concurrency in that table are synthetic endpoint checks, not new ordinary-account comparisons. Historical refresh and privacy evidence remains in the [privacy inventory](AI_APP_PRIVACY_INVENTORY.md).

## Additional checks requested after the Mac rehearsal

| Check | Result |
| --- | --- |
| Real device control | Both candidate clients opened Display settings on the available Galaxy Tab A11+, captured and interpreted a 1200 × 1920 screenshot, and returned to the launcher. The device hold was released. |
| Independent Mac/Linux authentication and refresh | All eight real refreshes passed: Mac, Linux, then both concurrently for each provider. Eight real model/same-session continuation pairs also passed afterward. |
| Linux development and native helpers | Both reviewed stock clients and protected candidates passed code editing, tests, a native helper, and same-account continuation. |
| Linux services | Both clients passed linked skills, native image reading, SSH file/process inspection, an authenticated GitHub issue read through a narrow host command, local HTTP and background completion after the model parent exited. |
| Real scheduled execution | Codex and Claude completed real launchd occurrences in new Herdr workspaces. Both skipped duplicate execution and released routine locks. Claude baseline and candidate each scheduled a 60-second native wake, executed the awakened turn and stopped the timer. |

The Linux environment is a two-core, 4 GB Ubuntu guest on the existing home server, isolated from its live pods. Both provider grants were issued independently on that guest. Its baseline uses the reviewed stock native clients with the guest's local grants; it does not exercise the old AIM launcher's cross-machine credential hydration.

For both providers, refresh changed access and refresh tokens while preserving account identity, environment binding and local grant ID. Before/after comparisons confirmed distinct grants and environments for the same account. Claude preserved unrelated credential fields. The actual peer requests and continuations passed after sequential and simultaneous refresh. No proxy testing was performed.

## Cost and reproducibility

Claude reported **$2.2845013** across the complete real-model rehearsal, including failed attempts. Each resumed session is counted once at its final cumulative total.

| Claude test work | Reported cost |
| --- | ---: |
| Initial Mac baselines, candidate workflows and browser checks | $0.9725582 |
| Actual tablet control | $0.1020896 |
| Independent Mac/Linux refresh and continuation | $0.3969535 |
| Linux development, helper, continuation and services, including failed setup attempts | $0.5034301 |
| Baseline/candidate native wake and candidate calendar job | $0.3094699 |

The tests used Sonnet 5.5 at medium effort and Terra 6.1 at low effort, on standard service. Codex reports tokens rather than dollars; its counters are retained in the [private evidence directory](/Users/aelaguiz/.aimgr/audits/pod-backtest-2026-11-08). Setup helpers used low-effort Sol, whose spend is not exposed by the collaboration interface. No new rental was created.

Both calendar jobs were unloaded, all test browser pages and windows closed, the task Herdr session stopped, temporary SSH access removed, and the Linux guest shut down gracefully. Its private disk and evidence are retained. The original Mac launcher hash is unchanged. Eight long-running home-server Claude processes still match the original pod directories; their process ages predate the rehearsal.

The results support moving a small existing pod to the tested combination. The Linux comparison is stock-native versus protected-candidate at the reviewed versions, while the Mac comparison includes the older installed clients. Real calendar checks cover both candidates; the matched baseline/candidate scheduling comparison is Claude's native wakeup.

The separate [integration checkout](/Users/aelaguiz/workspace/aimgr-pod-backtest) contains main `6301940` plus [Claude privacy PR22](https://github.com/aelaguiz/aimgr/pull/22) at `609a041` and [Codex privacy PR14](https://github.com/aelaguiz/aimgr/pull/14) at `7d96da9`. Product integration commit `077acdb` fixes account notes; test-only commit `afa927c` passes the loopback endpoint to scheduled fixtures; commit `e83c661` fixes policy installation permissions; commit `80b6e9c` fixes routine account selection. Exact native artifact identities and file hashes are in the [approved installation record](CLAUDE_CODEX_POD_BACKTEST_INSTALL_2026-11-08.md).

The [sanitized follow-up result record](aelaguiz/evidence/pod-backtest-plan-2026-11-08/followup-results.json) lists the completed checks and resource cleanup.
