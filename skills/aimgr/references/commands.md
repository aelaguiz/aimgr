# Launch and resume commands

Every form below comes from `aim --help`. If this file and `aim --help`
disagree, the CLI is right.

## Antigravity

```sh
aim agy status [<label>]
aim agy run
aim agy run <label>
aim agy run <label> -- --print "Summarize the project"
aim agy resume <label> <conversation-id>
aim agy resume-fresh <source-label> <conversation-id> --to <destination-label>
aim agy resume <label> <conversation-id> -- --print "Continue"
```

Interactive launches open the Google Antigravity terminal. `aim agy status`, `aim status` and `aim cluster status` show each Antigravity account’s plan and its remaining Gemini usage for the windows Google reports. The shell’s current directory is the project, including when starting from home. Use the account shown by `aim agy status`
on the machine that owns the conversation.

## Claude

```bash
aim claude run fable                      # let aim choose; Fable model
aim claude run opus                       # let aim choose; Opus model
aim claude run sonnet                     # let aim choose; Sonnet model
aim claude run fable --resume             # same, resuming the account's last session

aim claude run <label> fable              # exact account, Fable preset
aim claude run <label> opus               # exact account, Opus preset
aim claude run <label> sonnet             # exact account, Sonnet preset
aim claude run <label> -- <claude args>   # exact account, raw Claude arguments
```

`fable`, `opus`, and `sonnet` are **usage-ranking presets**, not just model
names. Each selects the eligible account with the most usage left per session,
then launches that model. See [how accounts are shared](status-and-limits.md#sharing-an-account)
when choosing an account yourself. Use `fable` unless the user asked for Opus or Sonnet.

### Resuming a Claude session

```bash
aim claude resume                         # interactive picker, most recent first
aim claude resume <row-number>            # pick by the row the picker showed
aim claude resume <thread-id>             # pick by exact session id
aim claude resume "<session name>"        # exact, case-insensitive; quote if it has spaces
aim claude resume <selector> --account <label>            # fork onto another account
aim claude resume <selector> --switch-account fable|opus|sonnet  # switch to an available account for that model
```

The picker lists saved title, age, account, and working directory. `n` pages
to older sessions, `p` to newer, `q` or empty Enter cancels. The session
resumes in its own working directory and keeps its recorded effort. An automatic
switch verifies room for the requested model before it forks. If it finds no
usable account, it reports the earliest known reset when available.

For scripts, list first and pass an explicit selector:

```bash
aim claude list [count] [--json]          # default 50 most recent
```

## Codex

```bash
aim codex run                             # select an account, then launch `codex -p yolo`
aim codex run <label> -- <codex args>     # that exact account, your own arguments
aim codex resume [<session-id>]           # select, then resume the SAME thread with -p yolo
aim codex resume-fresh <session-id>       # select, copy the thread to a NEW scrubbed thread id, resume the copy
aim codex use [label]                     # select only; does not launch
```

`resume` keeps the thread id, so the account changes under one continuing
session. `resume-fresh` rotates the account and starts a new thread with the
prior turns copied in and the old identifiers retired; use it when a session
must not look like one account hopping. Compacted threads and threads that
spawned subagents are copied (the compaction memory is kept, child thread ids
are retired); only fork segments and subagent threads themselves are refused,
and the copy is verified before launching. Flags: `--last`, `--dry-run`
(side-effect free: no rotation, no writes), `--no-goal`, `--keep-reasoning`
(keep the reasoning blobs too), `--drop-compaction` (drop the compaction blobs
and lose the pre-compaction memory), `--max-copy-mb <n>` (default 4096),
`--archive-source`, and `--` for arguments passed to `codex resume`.

`aim codex run` with no arguments defaults to `codex -p yolo`. Arguments after
`--` pass through unchanged.

**Codex reads its credentials at process start.** A selection change does not
reach an already-running Codex; it needs a new process.

Example — select, verify, then launch with an explicit model:

```bash
aim codex use writer
aim status --compact
aim codex run writer -- exec --model astra \
  -c 'model_reasoning_effort="xhigh"' --json 'Your prompt'
```

### Shell shortcuts

If `scripts/install-codex-shortcuts.sh` has been run, two zsh functions exist:

```zsh
c()   { command aim codex run "$@"; }
cr()  { if [ "$#" -eq 0 ]; then command aim codex resume-fresh --last; else command aim codex resume-fresh "$@"; fi }
```

Both select an account before launching. In an existing terminal that predates
the install, load them with
`source "$HOME/.config/aimgr/codex-shortcuts.zsh"`.

## Prime

```bash
aim prime run codex gpt-5.6-sol           # select Sol explicitly (newest Sol Prime 0.9.5 knows)
aim prime run codex gpt-6-astra           # explicit model
aim prime run claude                      # claude-fable-5-1 (Prime needs an exact id)
aim prime run grok                        # grok-4.6
aim prime resume <path-or-id>             # resume an existing Prime session
aim prime status
```

In a Herdr pane, run `aim prime resume` as a child process, never with `exec`,
and pass the absolute transcript path rather than the uuid.

`aim prime resume <session> --rotate` hands a live managed root to a different
same-provider account. It is an operator command; do not run it on your own
initiative.

## Grok

Grok seats are launched through Prime:

```bash
aim prime run grok
```

## Models

| Name the user says | Value |
|---|---|
| Fable | `fable` (Claude Code picks the newest Fable; Prime uses `claude-fable-5-1`) |
| Opus | `opus` |
| Astra | `astra`: AIM runs the newest Astra in Codex's catalog (`gpt-6.2-astra` on November 17, 2026); the default for Codex routines, `xhigh` effort |
| Sol | `sol`: the newest Sol (`gpt-6.2-sol` on November 17, 2026) |

Family names work after `aim codex run -- -m` and in a routine's `model`. Prime needs an
exact id from its own list, which stops at `gpt-6-astra` and `gpt-5.6-sol` in Prime 0.9.5.
| Grok | `grok-4.6` |

For Claude launches, prefer the `fable` / `opus` / `sonnet` presets over passing a model
flag; the preset also picks the account.
