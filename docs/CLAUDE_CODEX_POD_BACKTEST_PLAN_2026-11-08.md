# Rehearse the Claude and Codex rollout against the work the pods actually do

Written November 8, 2026. **Execution authorized and underway. Amir clarified: no proxy testing. Ordinary account workflows are the real-model target.** This is the rollout-validation appendix for [workflow compatibility issue #16](https://github.com/aelaguiz/aimgr/issues/16), [per-machine authentication issue #17](https://github.com/aelaguiz/aimgr/issues/17), and [Claude implementation issue #21](https://github.com/aelaguiz/aimgr/issues/21).

## Execution checklist

Check a test item only after recording its evidence in the [work log](CLAUDE_CODEX_POD_BACKTEST_WORKLOG_2026-11-08.md). A blocked or unverified item remains unchecked.

- [x] Inspect live pod workflows and write the bounded replay plan.
- [x] Add the execution checklist and work log.
- [x] Integrate current main with both privacy PRs and fix the account-notes credential-read regression.
- [x] Run the full JavaScript suite and lint; resolve all non-skipped failures with affected-only reruns.
- [x] Run seven paired stock/candidate Linux Codex native workflow fixtures.
- [x] Run the Mac Claude native instructions, skills, tools, helpers and continuation fixture.
- [x] Finish Mac Claude calendar and interactive wakeup checks.
- [x] Run the Linux Claude native workflow fixture.
- [x] Build the missing Mac Codex helpers and run four paired native workflow fixtures.
- [x] Recheck host load, running agents, schedules and synchronization; select isolated test locations (existing offsite Mac and Linux).
- [x] Freeze baseline and candidate source, native bundles, models and settings.
- [x] Prepare scratch worktrees and deterministic output checks.
- [x] Establish independent test logins and verify one real model request per provider.
- [x] Run matched Mac baseline development and native-helper/same-account continuation recipes.
- [x] Approve the exact retrieved bundles for the M3 36 GB rehearsal, as the repository requires.
- [x] Run Mac candidate development/skills recipes.
- [x] Run Mac baseline and candidate files/browser/services recipes.
- [x] Run matched Mac baseline/candidate native helper recipes.
- [x] Verify native scheduling with scripted local endpoints.
- [x] Run ordinary-account scheduling: compare Claude baseline/candidate native wakeups and execute both candidate calendar jobs.
- [x] Run Mac baseline and candidate authentication/continuation recipes.
- [x] Execute native ADB discovery and an authenticated BrowserOS read from both candidates.
- [x] Control a real device and inspect its screenshot when CI is idle and a device is available.
- [x] Prepare the isolated Linux environment without changing the live AI pod host.
- [x] Run Linux baseline and candidate development/remote-work recipes.
- [x] Run Linux baseline and candidate helpers/authentication recipes.
- [x] Review retained native privacy and refresh evidence for the exact tested artifacts.
- [x] Run a new ordinary-account cross-machine refresh sequence.
- [x] Reproduce candidate regressions, resolve within scope, and rerun affected cases.
- [x] Close resources from the additional Linux, device, refresh and scheduling checks; verify the original launcher remains intact.
- [x] Write the result document, actual usage and recommendation for the first real task.

**Execution complete: both providers pass the Mac and Linux workflow rehearsals, real tablet control, independent cross-machine refresh with continuation, and real calendar jobs. Claude baseline/candidate native wakeups pass. Three product bugs were fixed, including single-account selection for Codex routines. Test resources are closed; the original launcher and existing pods are preserved. No proxy testing.** Start with a small imitation of a working pod, using separate test accounts and folders. Compare today's launcher with the proposed launcher on the same tasks before moving a real pod. Use inexpensive models to exercise the tools; verify the work with scripts and actual service readback. The question is whether the tools, logins, files, schedules and continuation work, not whether a cheaper model can replace a specialist's judgment.

The initial rehearsal should take roughly half a day after the existing release artifacts and test logins are available. This is a planning estimate, not a timeout that turns unfinished checks into passes. A missing runtime bundle or service login gets named separately from a workflow failure.

## What was inspected

At approximately 8:56–9:05 am Central on November 8, Herdr reported **58 Claude agents in the three pod sessions**. These are recognized pane occupants, including waiting agents, not 58 agents simultaneously making requests.

| Machine and Herdr session | Agents | Work represented |
| --- | ---: | --- |
| M5, `pods` | 32 | Lessons, core development, feature work, Meta and one product lead were present. |
| Mini 1, `pods` | 18 | Product and growth pods were present. |
| Home server, `pods` | 8 | The AI pod was present. |

Recent pane output supplied these concrete replay sources:

| Source, observed November 8 | What the agent was actually doing | What the rehearsal must preserve |
| --- | --- | --- |
| M5 `pods`, `wD:p6`, core-dev QA | It read a PS Mobile PR with the repository's GitHub identity and used held phones for QA. | Shell credential helpers, GitHub reads, remote device access and image viewing must work. |
| Mini 1 `pods`, `w4:p8`, product engineer | It worked in `psmobile-wt/product-learn-path`, ran Flutter tests in the background, loaded `l10n-translate` and launched a translation helper. | Sibling repositories, worktrees, skills, background results and nested agents must work. |
| M5 `pods`, `wC:p4`, lessons writer | It edited two translation catalogs, waited for several helpers and booked a native scheduled wakeup. | Cross-repository edits, returned helper files and scheduling must work. |
| Mini 1 `pods`, `w4:p5`, product analyst | It handled a pod message and specified telemetry for the Learn-path first-launch change. | Role instructions, pod transport, issue reads and evidence files must remain reachable. |
| M5 `pods`, `wN:pD`, Meta measurement | It compared acquisition measurements and ran a scheduled follow-up. | Authenticated data reads, simple calculations and wakeups must work. |
| Home `pods`, `w9:p4`, AI research engineer | It used scheduled shell checks to inspect a remote training run. | SSH, process inspection, durable local notes and scheduling must work without starting training. |

Additional local Herdr sessions contained Claude development and business work. Codex coverage also comes from the [earlier history-derived backtest](https://github.com/aelaguiz/aimgr/blob/codex/privacy-milestone-1/docs/aelaguiz/CODEX_ACTUAL_WORKLOAD_BACKTEST_PLAN_2026-11-05.md), which sampled 17 Codex and 10 Claude sessions. Its [results](https://github.com/aelaguiz/aimgr/blob/codex/privacy-milestone-1/docs/aelaguiz/CODEX_ACTUAL_WORKLOAD_BACKTEST_RESULTS_2026-11-05.md) found real background-temp and installed-skill failures that were subsequently fixed. Reuse those fixtures and evidence; do not build another general test framework.

The live pod inventory is saved beside this plan in [the sanitized inventory](aelaguiz/evidence/pod-backtest-plan-2026-11-08/inventory.json). Pane IDs are historical references, not targets to resume or interrupt. The installed Herdr CLI rejected `--machine`; remote inventories succeeded through SSH with an explicit `--session pods`. Use the installed CLI's syntax during execution.

## Pick one Mac first, then check Linux separately

**Chosen candidate host: `aelaguiz@amir-m3-36gb`.** CI initially occupied it, so preliminary baselines ran on M3 Max. At 10:54 am Central, CI was idle again, with 27 GB free and seven free cores. No Claude/Codex process was running. This avoids applying global Codex policy to M3 Max's active desktop app. The initial inventory had 27 of 36 GB free, roughly seven free cores, an idle Buildkite agent, no running Herdr session, and no Claude or Codex process in the process-name check. It also had substantial existing Dart activity and active phone users. It is suitable for a small agent rehearsal, not an empty machine to reset.

Before starting, repeat `machines status`, inspect the process owners and scheduled AIM jobs, and check that Buildkite is not running a job. Leave the existing Dart processes, table servers, phone connections and device holds alone. Put the rehearsal in its own Herdr session, `aimgr-backtest`, and its own workspace directory. Do not reboot the host, stop BrowserOS globally, or take a held device. If the host is busy at execution time, choose another Mac by the same criteria rather than clearing someone else's work.

**Linux follow-up: use an isolated Linux guest, preferably an existing suitable test VM, on available infrastructure.** The home server has eight live AI-pod agents. Do not activate the new Claude Linux policy in their host environment merely to run this test. The candidate's Linux activation reclaims named AppArmor profiles and requires stopped owners; macOS activation keeps running immutable bundles and does not have that machine-wide stopped-owner prerequisite. A separate HOME or Unix user alone is not isolation from a host-wide runtime selector or AppArmor change.

If no suitable Linux guest remains, provision a small disposable guest using available home-server capacity, after checking the existing virtualization setup. Keep the scope to agent/tool checks, not solver work. A new paid rental is a separate spending decision. A Mac pass does not certify the home-server pods until this Linux check passes.

## Freeze what is being compared

The proposed combined release is [Claude PR #22](https://github.com/aelaguiz/aimgr/pull/22), which contains [Codex PR #14](https://github.com/aelaguiz/aimgr/pull/14):

| Item | Revision inspected for this plan |
| --- | --- |
| Codex PR | `7d96da958c309103f1e45f71f3694aa58df2a18b` |
| Combined Claude/Codex PR | `609a041622c3c381e8407c24ec3d44cf136fedf1` |
| Remote main | `6301940`, including the shared-account-notes change |
| Reviewed native clients | Codex `0.166.0` and Claude `2.1.317` |

Resolve current PR heads and installed versions again before execution. Test the intended release commit, including any integration needed for newer main changes. In particular, check shared account notes and account selection; testing the old PR head alone does not validate a later merged release. Do not substitute the newest vendor client for the already reviewed client while calling this the same test.

Before activation, inspect `/etc/codex/managed_config.toml` and `/etc/codex/requirements.toml` as well as runtime selectors. Codex activation changes machine-wide policy, including credential storage and remote control, so a private launcher alone does not isolate existing desktop Codex. The M3 Max has a running desktop Codex app and neither policy file; candidate activation therefore moved to the M3 36 GB. Recheck its process inventory before installing.

Record the actual baseline AIM release, resolved executable paths, native versions, approved artifact hashes, OS, selected model/effort, permission mode, settings origins and fixture revision. Obtain the existing approved bundles and their matching helpers from the previous acceptance work. Do not rebuild Rust on the M5 or accept a matching version string as proof that helpers and executable match.

Use a private candidate checkout and an explicit candidate launcher. Inventory the selected host's devcluster configuration before installation: local test launcher paths, runtime selectors, primary credential state and generated test output must not become fleet-wide changes. Do not edit synchronized shell aliases or global instructions to point other machines at the candidate. The runtime roots under `/opt/aimgr-claude-runtime` and `/opt/aimgr-codex-runtime` are host-wide; `aim --home` does not isolate those. Stage existing immutable bundles first, inspect activation's exact writes, and select them only on the chosen test host/guest. Keep the test account homes separate from working account homes.

Run each comparison with equivalent inputs in independent scratch copies. Today's installed launcher is the working baseline; the candidate is the treatment. Use the same cheap model, effort, tool routes and permissions in each pair. If both fail, diagnose the shared dependency. If the old and new native client versions differ, use an unchanged stock copy of the candidate client only to distinguish an upstream change from an AIM regression. Avoid making every case a three-way comparison. New behavior such as machine-local login and concurrent use across machines is checked against its explicit requirement; the old launcher's absence of that feature is an expected difference, not a failed compatibility control.

The [exact installation record](CLAUDE_CODEX_POD_BACKTEST_INSTALL_2026-11-08.md) identifies both complete retrieved Mac bundles, their file hashes, installation footprint and the required approval. Both archives were hash-checked and the exact approved artifacts are installed on the selected M3 36 GB.

## Give each test environment its own login

A setup agent on the selected fleet Mac owns ordinary local enrollment. Its brief is to obtain the designated logins and report readiness without credential values. It does not repair the pool, rotate unrelated accounts or change subscriptions. Existing isolated offsite hosts continue only the local synthetic checks; ordinary fleet-account credentials never go there.

1. Read the selected machine's secrets-repo `AGENTS.md`, `browseros_profile_launch.md`, `agent_reauth_playbook.md` and `claude_account_playbook.md`, plus the installed BrowserOS skill. Use the secrets repo already on that machine.
2. Select an ordinary pooled account with room after reading current use and account notes. Exclude personal accounts, accounts reserved for another machine/job and accounts assigned a proxy. Use the same underlying account for each baseline/candidate pair. The same label is not proof both providers are usable.
3. Establish independent primary logins on the selected fleet Mac using the candidate's `aim claude login <label>` and `aim codex login <label>` commands and isolated test home. The older Redis-refresh-first playbook describes baseline behavior; do not use it to import primary tokens into the candidate. `aim login <label> --provider anthropic` enrolls the separate Prime/Pi grant.
4. Use the account's existing BrowserOS profile and prove its directory through `chrome://version`. Use `cred ... --copy` and paste into the authorized page. The destination owns PKCE and token exchange. Keep passwords, OTPs and callbacks out of output.
5. Make one short authenticated request per provider, then run the cheap-model paired recipes. Record the selected account label, client/model/effort and success. Primary auth files, cookies and installation IDs never move between machines.

No proxy enrollment, proxy failover, exit-IP testing or missing-proxy-profile recovery belongs in this execution. The existing synthetic loopback collector is only a fake model endpoint and does not test an account's proxy route. Prior two-environment authentication evidence remains available in [Claude's acceptance record](https://github.com/aelaguiz/aimgr/blob/claude/privacy-per-machine/docs/aelaguiz/CLAUDE_PER_MACHINE_ACCEPTANCE_2026-11-07.md); repeat only the ordinary real-login behavior needed for this rehearsal.

## Keep the agents cheap and the checks objective

| Work | Initial model and effort | Why this is enough |
| --- | --- | --- |
| Claude workflow replay | Latest `sonnet`, `medium`, standard speed | The agent follows a short recipe whose outputs can be checked. |
| Codex workflow replay | `gpt-6.1-terra`, `low`, standard speed | The task is a small tool sequence, with assertions carrying the correctness check. Low is an experimental starting point, not a previously measured guarantee. |
| Login/setup helper | Latest Sol at `low`, standard speed, through the existing working launcher | It follows the known sign-in procedure and verifies readiness. The candidate cannot bootstrap its own missing login. |
| Assertions and comparisons | Shell, Python and existing tests | File contents, exit status, service reads and process state need no model. |

Resolve the newest version in each named family at execution; record it and use it consistently for baseline and candidate. The local catalog currently lists Terra and Sol 6.1. Verify CLI argument syntax and model acceptance with one tiny probe before the batch. Never fall back silently to Opus, Fable, Astra, Fast mode or the parent's thinking level.

Start with four compact Mac recipes per provider, run once on baseline and once on candidate: **16 bounded top-level replay runs**. Add two Linux recipes per provider on both builds: **8 more**, for **24 initial top-level runs**. Nested helper and concurrency probes get a separate ceiling of **16 short child sessions**, reusing sessions where a later assertion belongs to the same sequence. Use at most two model sessions at once, except for the explicit three-session concurrency check; this is a test-cost bound, not an AIM session limit. Give each recipe about 4,000 tokens of task material and a five-minute wall-clock limit, excluding an observed human-only login gate. Keep long history out of prompts and retrieve just the relevant files.

If a model ignores a step, simplify the brief or raise its effort one step once, keeping both sides of the comparison equivalent. An authentication, transport or permission error is not a reason to buy a larger model. After three failed fixes, stop and name the doubtful assumption. Record model usage, elapsed time and available cost information; report unavailable cost as unavailable rather than inventing a dollar estimate. No recurring reviewer, automatic repair loop or full-day replay of a specialist's job is part of this plan.

## Replay these working sequences

Bundle the following checks into the four Mac recipes: development/skills, files/browser/services, helpers/schedules, and authentication/continuation. Linux repeats development/remote work and helpers/authentication, plus the applicable boundary checks. A case marked unavailable stays unverified for the workflows that depend on it.

| Sequence | Small task to run | Evidence needed to pass |
| --- | --- | --- |
| Pod instructions and linked skills | Start from a scratch counterpart of a real pod cwd. Resolve the same instruction/import and skill-link topology. Load one existing skill and report a harmless marker from a sibling repository. | The selected instructions and skill are actually read. Preserve Claude imports and Codex's explicit imported-file reads. Do not change permissions to make discovery pass. |
| Worktree development | Use a scratch worktree of the product engineer's repository shape. Make one predetermined small edit, run the specific existing test and write a result in a sibling work folder. | The test passes, the intended diff is present, Git metadata resolves and the real checkout is unchanged. Include the normal credential helper followed by a read-only GitHub request. |
| Screenshots and late-created files | Start a session, then create/download a known image in `/tmp`, Downloads and the configured screenshot directory. Have the agent use its native image tool and edit a related work file. | It identifies the image's known content and the expected file bytes exist. Merely reading image bytes in a shell does not pass. Include macOS temp aliases and a path containing spaces. |
| BrowserOS and device route | Attach to the chosen host's existing BrowserOS through its normal MCP route; read a task-owned background page and take a screenshot. When a QA phone is free, hold it and obtain one screenshot through the existing SSH/ADB or WDA route. | The returned page belongs to the verified profile; the agent views the screenshot. Device control succeeds on the real route. If no phone is free, saved-image success does not certify device control. Leave the device silent and release only this test's hold. |
| Actual service access | Use the normal credentialed shell/MCP routes for one read-only GitHub request, one Basecamp read and one existing Sheets/warehouse read used by the selected pod. Use a bounded existing query or exported fixed result; avoid an unbounded paid warehouse scan. | The expected identity can read the known object and a checked row/value reaches the local output. Exercise both a shell credential helper and an authenticated MCP path. A local mock alone does not establish working service auth. |
| Nested agents and pod transport | Have a parent start one cheap helper through AIM using the real stdin/result-file pattern, then read its result. Start a read-only reviewer and verify its attempted fixture edit is denied. Exchange one local test message between test peers. | Parent and helper account/model/cwd are correct; output survives; read-only remains read-only; the reply reaches only the test peer. Inspect pod transport first and use its supported test namespace. If it has none, mark live pod messaging unverified rather than sending to a real specialist. |
| Schedules and background lifetime | Run a short local HTTP/Unix-socket helper and a delayed file writer. Close the parent normally and verify the intended survivor completes. Schedule one Claude native wakeup and one AIM routine that only writes a local marker, then resume the test session. | The file/socket has the intended lifetime, each scheduled event runs once, and its result is readable. A restored schedule must not duplicate the job. Cancel only the test timers. Do not invent a Codex equivalent for a Claude-only feature. |
| Saved work and continuation | Before migration, create a short baseline conversation with a known fact and unfinished local task. Save it using the real history mechanism. Continue that test-owned conversation with the candidate on the same underlying account; also test a fresh candidate session and candidate restart. | History, fact, cwd, selected account, settings and pending work survive; the next turn succeeds. Separately test Codex `resume-fresh` on test accounts and prove it creates a new thread/session ID. Never resume a live pod thread for this test or send its IDs under another account. |
| Concurrency and local login | Run two short sessions sharing one test account/home and one on another test account. Exercise native renewal using the existing supported fixture, then one real follow-up request. Check a missing local login and a separate login on the second test environment. | Siblings continue; state does not cross accounts; a missing local login produces the correct local command; valid same-account sessions on separate environments do not block each other. Use synthetic expiry/error injection only in disposable state. |
| Shared settings and integrations | Preserve the real structure of relative settings, selected instructions, MCP configuration and third-party auth. Change one non-path setting, restart, and reuse the integration. Test a path-setting change in a new session. | The authored setting survives without path corruption; the integration still reads its test object; a primary-login failure does not erase unrelated MCP credentials. Never wholesale copy a real Keychain or auth directory to construct this fixture. |
| Remote AI-pod work | Over SSH, inspect a harmless test process and return a small generated file through the same route used by remote work. Run one existing small test remotely if the selected case needs compilation. | The returned file's contents/hash match, cwd and credentials work, and process inspection succeeds. Do not launch training, load RustAI policies or run Rust on the M5. |
| Retained privacy behavior | Reuse synthetic canary and diagnostic-collector fixtures for each client/OS. Test one permitted file and one denied private sibling with native tools while ordinary shell/MCP work succeeds. | The allowed operation passes, the unrelated native read is denied and the previously proven diagnostics control still holds for the final artifacts. Do not introduce new restrictions to make the test stronger. |

Use copies of the necessary code, harmless task material and configuration structure. Do not replay autonomous role startup against production to-do lists: the real role instructions contain sending, publishing, scheduling and release duties. A test override must explicitly confine actions to the fixture and named read-only service objects. If a tool supports an actual external write only, produce the local payload and leave that write unverified until a designated test object is available. Existing pod members receive no prompts, messages or notifications from this rehearsal.

## Decide from completed work, not from an agent saying it worked

Keep one row per case/platform/provider with baseline outcome, candidate outcome, model/effort, actual tool route, artifact revision, output paths, assertions and classification: passed, candidate regression, shared failure, or unverified with a reason. Distinguish real model/service calls from scripted local endpoints. Retain failed attempts and note the exact correction before rerunning only the affected case.

The first Mac is ready for a small real-work canary only when:

1. All Mac recipes pass on the intended combined release, with no unresolved candidate-only failure in launch, local login, tools, image access, nested agents, schedules or continuation.
2. A baseline-created test conversation continues after migration, and a subsequent fresh launch still works. Both Claude and Codex have made real model requests using their independently established test logins.
3. The service and device rows say exactly which real integrations were exercised. Missing device or authenticated-service proof holds back the dependent pod role; it cannot be hidden inside a general pass.
4. Existing working panes and unrelated files remain intact. No test-created timer, browser page, helper or device hold is left running unintentionally.

The Linux pods additionally require the isolated Linux recipes and the actual Linux stopped-owner installation sequence to pass. This plan does not certify paid purchases, production releases, every historical conversation, long training jobs or every model's reasoning quality.

After the rehearsal, recommend the first **single new, bounded real task** on the chosen Mac, such as an analyst's read-only evidence check or a developer's scratch-worktree test. Observe its next scheduled wakeup and one continuation before recommending another role. A real phone-QA role follows only after its device route passes. Moving running pods, merging PRs and changing the other machines' launchers remain a separate rollout decision; this request produces the plan on disk.

The execution deliverable is a short result document beside this plan: what worked, each remaining failure with its reproduction, which roles can move first, and actual test usage. Update the existing issues when execution begins rather than opening a second discussion for the same privacy work.

## Source paths for the executor

- [Privacy inventory and agreed working-directory contract](AI_APP_PRIVACY_INVENTORY.md).
- [Claude implementation and login design](https://github.com/aelaguiz/aimgr/blob/claude/privacy-per-machine/docs/CLAUDE_PER_MACHINE_PRIVACY_AND_LOGIN_2026-11-07.md).
- [Claude installer, including platform-specific activation](https://github.com/aelaguiz/aimgr/blob/609a041622c3c381e8407c24ec3d44cf136fedf1/scripts/install-claude-runtime.py).
- [Codex installer and local environment provisioning](https://github.com/aelaguiz/aimgr/blob/609a041622c3c381e8407c24ec3d44cf136fedf1/scripts/install-codex-runtime.py).
- The secrets checkout on each fleet machine: `~/workspace/secrets/AGENTS.md`, `browseros_profile_launch.md`, `agent_reauth_playbook.md` and `claude_account_playbook.md`. These are instructions to read in place, not files to publish with this plan.
- Installed skills: `herdr`, `machines`, `browseros`, `agent-history`, and `model-routing`. Re-read current command syntax and the relevant login instructions before execution.
