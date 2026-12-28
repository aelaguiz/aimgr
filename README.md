# aimgr

`aimgr` coordinates AI account credentials across the host fleet.

The shared source of truth is Redis Cloud Essentials. Every configured host, including the Mac Studio, connects directly over TLS and password authentication. Fly workloads use the same public TLS endpoint.

- Endpoint and credentials: read from the private connection config on an attached host
- Replication, persistence, and remote backups: off
- Local private connection config: `~/.aimgr/config.yaml` (mode `600`)
- Local-only adjunct state: `~/.aimgr/local-state.json`
- Legacy `~/.aimgr/secrets.json`: old artifact only; runtime commands ignore it

Redis holds shared account metadata and credentials for the legacy harnesses.
Managed Claude and Codex keep their primary login and refresh tokens in the
environment where each account signed in; those tokens are not Redis projections.
There is no Redis VM or container to maintain.

## Setup

### Installing on a machine

A machine runs the AI Manager its `~/workspace/aimgr` checkout is on. Whenever that checkout
moves, `scripts/install-release.sh` installs it, and `scripts/check-install.sh` checks it. On
Amir's machines devcluster runs both every time `main` moves, and puts the checkout back on the
last commit that passed if either fails. The installer:

1. Builds a fixed release from the checkout's commit in
   `~/.local/share/aimgr/releases/<commit>`, with its own dependency tree. Uncommitted edits never go
   live, and pulling `main` changes nothing until the new release has installed.
   When inputs match, macOS clones dependencies on APFS. Linux verifies the Node version,
   paths, permissions and contents, then shares read-only package files through hard links.
   Each release owns its directories and relative links. Leave installed packages untouched,
   including their permissions. A changed or unverifiable installation falls back to `npm ci`.
2. Activates the newest normal-use approved bundle for Claude, Codex and Antigravity in
   `~/.local/share/aimgr/runtime-bundles/` when its active runtime is older or unavailable.
   Antigravity on Linux x64 is activated the same way. A Mac runs Antigravity straight from
   that folder with no activation ([Antigravity](docs/ANTIGRAVITY.md)).
   Codex activation also installs its administrator privacy policy. Claude's machine-local
   environment identity is created if missing and preserved on subsequent installs, including
   when its bundle does not need activation. A Mac keeps its running sessions. Linux Claude
   activation refuses while any Claude session runs; the installer never stops one.
3. Points `aim` and `aimgr` at the release with `scripts/install-local-bin.sh`.
4. Copies only the `aimgr` skill into `~/.agents/skills/aimgr`, linked from `~/.claude/skills`.
5. Runs AI Manager's launchd services through `aim`, restarts the long-running ones, and links
   the plain `claude` command to the active reviewed Claude.
6. Sets non-prompting permissions as the default for the plain `claude` and `codex` commands.
7. Removes releases over a week old, unless a running program or a saved setting names them. Claude's
   per-account settings do, and a resumed session reads them again. If it can't read some of that,
   it keeps every release.

A newly approved runtime reaches a machine when its bundle is copied into
`~/.local/share/aimgr/runtime-bundles/`; the next install activates it.

Before installing or updating the Claude launcher by hand, follow
[Installing a reviewed Claude runtime](#installing-a-reviewed-claude-runtime-without-interrupting-coding).

For a new Claude release, point your agent at [`skills/agent-upgrade-test/SKILL.md`](skills/agent-upgrade-test/SKILL.md)
and ask it to sandbox-test Claude version X before approval. The skill
teaches the agent to investigate how information reaches Anthropic, pursue
unexpected behavior and distinguish new exposure from accepted risks. Existing
offsite tests preserve known privacy and workflow guarantees; they do not limit
the investigation. The skill retains the complete tested bundle and obtains a
cold code review of both the implementation and the explanation of its protection.
It currently supports Claude only; testing and review do not grant normal-use
approval. Its [plan and accepted-risk audit](docs/aelaguiz/AGENT_UPGRADE_TEST_SKILL_PLAN_2026-11-02.md)
record the scope and validation.

The review also uses `skill-authoring` (including its shared orchestration policy)
and `model-routing`. The package locates a separate aimgr checkout and can be
loaded from a path outside this repository.

Configure every machine with the same authenticated TLS URL and key prefix. Obtain the password from the Redis Cloud console or copy the private Redis configuration from an already attached host. Replace the example hostname, port and password below with the private connection details; never commit the real URL.

```bash
aim redis configure \
  --url 'rediss://default:<password>@redis.example.com:6379' \
  --key-prefix aimgr:v1: \
  --primary-host redis.example.com \
  --transport tls
```

Normal certificate verification works with the system trust store; no custom CA or client certificate is required. The Mac Studio uses this same configuration. The temporary relay for sessions started before the October 20 migration removes itself after those connections finish. See the [migration record](docs/REDIS_CLOUD_MIGRATION_2026-10-20.md) for its status path. The current deployment targets are listed in the [fleet inventory](docs/FLEET.md).

Check the attachment:

```bash
aim redis config
aim redis ping
aim redis snapshot
```

## Redis snapshots

Use `aim redis export --out <snapshot.json>` for a reviewable backup. A reviewed snapshot can seed a
new Redis prefix with `aim redis import --in <snapshot.json>`. Generic import accepts Claude policy-only
candidate records, but rejects Claude credential and identity material. Managed Claude primary
credentials stay local. Existing separate Prime/Pi Anthropic grants remain Redis-backed and refresh on demand.
New shared-grant enrollment through `aim login` has been removed.
Snapshots and exports omit API-key accounts and their provider admin keys.

## Runtime Commands

Normal account maintenance:

```bash
aim claude login <label> --manual-callback-stdio
aim codex login <label> --manual-callback-stdio
```

Scheduled OAuth maintenance on the M3:

```bash
aim auth maintain
cd ~/workspace/aimgr
bash scripts/install-auth-maintainer.sh
bash scripts/install-auth-maintainer.sh --uninstall
```

`aim auth maintain` handles local Claude and Codex logins and shared xAI credentials. Prime/Pi Anthropic credentials refresh on demand through their separate legacy path.


Managed Claude sessions can use Figma's official remote MCP after one work
account authorization per machine. Run these commands from the installed AIM:

```bash
aim claude figma login --email <work-email>
aim claude figma status --fresh
```

Open the printed authorization URL in BrowserOS Work. For a remote machine,
choose a port with `--port` and forward that localhost port over SSH for the
OAuth callback. AIM verifies the account with Figma and installs a local
renewal timer. Eligible Claude launches pick up `figma-work` automatically.
Assigned proxy routes and strict MCP configurations keep their existing MCP
servers. See the [Figma MCP plan](docs/KEEP_FIGMA_MCP_SIGNED_IN_2026-11-25.md).

Redis administration and repair:

```bash
aim redis configure --url <redis-url> [--key-prefix <prefix>] [--primary-host <host>] [--transport tls]
aim redis config
aim redis ping
aim redis snapshot
aim redis export --out <snapshot.json>
aim redis import --in <snapshot.json>
aim label rebind <label> --provider <provider> --confirm
```

Status:

```bash
aim status
aim status --json
aim status --compact
aim status --all-accounts
aim status --cluster
aim cluster status
aim cluster status --json
```

The text tables hide blocked Codex and Claude accounts. Counts use the displayed
accounts. `aim status --all-accounts` includes blocked and unsigned-in
accounts. `aim cluster status` combines every AIM machine into one table per provider.

**Which pool to read.** `aim status` and `aim claude status` describe one machine: its logins, and the usage
readings it took itself. A machine can read usage only for accounts whose login is current there, so its pool
is not the fleet's. On November 25, 2026 the M5, where 41 logins had lapsed, reported half the Claude pool
left while every machine together reported a fifth, and a dashboard built on `aim status --json` showed the
wrong half. For how much of the pool is left, read `aim cluster status`, or `aim cluster status --json` from
code: the same `pools`, built from every machine's freshest reading of each account. Each pool says which it
is in `readings` (`"this machine"` or `"every machine"`), and `stale` and `oldestAgeMs` count readings over
an hour old. One machine's status stays the right read for what can launch on that machine now.

Claude account rows include `opusUsedPercent`, `opusResetAt`, `opusObservedAtMs`
and `opusBlocked` when the selected reading includes an active Opus usage
window. The timestamps are in Unix milliseconds. Unavailable fields are
`null`. A measured `0` means the window has no reported usage.

Claude status lists paid extra usage by seat separately from Max 20x weeks.
Max 20x weeks use the November 24, 2026 measured scale. Since December 21,
2026 at 20:06 UTC, the planning weights on that scale are 2 for Max 20x
and 0.92 for Team. They go back to 1 and 0.46 on January 4, 2027 at 00:00 UTC,
when Claude's holiday offer ends. Account percentages and reset times come from Anthropic.
JSON reports the last known spending and monthly limit in `usage.extraUsage`
and `money.extraUsage`. A `null` reading means no paid usage state was reported,
not that it was reported off. Paid extra usage does not change the weeks left,
the runs-out forecast, or which accounts AI Manager picks for new Claude work.

Codex accounts blocked on every responding machine stay out of the pool. The table hides them unless
there is a credit or limit reading to show. Each row shows its usage, how many machines have it signed in (`on`), and
one `machines` cell naming only the exceptions: `all`, `all but mini-4, mini-5`, or the few machines
with a login. A `!` after a name means it needs signing in again, `?` unknown. Usage columns no
account has a reading for are left out. A grid above the tables counts each machine's own Claude
and Codex logins and shows the weekly capacity left on those accounts. The Codex summary also
totals unused reset credits when reported. Machines that do not answer are named, marked `x` in that grid, left out of
`machines`, and cause a nonzero exit. `aim status --json`
retains all accounts in `accounts`. Its `pools.claude` and `pools.codex` entries
use the text tables' account rows, counts, weekly capacity, and reset schedule.

**Fleet sampling.** Ordinary status commands can refresh an eligible local
provider cache. They read pace history without adding or trimming samples.
Only the scheduled fleet capture uses `aim cluster status --json --record-pace`.
It can include `--refresh-codex HOST/ACCOUNT` to refresh one stale meter. Each
Mac returns the local status and the full Claude collector response together.
During an upgrade, only a Mac returning the older general report needs the
separate Claude command. The remote wait is bounded within the capture's 45 seconds.

The collector saves the newest valid provider reading per account, including
each workspace member's own meter. Claude and Codex keep their 25-hour
histories under existing Redis keys. Antigravity keeps its samples beside
each enrollment. Normal spacing is ten minutes, with a new sample on a
change of plan or reset period. A newer reading still contributes to the
current estimate inside that spacing. `checkedAtMs` dates the fleet capture.
`accountRows[].observedAtMs` is the original provider observation time, in
Unix milliseconds. A passed reset keeps its dated balance until a new
reading arrives. `awaitingResetReading` counts these weekly balances.

`pace`, `pace4h` and `pace24h` cover the trailing 1, 4 and 24 hours. Each
reports weighted plan weeks used, the longest measured span in hours and
the sum of unrounded per-account rates per day. Missing rates are null.
Zero requires observed idle time. A short or stale span is divided by the
full requested window. Meters older than 15 minutes are stale. Across a
reset, the calculation sums changes observed on either side. It leaves
the gap between periods unmeasured. A change of plan starts a new series.
A member who joined during the window counts from the verified opening
balance. The rate still divides by the full requested interval. A first
sighting or a login enrollment date alone leaves a short history.

The usual scheduled capture needs no manual input. If separate provider
evidence confirms a subscription start and a weekly meter at that instant,
`aim cluster record-opening FILE` accepts one JSON object with `pool`
(`claude`, `codex` or `agy`), `label`, `plan`, `verifiedStartedAtMs`,
`observedAtMs`, `weekUsedPercent` and `weekResetAt`. Use Unix milliseconds
for all three times. Supply the actual starting percent used, even if it
was nonzero. The start and observation times must match and fall within
the retained 25 hours. The command checks the enrolled account, plan and
reset against its earliest scheduled sample. It can add an earlier reading
or mark an identical one. A conflicting reading or a later claimed start
is rejected. Claude and Codex use fleet history. For Antigravity, run the
import on the enrolled Mac that holds the history. No import updates
current balances, fills a reset gap or changes launch eligibility.

`historyStatus` is `ok`, `partial` or `unavailable`. Each `paceQuality`
window separately counts `historyFailedAccounts`, `missingBaselineAccounts`,
`shortAccounts`, `staleAccounts`, `resetGapAccounts` and `joinedAccounts`.
On the scheduled collector, the private `~/.aimgr/cluster-status.json` cache
retains the last supported rates and dated meters, without local grants.
`lastKnownPace` holds previous rates under the original window names and
timestamps. A missing host's `lastKnown` account row stays out of current
totals and cannot establish local access.

`pace4h.daysWithoutRefills` divides the observed balance by the measured rate.
`pace4h.lastsUntilMs` also projects the return of spent capacity at scheduled
resets over seven days, assuming work can move between eligible accounts.
A null date with `forecastComputed: true` means no projected depletion during
those seven days. No fresh rate, a zero rate or no current balance leaves
`forecastComputed: false`. Mixed pools report `planPaces` in each plan's own
weeks. A Claude pace measurement uses the planning weights in force when it
began. One that spans a change of weights counts as incomplete.
Codex Business Premium counts as 0.2 Pro Max weeks (the $100 tier, one fifth
of Pro Max). A plan with no listed weight counts as one week, marked by
`estimatedWeights`.

Subscription rows keep `weight` separate from `subscriptionVerified`.
`providerAllowed` carries explicit permission when reported, otherwise null.
`exclusionReason` distinguishes `provider_limit` from Codex's `local_reserve`
at 95% use. A missing five-hour reading is unknown. Codex `weeklyOnly` is true
only with explicit provider evidence of a weekly-only contract. A local launch
still checks the assigned account, provider permission, required windows and
credits independently.

In Codex status, **on credits** means the account has hit a plan limit and OpenAI
is letting it continue on paid workspace credits. The row shows the remaining
balance when the signed-in account can see it. A workspace or member spending
limit stops the fallback. Workspace credits are separate from both Pro Max weeks
left and the forecast for when plan allowance runs out.

Account notes are shared through Redis and appear in status and account-use
output, including when an account is hidden from the main status tables. Notes
are advice; they do not change eligibility or automatic selection. Add, read,
replace, or clear a note with:

```bash
aim note set iphone_se_1 "Reserved for Mac Mini 1" --provider anthropic
aim note show iphone_se_1 --provider anthropic
aim note clear iphone_se_1 --provider anthropic
```

The provider can be omitted for a label that belongs to only one provider.
Notes require Redis and are not stored in machine-local status caches.

The `pool` row weights usage by plan size. Its `wk_in` shows the time until weekly
resets return half of the capacity currently used. The lines below give total, used,
and remaining capacity in Max 20x or Pro Max weeks. They show how much is open now,
behind a five-hour limit, or on accounts at 95% weekly usage or more, and how much
comes back at each horizon from six hours to five days. Readings over an hour old,
missing weekly readings, and plans with no measured size are called out when present.

Hourly usage and agent activity history (foreground process, stop with Ctrl-C):

```bash
node scripts/snapshot-aim-usage.mjs --watch
```

The first capture runs immediately when no recent snapshot exists. On restart it waits until
one hour after the last completed capture. `--once` captures a single sample, and `--rebuild`
regenerates the CSV files from saved JSON without contacting providers. Private files under
`~/.aimgr/usage-snapshots/` include
timestamped JSON snapshots, `usage-samples.csv` with within-window drain rates, and
`activity-sessions.csv` with recent Codex and Claude sessions on the current host and `home`.
Codex account labels inferred from matching weekly reset times are marked as inferred;
Claude managed-home labels are exact. Process matches and recent transcript activity are
separate columns, so a recently changed session is not automatically called live.

Target projections:

```bash
aim rebalance hermes
aim auth write hermes <label> --auth-file <abs-path>
aim codex use [label]
aim codex resume-fresh <session-id> | --last [--dry-run] [--no-goal] [--keep-reasoning] [--drop-compaction] [--max-copy-mb <n>] [--archive-source]
aim codex watch [--once] [--interval-seconds <sec>] [--rotate-below-weekly-remaining-pct <pct>]
aim codex privacy status [--json]
aim codex login <label> --manual-callback-stdio
aim codex logout <label>
aim hermes watch [--once] [--interval-seconds <sec>] [--rotate-below-weekly-remaining-pct <pct>]
aim claude login <label> [--email <email>] [--proxy <profileRef>] [--manual-callback-stdio]
aim claude logout <label>
aim claude inventory [--json]
aim claude status [account...] [--fresh] [--verbose] [--json]
aim claude usage [account...] [--fresh] [--verbose] [--json]
aim claude list [count] [--json]
aim claude resume [<row-or-thread-id-or-name>] [--account <label>] [--switch-account fable|opus|sonnet]
aim claude run -- -p --model opus --effort medium
aim claude run [opus|fable|sonnet] [--resume]
aim claude run <label> (opus|fable|sonnet) [--resume]
aim claude run <label> [-- <claude args...>]
aim agy login <label>
aim agy status [<label>] [--json]
aim agy privacy status [--json]
aim agy refresh <label>
aim agy run [label]
aim agy run [label] -- --print <prompt>
aim agy resume <label> <conversation-id> [-- --print <prompt>]
aim agy resume-fresh <source-label> <conversation-id> [--to <destination-label>] [-- --model <model> --effort <level>]
aim agy logout <label>
aim pi use
# Explicit provider bindings; omitted providers remain unchanged
aim pi use --codex <auto|label|off> --claude <fable|opus|sonnet|label|off>
aim pi status
aim pi uninstall [--provider <openai-codex|anthropic>]
aim prime use --codex <auto|label|off> --claude <fable|opus|sonnet|label|off> --grok <auto|label|off>
aim prime run codex
aim prime run claude
aim prime run grok
aim prime resume <path-or-id> [--rotate]
aim prime status
aim prime uninstall [--provider <openai-codex|anthropic|xai>]
```

Antigravity uses the official `agy` binary and one local native Google grant per
connection label. Linux x64 and macOS arm64 use separate reviewed runtime bundles.
`aim status` and `aim agy status` show local sign-in, launch readiness, and
Antigravity rate limits. They use Google's CLI to refresh missing or expired
quota for eligible local connections, reuse readings for five minutes, and keep
the last successful reading and its timestamp if a refresh fails.
`aim status --cluster` (also `aim cluster status`) uses the same refresh policy
on each host and shows where each connection can run alongside its newest quota
reading. Run `aim agy refresh <label>` to force a quota read for one account.

The `Ultra weeks` unit means an Ultra 20x week. AI Manager weights Ultra 20x
at 1, Ultra 5x at 0.25 and Pro at 0.05. The native `observation.plan` may
say only `Ultra`. That establishes a paid plan while leaving its weight null
until the purchase inventory supplies the tier. Its native weekly and
five-hour quotas remain available. Explicit provider tiers take precedence.

To apply a verified purchase or plan change, use `aim agy set-plans tiers.json`
with a JSON object such as `{"example-seat":"Ultra 5x"}`. The command accepts
only enrolled subscription labels and the two named Ultra tiers. It updates
the supplied labels in the shared roster and reads them back. It changes no
credentials. The enrolled machine retains the matching tier with the local
observation so `aim agy status LABEL --subscription-only --json` can report
the same plan, weight and subscription evidence independently of Redis.
[Using Antigravity with AI Manager](docs/ANTIGRAVITY.md).

Managed Claude Code launches default to Opus 5.6 on every account. The `sonnet` alias selects Sonnet 5.6. Explicit model IDs keep their requested version.

For a new one-shot helper, use `aim claude run -- -p --model opus --effort medium`
with a prompt argument or piped input. The model alias (`opus`, `fable` or
`sonnet`) selects an eligible subscription. AI Manager uses its normal managed
settings, tools and launch recording. It leaves the caller's effort flag alone
and writes account notes to stderr. Use the explicit account form for temporary
sessions or a bound API key.

Every managed Claude launch starts with full permission. A `--permission-mode`
flag or a `defaultMode` in `--settings` wins over that. A launch that passes
`--allowedTools` stays limited to that list, and `--tools` limits a read-only
reviewer in any mode. Installing a release sets the same default for plain
`claude` in `~/.claude/settings.json` when it names no mode.

Run `aim claude resume` in a terminal to choose a local managed Claude session.
The picker lists the most recently used sessions first, with their saved title
(or a preview of the first user prompt), age, account, and working directory.
Type a displayed number and press Enter to resume; `n` shows older sessions,
`p` shows newer sessions, and `q` or an empty Enter cancels. The selected session
resumes in its own working directory with its recorded model and effort, using
the original account when available. If that account is busy or requires login,
AIM forks the conversation onto another available account while preserving the
recorded model and effort. Cross-account forks stage a temporary copy with new
session, message, request, and tool IDs, then resume the full history under a
fresh destination session. The original transcript stays untouched. Exact
conversation text and tool output still cross to the destination account and
can correlate the accounts by content. Raw `aim claude run <label> -- --resume`
also stages a source transcript when it belongs to a different account.
Login failures require a successful live usage check
on the replacement account before launch. `--switch-account <preset>` checks
available usage for the requested model before it forks the session and
reports the earliest known reset if it finds no usable account.
`--account` and `--switch-account` also work with the picker. For scripts, use `aim claude list --json` and an explicit selector.

Codex uses an approved immutable runtime and a separate account directory for
each local login. `aim codex login <label>` authorizes that account on this
machine; `auth.json` and refresh tokens are never imported from the shared pool
or exported to another machine. Each destination needs its own login. Prime/Pi
credentials retain their separate authority. Shared settings remain editable,
including relative paths and skill enable switches; a new vendor-visible folder
outside the launch grants needs a new session. Ordinary shell tools keep their
normal permissions. Codex's optional diagnostic exporters are disabled, including
custom collectors. Organization-owned remote policy is an accepted gap.

Independent MCP credentials keep their OS-user scope across Codex account homes,
without the OS keychain. AIM launches Codex with `mcp_oauth_credentials_store="file"`
and refuses any other effective mode, because a keychain item created by another
program makes macOS ask for the login password, and unattended machines cannot
answer. Codex keeps MCP OAuth tokens in `$CODEX_HOME/.credentials.json` and rewrites
that file in place, refusing a symlinked path, so each account home hard-links the
shared `~/.codex/.credentials.json`. One sign-in per machine serves every account,
and the shared `~/.codex/mcp-oauth-locks` directory serializes refreshes. AIM creates
the shared file as an empty store (`{}`) before the first sign-in, so a sign-in in any
home reaches every account. Removing the last MCP login deletes the file in that home
only; the other homes keep the old entry until it is deleted from `~/.codex/.credentials.json`. The reviewed Mac runtime still carries its approved
exception for the default Keychain database; AIM's MCP sign-ins no longer use it.
Linux allows same-user mount-table reads so unchanged native read-only reviewers
keep working.

Install an explicitly approved complete Codex bundle with
`scripts/install-local-bin.sh --codex-runtime-bundle /absolute/bundle`. This uses
the same protected copy/admission transaction as Claude, provisions a local
environment identity, and installs required local Codex policy. It requires
neither a proxy nor Chrome. An upgrade preserves the environment identity and
running sessions. On a cloned destination, run
`sudo python3 scripts/install-codex-runtime.py /absolute/bundle --node /absolute/node --user "$USER" --activate --provision-clone`
before using Codex; that replaces the copied identity and requires fresh local
logins. Keep the source machine's identity unchanged.

`aim codex privacy status --json` checks the approved immutable installation, local policy,
environment provisioning and pending maintenance without running Codex or
contacting Redis/OpenAI. `aim codex mcp-migrate` and `aim codex mcp-recover` are
retired: they moved MCP tokens into the OS keychain, which left password dialogs
open on unattended machines ([findings](docs/CODEX_KEYCHAIN_PROMPTS_2026-11-12.md)).
Both now print that there is nothing to do. The full contract and test plan are in the
[Codex privacy and proxy plan](docs/aelaguiz/CODEX_PRIVACY_PROXY_PLAN_2026-11-01.md).

Codex's built-in file and image tools can use the whole `~/workspace`, `/tmp`,
Downloads and the screenshot directory, including subdirectories and files
created after launch. macOS uses its screenshot-location preference (Desktop by
default) and its per-user temporary folder, so screenshot thumbnails work too. Linux respects XDG Downloads/Pictures locations and includes
`Pictures/Screenshots`. Add other workspace or screenshot folders in the
machine's existing `~/.aimgr/config.yaml`:

```yaml
codexWorkingDirectories:
  - ~/another-workspace
  - /mnt/screenshots
```

Unavailable optional default folders are skipped; an invalid directory explicitly added to AIM config produces an error. These are recursive read/write grants; the selected native Codex permission
mode still applies. Paths may be absolute or relative to
the user's home; `~/` is supported. New directory settings take effect in new
sessions. `--add-dir` selects an additional directory for a launch; `--image`
selects the individual outside image without granting its siblings. The whole
home or disk cannot be granted as a work directory. Ordinary shells, browsers,
MCP servers and developer tools keep their normal OS permissions; the vendor
file policy does not impose a blanket sandbox on those tools. Files within an
approved working directory are readable regardless of their contents.

Managed Claude primary login is local to each machine. Run `aim claude login <label>`
on every machine where that account is used; `aim claude logout <label>` removes that
machine’s primary login. For a new label with an assigned proxy, select its existing
profile with `aim claude login <label> --email <email> --proxy <profileRef>`.
Both providers always use a manual callback; neither opens or selects a browser.
`--manual-callback-stdio` selects JSONL input/output for automation; without it,
Claude accepts a callback URL or native `code#state` and Codex accepts a callback URL
as plain text. An existing proxy assignment cannot be changed by login.
Existing label homes, history, settings and third-party credentials remain in place.

For a remote machine whose browser is on the original host, run
`aim claude login <label> --manual-callback-stdio` on the destination. A new
label also needs `--email <email>` and, when assigned, `--proxy <profileRef>`.
The command emits a JSON line with `type: "auth_url"` and a URL. Validate the
original browser profile and assigned route on the browser host, then open that
URL there. Return the complete native callback privately to the destination as
one JSON line on stdin: `{"url":"<callback URL>"}` or
`{"code":"<native code#state>"}`. The destination validates the callback and
its native Claude process completes the exchange. Keep the URL and callback out
of shell history and shared logs; do not copy browser state or primary tokens.
The command emits a result or error as JSON and times out after five minutes.

Prime/Pi's legacy Anthropic helper may refresh its separate Redis-backed grant
on demand when the token is due or rejected. That maintenance uses a separate
legacy home and does not refresh or export the managed Claude primary login.

Claude proxy routing is optional and configured per account. Accounts without
an assignment do not need proxy infrastructure, Chrome/CDP bindings or route
helpers. All AIM-managed Claude executions require an explicitly approved exact
Claude runtime; `aim claude privacy status [account] [--json]` inspects the selected
build, approval and local process inventory without running Claude or contacting
a provider. For an enrolled account, native
Claude and AIM requests use its assigned route, and login uses its existing
account-specific Chrome/CDP instance. On macOS, a transient connectivity check
failure gets up to 60 seconds to recover while existing sessions keep their
assigned route; new launches wait for verification. An unexpected exit address
or a lost tunnel/adapter still stops affected work. The Mac proxy service
restarts automatically after failure, with a ten-second launchd throttle, and
verifies the same assigned exit before admitting work again. Recovery does not
automatically resume a session or replay a failed scheduled job; later independent
scheduled occurrences retain the normal scheduling rules. Same-account sessions
remain concurrent.
Reinstalling the macOS proxy helper with the same assignments reloads its monitor
code in place: active sessions, SSH tunnels and network adapters keep running.
Changing proxy assignments still requires the affected work to stop.

`aim status` and `aim claude status` show each Claude account's assigned proxy
(`none` for accounts without an assigned proxy) and its current native service health: `running`,
`stopped`, `starting`, `not installed`, or `unknown`. A stopped service displays
`PROXY DOWN` and `restart assigned proxy` instead of `READY / use now`. The JSON
field is `egress.health`; local health is checked again even when usage or Redis
data comes from cache. This reads the Mac service's failure markers and recorded
process lifetimes, or Linux systemd service state. It does not restart services
or send extra network probes; native launch still verifies the assigned exit.
When that profile is not configured on this machine, it shows
`NO ROUTE` and `don't have a route to this account`. Automatic selection,
including scheduled jobs, skips that account without probing its credentials.
Installing its local profile makes it available to the picker. A configured
route that fails still stops the launch with a clear proxy error; an explicit
account launch also requires its assigned route. Cached usage cannot override
these checks, and Redis-down status rechecks the current local configuration.

Follow the [Claude privacy setup and transition plan](docs/aelaguiz/CLAUDE_PRIVACY_PROXY_WORKLOG_2026-10-30.md#8-implementation-order-and-scheduled-transition)
to install the Linux or macOS helper and configure the local profile before
enrolling a stopped account with `aim claude proxy set <label> <profileRef>`.
After enrollment, use the normal commands and schedules without a daily proxy
flag. The plan also records the telemetry opt-outs, acceptance tests and verified
platform limits.

The [per-machine Claude plan](docs/CLAUDE_PER_MACHINE_PRIVACY_AND_LOGIN_2026-11-07.md)
applies private installation IDs and scoped vendor file/device access to all managed
Claude sessions, whether direct or proxied. It preserves native tools, skills, MCP,
concurrent sessions, history, scheduled work, normal background Bash and local
subagents. Managed sessions disable detached conversations/agent view, Remote Control
and remote feature flags, prevent unapproved updates, and fix custom HTTP headers
at startup. Header edits and newly selected outside paths take effect in a new session.
The default working areas include workspace, temp, Downloads and screenshots, along
with previously trusted projects and configured or explicitly selected directories.
Configure additional roots with `claudeWorkingDirectories` in `~/.aimgr/config.yaml`.
Claude-specific telemetry, error reporting and detailed tracing are disabled; AIM
preserves generic `OTEL_*` settings in Claude's launch environment. Claude 2.1.317
itself removes them from ordinary child processes. Collector acceptance is tracked in
the plan.
On macOS, Claude's privacy sandbox ends when it executes an ordinary tool.
Shells, Chrome, MCP servers and their children retain normal host access;
direct Claude self-spawns retain Claude's restrictions. Assigned proxy routing
is independent of this sandbox and remains enforced.

Once an exact runtime bundle has been reviewed and explicitly approved, install
it with
`scripts/install-local-bin.sh --claude-runtime-bundle /absolute/path/to/approved-bundle`.
The installer validates the approved manifest and immutable package before
activating it. It does not approve arbitrary downloaded versions. The plan's
upgrade playbook defines review, testing and rollback for later Claude updates.


### API-key budget accounts

Bound pod members can use Anthropic workspace keys with Claude or OpenAI project keys
with Codex. Give each member a dedicated workspace or project so its cost report reflects
that member's spend. Enroll the launch key and the organization admin key from standard
input. AIM uses the admin key to read cost reports and price Anthropic usage
for UTC days the cost report has yet to cover.

OpenAI refuses Codex on the Fun Country organization's API keys while that organization
is linked to the ChatGPT Business plan for its $500 of free API credit a month (since
December 24, 2026). An OpenAI account here needs a key from another organization, or the
CFO to unlink the credit first. Pod Base page PG-5463 has the details.

```bash
aim keys admin anthropic < /path/to/admin-key
aim keys add anthropic atlas --workspace wrkspc_… --start-date 2026-12-04 < /path/to/workspace-key
aim keys admin openai < /path/to/openai-admin-key
aim keys add openai scribe --budget 500 --workspace org-… --project proj_… --start-date 2026-12-04 < /path/to/project-key
aim keys list
```

Bind the roster member to `claude:atlas`. The pod launcher supplies the member on
`aim claude run atlas --member <pod>/<member>` and
`aim claude resume <session> --member <pod>/<member>`. For Codex, bind the member
to `codex:scribe` and use `aim codex run scribe --member <pod>/<member>` or
`aim codex resume <session-id> --member <pod>/<member>`. Codex keeps the project key
and its threads in `~/.aimgr/codex-homes/scribe`. Those threads resume only on their
original account, and `aim codex resume-fresh` is reserved for ChatGPT accounts.

A budget is optional. Pass `--budget <dollars>` only when Amir sets a figure.
Without a budget, the key runs until the provider's credit runs out. With a budget,
AIM refreshes spend before each start and resume and refuses when spend is unavailable
or the budget is spent. `aim keys may-go-past atlas on` allows launches beyond the AIM
budget while any provider limit still applies.

Across monthly resets, the pod watcher's
five-minute pass uses AIM's budget status to stop a member whose budget is spent.
`aim status` and `aim cluster status` show spend, dollars left, spend per day, reading age,
and the recorded provider limit. A warning appears when dollars left falls below that limit.
`aim keys limit` records the value you set in the provider console.

`aim keys balance anthropic` reads the credit balance and grants through BrowserOS neo's
signed-in Work profile on the M5. On the M5, `npm run console-balance:install` installs a
reader that refreshes the shared balance every 15 minutes. Local and cluster status show
the balance with its reading age and machine.

`aim keys rotate atlas` reads the replacement key from standard input and keeps the budget and
spend history. Use `aim keys budget atlas <dollars>` to set a budget,
`aim keys budget atlas none` to clear it, and `aim keys remove atlas` to remove the account.

Gemini API keys are Antigravity accounts, not seat-bound budget accounts. Enroll
one key per Google project using standard input:

```bash
aim keys add gemini gemini-work --project PROJECT_ID --billing-account BILLING_ID --google-account GOOGLE_ACCOUNT --browser-profile Work < /path/to/gemini-key
aim agy run
aim agy run gemini-work
aim keys balance gemini
```

AIM validates the key with Google's models endpoint before enrolling it. The
key joins the automatic Antigravity rotation on every machine without sign-in,
a pod member or an AIM budget. The native client gets the key only through its
private launch environment. `aim keys balance gemini` reads AI Studio for
each billing account with a BrowserOS neo profile configured. Set or clear
that profile with `aim keys browser-profile <label> <name|none>`. Use the
profile where the key's Google account is signed in. Nothing runs it on a
schedule: it opens a BrowserOS window for each profile without one, and on
December 11, 2026 Amir stopped the scheduled reads because those windows kept
appearing on his screen. Run it only when Amir asks. Status shows eligible
credits, the billing tier cap, monthly project spend and reading age per
billing account from the last reading.
A reading at the billing tier cap marks the key limited, and so does Google
refusing it for lack of prepaid credit or a billing problem. AIM checks that itself
and every machine skips the key until Google takes it again. Missing or old
readings alone do not prevent selection. `aim keys rotate`, `list` and
`remove` also work for Gemini keys. Status separates Claude, Gemini and Codex
API-key dollars; Antigravity quota totals count only signed-in accounts.

### Claude detached sessions and existing daemons

New AIM sessions disable Claude's optional detached-conversation system. Native
`--bg`, `--background`, agent-view, daemon and detached-job management
commands (`attach`, `logs`, `stop`, `kill`, `respawn`, `rm`) fail locally with an
explanation when native Claude would interpret them as commands. Literal prompt
text remains available with `-p`. `/background` and agent-view prewarming stay off; `/fork` uses an
ordinary asynchronous subagent instead. The built-in `claude` agent subtype is
unavailable, while `general-purpose`, background Bash, normal concurrency,
skills, MCP, history/CLI fork and AIM schedules remain available. See the
[review and implementation plan](docs/aelaguiz/CLAUDE_DETACHED_SESSION_REMOVAL_PLAN_2026-11-02.md).

This does not stop an already running daemon. `aim claude privacy status --json`
reads kernel executable identity and reports observed process roles without
running Claude, contacting Redis or signaling anything. To retire an old owner,
first agree which work may end, record its PID, kernel executable and start time,
and recheck all three immediately before sending that exact PID `SIGTERM`.
On Mac use `proc_pidpath`/the inventory helper for the executable and
`ps -p <PID> -o lstart=` for the start time; on Linux use `/proc/<PID>/exe` and
`/proc/<PID>/stat` start time. Re-inventory after exit. An unknown role, changed
identity or uncertain work means investigate, not a wildcard kill. Never use
`pkill claude`, delete saved jobs/settings, or run the raw vendor's management
fast path as a shortcut around AIM admission. Existing session cleanup is a
separate explicit transition; installing this change does not perform it.

### Installing a reviewed Claude runtime without interrupting coding

The [Claude 2.1.317 verification record](docs/aelaguiz/CLAUDE_2_1_317_UPGRADE_VERIFICATION_2026-11-03.md) records the tested bundles, final source, cold review, installation and retained evidence for the latest completed upgrade.

The installed `aim` wrapper executes the checkout it names. If that path is a
working checkout, `git pull`, switching branches or updating `main` changes the
live launcher immediately. **Install the launcher from a fixed release directory
or dedicated checkout that will not move with development.** Keep the previous
working release until the replacement passes its installation checks.

A Claude version, a passing test report and an installable runtime bundle are
three different things. The bundle contains the exact tested Claude executable,
launcher, credential adapter/other helpers, policy and complete manifest. Its
approval covers their hashes, platform and policy, not just the Claude version
string. The version lock applies to Claude and its reviewed runtime artifacts;
it does not lock macOS or Linux releases or require machines to run the same OS
version. The recorded test OS is evidence provenance, not a launch requirement.
An actual failure to apply the sandbox still stops the launch. Before terminating a test VM, retain that complete bundle
in durable restricted storage, record its digest and source revision, then
retrieve it into a fresh directory and verify every file against the manifest.
Retaining source code and test logs alone is insufficient. Do not call a bundle
available until this retrieval check passes.

Use this order for a runtime change:

1. Inspect the selected Claude bytes, installed approval and running owners
   with `aim claude privacy status [account] --json`, which does not execute
   Claude. If the current release predates that command, run the new release's
   `node /absolute/path/to/release/bin/aimgr.js claude privacy status --json`
   directly without changing the live wrapper. Distinguish a different version from a
   missing, invalid or incompatible runtime. Do not run an unapproved
   `claude --version`, and do not download a new Claude merely to repair a
   missing AIM bundle.
2. Complete offsite verification and cold review, retain/retrieve the full
   tested bundle, and record the user's approval of those exact artifacts for
   normal use. Test-only authorization does not authorize a personal machine.
3. Prepare the fixed AIM release and its exact dependencies (`npm ci` in that
   release, not through another checkout's `node_modules` symlink). Run the
   file-only installer to stage the approved bundle. Staging needs administrator
   access but does not activate the bundle or stop running sessions.
   Coordinate administrator authentication with the user. A system dialog may
   identify only `osascript`, which is ambiguous with several agents working;
   label the prompt as AI Manager and say whether it stages files or activates
   them. A canceled dialog is not permission to reopen it unexpectedly.
4. Arrange the accepted transition for affected sessions and schedules. Inventory
   them first; never kill unrelated sessions to satisfy the installer. The
   Mac activation selects future starts and preserves existing sessions and bundles.
   Linux activation still requires stopped owners before reclaiming AppArmor
   policies; per-account identity/proxy transitions retain their own guards. Activate the
   bundle with `scripts/install-local-bin.sh --claude-runtime-bundle
   /absolute/path/to/approved-bundle` **from the fixed release**, so failed
   activation leaves the previous wrappers intact. Do not omit the bundle
   argument on a machine without an approved runtime: the no-argument wrapper
   installer does not check that prerequisite.
5. Verify installed approval, selected binary hash, ordinary/protected modes as
   applicable and the relevant smoke checks before declaring the transition
   complete. Keep the approved compatible rollback and preserve account state.
   Do not resume or replay interrupted work automatically.

Include the user's automatic preset command (for example, `aim claude run opus`)
in the installation smoke test. A successful explicit-account launch alone does
not verify automatic selection. The runtime supports individual Pro/Max OAuth
accounts; automatic sessions and scheduled jobs skip other subscription types
before ranking usage, while those accounts remain visible in account inventory.
The launch-time credential check still applies, and a failed assigned proxy
still stops selection rather than choosing another route.

**2026-11-02 installation incident:** updating the development checkout changed
its live wrapper to code requiring a runtime that had not been installed. The
selected Claude 2.1.316 matched the tested vendor bytes; it was not a version
mismatch. The exact tested Mac bundle had not been retained before rental
cleanup. The user explicitly authorized temporarily restoring the previous
working launcher, preserving the earlier proxy protections while accepting that
the new file/device sandbox and exact-build lock are not active in that temporary
release. This is a specific recovery decision, not permission for a future agent
to bypass admission. A rebuilt helper must be compared with the original approved
hashes. Changed bytes require new verification; never relabel a different bundle
as the original tested artifact.

The temporary local release is
`~/.local/share/aimgr/releases/354be9e-before-runtime-install`; its private
installation receipt records the recovery decision. Previous wrappers are saved
in `~/.local/share/aimgr/launcher-backup-before-temporary-restore`. Do not switch
back to the development checkout as an installation shortcut.

The exact original Mac artifact set was subsequently recovered byte for byte
and freshly retrieved/verified into restricted storage on both the test VM and
the local machine. The [recovery record](docs/aelaguiz/evidence/agent-upgrade-test-2026-11-02/runtime-recovery.json)
distinguishes available files from an active installation. Local copies are under
`~/.local/share/aimgr/runtime-bundles/`; the original test-only archive is retained
separately from the normal-use manifest recording the user's installation request.
The bundle has been staged into the administrator-owned runtime and its complete
inventory verified. The stopped-owner transition remains unfinished. The temporary
launcher remains selected; staging the bundle has not silently activated the new
sandbox. The exact OS-release gate was an unintended expansion of the Claude
version lock and was removed after the user corrected it on 2026-11-02. The
bundle's recorded test OS stays unchanged as historical evidence.

`aim codex use` rotates away from the current Codex account on every successful
call. It prefers labels that have not been selected recently, then uses the
current weekly usage as the tie-breaker, so repeated launches walk the
eligible pool instead of bunching on one low-usage account.
If no eligible alternative exists, it fails with `no_alternate_pool_account` and
preserves the current account. `aim codex use <label>` selects that exact label,
including when it is already active.

AI Manager's automatic Codex picks use plan allowance first and spend workspace
credits only when no account has allowance room. The watch moves new launches
off credits as soon as an allowance account has room.

For the normal interactive path, use `aim codex run`, which picks an account and
launches `codex -p yolo` as one command. It can keep the current account when
it's the only usable one. `aim codex run -- <codex args...>` passes
explicit arguments through, and `aim codex run resume [<session-id>]` or
`aim codex resume [<session-id>]` rotates before resuming a session.

To launch on an explicitly chosen account, use `aim codex run <label> -- <codex args...>`.
It selects that exact label, including when it is already active, without automatic
pool selection. Arguments after `--` pass through unchanged; omit them to launch
`codex -p yolo`. For example, after selecting and checking `writer`:

```zsh
aim codex use writer
aim status --compact
aim codex run writer -- exec --model astra -c 'model_reasoning_effort="xhigh"' --json 'Your prompt'
```

For a resume on that label, pass the native resume arguments after `--`, for
example `aim codex run writer -- -p yolo resume <session-id>`; `resume` before
`--` remains the rotating resume shorthand. Install the same rotating shell
shortcuts on macOS or Linux with `bash scripts/install-codex-shortcuts.sh`
(also run by `scripts/install-local-bin.sh`):

```zsh
c()   { command aim codex run "$@" -- -p yolo -c 'service_tier="fast"'; }
cr()  { if [ "$#" -eq 0 ]; then command aim codex resume-fresh --last -- -c 'service_tier="fast"'; else command aim codex resume-fresh "$@" -- -c 'service_tier="fast"'; fi }
```

The shortcuts are for a person at a terminal, so they run in Codex's Fast tier. Every other launch, `aim codex run`
and `resume-fresh` from agents, scripts and routines, gets `-c service_tier="default"` (the standard tier) from aim
itself, unless its own arguments set `service_tier`. Since it is passed per launch, a tier a session wrote into
`config.toml` or a profile file (toggling Fast does that) never reaches another session aim starts.

The installer loads these definitions at the end of `.zshrc`, overriding older
dotfile definitions that called Codex directly. New terminals pick them up
automatically; in an existing terminal, run
`source "$HOME/.config/aimgr/codex-shortcuts.zsh"`. Interactive launches print
the selected AIM account and previous label before opening Codex. `cr` and
`cr <session-id>` rotate too, and neither launches if no eligible alternate exists.

There is no same-thread resume shortcut. `aim codex resume` rotates the account
and keeps the Codex thread id, which sends that thread id and session id to the
Codex servers under the new account and links the two accounts. It stays
available as a deliberate manual command and warns before launching; do not
alias it (see `CLAUDE.md`, "Codex account rotation rule").

### New thread on a rotated account: `aim codex resume-fresh`

`aim codex resume-fresh <session-id>` rotates the account, copies the thread's
rollout into a **brand-new** thread with the prior turns preserved, and then
resumes the copy:

```bash
aim codex resume-fresh 01a0b222-95ce-7fa3-96d8-680acb15cbcc
aim codex resume-fresh --last --dry-run     # plan only: sizes, retired ids, disk (no rotation, no writes)
aim codex resume-fresh <session-id> --max-copy-mb 512 -- goals
```

What the copy retires, so the two threads are not linkable by metadata:

- the thread id **and** the session id (Codex sends both, plus `prompt_cache_key`
  derived from the session id)
- every turn id and `create_time` inside the replayed items, server-issued item
  ids and `call_id`s, response ids, and context-window ids
- `forked_from_id` / `parent_thread_id` / `history_base` lineage pointers
- the goal row's `goal_id` (the goal itself is carried with a fresh id)
- child thread ids of any subagents the thread spawned (the children stay under
  the old account and are not carried)
- by default, the server's encrypted reasoning and tool-argument blobs

What the copy keeps: the prior turns, and the encrypted compaction blobs that
hold the pre-compaction memory, so a long thread resumes with its history intact.
Codex also gets a per-label `installation_id` instead of one id shared by every
pooled account, and `[analytics] enabled = false` is ensured in the `yolo`
profile file aim launches with.

`--keep-reasoning` keeps the reasoning blobs too (best model continuity);
`--drop-compaction` removes the compaction blobs as well, at the cost of the
pre-compaction memory. The copy is verified before launch: any retired
identifier left outside literal conversation content deletes the copy and aborts
without launching. Only sources that are themselves subagent threads or
paginated fork segments are refused. Copies stream, so multi-GB threads work
(default cap 4 GiB, `--max-copy-mb`). The copy leaves the source untouched.
For copies from the standard active or archived Codex session directory, AIM
publishes a private local usage receipt before exposing the new rollout. The
fleet token collector uses the acknowledged source byte range to count the
original usage once and counts new usage appended to the new thread separately.
The receipt lives outside the rollout sent to Codex.
`--archive-source` archives it through its creating account after the new session
exits. If the source has no recorded creator or that account has no usable local
login, the source is left alone.

`aim prime run codex|claude|grok` selects the account and model, then starts a new
Prime session directly. Use `aim prime resume <path-or-id>` when you want an
existing session instead.

### Scheduled Prime, Codex, and Claude jobs

Add jobs under `routines` in `~/.aimgr/config.yaml`. Set `agent: codex` to run
the native Codex CLI, or `agent: claude` for native Claude Code. Definitions without `agent` keep using Prime, including
existing Prime jobs with `provider: openai-codex`.

```yaml
routines:
  codex-morning-review:
    agent: codex
    calendar:
      - hour: 8
        minute: 0
        weekday: 1
    cwd: /Users/you/workspace/project
    promptFile: /Users/you/.aimgr/routines/prompts/morning-review.md
    herdrSession: work
    spaceTitleFormat: "Codex morning review · {scheduled_local}"
    model: astra
    thinking: xhigh
    profile: yolo
```

The example runs every Monday at 08:00 in the machine's local timezone. Omit
`weekday` for every day, or add calendar entries for more times; weekdays are
0 (Sunday) through 6 (Saturday). Both paths must be absolute and the named
Herdr session must already be running with a focused workspace. The new job's
workspace opens without taking focus.

For Codex, `provider` defaults to `openai-codex`, `model` to `astra`,
`thinking` to `xhigh`, and `profile` to `yolo`. A bare family name (`sol`, `astra`,
`terra`, `luna`), here or after `aim codex run -- -m`, means that family's newest
model in Codex's catalog (`~/.codex/models_cache.json`), so a new release is used
without editing the routine. A catalog written by an older Codex never picks below
the newest version AIM knows (`gpt-6.2-sol`, `gpt-6.3-astra`). The profile must exist in the
Codex configuration and supplies permissions and other settings; use a custom
profile for jobs that need different permissions. The routine explicitly sets
the model/reasoning and uses AIM-selected ChatGPT account authentication.

Every routine may run for two hours. Give a longer job its own limit with
`timeLimitMinutes`; routines without it keep two hours. A run past its limit is
stopped (Codex) or flagged and left open (Claude and Prime).

Nobody watches a scheduled run's terminal, so set `notifyCommand` to tell the
job's owner when a run passes its limit or stops on a failure. It is a command
and its arguments, run in the routine's `cwd` with the message on standard input:

```yaml
    timeLimitMinutes: 240
    notifyCommand: [/Users/you/workspace/project/tell-owner, build-team, "-"]
```

AIM gives each try a minute, tries up to three times and records the outcome as
`ownerNotice` in the receipt. A command that delivered but exited non-zero or ran
over is tried again, so the owner can hear twice; the receipt path in the message
is the same each time. A run stopped with Ctrl-C, or a Claude session someone
typed into, sends nothing. A Codex or Claude run ended by SIGTERM, or by SIGHUP when its
terminal closes, does tell its owner, because a stray `pkill` can end a run nobody
meant to stop. SIGKILL and a power loss tell nobody.

For an installed DeepSeek Codex profile, set `provider: deepseek`,
`profile: dsflash`, `model: deepseek-flash`, and `thinking: high`. This lane
uses the profile's existing DeepSeek API credential and does not select or
rotate a ChatGPT account. The same provider/profile applies to the initial
execution and exact-session interactive resume.
Prime retains its existing required provider/model/thinking fields.

For Claude, use the same schedule fields with `agent: claude`:

```yaml
routines:
  claude-morning-review:
    agent: claude
    calendar:
      - hour: 8
        minute: 0
    cwd: /Users/you/workspace/project
    promptFile: /Users/you/.aimgr/routines/prompts/morning-review.md
    herdrSession: work
    spaceTitleFormat: "Claude morning review · {scheduled_local}"
    model: fable
    thinking: xhigh
```

Claude defaults to `provider: anthropic`, `model: opus` (Opus 5.6), and `thinking: xhigh`. Thinking maps to Claude's `--effort` and accepts `low`,
`medium`, `high`, `xhigh`, or `max`; the chosen model must support that effort.
`profile` is Codex-only. Claude jobs run with `--dangerously-skip-permissions`
for unattended execution, as the native AIM Claude presets do.

From this checkout, prepare and install a schedule with:

```sh
node scripts/install-routines.mjs --prepare codex-morning-review
node scripts/install-routines.mjs codex-morning-review --desktop-off-confirmed
```

Replace `codex-morning-review` with `claude-morning-review` for the Claude example.

Use `--desktop-off-confirmed` only after confirming no Desktop automation also
runs this job. Installing does not run the job immediately. To test one occurrence
now, run `aim routine run codex-morning-review --manual --json`. Remove its
schedule with `node scripts/install-routines.mjs --uninstall codex-morning-review`.

Each Codex occurrence selects an account through `aim codex use`, runs the prompt
file through `codex exec --json`, and opens `codex resume <exact-session-id>` in
the same Herdr pane after the initial task finishes. The prompt is submitted only
once. Codex sessions remain available for interactive follow-up while subsequent
scheduled occurrences can start. Jobs inherit `aim codex use`'s requirement for
an eligible alternate account. A blocked selection fails before the prompt runs.

Each Claude occurrence selects the least-used unlocked eligible account through
the native AIM Claude account path and opens the normal interactive Claude UI
immediately, with the scheduled prompt supplied once at launch. Progress, tool
calls, errors, and the input box are visible while the task runs. You can interrupt
or give further instructions without waiting for completion. The same process
stays open for follow-up; there is no print-mode run or resume handoff.

Account isolation, local authentication, native identity preflight and user
skills/hooks/plugins use the same managed launcher as `aim claude run`. Later
occurrences may share an account on the same machine. Redis must be reachable for
selection. No eligible account fails before prompt submission. The configured
project's existing trust decision in your normal Claude config carries over to
the selected account, so MCP header helpers retain that permission. AIM also
honors your existing `skipDangerousModePermissionPrompt` preference. Any remaining
first-use Claude dialogs appear directly in the interactive UI.

Claude lifecycle logs use `<fire-key>.claude.jsonl`; the full conversation stays
in Claude's native transcript. Receipts record the account, exact session ID,
model, transcript path, prompt hash, turn status, and interactive exit. Native
`UserPromptSubmit` and `Stop`/`StopFailure` hooks observe the scheduled turn.
Later messages and background notifications do not invalidate the prompt.
Completion or a native API failure releases the job's overlap lock while the
interactive session stays available. Observation errors and the job's time
limit flag attention without terminating Claude; an unsettled
job keeps its overlap lock until it settles or its UI exits. Failed occurrences
are never automatically replayed. Hook details follow the
[official Claude hooks reference](https://code.claude.com/docs/en/hooks).

Receipts live in `~/.aimgr/routine-runs/<fire-key>.json`; Codex event logs sit
beside them as `<fire-key>.codex.jsonl`. Receipts include the chosen account,
session ID, prompt hash, usage, completion status, and interactive resume exit.
Codex prompt admission is recorded from `turn.started`; completion requires
`turn.completed` plus a successful process exit. Failures after admission need
attention and are never automatically replayed. Execution stops at the
job's time limit (two hours unless set) with its process group. A failed interactive resume preserves
the completed task's result and records that the follow-up UI needs attention.

All three agents share duplicate prevention, per-job overlap protection, and the
ten-minute admission window after a scheduled time. `--manual` creates a unique
occurrence but still respects overlap protection. Scheduling uses macOS launchd.
After a machine restart, the next launch recovers routine and bootstrap locks
left by the previous boot. Interrupted occurrences retain their receipts and
session IDs; a lock created during the current boot still prevents overlap.
Codex's event protocol follows the [official non-interactive mode documentation](https://learn.chatgpt.com/docs/non-interactive-mode).


### Pi and Prime managed credentials

`aim pi use` keeps its bare behavior: it selects the next-best pooled Codex
label, resolves it to one exact identity, and installs a non-secret external
descriptor for **new root sessions**. `aim prime use` uses the same descriptor
owner. Explicit `--codex`, `--claude`, and Prime-only `--grok` selections may
name an exact label; Codex and Grok also accept `auto`, Claude accepts the
existing `fable`/`opus` ranking, and `off` performs the same guarded local
removal as uninstall. An omitted provider is unchanged.

AIM remains the only managed refresh-token authority. Pi and Prime invoke the
machine-only `aim credential-helper` directly with bounded JSON over stdin and
receive only an access token in memory. Target `auth.json`, AIM local state,
status, backups, argv, and environment never receive an AIM-managed access or
refresh token. The exact label and opaque AIM identity fingerprint are
non-secret and may be persisted by a harness to keep a root session tree
stable across resume and subagents. Ordinary target changes apply to a new root
tree; a loaded Prime root changes labels only through an explicit successful
`aim prime resume <session> --rotate` handoff.

Plain `aim prime resume <path-or-id>` delegates to Prime's ordinary pinned resume
path without changing AIM account state. Add `--rotate` after the active
account is rate limited: AIM reads the session's provider, model, exact binding,
and identity fingerprint; selects the next-best eligible *different* label for
that provider; and asks Prime to compare-and-swap the binding inside that exact
already-live root. AIM writes no target auth or selection history. After Prime
confirms the handoff, AIM attaches the same root through ordinary resume. An
inactive or busy root, stale expected binding, failed handoff, or lack of an
eligible alternate exits without attaching or mutating the saved session. This
manual same-provider handoff supports managed Codex, Claude, and Grok roots.
Automatic credential `advance` remains Codex-only; Claude and Grok never switch
accounts without this explicit operator command.

AIM-managed Pi and Prime homes also receive one global session-identity
extension. Its below-editor banner always shows title, AIM account, git branch,
and cwd. Prime sessions show the full canonical session UUID on a dedicated
second row, so the exact `aim prime resume <session-id>` selector remains visible
even if daemon commands stop working. Unnamed sessions derive a compact title
from the first request; Prime may improve that fallback once from its existing
persisted agent recap. Each new session chooses a colored title pill and stores
that color in the session JSONL, so reloads, exact resumes, and continuity forks
retain the same visual identity. A manual `/name` or `/rename` remains
authoritative.

An explicit AIM provider selection replaces that provider entry immediately. If
it displaces native auth, AIM keeps one private backup at a deterministic path
so turning the provider off can restore direct native use. The backup is passive:
there is no ownership receipt, exact-descriptor guard, or pending-transition
state. `aim pi uninstall` and `aim prime uninstall` restore the backup when the
live entry is AIM-managed; an already-native or foreign live entry is left
untouched and never blocks the command.

`status` always reports local ownership even when Redis is unavailable. A
loaded harness may use an already cached, unexpired access token only until its
five-minute freshness skew; new bindings and refresh-due calls fail closed
until Redis returns. Managed providers never fall through to native stored
auth, environment keys, or another label. Reauthenticate the exact AIM label
for `reauth_required`; for `identity_conflict`, update the target and start a
new root tree.

This boundary prevents accidental persistent secret copies and competing
refresh writers; it is not isolation from another process running as the same
OS user, which can invoke the helper with the user's authority.

Claude sessions on one machine may share an account’s local folder and login;
Claude Code serializes native token refreshes there. Another machine signs in
independently and uses its own local credentials.

The label-free Claude presets pick the account with the most usage left per
session. All of `fable`, `opus`, and `sonnet` score each eligible account by the
tighter of its remaining five-hour and weekly usage, divided by the sessions
that would share it on this machine. Ties go to fewer sessions, then lower
weekly usage, then account name. Provider-blocked or exhausted accounts remain
ineligible.

Claude resume uses the session's recorded account by default. Add
`--account <label>` to fork onto an exact account. Use
`--switch-account fable|opus|sonnet` to choose another account with room for the
requested model. Combine both flags to choose the account and model explicitly. Every
`aim claude resume` preserves the session's last recorded thinking effort,
including account switches and automatic forks: a `max` session stays `max`.
Missing saved model/effort stops the resume instead of substituting preset defaults.
Session names are exact, case-insensitive matches and must be quoted when they
contain spaces; ambiguous names require a row number or thread ID.

In a Herdr pane, a resume gives the session the Herdr name that pane last carried
(`lessons-writer`, say), whoever restarted it. Herdr clears an agent's name the moment
its process exits, so while a session that `aim claude run`, `aim claude resume` or the
Codex equivalents started runs in a pane, AIM notes the name its agent carries, once a
minute, in `~/.aimgr/herdr-pane-names/`. A resume typed into that same pane, for a session
in the same folder, puts the name back once Herdr sees the new session. Anything else (a
resume in another pane or folder, a session someone already named, a pane with no note) is
left alone, and a name Herdr refuses never stops the session.

`aim claude inventory` lists shared Claude account metadata without fetching primary
credentials from Redis. Local sign-in determines whether a managed account can run
on this machine; labels and account policy remain shared metadata.

`aim claude status` and its exact `aim claude usage` alias accept only canonical Anthropic labels in
the shared account metadata. Invalid labels fail before external I/O. Local credential
availability determines whether an account can be checked or launched on this machine.

The usage commands are browserless and cookie-free: they do not inspect browser state, invoke a
model, rotate credentials, or fall back to `claude.ai`. A normal run reuses the strictly allowlisted
provider-usage section in AIM's existing `~/.aimgr/redis-cache.json`. An uncached run makes exactly
one no-retry OAuth usage `GET` per selected ready account, with at most three requests in flight;
`--fresh` bypasses a fresh success entry while preserving the one-request-per-account limit.
Transient failures are briefly backed off. The cache is written atomically with owner-only (`0600`)
permissions.

Accounts whose access token has expired are never sent to Anthropic, and AIM does not refresh idle
accounts. Their last reading is shown for up to eight days with its age in `updated`: usage inside a
window only rises through use, so the reading holds until the window resets, and a window whose
reset time has passed reads `0%`. An unlocked account with a full window reads `LIMITED` with the
time until the limit resets, and automatic selection skips it.

Each managed Claude session also records its own usage. AIM wraps the session's status line with
`src/targets/claude-statusline-tap.sh`, which saves the five-hour and weekly usage Claude Code reads
from each response's headers to `.aimgr-session-usage.json` in that label's config directory, then
runs the user's own status-line command unchanged. A reading under five minutes old replaces the
usage request for that account (`source=session` in `--verbose`), so accounts in use on this machine
cost no provider request. Sessions launched before this change pick up the tap on their next launch.

Human output uses an `account` column, and JSON uses `accounts[].label` plus `missingAccounts`.
Neither schema nor the provider-usage cache contains tokens, authorization headers, raw Redis
credentials, email addresses, account or organization UUIDs, identity/policy objects, native paths,
Keychain identifiers, browser-profile names, raw provider errors, or full provider responses.
Only canonical labels, closed plan metadata, credential/auth states, rate-limit percentages and
resets, bounded timestamps, cache age, and fixed error classifications are exposed.

Claude access-token expiry is not the same thing as subscription inactivity. `credential_expired`
means the stored access credential needs maintenance; `stale_auth` means Anthropic rejected it.
Neither state by itself proves that billing was cancelled. Native Claude owns local
refresh; managed primary tokens are not published to Redis. Genuine reauthentication
is shown as `NEEDS YOU` with `aim claude login <label>`. A label without a
local login is shown as `NOT SIGNED IN` with the same guidance.
Each normal managed launch also inherits the machine's complete user-level
Claude MCP definitions, personal skills, enabled user plugins, and user hooks
at launch time. AIM passes field-only MCP/hook overlays through Claude's native
options; credentials, sessions, project trust, and unrelated user settings
remain label-isolated.

Saved memories are shared across accounts. Claude Code normally keeps a
project's memories inside the config directory, which would give every managed
account its own copy. AIM launches each account with
`CLAUDE_CODE_REMOTE_MEMORY_DIR` set to the normal `~/.claude`, so every account
(and plain `claude`) reads and saves to `~/.claude/projects/<project>/memory/`.
At most once an hour, a launch also moves in anything a session saved in its
own account home, such as a session that was already running before this existed. A same-named
memory with different text is kept beside the shared one as
`<name>--<label>.md`; nothing is overwritten. `aim claude memory` shows the
store, moves stragglers in on demand, and flags a project whose `MEMORY.md`
is past the 200 lines or 25 KB that Claude loads at session start. The store is
per machine. Claude does not document this variable: if a Claude Code update
stops honoring it, the move-in notice will print about once an hour.

Sakana Fugu / Fugu Ultra are API-key accounts (no OAuth). Configure one account name plus its API
key per Sakana subscription. Keys are stored only in the shared Redis credential store; status/list
output shows a redacted fingerprint, never the raw key:

```bash
aim sakana add <account-name> [--key <api-key>] [--tier standard|pro|max|payg] [--subscription <name>] [--notes <text>]
aim sakana use <account-name>
aim sakana list [--json]
aim sakana show <account-name>
aim sakana remove <account-name>
```

Provide the key with `--key`, by piping it on stdin (`echo "$KEY" | aim sakana add pro1`), or
interactively when prompted. The raw key is never echoed back and never written to `local-state.json`.
`aim sakana use <account-name>` preserves unrelated `~/.codex/.env` lines, updates only
`SAKANA_API_KEY`, writes the file as `0600`, and records only a redacted local receipt.

Claude/Codex login workflow:

Use `~/workspace/secrets/bin/aim-logins` on the destination machine: `claim`,
`authorize`, then `finish --callback -`. The wrapper invokes the provider's local
login command with `--manual-callback-stdio`. Open its authorization URL yourself
in the account's verified existing BrowserOS profile and return the full callback
through stdin. Browser profile selection, sign-in and tab cleanup belong to the
operator or BrowserOS agent. AIM neither copies a profile nor opens a browser.

The generic `aim login` and `aim <label>` Claude/Codex paths, the guided browser
setup panel and `aim browser` commands have been removed. Saved browser bindings
cannot select a different login flow. Existing legacy grants can still refresh,
but cannot be newly enrolled through those retired paths. Grok's explicit
`aim login <label> --provider xai` device-code flow is separate.

## Agent skill

`skills/aimgr/` is an agent skill that teaches coding agents the three basics of this CLI:
launch a session, check account availability, and choose an eligible account with room for the
work. It deliberately omits the credential, enrollment, Redis-admin, and
routine surfaces, and it tells agents never to run them.

For a standalone global install, select the `aimgr` package with
[`npx skills`](https://github.com/vercel-labs/skills).

```bash
npx skills add aelaguiz/aimgr --skill aimgr -g -a '*'
```

Codex reads the package from `~/.agents/skills/aimgr/`. The installer links it into
`~/.claude/skills/aimgr` for Claude Code. To select just those agents, replace `-a '*'`
with `-a claude-code -a codex`.

Refresh after a change lands:

```bash
npx skills update aimgr      # pull the latest
npx skills check             # report whether an update is pending
npx skills list -g           # confirm what is installed
```

Installs read the **pushed** GitHub state, so a local edit is not live until it is committed and
pushed. To test an unpushed change, install from the working copy:

```bash
npx skills add /path/to/aimgr --skill aimgr -g -a '*' -y
```

### Known issue: the Claude Code symlink on machines with managed Claude homes

On a machine where AIM has created managed Claude homes, `~/.aimgr/claude-homes/<label>/.claude/skills`
is a symlink to `~/.claude/skills`. `npx skills` measures the relative depth from the managed-home
path (five levels) but writes the link into the physically shared `~/.claude/skills`, where five
levels overshoots to `/`. The result is one dead symlink for Claude Code while every other agent
installs correctly. Repair it after any install or update:

```bash
ln -sfn ../../.agents/skills/aimgr ~/.claude/skills/aimgr
test -e ~/.claude/skills/aimgr && echo ok
```

## MCP server

`aim mcp serve` exposes this machine's `aim` CLI to MCP clients (Claude Code, Codex, Prime Agent,
a phone) so a remote agent can read pool state and take account actions without an ssh session.

```bash
aim mcp serve                          # Streamable HTTP on this machine's Tailscale IPv4, port 7337
aim mcp serve --port 7337 --bind <ip>  # explicit listener
aim mcp serve --stdio                  # one client over stdin/stdout instead of HTTP
bash scripts/install-mcp-server.sh     # LaunchAgent: RunAtLoad + KeepAlive, logs to ~/.aimgr/logs/mcp-serve.*.log
bash scripts/install-mcp-server.sh --status
bash scripts/install-mcp-server.sh --uninstall
```

The endpoint is `http://<tailscale-ip>:7337/mcp`. Three tools:

- `aim_exec` — run any non-interactive `aim` command, e.g. `["status","--json"]`,
  `["claude","status","--json"]`, `["codex","use"]`, `["auth","maintain"]`. Interactive lanes
  (`login`, `credential-helper`, `claude`/`prime` `run|resume`, `codex`/`hermes` `watch` without
  `--once`) are rejected with the reason. Run `["help"]` for the full command surface.
- `aim_machine_info` — hostname, Tailscale IPv4, aimgr git rev, disk free, `aim redis ping` duration,
  watcher log mtime and age, newest routine receipt per routine. Facts only, no health verdict.
- `aim_log_tail` — tail `auth-maintainer`, `codex-watch`, `hermes-watch`, `mcp-serve`, or an absolute path.

**The MCP server is unauthenticated — the tailnet is the trust boundary.** Anyone who can reach the
port gets the same authority ssh to this machine already grants, including `aim redis export`. Bind
it to the Tailscale address, never to a public interface. Without `--bind` the server waits for this
machine's Tailscale IPv4 (retrying every 5s, one log line per 30s) and binds only when it appears, so
a LaunchAgent that starts before tailscaled converges on the tailnet address instead of exposing every
interface. An explicit `--bind`, including `--bind 0.0.0.0`, skips the wait and is the operator's call.

## State Model

Redis records own shared account metadata and credentials for legacy harnesses:

- credentials: provider, label, credential, identity, shared browser/reauth/pool policy, health, and audit provenance
- meta: Redis coordination schema metadata

`~/.aimgr/local-state.json` owns local-only facts:

- active target metadata
- OpenClaw assignments and exclusions
- Codex/Pi/Claude/Hermes local history
- local concrete browser bindings

Local primary credentials for managed Claude stay in the existing
`~/.aimgr/claude-homes/<label>/.claude` native home. Legacy Prime/Pi Anthropic
maintenance uses separate `.legacy-<label>` homes.

Other local target files include:

- Codex: `~/.codex/auth.json`
- Pi: `~/.pi/agent/auth.json` (non-secret external descriptors for managed providers)
- Prime: `~/.prime/agent/auth.json` (non-secret external descriptors for managed providers)
- AIM rollback: `~/.aimgr/backups/harness-auth/` (one private displaced native entry per target/provider)
- Hermes: explicit `auth.json` paths
- OpenClaw owns its credentials, models and sessions. AI Manager can read session usage.

## Development

Run syntax checks:

```bash
npm run lint
```

Run tests:

```bash
npm test
```

Run coverage:

```bash
npm run test:coverage
```

In this Codex shell, prefer:

```bash
env -u CODEX_HOME npm test
```

because an inherited `CODEX_HOME` can point tests at the real Codex home instead of a temp home.
