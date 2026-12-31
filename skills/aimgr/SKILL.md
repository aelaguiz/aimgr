---
name: aimgr
description: "Use AI Manager (the `aim` CLI) to launch a Claude, Codex, Prime, Grok, or Antigravity session on a pooled account, check account availability, and choose an eligible account with usage left. Use when asked to launch or start a session through AI Manager or `aim`, to run Claude, Codex, Fable, Opus, Sol, Prime, or Grok on a managed account, or to check the pool's capacity. Credential enrollment, `aim login`, Redis administration, browser bindings, and scheduled routines are human or maintainer actions. For changes to AI Manager itself, follow the repository's instructions."
---

# AI Manager (`aim`)

Use `aim agy run` for an available local Antigravity account, or `aim agy run <label>` for a specific one. `aim agy status` shows which accounts are available on this machine.

AI Manager pools many provider accounts and launches coding-agent sessions on
whichever one is healthy. You do three things with it: **launch a session**,
**see what is available**, and **choose an eligible account** with room for the work.

`aim` picks the account for you. The label-free launch forms rank eligible
accounts and select one, so an agent that never types an account name is
usually more correct than one that picks. Name an account only when the user
named it, you are continuing an exact session, or an account note makes an
explicit choice appropriate.

Account notes describe what a person needs an account for, such as a machine
or a standing job. Read the notes in `aim status --compact` and account status
before choosing or starting a session; take them into account when deciding
which account to use. If an automatic choice would use an account reserved for
another purpose, choose an appropriate eligible account explicitly. Notes are
shared across machines and advisory: AI Manager does not enforce them or
change its automatic selection for them.

## Requirements

- `aim` on `PATH`. If it is missing, say so and stop; do not fall back to a
  bare `claude` or `codex`, which would run on unmanaged credentials.
- Redis reachable. `aim status --compact` prints `redis=live` when it is.
  Selection fails closed without it.

## When to use

- The user asks you to launch or start a session through AI Manager or `aim`.
- The user asks for Claude, Codex, Fable, Opus, Sol, Prime, or Grok on a
  managed or pooled account.
- The user asks which accounts have usage left, which are rate-limited, or what the
  account pool looks like.
- A session needs to start and you need to know which account is healthy first.

## When not to use

- You are changing code in the aimgr repository itself. That is ordinary
  development work; read the repo, not this skill.
- The task is credential enrollment, OAuth repair, Redis administration,
  browser-profile binding, or scheduled routines. Those live in this tool but
  are maintainer surface, not agent surface.
- The question is *whether* to spawn a worker, delegate, or parallelize. This
  skill covers how to run `aim` once that decision is made.

## The recipe

1. **Check the coordination layer.**

   ```bash
   aim status --compact
   ```

   Expect `redis=live`. If Redis is not live, stop and report it; no account
   can be selected.

2. **See what is available** for the provider you want.

   ```bash
   aim claude status        # Claude: READY / IN USE / NEEDS YOU, with a `next` column
   aim status --accounts    # Codex: st, wk_used, and a flags column
   aim grok status          # Grok seats
   ```

   Read [references/status-and-limits.md](references/status-and-limits.md) for
   what the columns mean and which account to prefer.

3. **Launch, letting `aim` choose the account.**

   ```bash
   aim claude run fable          # Claude Fable, account with the most usage left
   aim claude run opus           # Claude Opus, account with the most usage left
   aim claude run sonnet         # Claude Sonnet, account with the most usage left
   aim codex run                 # Codex, selects then launches `codex -p yolo`
   aim codex resume-fresh <id>   # Codex, selects then continues on a NEW thread id (rotated account, prior turns copied)
   aim prime run codex           # Prime on Codex
   aim prime run claude          # Prime on Claude
   aim prime run grok            # Prime on Grok
   ```

   For an exact account, resuming a session, passing arguments through, or
   choosing a model, read
   [references/commands.md](references/commands.md).

4. **Report the account it landed on.** The launchers print the selected label.
   Say which one so the user can see where their usage went.

## Boundaries

These hold on every invocation.

- **`NEEDS YOU` is a human wall.** Skip that account. Never run `aim login`,
  even though the `next` column suggests it — that is an interactive OAuth flow
  needing a browser and a person. If every account is `NEEDS YOU`, stop and say
  so.

- **Workspace credits (`on credits`) and API-key budget accounts (`budget spent`).**
  - A Codex account showing `on credits` has hit its plan allowance and is
    spending workspace credits. `aim` picks accounts with plan allowance first
    and falls back to workspace credits only when none has allowance; do not
    pick an `on credits` account by hand while allowance accounts have room.
  - Claude and Codex API-key budget accounts (`CLAUDE API KEYS` and `CODEX API KEYS` in `aim status` and `aim cluster status`)
    are never picked automatically and **start only through their pod** (the pod
    launcher passes `--member <pod>/<member>` for a seat bound to that account
    in its roster). Do not pass a budget account label to `aim claude run` or
    `aim codex run` by hand — `aim` will refuse it. `budget spent` means the
    account reached its dollar budget and will refuse new launches unless `may go past` is enabled.
    Set `--budget` only when Amir names a figure. `aim keys budget <label> none` clears it, and the key runs until provider credit runs out.
    `aim keys balance anthropic` reads Console credit through BrowserOS neo's Work profile on the M5, where a scheduled reader refreshes it every 15 minutes.
  - Gemini API keys are different: `aim agy run` picks them automatically alongside signed-in Google accounts. They need no pod seat, member flag, budget or local sign-in; `aim agy status --json` reports their billing-tier room and availability. A key Google refuses for lack of credit shows as `limited` with the reason and is skipped until it has credit. `aim keys balance gemini` opens BrowserOS windows on the M5, so run it only when Amir asks.

- **Never run credential, enrollment, or Redis-admin commands.** Not
  `aim login`, `aim claude capture-native`, `aim claude import-native`,
  `aim claude export-live`, `aim redis configure|import|export`,
  `aim label rebind`, `aim browser set`, or `aim credential-helper`. These
  move real credentials. They are the user's to run.

- **A blocked selection is a stop-and-report, not a retry loop.** If you see
  `no_eligible_pool_account` or `no_alternate_pool_account`, the pool has
  nothing to give you right now. Name the provider and the exact code and let
  the user decide. Do not launch repeatedly hoping to land somewhere.

- **Do not resume a session you did not start** unless the user asked. An
  agent Pod Base runs is started with `./pod start <address>`. When
  asked: one at a time, by exact id, in that pane's own working directory. In
  the pane the session ran in, `aim … resume` gives it back the Herdr name the
  pane last carried; you do not rename it.

- **`aim --help` outranks this skill.** If they disagree, the CLI is right and
  this file is stale; follow the CLI and say what differed.

## Reference map

- [references/commands.md](references/commands.md) — every launch and resume
  form per provider, model names, argument pass-through, and the `c` / `cr`
  shell shortcuts. Read when you need an exact command.
- [references/status-and-limits.md](references/status-and-limits.md) — how to
  read each status table column by column, which account to prefer, and what
  each failure code means. Read when choosing an account or when something
  failed.
