# Reading availability, and what failures mean

## The one-line health check

```bash
aim status --compact
```

```
redis=live  accounts=59  codex=qa  claude_last=coder
```

`redis=live` is the only part you must check before selecting an account.
Without a live Redis there is no shared account state and selection fails
closed. `codex=` is the currently selected Codex label; `claude_last=` is the
last Claude label used.

Shared account notes follow that line when present. A note may explain that an
account is reserved for a machine or job; consider it when choosing an account.
The note is advice and does not change whether AIM selects an account.

## Weekly pool capacity and pace

`aim status` and `aim claude status` are one machine's view: its logins and
the usage readings it took itself. A machine can read usage only for accounts
whose login is current there, so its pool can be far off the fleet's (the M5
once showed half the Claude pool left when a fifth was). To say or show how
much of the pool is left, use `aim cluster status`, or
`aim cluster status --json` from code. Each pool's `readings` field says which
it is: `"this machine"` or `"every machine"`. One machine's status is still
the right read for which account can launch there now.

`aim status --json` reports `pools.claude` and `pools.codex` with the same
capacity, returns, counts, and account rows as `aim status`. Status stores 25
hours of weekly readings per account in shared Redis, at least 10 minutes apart.
After at least two hours of readings, `Pace:` in text and `pace` in JSON show
each account's use over the time AI Manager has watched it, up to 24 hours, as
a daily rate summed across the pool, and when the pool would run out within the
next seven days. With unavailable history, JSON reports `pace: null` and text
omits the line.

## Sharing an account

An eligible, signed-in Codex, Claude or Antigravity account can serve any
number of agents at once, on different models too, including on different
machines where it is signed in. Each agent
draws from the same provider allowance. If a busy account has ample tokens
left and an idle account has spent its allowance, the busy account can take
the work. If the added work would drain the first account before its reset,
use another eligible account with room to keep the work already on it moving.
Use the requested model, the local sign-in, and expected usage through the reset
to make that choice. Check the host's CPU, memory, and disk separately.

AI Manager uses a short credential-refresh lease that expires unless renewed.
The expiry is 60 seconds for Claude and 30 seconds for Codex. A held lease can
affect automatic selection while the refresh runs. Claude shows the lease as
`IN USE` and can still share with local sessions when its chooser finds the
account eligible.

## Claude availability

```bash
aim claude status                       # cached read; idle accounts never reach the provider
aim claude status <account> [<account>] # limit to specific accounts
aim claude status --fresh               # force live provider checks
aim claude status --json                # machine-readable
```

`aim claude usage` is an exact alias of `aim claude status`.

The paid extra usage line shows what Anthropic reported each seat spent against
its monthly limit. Read `money.extraUsage` in JSON, using `aim cluster status`
for the newest reading across machines. Paid extra usage does not add Max 20x
weeks or make an exhausted seat eligible for new Claude work.

Sample output:

```
CLAUDE: 9 ready · 1 limited · 15 in use · 3 needs you · 0 unknown
account            status     5h   5h_in  week  wk_in  Fable  Fb_in  updated  next
boss               READY      0%   --     60%   2.2d   100%   2.2d   now      use now
coder              IN USE     0%   4.9h   37%   4.6d   40%    4.6d   now      session active
coder2             LIMITED    0%   --     100%  7.6h   13%    7.6h   9.2h     free in 7.6h
qa                 NEEDS YOU  --   --     --    --     --     --     --       aim login qa
```

| Column | Meaning |
|---|---|
| `status` | `READY` — unlocked and usable. `LIMITED` — unlocked, but a window is full. `next` says when the limit resets. `IN USE` — a credential-refresh lease is held. `NEEDS YOU` — a human must reauthenticate. `UNKNOWN` — state could not be read. Retry status. |
| `next` | The status message for the account. The CLI's `session active` message accompanies the credential lease. |
| `5h` / `week` / `Fable` | Percentage of that window **used**, not remaining. Lower is better. |
| `5h_in` / `wk_in` / `Fb_in` | When that window resets. |
| `updated` | Age of the reading. `now` is current. An idle account keeps its last reading for up to eight days; it stays true until its window resets, and a window past its reset reads `0%`. |

**How to choose:** check the allowance windows for the requested model. In the
sample, `boss` has room for Opus, and `coder2` has spent its weekly allowance.
Fable has its own window, which is already full on `boss`.

In practice you rarely choose by hand — `aim claude run fable`,
`aim claude run opus`, and `aim claude run sonnet` apply this same ranking and select for you. Read the
table to report what is available, to honor a user's preference, or to explain
why a launch was blocked.

`--fresh` makes real provider requests. Default to the cached read; use
`--fresh` only when the cache is stale enough to matter.
Readings trail real use. A script that starts many helpers at once and polls
`aim status` to stop at a share of an account can see it well short after the
account is spent, and your own session stops too if it runs on that account.
Counting the launches tells you sooner. One or two helpers don't meet this.

## Claude coverage without any provider calls

```bash
aim claude inventory [--json]
```

Instant account coverage straight from Redis, zero provider requests. Use it
when you want the roster rather than live usage. Candidate-only, incomplete,
expired, and blocked records stay distinguishable here.

## Codex availability

```bash
aim status --accounts
```

```
CODEX ACCOUNTS (31)
label    st       lock  login  exp  wk_used  wk_in  resets  provider      usage_src    flags
boss     ready    free  --     10d  21%      3.9d   0       openai-codex  cache        -
coder    ready    free  --     7d   100%     35.9h  3       openai-codex  cache        week_full
pro12    blocked  free  --     4d   14%      33.6h  2       openai-codex  cache        -
pro15    blocked  free  --     6d   0%       2.6d   0       openai-codex  cache        -
```

| Column | Meaning |
|---|---|
| `st` | `ready` — selectable. `blocked` — not selectable, whatever its usage says. |
| `lock` | Whether AI Manager holds a credential-refresh lease. |
| `wk_used` | Percentage of the weekly window used. Lower is better. |
| `wk_in` | When the weekly window resets. |
| `flags` | `week_full` marks a spent weekly window. |

**How to choose:** prefer `ready` with low `wk_used` and no `week_full`. In the
sample, `boss` is the pick; `coder` is ready but spent, and `pro12` / `pro15`
are blocked regardless of usage.
A Codex tab's footer isn't this table: its "% left" or "% context left" is
how much of the conversation still fits, and it goes back up when the
session compacts. Read the account's week from `wk_used`.

Again, `aim codex run` with no label applies this ranking itself.

## Pool capacity

See [AI account capacity and how it is counted](https://pods.fun.country/#/thing/PG-6547)
for the units, plan weights, and how to interpret pace. On the `pool` row,
`wk_in` is when weekly resets return half of what the pool has used. Below it,
`Pool` gives capacity in Max 20x or Pro Max weeks, `Left` shows how much of the
remaining capacity is open now, and `Comes back` shows how much weekly capacity
resets return over the next six hours to five days. Readings older than an hour
are flagged. `aim cluster status` uses the freshest readings across machines
and shows how much weekly capacity each machine can reach.

## Grok availability

```bash
aim grok status [label...] [--json]
aim grok inventory [--json]              # seats only, no provider requests
```

```
label              email                tier         used/limit  allow  expires
personal           you@example.com      X Premium+   0/14934     yes    2026-09-18T04:13:22.761Z
```

`allow: yes` and headroom in `used/limit` mean the seat is usable.

## Failure shapes

Each of these is a stop-and-report. Name the provider and the exact code, then
let the user decide what to do.

| What you see | What it means | What to do |
|---|---|---|
| `no_eligible_pool_account` | Nothing in the pool is selectable for that provider right now. | Report it with the provider name. Do not retry in a loop. |
| `no_alternate_pool_account` | Codex selection found no *different* eligible label. The current account is preserved and unchanged. | Report it. The current account is still usable if the user wants it. |
| `NEEDS YOU` / `reauth_required` | That account needs an interactive OAuth login from a person. | Skip the account. Report the label. Never run `aim login` yourself. |
| `redis=live` missing, or a Redis error | The shared account store is unreachable; selection fails closed. | Report it. Nothing can be selected until Redis returns. |
| `identity_conflict` | The target's stored identity does not match the label. | Report it; it needs a maintainer. |

A usage limit hit *inside* a running session is that agent's own signal, not an
`aim` failure. Report what happened and which account it was on. Deciding
whether to wait, switch, or stop is the user's call, not yours.
