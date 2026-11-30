# Claude and Codex pod backtest work log

The [execution plan and checklist](CLAUDE_CODEX_POD_BACKTEST_PLAN_2026-11-08.md) define the work. Times are Central. Record actual attempts, failures, corrections and evidence; a source review or old acceptance result does not count as a newly executed workflow.

## November 8: execution started

- Amir authorized execution of the on-disk plan and requested a checklist and continuing work log.
- Added the checklist before running tests. The starting target is the M3 36 GB, subject to a fresh load and ownership check. No running pod is a test target.
- Initial source targets are Codex PR #14 and the combined Claude PR #22. The execution must resolve current heads and recover matching approved runtime bundles before installation.

## 10:19 Central: host and source preflight

- Fresh capacity check found a running CI job on the M3 36 GB. Device/build tests there are deferred while the existing isolated Linux VM and paid-through-today test Mac are checked. No new rental was requested or created.
- The Linux test VM is reachable and retains both native runtimes. The first Mac SSH attempt timed out because the prior cleanup removed its destination from the VM egress rule; restoring only that known destination is underway.
- Created `/Users/aelaguiz/workspace/aimgr-pod-backtest` on `test/pod-backtest-2026-11-08`, based on PR22, and merged current main locally. Seven files needed conflict resolution. The integration preserves local credential authority and restores main's advisory account-note reads/display.
- The first focused merge-test attempt did not run: the referenced dependency directory was absent. Installed the checkout's locked dependencies with scripts disabled, then started the focused tests. This was setup failure, not a client regression.
- Devcluster configuration explicitly excludes AIM installation; synchronized global Claude/Codex settings still need separate scratch copies. The test checkout and runtime installation are not added to devcluster.

## Integration checks and test-host recovery

- Existing test Mac is still running; restored only its own `/32` destination in the pre-existing GCP SSH egress rule. Owned change is recorded privately for cleanup. No new rental or fleet runtime activation.
- Combined main/PR22 initially failed 33 Claude tests because the merge omitted an imported provider constant. Restored the import. Two remaining expectations were updated for main's intentional offline “Account notes unavailable” message; both affected tests then passed. Codex use/watch cases had already passed.
- Found and fixed an actual integration privacy regression: main's account-note helper and note-edit command could retrieve legacy shared primary grants. The helper now reads only notes; note edits resolve Claude/Codex accounts from metadata. New regression test verifies neither path retrieves primary credential keys.
- Validation: account-note tests 4/4; Redis/status/runtime tests 29/29; Claude projection tests 55/55 across the final affected runs; Codex use/watch tests 25/25 (see raw log for exact subtest totals). Raw logs are `/tmp/aimgr-pod-notes-tests.log`, `/tmp/aimgr-pod-status-regressions.log`, `/tmp/aimgr-pod-merge-tests.log`, `/tmp/aimgr-pod-merge-tests-2.log`, and `/tmp/aimgr-pod-merge-final-focus.log`. These are source tests, not real model workflow passes.
- Native synthetic checks delegated at Sol 6.1 low, one helper per isolated host. They are restricted to retained fixtures and cannot use real account credentials or create infrastructure. Real model execution remains a separate unchecked item.

## Native workflow tests and login prerequisite

- Candidate source frozen at local integration commit `077acdb454ecce4884774521d772218bb3fb27bf`; branch `test/pod-backtest-2026-11-08`. No remote branch changed. Native inputs were checked separately before reusing retained immutable artifacts; the source commit and artifact provenance are distinct.
- Linux Codex: linked-worktree/Git/credential-helper comparison and subsequent fixture cases are passing for stock native and protected candidate. Full detailed results are being collected by the Linux runner. “Stock native” is not yet a complete current-main AIM comparison.
- Mac Claude: the native retained-workflow recipe passed against local synthetic responses, covering hooks, instruction imports, personal skills, stdio MCP, helper/background work, history resume/fork, two concurrent tool sessions and a scheduled occurrence. The first attempt used a raw vendor path and was refused by artifact admission; retry used the installed immutable artifact as required. Calendar/interactive checks continue.
- Fresh real logins cannot start yet: yesterday's original `/Users/aelaguiz/Library/Application Support/Chrome proxy6` profile is absent, ports 9356 and 1086 have no listeners, and no matching original profile was found on M3 Max, M3 36 GB, Mini 1 or Studio. BrowserOS exposes the ordinary Work window, not that separate profile. Asked Amir whether the original profile moved or was intentionally deleted. No replacement identity, primary-grant copy, or ordinary account was used. This is a real-model replay prerequisite, not evidence that the candidate login implementation failed.

## Scheduled-test fixture repair

- The separate Mac launchd test fired, but its process lacked the test collector's loopback HTTP proxy environment. No synthetic model traffic arrived. The initial run also exposed an absent local test Redis after previous cleanup; the runner restored a temporary loopback Redis and removed it afterward.
- Added a test-only fix in commit `afa927c`: the native scheduled fixture validates the loopback collector URL and passes it explicitly to launchd/systemd. This does not change the product scheduler. The affected native test is being rerun; it remains unchecked until its receipt and tool output pass.
- All seven Linux Codex paired native fixture variants passed (14 stock-or-protected fixture results), including late temp files, linked skills, worktrees, Git and background work. These variants can launch more than one native process each. The full JavaScript suite is now running once on the isolated Linux VM.
- The existing rented Mac lacked the Codex runtime and helpers. A Sol-low setup helper is rebuilding them there from retained public toolchain/source/dependency inputs, offline, with two compiler jobs. No new rental or provider account is involved.

## Full JavaScript suite

- Ran the 137 JavaScript test files once on the isolated Linux VM with two concurrent test files. Initial result: 1,041 tests, 997 passed, 24 failed, 20 skipped. All 24 failures rejected group-writable files/parents created by the archive staging umask.
- Corrected permissions only in the test-owned staged checkout. Reran the affected files: 85/85 tests passed. The full-suite outcomes plus affected rerun leave 1,021 passing tests and 20 skips, with no unresolved JavaScript test failure. The skips remain skips and do not certify native Mac behavior.
- Logs are retained privately under `~/.aimgr/audits/pod-backtest-2026-11-08/`, including `linux-full-suite.log` and `linux-suite-staging-retry.log`.

## Mac scheduled and interactive execution passed

With the test-only collector environment fix, the real launchd occurrence fired 391 ms after its scheduled minute, completed its native tool, skipped a duplicate and released its Redis lease. The interactive initial/follow-up turns, native scheduled wakeup, terminal restore and resize also passed. Fourteen synthetic messages stayed on loopback. The runner stopped its temporary Redis and verified the launchd job/plist cleanup. All 400 JavaScript syntax checks also passed on Linux.

## Scope correction: ordinary accounts, no proxy testing

Amir answered the profile question with “no proxy testing.” Removed the proxy6 login prerequisite and proxy-route work from this rehearsal. The missing profile is no longer a blocker. Ordinary real-account checks move to a segregated fleet Mac; no ordinary account is introduced to the offsite test hosts. Current capacity shows two CI jobs on the M3 36 GB, so a Sol-low helper is checking the M3 Max's ordinary launcher, idle accounts, BrowserOS profiles and a scratch worktree. Existing offsite native checks remain local synthetic execution only.

Both Mac and Linux Claude native workflow fixtures have now passed. The Mac scheduling/interactive suite also passed. Their test-owned services/processes were cleaned up. Mac Codex offline build/setup continues.

## Ordinary fleet-Mac preflight

The M3 Max has idle CI, about six free cores and 61 GB free memory. Herdr reports only the email session, with no pod session. Its actual AIM wrapper targets `~/.local/share/aimgr/releases/6296ac5-account-notes/bin/aimgr.js`; its general checkout HEAD is not the installed release. Native baseline versions are Claude 2.1.319 and Codex 0.163.0-alpha.5. The candidate's reviewed clients remain Claude 2.1.317 and Codex 0.166.0. This version difference is recorded rather than silently upgrading the candidate.

Ordinary idle account candidates include Claude pro28 and Codex coder, subject to rechecking leases at launch. The two iPhone accounts are reserved for Mini 1 and excluded. BrowserOS MCP responds on the M3 Max and account-specific profiles are present. A scratch linked-worktree fixture is being prepared without launching a model.

## First ordinary real-model baseline

Claude on M3 Max passed the development fixture using account pro28, actual model `claude-sonnet-5-5`, medium effort and standard service. In 20.75 seconds and three turns it read both sibling briefs, repaired the addition function, ran the check, wrote the sibling report and committed only `sum.py`. Independent Git/file/test checks passed. Claude reported $0.1176554 of model usage; this is its reported cost, not a billing statement.

The first Codex invocation incorrectly supplied service tier `flex`, although the plan specified standard. The provider rejected it with HTTP 400 before work; the fixture remained pristine. Correcting that invocation within the same low-effort Terra probe. No candidate installed or ordinary account sent offsite.

## Both ordinary development baselines passed

The corrected Codex run used coder, `gpt-6.1-terra`, low effort and standard service. It completed in 20.85 seconds; the independent check passed, the sibling report exists and the commit changes only `sum.py`. Codex reported 93,747 input tokens (82,048 cached), 413 output tokens including 10 reasoning tokens, and no dollar-cost figure. The earlier rejected flex invocation remains in the log.

Staged candidate source and 308 locked dependencies on M3 Max at `~/workspace/aimgr-backtest-2026-11-08/candidate`, with independent Claude/Codex candidate homes. Only AIM Redis configuration was copied within that machine; no primary grant was copied. The default installed launcher is unchanged. Verified a task-owned background page in the existing coder BrowserOS profile (Profile 11) through `chrome://version`; the user's pre-existing page is untouched.

Operational finding: the current rented Mac has no complete Codex runtime bundle or compiled helpers from the prior rental. Retained public source/toolchain/dependencies permit reconstruction, but source and test logs were insufficient for immediate installation. The complete tested bundles will be exported and reverified before asking for the repository-required exact-artifact approval for the fleet Mac.

## Installation review: machine-wide Codex policy

The file-only/runtime installers support explicit candidate launchers without changing shell wrappers. Codex activation also runs `install-codex-policy.mjs`, however, which writes `/etc/codex/managed_config.toml` and `/etc/codex/requirements.toml`. In addition to diagnostic opt-outs, required settings select the file credential store, disable remote control and disable startup update checks. Both files are currently absent on M3 Max, and the existing desktop Codex app remains running. This is a host-wide effect; a separate AIM home is insufficient to promise isolation. Checking the existing app's exposure before any activation. No runtime or policy was installed.

## Candidate host selected; complete Claude bundle retained

At 10:54 am Central, M3 36 GB had idle CI, 27/36 GB free memory, seven free cores and no running Claude/Codex app. Candidate preparation moved there; the M3 Max remains untouched by runtime/global-policy installation. Its preliminary baseline results are retained, and matched development baselines are being repeated on the chosen host (its Claude baseline is 2.1.284, so M3 Max results cannot substitute). GitHub PR reads and read-only SSH succeeded on M3 36 GB. BrowserOS is stopped there, requiring the account-specific launch procedure before OAuth.

Closed the task-owned M3 Max coder profile page52 after verifying Profile11 and chrome://version; verified pre-existing page49 remained. No browser login or grant transfer occurred.

The complete Mac Claude bundle was exported with the original approval and exactly four inventoried files. Fresh extraction verified every hash, size and executable flag. Archive SHA256 `56b8f1b71ab1b7f45e3c00acc6e2ba334af1d7ec65b2a7f6eccd15535f6d4b98`; 151,701,081 bytes. Retained at `~/.aimgr/audits/pod-backtest-2026-11-08/bundles/claude-darwin-arm64-3e7ea41.tar.gz`. The offsite authorization remains unchanged and does not authorize fleet installation. No auth, host markers or environment selectors are in the archive.

## Matched M3 36 GB development baselines passed

Both development baselines pass on the chosen host. Claude client 2.1.284 ran actual Sonnet 5.5, medium effort, standard service, account pro28: 11.76 seconds, three turns and $0.1113888 reported. Codex client 0.163.0-alpha.5 ran Terra 6.1, low effort, standard service, account coder: 25.70 seconds, 116,005 input tokens (104,448 cached), 580 output tokens including 31 reasoning tokens, no dollar figure. Independent checks confirmed each test passed, its sibling report existed and its clean commit contained only sum.py. Candidate fixtures remain pristine.

The services recipe is staged on this host with an installed skill and fictional history, a real PNG, GitHub repo/PR reads, SSH status and a detached file task. Deterministic preparation checks passed. BrowserOS remains stopped; its portion and model-driven execution await the account-specific browser launch. `cred` is not on this host's normal PATH, but the secrets repo's absolute `bin/cred info` confirms both selected identities have healthy catalogued local sources, without retrieving values.

Rechecked GitHub PR heads: PR22 remains609a041622c3c381e8407c24ec3d44cf136fedf1 and PR14 remains7d96da958c309103f1e45f71f3694aa58df2a18b; both open.

## Real baseline helpers and continuation passed

On M3 36 GB, each provider spawned one native cheap helper, waited for its completed translation file and read it. A second invocation resumed the exact fresh test session under the same underlying account and wrote the expected follow-up `FICTIONAL_RESUME_61|Hola`. Claude parent/helper used Sonnet 5.5 medium, account pro28; native child Write and parent Read events confirm the work. Runs took 12.20 and 9.30 seconds, with final cumulative reported cost $0.1588482 (the first invocation's cost is included, not added again). Codex parent/helper used Terra 6.1 low, account coder; its child transcript confirms the model, low effort and parent relationship. Runs took 21.96 and 7.77 seconds; latest cumulative usage 158,431 input tokens (137,216 cached), 329 output tokens including 11 reasoning tokens, no dollar figure. Providers ran sequentially, at most parent plus one child. Neither fixture resumes an existing user thread.

The candidate source/dependencies and independent Redis-only AIM homes are now staged on M3 36 GB. Its read-only privacy status correctly reports missing approved runtime/environment/policy; no unapproved client was executed. The complete Claude archive is copied into the task's private packages directory for later reviewed installation, with the original offsite authorization unchanged.

The Mac Codex config-state/worktree release build completed successfully after 24 minutes 3 seconds, locked and offline, with two build jobs. Its remaining small helper build, native fixtures and complete bundle retrieval continue.

## Mac Codex native checks and complete bundle retrieval passed

The three native helpers built successfully offline. Four paired stock/protected Mac fixtures passed: worktree/Git credential delivery, media/background/late-created macOS temporary files, installed skills/read-only scope and optional skill aliases. The first protected attempt refused missing administrator policy; installing the unchanged reviewed policy script resolved that setup prerequisite. The failed attempt remains in the native report. No owned native/build/ffmpeg process remained.

Codex immutable artifact `49ea95bb12408577c94aa2295c12413e64a1fe3c5cd625b41e4ecaae66c641ec` is retained as a complete archive with original approval plus eleven inventoried files. Fresh local extraction verified every file hash and size. Archive SHA256 `d41e4da70e2eeccbcd66aea62545cfbd23f815a45ecbf275d8be2c0bd8418856`; its copy in the M3 36 GB private task packages directory matches. Both providers' original offsite-test approval records remain unchanged.

Completed the exact-artifact installation record on disk and requested the one required approval for these two verified bundles on M3 36 GB only, including account-specific BrowserOS windows for local login. The repository README explicitly requires this separate fleet-machine approval; tests/logins were already authorized. Awaiting that decision before installation or browser startup.

## Cleanup and pending fleet-machine approval

Both complete bundles are retrieved and staged privately on the selected Mac with matching archive hashes. Removed only this task's GCP egress addition for the rented Mac, preserving every other current destination; readback verified the change. Existing rental termination/release schedules were not changed. Final M3 36 GB inventory found no Claude/Codex/build processes, the original installed AIM wrapper intact, and neither candidate runtime root nor global Codex policy installed. No test browser window remains open: M3 Max task page52 was closed and M3 36 GB BrowserOS has not started. Static fixtures and private receipts are retained for candidate continuation.

The required exact-artifact approval remains pending. On approval: recheck load/owners, start only the named account BrowserOS profiles, finish the services baseline before introducing global candidate policy, install the verified bundles, perform independent local sign-ins and run the matched cheap-model candidate recipes.

## Exact-artifact approval received

Amir answered “sure” after the outstanding M3 36 GB installation approval was restated. This approves the two exact artifact sets in the installation record, account-specific BrowserOS windows and ordinary candidate tests on that machine only. At execution, the machine has two CI jobs but five free cores and 26 GB free memory; use one bounded model recipe at a time, with no builds, device or simulator work. No native Claude/Codex or BrowserOS process was present at preflight.

## Approved runtime activation and fresh local login

Both exact approved artifact sets are activated on M3 36 GB. Codex policy status reports ready, provisioned, policy-ready and maintenance-clear. The initial Codex activation exposed an installer bug under umask077: newly created administrator policy directory/files became700/600 and unreadable by ordinary users. Commit `e83c661` sets newly created policy directory/files to755/644 while preserving existing administrator permissions and unrelated settings. Seven focused policy tests pass, including actual CLI execution under umask077. The task-created failed policy files were verified against exact generated content before correcting their modes; activation then passed.

Before activation, both real-account services baselines passed on M3 36 GB: Claude13.36s/$0.136241; Codex23.21s/100502input(96256cached),612output,0reasoning. Checks include image interpretation, installed history skill, GitHub repo/PR reads, SSH home-server read, detached work and BrowserOS windows inventory.

Candidate recipes now explicitly select the approved native artifact binaries through their private PATH. Claude login initially selected the old system binary and refused it; the next attempt correctly refused its cwd because the broad task root contains the isolated account homes. A private diagnostic identified this precise guard, and login now runs from an empty sibling workspace. The guard remains unchanged; its three existing regression tests pass. Temporary diagnostic source changes were restored byte for byte.

Codex fresh local login for coder succeeded through its verified Profile4 BrowserOS page and native manual callback bridge. The callback stayed in memory. No primary grant was copied. Candidate Codex matched workflows are running. Claude pro28 Google sign-in succeeded in Profile29; its native authorization remains in progress. BrowserOS Google sign-in opened a task-caused popup in Profile29; that popup is tracked for cleanup. No proxy tests were performed.

## Matched real-account candidate workflows passed

Both fresh candidate logins are usable. Codex’s native bridge finished successfully. Claude’s native login also succeeded; the bridge’s final receipt write failed because a concurrent recipe had incorrectly changed the receipt directory to mode600. Restoring directory mode700 and reading AIM’s local credential status independently confirmed `ready`, `environment-local` and `native-local-login`. No login was repeated to compensate for a missing receipt. The recipe cleanup now changes permissions on files only.

Codex passed development in25.63s, services in21.91s, native helper in20.27s and same-account continuation in8.03s. Claude passed development in8.74s, helper in12.93s and continuation in8.92s. Claude’s first services run failed before GitHub because the disposable HOME lacked the normal GitHub wrapper’s agent-identity helper. A focused native diagnostic reproduced that exact error; SSH itself succeeded. Same-machine links to the precise `.local/share/agent-identity`, `.local/state/agent-identity`, `.config/gh`, `.ssh` and `.agents/skills` paths restored the normal tool environment. No primary credential directory was linked or copied, and no GitHub identity override or security-policy change was used. The affected services replay passed in11.93s.

Every matched recipe now passes independent output and native-event checks. Both providers used their baseline model and effort. Candidate Claude costs were $0.0418328 for development, $0.1006923 for the failed services attempt, $0.0786387 for its diagnosis, $0.0400492 for the corrected services run and $0.1019783 cumulative for helper plus resume. Total reported Claude spend through these comparisons is $0.8873247 including all baseline runs. Codex counters and per-run evidence are retained in the two ordinary candidate reports.

Read-only Linux follow-up found sufficient capacity and KVM access on the home server, but no installed system hypervisor or isolated guest. All eight existing Claude processes remained intact. The physical Galaxy A42 is connected to the existing SDK ADB server on port5059; default port5037 has no devices. A new CI job prevents phone control on M3 36 GB. Device discovery and an authenticated BrowserOS read are the final bounded candidate tool checks; screen control remains unchecked.

## Final browser and device discovery checks; cleanup

Both candidate native clients successfully read the signed-in Google account page through BrowserOS in the verified pro28 profile. The script returned only the correct-profile, expected-origin and signed-in-account Boolean checks. Claude completed in7.03s and reported $0.015997; Codex completed in8.04s and reported46284 input tokens,35072 cached and123 output, with0 reasoning tokens. An initial Claude addon attempt cost $0.0692365 and stopped on the fixture parser’s failure to unwrap BrowserOS’s untrusted-content envelope. Correcting that parser was checked directly before the bounded native retries. Total reported Claude model spend is $0.9725582; setup helper and Codex dollar costs are not exposed by those interfaces.

Both native clients invoked the exact SDK ADB binary against the existing server on5059. The command succeeded but returned no devices. The earlier read-only discovery had seen Galaxy A42; this later absence is retained as an unavailable device, not a successful physical-device test. CI was active and no phone was held or controlled. The strict combined addon therefore did not produce its all-checks PASS marker even though the signed-in browser check passed.

All model test processes ended. After fresh profile/window checks, focus emulation was disabled and the four remaining task-owned BrowserOS pages closed; the Google popup had already closed itself. Final BrowserOS readback showed no pages or windows. The five task-created pages and three task-created windows are all closed. Removed the expired private authorization URL left by the receipt-permission bug; no login sockets remain. The original launcher still points at release6296ac5-account-notes. Approved candidate runtimes, fresh grants, fixtures and private evidence are retained for the selected-machine rehearsal.

Final process readback also confirms the task-started BrowserOS process exited. No task-owned browser process remains.

## Remaining checks resumed at the user’s request

Amir asked, “Well can you please test those items too?” Execution now includes the isolated fleet Linux guest, actual device control, cross-machine refresh and real-account scheduling. The home server has capacity for a small KVM guest. The M3 36 GB is idle and the QA Galaxy Tab A11+ is free; the Galaxy A42 belongs to another pod. Setup and test helpers continue at low effort, and native model requests retain Sonnet5.5 medium and Terra6.1 low. No proxy testing or paid infrastructure is added.

Created only the named remote Herdr test session `aimgr-backtest-2026-11-08`, with anchor workspace `w1` and pane `w1:p1`, for real routine execution. The parent is genuinely running inside Herdr; no environment flag was fabricated. The empty session’s first workspace became its focused anchor through a no-focus create. No live pod pane was selected or changed.

### Real tablet control completed; Linux and scheduling continuing

Both candidate clients controlled the available Galaxy Tab A11+ through its existing ADB server while CI was idle. Each opened Display settings, captured and read a 1200 × 1920 screenshot, and returned to the launcher; independent foreground readback passed and the hold was released. Claude Sonnet medium took 17.4 seconds and cost $0.10209. Codex Terra low took 25.26 seconds (99,690 input, 95,232 cached, 792 output tokens). Private evidence: `device-route-results.md` and `device-native-proof.sanitized.json`.

The isolated Ubuntu guest has verified Linux bundles and a fresh independent Claude local login. No provider credential or cookie was copied across hosts. First bounded Claude login expired while browser setup was still underway; a fresh attempt completed successfully. Codex browser login is underway.

A real macOS calendar occurrence reached a new Herdr workspace and exposed a product defect: routine account selection inherits manual rotation and refuses the sole locally ready Codex account because it is current. The job never reached inference. Earlier scratch-home socket length and inherited-pane fixture issues were corrected, with all failed occurrences preserved. A minimal routine-only selection fix and focused regression checks are underway. The baseline Claude pro28 lock was attributed to unrelated live M5 work; no lease or pod was disturbed.

### Independent Linux enrollment and routine-selection fix

Both guest-native logins completed successfully, using fresh OAuth and independent guest-local grants. Browser callback URLs stayed in memory. All five task-created pages and three windows closed and task-owned BrowserOS PID24192 ended. No primary grant or cookie was copied across machines.

The Codex scheduled-job defect is fixed in `80b6e9c`. A private routine selection entry allows the eligible current account while preserving manual rotation and the existing local-grant and usage checks. The initial affected-file run passed 78 tests with one existing skip. An additional exhausted-account regression passed in the 27-test selection-file rerun. Real scheduled execution is being rerun after cross-machine refresh finishes.

Linux Claude now passes real development, one native helper and exact same-account continuation with both the reviewed stock native client and the candidate. Candidate development took 9.95 seconds and reported $0.0390837; stock development took 9.79 seconds and reported $0.0625817. Candidate helper/continuation cost $0.0772198 cumulatively; stock helper followed by candidate continuation cost $0.0863421 cumulatively. The first candidate attempt correctly denied the undeclared sibling workspace; setting the supported scratch-home working-directory list fixed the fixture. Python's generated `__pycache__` was permitted by the output checker without repeating the successful model call. Failed attempts remain recorded.

The legacy shared Claude lock was real: pro28 belonged to unrelated live M5 work. The fresh candidate local grants do not require that lease. Baseline scheduling uses an available ordinary account through the supported legacy launcher; no live holder was killed or reclaimed. Interactive wake test setup exposed a scratch folder trust prompt; after repeated input handling failed, the test stopped guessing at keystrokes and moved to supported trust inheritance for the exact scratch directory.

### Cross-machine refresh completed for both providers

Claude and Codex each passed four real refreshes: Mac, Linux, then both simultaneously. All eight changed both access and refresh tokens while keeping the same account, environment binding and local grant ID. Claude preserved unrelated credential fields. Comparisons before and after proved separate local grants and environment bindings for the same underlying account.

The peer host completed a real model request and exact same-session continuation after each sequential refresh. Both hosts repeated that proof after simultaneous refresh. All eight model/continuation pairs passed with Sonnet medium or Terra low. There were no authentication failures, relogins, credential transfers or legacy lease changes. The first Linux Codex continuation stopped locally because its scratch directory needed `--skip-git-repo-check`; fixing the recipe resumed the exact existing thread successfully.

Claude reported $0.3969535 for this sequence, counting each resumed session's cumulative total once. Codex reported 150,315 input tokens, including 121,216 cached, and 104 output tokens; no dollar total was reported. Sanitized full evidence is retained at `refresh-recipes/completed-cross-host-refresh.json` in the private audit directory. All four candidate homes were quiet and released to the remaining test owners.

### Linux real service checks completed

Both reviewed stock clients and protected candidates passed the Linux service replay: installed/linked skill, native image interpretation, actual SSH file/process inspection, an authenticated read of the fixed GitHub issue through the home server's normal identity, local HTTP, and a delayed writer that completed after the model parent exited. The SSH route used a new guest-only key and a fixed narrow command, not a copied host key or service credential.

All six Codex development/helper/continuation turns passed with Terra low: candidate/stock development took 17.67/13.90 seconds; candidate helper/continuation took 14.41/6.34 seconds; stock helper/candidate continuation took 14.15/6.23 seconds. Claude service reruns took 12.15/9.84 seconds and cost $0.0596033/$0.0649811. An initial service recipe accidentally inherited queued shell input, causing extra allowed service work before its exit; the delayed-writer check correctly failed. The recipe now supplies DEVNULL as stdin, the valid Codex results were retained, and only affected Claude service runs were repeated. Total Claude Linux workflow spend, including failed attempts and counting resumed totals once, was $0.5034301.

### Real scheduled Codex execution completed

The 13:18 Central launchd occurrence selected the sole locally ready account through the fixed routine path, created a real Herdr workspace, ran Terra low, and wrote the exact expected result. The native task exited successfully and the occurrence receipt reports completed. Its intended interactive continuation UI then opened; the parent sent Ctrl+C only to the verified task pane and confirmed the shell returned.

A preceding local preparation failure came from the fixture profile name `backtest-schedule`: AIM's generic validation accepted the hyphen, but the native profile type rejected it. The same profile contents prepared successfully under `backtest`; that valid custom profile was used for the passing real occurrence. This is an input-validation gap, not evidence that ordinary custom profile contents are ignored. The failed receipt is preserved.

The original Mac AIM wrapper hash exactly matches the pre-install record and retains its original release target. The home server's eight live Claude processes predate this rehearsal and their working directories match the initial pod inventory. No original PID list was captured, so this is process age and directory evidence rather than a direct PID-list comparison.

### Linux cleanup completed

Both native login receipts report success. Final inspection found no guest Claude/Codex processes and no callback sockets. The temporary service SSH key, exact authorized-key entry, forced-command helper and marker were removed; all test background workers and local HTTP servers ended. The guest shut down gracefully, its QEMU process exited, and the loopback SSH forward closed. Its private disk and collected evidence are retained. The home pods were not stopped.

### Claude scheduling and final cleanup completed

The installed baseline Claude and candidate both called native ScheduleWakeup with a 60-second delay, executed a real awakened turn that wrote the exact expected proof, then stopped the timer. They exited successfully in 118.46 and 117.03 seconds. Native costs were $0.1547946 and $0.0807938. The candidate Claude calendar job completed at 13:21 Central with Sonnet medium, wrote the expected proof, and reported $0.0738815. Total Claude scheduling cost was $0.3094699. The Codex calendar job reported 30,187 input tokens, including 24,320 cached, and 40 output tokens.

Both real calendar receipts report completed with exit zero; duplicate reentry returned duplicate and the routine locks were absent. Both task launchd jobs were unloaded. The parent closed the verified Codex and Claude continuation UIs, inspected all six workspaces as task-owned, and stopped only the named test Herdr session. Session readback reports stopped; original default session remained stopped. Task BrowserOS and Herdr PIDs are absent. Combined reported Claude usage for the entire rehearsal is $2.2845013; this excludes helper spend unavailable from the collaboration interface and Codex dollar cost unavailable from native events.

Correction to the initial profile diagnosis: hyphens are valid native profile names. The scratch configuration mixed a legacy matching profile table with the new named-profile file. Stock Codex, using the exact same home, rejected this conflict with an explicit migration error; the protected helper also rejected it. The earlier suggestion of a hyphen validation gap was incorrect. The final offline comparison confirmed that both stock and protected clients reject the matching legacy table and both accept the same hyphenated named-profile file after removing only that table. Both loaded the synthetic instruction marker. No runtime rebuild or change is needed.
