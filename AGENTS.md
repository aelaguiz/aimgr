# aimgr agent notes

`aim` coordinates AI account credentials (managed Redis Cloud over TLS) and launches Prime Agent, Claude, Codex, Grok and Antigravity sessions. `README.md` covers the credential side.

## Open issues and worklist

[GitHub Issues](https://github.com/aelaguiz/aimgr/issues) is the source of truth
for open work, and [WORKLIST.md](WORKLIST.md) is the repository's index for privacy
work and future development. Keep scope, decisions, progress and completion in
the corresponding issue, and keep its worklist entry current. Check existing
issues before filing so each problem has one current discussion. Reference
documents hold the evidence and design; their follow-up work belongs in issues.
Choose a helper's model and thinking level with `$model-routing` when you start it. A session Amir starts through `aim` keeps the setting he gave it.

## A change that stops someone

If your change can make someone else's work stop, wait or ask, have one reader who didn't write it answer two questions before it lands: who does this stop on an ordinary day, and when did its absence last hurt someone? With no such day and no words of Amir's, leave it out. Taking a stop out needs no reader. For three days in December Claude started without one flag. Its built-in judge refused 126 ordinary steps, and a tax form Amir had already approved sat unsent for five days.

## How much to test

Picture this change being wrong, and live. What would it cost the people who meet it, and how many are there? Would we find out, and could we take it back? The builder tests it once as the person it could break for, then the one or two things beside it that it could upset. Ask for a second person when it could cost people money, chips, progress or their way into the app, or stop them paying, and we wouldn't see it, couldn't undo it, or it would hit everyone at once. Otherwise the builder's own look is enough. Keep a new automated test only when the mistake would really hurt and using the app before it goes out wouldn't show it. Send a change back only when shipping it would hurt or bother the people it's for, or stop them paying. The `how-much-to-test` skill has the rest. This is our own tool, so one look is enough.

## Privacy investigations and test identities

The [Claude and Codex privacy inventory](docs/AI_APP_PRIVACY_INVENTORY.md) is the
canonical record of unwanted identifiers, local collection and outbound data.
Use it when explaining privacy exposure or changing authentication, isolation,
routing or client versions, and update it with new evidence. A local read, a
captured upload and an untested possibility imply different protections; keep
those distinctions and the user's accepted workflow exceptions explicit.

An experiment about what Claude or Codex might disclose must not expose Amir's
normal identity to Anthropic or OpenAI in the process. Keep uncertain data flows
inside the established sacrificial-account/proxy setup, including the accounts
already associated with an offsite test VM; introducing a normal account there
can link identities even if the immediate request looks harmless. Routine checks
of an already reviewed setup can use existing account permissions. Judge the
exposure being investigated, not whether the task is called a test.

Use the established proxied test accounts and their assigned routes for these
investigations. Amir has authorized proxy6 or other existing proxied accounts;
proxy5 is retired. Real sign-in stays in the original local Chrome/CDP profiles.

## Prime Agent daemon, sessions, and Herdr restores

Read these before touching the Prime daemon, its locks, or any Herdr pane that hosts a Prime session:

- `docs/PRIME_AGENT_OPERATIONS_RUNBOOK.md`: shut down, start up, restart the supervisor without losing workers, restore sessions into Herdr panes, unwedge held locks, and the tested gotchas (section 7 covers the 2026-09-02 mass restore and the shell and Herdr scripting traps).
- `docs/PRIME_AGENT_PERFORMANCE_AUDIT_2026-09-02.md`: where Prime wastes CPU and disk at scale (per-command `ps` spawns, heartbeat fan-out, `realpathSync` storm in the agents view, empty `agent_status` appends every 25 s), split by supervisor, worker, TUI, with a ranked fix list.
- `docs/PRIME_AGENT_CONTROL_PLANE_REFERENCE.md`: process topology, every lock and guard with its reclaim rule, who can spawn a supervisor, version guards, failure catalogue.
- `docs/PRIME_AGENT_GOALS_AND_HEARTBEATS.md`: how the goal continuation loop works (no cap, no interval, no default budget, prose-blind completion), why the 2026-09-02 Codex session spun for $668 without finishing, the rules agents must follow with `/goal` and `rlm_heartbeat`, and the fork changes that would make spinning impossible. Same text is installed in psagentspace, rustai and psmobile.

Start every Prime incident with:

```bash
bash scripts/prime-runtime-state.sh
```

Then follow the runbook's section 0 table. Helpers: `scripts/prime-daemon-start.mjs` (cold start), `scripts/prime-daemon-wire.mjs` (hello, list, worker-preserving restart, shutdown), `scripts/prime-restore-sessions.py` (plan-driven pane restore).

Rules that are not obvious from the code:

1. Inventory the whole machine before signalling anything; a lock held by a live pid is never auto-reclaimed, and every surviving client or worker relaunches the supervisor within seconds.
2. Never hand-run `prime-agent --mode daemon`; the registry refuses it. Use the start script or let a client start it.
3. In a Herdr pane, run `aim prime resume` as a child, never with `exec`, and pass the absolute transcript path, not the uuid.
4. `ps` hides Prime argv; roles come from `~/.prime/supervisor-owners` and `~/.prime/agent/daemon-workers`.
5. Do not resume Amir's sessions unless asked; when asked, one at a time, by exact id, in the pane's own cwd.

## Status shows what is really there

Amir and the agents that pick accounts act on a status number without checking
it. So a number in `aim status`, `aim cluster status` or psbrain's `machines top`
has to be what the provider actually reports. It also says where and when it
was read. When the real figure can't be read, the number shows as unread, with
how old the last reading is. Two kinds of number have looked true while being
far off:

**Our own setting shown as the money.** On December 4, 2026, Amir called Fun
Country's Anthropic grant "my $50k credits", and an agent stored $50,000 as the
API key's AI Manager budget. `machines top` then showed "$50,000, 100% left"
while the Anthropic Console held about $10,500. Overnight the chief of staff
spent about $361, and status showed $0, because Anthropic's daily cost report
leaves out the UTC day still in progress (Amir, December 5: "From first
principles what I'm looking at doesn't have any resemblance to what I'm seeing
in machines top"). A number said in passing is a rough feel. A budget or limit
holds only a figure Amir set himself, and a key without one runs until the
provider's credit runs out. A money row shows the provider's balance and real
spend, today included. When two screens disagree about the same money, the
disagreement is the bug; don't explain it away as lag.

**One machine's readings shown as the pool.** `aim status` and `aim claude status` report the machine they run on: its logins
and the usage readings it took itself. A machine can read an account's usage only
while its login for that account is current, and logins lapse on a machine that
does not use them, so its pool can be far from the truth with nothing looking
broken. On November 25, 2026 `machines top` in psbrain was built on
`aim status --json` from the M5, where 41 Claude logins had lapsed: it showed
51.0 Max 20x weeks with half left while every machine together had 60.0 with a
fifth left, and Amir read "plenty of space" off it. So anything that shows, reports or decides on how much of the pool is left reads
`aim cluster status` (`--json` from code), which keeps each account's freshest
reading from any machine. Each pool in the JSON carries `readings`:
`"this machine"` or `"every machine"`. When you add a status surface or a field
to one, say in its help line and its comment which of the two it is. One
machine's status remains the right source for what can launch on that machine
now.

## Codex account rotation rule

Rule (Amir, 2026-09-18): never send an existing Codex thread id or session id to
the Codex servers under a different underlying Codex account. Resuming a thread
after rotating the pooled account (`aim codex resume <id>` with rotation, the old
`cr`, the `crr` shortcut removed on 2026-09-18) does exactly that and links the
two accounts server-side. The default path for rotation plus continuation is
`aim codex resume-fresh`, which mints a new thread id and session id. Do not add
a same-thread rotating shortcut, alias, routine, or MCP path on any machine.
`aim codex resume` stays as an explicit manual command and must print a warning
that the thread is about to continue under a different account (Amir, 2026-09-18:
"add a warning ... so I can still do it manually if I want"). `scripts/install-codex-shortcuts.sh` removes `crr` and the inline
`cr() { command aim codex resume "$@"; }` line from `.zshrc` on install.
Background: `docs/CODEX_CR_INTENT_VS_BUILT_2026-09-18.md`.

## Codex account bans

When an OpenAI (Codex) pool account is banned, start with
`docs/CODEX_BAN_LEDGER.md`: follow its checklist, add a ledger row, score its
predictions, and update the thesis. Helpers: `scripts/codex-ban-forensics/`.

## Claude model suspensions

A Claude error `403 model: "<model>" is suspended for this organization until
<time>` blocks one model on one account until that time. It is not a ban and
not a usage limit, and signing in again does not clear it. Read
`docs/CLAUDE_MODEL_SUSPENSIONS.md` for what to do and why it is thought to
happen, and add a row to its ledger.
