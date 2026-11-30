---
title: "Claude model suspensions: what \"model X is suspended for this organization until T\" means"
status: living
owners: [aimgr]
updated: 2026-11-27
related:
  - CODEX_BAN_LEDGER.md
---

# Claude model suspensions

All times are Chicago time unless marked Z (UTC).

## What it looks like

```
Please run /login · API Error: 403 model: "claude-opus-5-5" is suspended for this organization until 2026-11-27T14:52:03Z
```

Claude Code stores it in the session transcript as an assistant message with
`isApiErrorMessage: true` and `error: "authentication_failed"`.

## What it is

**Not a ban and not a usage limit.** Anthropic has blocked one model on one
account until the time in the message.

- Only the named model is blocked. On 2026-11-27, while Opus 5.5 was blocked
  on coder2, another coder2 session kept working on Opus 5 the whole time.
- It ends at the time given (UTC), and it can be set again after it ends: on
  2026-11-27 the first block ended at 7:45 AM and a new one ran to 8:52 AM.
- "Organization" means the account. coder2 is an individual Max 20x account.
- Signing in again does not clear it. "Please run /login" is what Claude Code
  prints on any 403.

How to tell the three apart:

| What Claude Code shows | What it is |
|---|---|
| `model: "<model>" is suspended for this organization until <time>` | This: one model, one account, ends at `<time>` |
| "You've hit your limit · resets ..." | Usage limit; `aim claude status` shows the account near 100% |
| Every model refused, with no end time | A ban or hold on the whole account (not yet seen in our fleet) |

## What to do when a session hits it

1. Don't call it a ban, and don't sign the account in again.
2. Move the work: another account through `aim`, or another model on the same
   account until the end time. A session that retries on a timer (a watcher
   tick, a `/loop`, a cron) only fails until then; the agent watcher lost two
   hours this way on 2026-11-27.
3. Add a ledger row below: account, model, end times, who saw it, and whether
   it came back after it ended. To find every account that hit it on a machine
   in the last 12 hours:

   ```bash
   cd ~/.aimgr/claude-homes && find */.claude/projects -name '*.jsonl' -mmin -720 \
     | xargs grep -l "suspended for this organization" | cut -d/ -f1 | sort | uniq -c
   ```

   An account can be signed in on several machines (`aim cluster status`), so
   the request that set the block may have come from another one.

## Why it happens

The message gives no reason, and Anthropic has published none that we know of.

**What other users report.** This comes from a chatbot's summary of Reddit and
X posts, gathered 2026-11-27; we have not checked the posts ourselves.

- The closest public match is a post on r/ClaudeAI around 2026-11-19. Someone
  on an individual account was working in Claude Code on a Cyberpunk 2077 mod
  (the game supports modding officially). They ran out of Fable, cleared the
  history and switched to Opus 5.5. Then:
  - their agents failed, and Claude Code said it had switched to Opus 5
    because Opus 5.5 was not available;
  - Fable 5.2, Opus 5.5 and Sonnet 5.5 went gray in the model picker with
    "You don't have access to this model";
  - the CLI said the models were suspended for the organization for 1.5 hours,
    with no reason given.

  Anthropic support's bot did not help.
- Users tie these short blocks to the newer models' automatic classifiers
  flagging ordinary work in three areas:
  - **Distillation.** Asking for the model's full reasoning, or digging into
    how it reasons. Anthropic has written about classifiers for this and
    claims under 0.1% false positives.
  - **Copying existing works.** Recreating an existing game, for example.
    Claude Code's own instructions now tell the model not to recreate a
    specific existing game.
  - **Cyber-looking work.** Reverse engineering, crash dumps and security
    tooling.
- Bans for running several accounts or breaking the terms reportedly come with
  different messages, such as an account on hold or an organization disabled,
  and no end time.

**Working thesis** (Amir, 2026-11-27): these blocks are false positives from
Anthropic's protections against distillation, copying and cyber misuse. They
are not a hunt for people running several accounts, and not a hunt for people
doing harm. The user reports above agree.

What would change it:

- several of our accounts blocked at the same moment;
- a block that follows account switching rather than what the work was;
- a block on an account that is later banned.

## Ledger

| Date | Account | Model | Blocked until | Seen by | Notes |
|---|---|---|---|---|---|
| 2026-11-27 | coder2 (Max 20x; signed in on 10 of 11 machines, all but mini-5) | Opus 5.5 | 7:45:05 AM, then 8:52:03 AM | The agent watcher (Chief) on the M5, psbrain session `283cc2ce-709c-4973-b83a-2eede32c101e` | `bin/selfmove.sh` moved the watcher onto coder2 at 6:45 AM. Its first request there (6:45:43) already got the block, so the block was set before the watcher arrived; if blocks last an hour, at 6:45:05. Its 7:44:30 request still showed the 7:45 end. Its next request (7:54:29) showed a new end time, 8:52, though the watcher sent nothing between those two requests. Opus 5 on coder2 kept working all morning (pod-dashboard-ios session `1a367a7a`). coder2 had used 9 to 16% of its week. No other account on the M5 showed the message in the 12 hours before. Not checked: what coder2 sessions on other machines were doing before 6:45. |
