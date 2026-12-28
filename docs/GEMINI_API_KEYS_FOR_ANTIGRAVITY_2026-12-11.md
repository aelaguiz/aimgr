# Gemini API keys in the Antigravity rotation: plan

December 11, 2026. Built on branch `gemini-api-keys` and tested live on the M5 the same day ("Live tests on December 11" below). The test key in `secrets/gemini-ultra-test.env` is enrolled as `gemini_ultra_test`. This plan covers what changes so a Gemini API key joins the Antigravity rotation as one more account, and how each part gets tested.

Amir, December 11, 2026: "Just in the rotation, man. I just want it to be in the rotation. Nothing fucking magical." This is his approval for `aim` and the pods to pick this paid key automatically for Antigravity work. Without it, the standing rule says no agent moves onto a paid key on its own. The key has no budget (his call, the same day).

## What you get

- `aim keys add gemini <label>` stores a Gemini API key in the shared Redis. The key is then an Antigravity account on every machine, with no sign-in on each one.
- `aim agy run` and the pods pick the key the same way they pick a signed-in Google account: when it's ready and has room. It isn't saved for last. `aim agy run <label>` starts it by name.
- The key needs no pod seat, no `--member` and no budget. It runs until Google stops it: at the $250 monthly tier cap, or when the credit and prepaid balance run out.
- `aim status`, `aim cluster status` and `machines top` show **Claude API keys** and **Gemini API keys** as separate rows. Each row has its own provider's credit, spend, pace and run-out date. The Antigravity row keeps measuring signed-in Google accounts in weeks, and the key's dollars show in the Gemini row.

## What was checked on December 11

| Check | Result |
| --- | --- |
| Google accepts the key | Yes. Listing models returned 70, including Gemini 4 Neon, Argon, Carbon and Hydrogen and Gemini 3.8 Flash. |
| The key generates | A one-line prompt to Gemini 4 Neon and to Gemini 3.8 Flash. Both answered, using 75 and 82 tokens. |
| Google's limits on the key | The project's own monthly spend cap was removed on December 11. The billing account is Tier 1, and Google caps a Tier 1 account at $250 of spend a month across all its projects. |
| Where Google shows money | The credit balance appears only on AI Studio's Billing page, and Google has no API for it. Spend appears on AI Studio's Spend and Usage pages about 10 minutes behind, and in Cloud Billing up to a day behind. |
| Whether agents can read those pages | Yes. BrowserOS's Work profile on the M5 has the key owner's Google account signed in as its second account (`/u/1/`). The Billing page text shows the eligible credits and tier. The Spend page text shows month-to-date spend. The prepaid amount sits in an embedded Google Payments frame that the page text did not include. |
| The Antigravity client on a key | Works. Client 1.5.18 in key mode (`"modelProvider": "gemini"` in the client's settings, plus `GEMINI_API_KEY`) ran print turns on Gemini 4 Neon at XHigh through AI Manager's launcher and telemetry filter. The filter refused Google's Clearcut upload. The model is chosen either with `--model=gemini-4-neon --effort=xhigh` or with `"model": "Gemini 4 Neon (XHigh)"` in the settings. Without a model setting, key mode starts on Gemini 3.1 Pro (Low). The client reads the key only from its environment, so the launcher has to pass `GEMINI_API_KEY` through (see "The launcher change"). |
| First-run setup and the sharing check | A fresh key home shows Google's same two first-run screens as a sign-in: a colour scheme, then "Terms of Service & Data Use" with the interaction-sharing box ticked by default. With the box unticked, setup finishes, the client's header reads "Gemini API key", and its settings show "Enable Telemetry off". The client's log then has the two lines the existing sharing check requires, and that check passed on the key home with nobody at the terminal. |

## Two Google rules that decide when the key stops

1. **Tier cap.** When the billing account's spend for the month reaches its tier cap, Google pauses every project on the account until the 1st of the next month. Tier 1's cap is $250 and Tier 2's is $2,000. A higher cap takes a request to Google or a tier upgrade.
2. **Prepaid balance.** When the prepaid balance reaches $0, every key on the billing account stops at once and the Google AI plan credits pause until money is added. Google spends those credits before the prepaid balance, so the prepaid balance holds until the credits are gone. Spend can still overshoot by about 10 minutes' worth. Auto-reload is off.

When either happens, the key shows as limited and the rotation skips it, the way it skips a signed-in account that is out of quota.

## Design

### Adding a key

- A new provider, `gemini-api`, sits beside `anthropic-api` and `openai-api` (`src/core/constants.js`).
- Enroll with `aim keys add gemini <label> --project <google-project-id>`, with the key on stdin as today. Before saving, `aim` lists models with the key, so a mistyped or revoked key fails here and never enters the rotation.
- The project is recorded because Google reports spend per project. With one key per project, the project's spend is the key's spend. `aim keys add` refuses a second key on a project that is already enrolled.
- There is no admin key, because Google has no admin API for spend. The AI Studio reader below takes its place.
- `aim keys rotate`, `remove` and `list` work unchanged. Gemini keys skip `--member`, budgets and `aim keys limit`.
- Files: `src/cli/commands/keys.js`, `src/providers/api-budget.js` (key check), `src/coordination/redis-store.js` (record), `src/cli/help.js`.

### The key as an Antigravity account

- `aim agy status` lists each Gemini key beside the signed-in Google accounts, marked as an API key. It is ready on every machine that has the Antigravity runtime, because the key comes from Redis and needs no sign-in on each machine; a machine without the runtime shows it as `runtime-missing`, the same as its sign-ins. Its room is the share of the month's tier cap still unspent. It is limited when the latest reading shows the month's spend at the tier cap. Google's prepaid balance can't be read (see "Reading Google's credit and spend"), so `aim` asks the key for one token and marks it limited when Google refuses it for credit or billing (since December 28, 2026; see `docs/ANTIGRAVITY.md`).
- `aim agy run` with no label picks among ready accounts as it does today, keys included (`src/cli/commands/agy.js`). `aim agy run <label>`, `aim agy resume <label> <conversation-id>` and `aim agy resume-fresh` work for a key as they do for a sign-in. A conversation stays on the account that started it. Moving one between a key and a sign-in goes through `resume-fresh`, which starts a new conversation, the same as moving between two sign-ins.
- Each machine keeps a separate Antigravity home for each key at `~/.aimgr/agy/<label>/home`, the only place the privacy launcher accepts a home. `aim` creates it on first launch with `"modelProvider": "gemini"` in the client's settings and a `connection.json` marking it as a key. It has its own installation ID and conversation history and shares nothing with any sign-in's home. A key label follows the same rules as an account label, so it can't collide with a sign-in.
- The key goes only into Google's client, through the launcher's private environment handoff. It stays out of the supervising `aim` process. Terminal commands and MCP servers the agent runs never get this key: the existing tool-shell setup (`toolEnvironment` in `src/privacy/agy-native-invocation.js`) unsets every variable the caller's own environment lacks, and a caller that has its own `GEMINI_API_KEY` keeps its own.
- The launch uses the same privacy launcher, the same telemetry filter (Clearcut stays blocked) and the same network route rules as a sign-in. Every request carries the key, and the key identifies its owner's Google account to Google. In the November offline test, key-mode requests carried none of the tested machine identifiers.
- Key homes skip the steps that only make sense for a sign-in: the watcher that stops the client when its sign-in disappears, the `/usage` quota reading and the plan screen. A key's room comes from its spend instead.
- Every launch still runs the interaction-sharing check. On a key home that hasn't been set up, `aim` finishes Google's first-run setup itself, with nobody at the terminal: it accepts the colour scheme, unticks the sharing box and chooses Done. These are the choices a person makes when signing in an account, and the sharing check then confirms "Enable Telemetry off" as it does for a sign-in. A sign-in home still needs a person at the terminal, as today. The client redraws only the screen cells that change, so after the untick the check sees just the box rewritten as ` ]`, not the whole line; the test's fake client replays the bytes recorded from client 1.5.18.
- Files: `src/cli/commands/agy.js`, `src/privacy/agy-native-invocation.js`, `src/credentials/agy-local.js` (key homes), `src/status/agy-view.js` and `src/status/agy-usage.js` (keys in the account list), `src/session-owner.js`, `scripts/agy-account-sharing.py` (unattended first-run for key homes).

### The launcher change

- The native launcher (`native/agy/terminal.h`) passes Google's client only an allowed list of environment variables, and `GEMINI_API_KEY` joins that list. `aim` stages the key only for a key account, so a sign-in's client never sees one.
- A launcher change is a new privacy version: `agy-privacy-v6` replaces v5 in `src/privacy/agy-artifacts.js`, and every Mac that runs Antigravity needs a reviewed v6 runtime bundle in `~/.local/share/aimgr/runtime-bundles/` before `main` moves. The release installer activates it from there. A Mac without it keeps the v5 runtime, which the new `aim` refuses, so Antigravity would stop on that Mac.
- The Linux launcher shares `terminal.h` and gets a compile check on the home server. No Linux machine has Antigravity accounts today.

### Reading Google's credit and spend

- `aim keys balance gemini` reads AI Studio once per billing account in the BrowserOS neo profile named on its keys. The profile name and the key owner's Google address are stored with the key in Redis. Set or clear a profile with `aim keys browser-profile <label> <name|none>`. The reader skips billing accounts without a profile and reports profile conflicts and read failures for each account.
- It records each reading with its time and machine:
  - From the Billing page: promotional credits left, the tier and the tier cap.
  - From the Spend page, for each enrolled key's project: month-to-date spend and the project cap if one is set.
  - The pace (dollars a day) runs from the first reading of the trailing 24 hours to the latest, and appears only once those readings span at least an hour. Status gives the hours it covers as `spendObservedHours`.
- Nothing reads AI Studio on a schedule. The scheduled reader that refreshes the Anthropic Console every 15 minutes (`scripts/install-console-balance-reader.sh`) read it in the same pass until December 11, 2026. Amir stopped that: for each profile without a window, the reader opened a BrowserOS window on his M5 screen every 15 minutes. He would rather not know the keys' balances until a key fails. Run `aim keys balance gemini` only when he asks.
- Readings go to shared Redis by billing account, and each key's project spend goes in its record. Every machine shows the last reading for each billing account and how old it is. In status JSON, `console.gemini` is keyed by billing account ID.
- A reading that is old or missing doesn't take the key out of the rotation. Status shows the reading's age, so a stalled reader can be seen.
- How the reader gets each number:
  - Month-to-date spend for a project: AI Studio's Spend page (`/spend?project=<id>`), the line "Monthly spend cap … ~$X.XX".
  - Credits and tier: AI Studio's Billing page (`?billing=<id>`), "Paid N · $250 Billing Account Tier Cap" and "$N eligible GCP credits".
  - Each credit grant with its remaining amount and end date: Cloud Console's credits table for the billing account.
- The key is limited when month-to-date spend across the billing account reaches the tier cap, or when Google refused the key's last request for billing or quota reasons. Its room is the unspent share of the tier cap.
- The prepaid amount isn't read: AI Studio draws it inside a Google Payments frame whose text the page doesn't expose, and Google has no API for it. Status says so instead of showing a number. Since Google spends the credits first, the credits figure is what runs out first.
- Files: `src/pool/console-balance.js` (one reader per provider), `src/pool/budget-spend.js` (`readGeminiSpend`), `src/status/redis-view.js`.

### Status in `aim`

- **Text.** The single `API KEYS` block in `aim status` and `aim cluster status` becomes one block per provider. `CLAUDE API KEYS` carries the Anthropic Console credit. `GEMINI API KEYS` shows credits and month-to-date spend against the tier cap on a separate line for each billing account read. `CODEX API KEYS` appears only if an OpenAI key exists.
- **JSON.** `pools.apiKeys.accountRows` keeps every key's row, and Gemini rows carry `target: "agy"` and `rotation: true`. A new `pools.apiKeys.providers` holds one entry per provider (`anthropic`, `gemini`, `openai`). Each entry has the totals the single pool has today, its own `console` reading, and `readings` (`"every machine"` in cluster status).
- The Antigravity pool (`pools.agy`) keeps measuring signed-in Google accounts in weeks and leaves the key out of those totals. The key's dollars show in the Gemini row.
- Files: `src/status/table.js` (`buildApiBudgetPool`, `renderApiBudgetStatusLines`), `src/status/cluster-view.js`, `src/status/render.js`.

### `machines top` (psbrain)

Today (real, from `machines top --once` on December 11 at 7:26am):

```
  API keys     █████░░░░░ 47%  $4,983.72  -                     $768.13/day  In 6 days · Thu Dec 17 · 7:08pm
```

Proposed (mock; the Gemini figures are placeholders until the reader runs):

```
  Claude API keys  █████░░░░░ 47%  $4,983.72  1 ready  $768.13/day  In 6 days · Thu Dec 17 · 7:08pm
  Gemini API keys  ██████████ 99%  $XXX.XX    1 ready  $0.00/day    No forecast
```

- The pool table gets one row per entry in `pools.apiKeys.providers`, named "Claude API keys", "Gemini API keys" and "Codex API keys". Each row's credit bar, amount left, pace and forecast use its own provider's credit. If the tier cap would stop the Gemini key before its credit runs out, the Gemini row's forecast shows the cap date.
- In `--once` text, the line "API keys (AI Manager): …" becomes one line per provider: "Claude API keys (AI Manager): …" and "Gemini API keys (AI Manager): …".
- Detail screens are `--machine claude-api-keys` and `--machine gemini-api-keys`, and `--machine api-keys` keeps working and shows both. The Gemini screen's "Left" lines list the credits left, the tier cap and month-to-date spend against it.
- The `--machine agy` account table lists the key with the sign-ins, marked as an API key, with its machines.
- Warnings name their provider, for example "Gemini API keys warning: …".
- `machines top` keeps reading `aim cluster status --json`, so it shows every machine's freshest reading.
- Files: `.claude/skills/machines/scripts/machines` (`API_KEYS_POOL`, `DETAIL_POOLS`, the `api_keys_*` helpers, the pool-table row near line 2142, `api_keys_frame`, the `--once` summary near line 321, and the Antigravity account table), the API keys sentence in `.claude/skills/machines/SKILL.md`, and a new `tests/test_machines_api_keys.py` beside `tests/test_machines_agy.py`.

### Pod launcher (pod-dashboard)

- The pods already choose an Antigravity account from `aim agy status --json` (`read_agy_accounts` and `pick_agy_account` in `fleet/pod_cli.py`). Once `aim` lists the key there with its room, the pods pick it with no new rule.
- `fleet/pod_guard.py` skips every paid API account when it chooses an account. Gemini keys marked `rotation: true` are taken off that skip list. Anthropic and OpenAI keys keep the rule.
- `fleet/budget_accounts.py` passes `rotation` through, so the guard can tell the two kinds of key apart.
- `read_agy_accounts` reads a key's row from `aim agy status --json`: the key is ready only when `aim` says `ready`, and its room is the figure `aim` gives. The 15-minute freshness rule for Google's quota reading stays for sign-ins only, because a key has no quota reading.
- `agy_model_names` reads the model list from a signed-in home when the account is a key, because Google's client run outside `aim` has no key to list models with. `trust_agy_folder` keeps the key home's `modelProvider` setting when it writes the model and trusted folders.
- `fleet/agy_headroom.py` keeps alerting on signed-in accounts' weekly room and leaves the key out of that count.
- Tests: `tests/test_pod_multiruntime.py` and `tests/test_pod_slack.py`.

## Build and test order

| # | Step | Done when |
| --- | --- | --- |
| 1 | File the tracking issue and its `WORKLIST.md` line. | The issue links this plan. |
| 2 | Prove the AI Studio reader on the M5 against the test key's account. | Credits, tier cap and month-to-date spend match the AI Studio pages by eye. |
| 3 | `aim keys add gemini` and the key record. | Unit tests pass in `test/cli/keys-command.test.js`, and the test key is enrolled as `gemini_ultra_test`. |
| 4 | The key as an Antigravity account. | Unit tests pass in `test/privacy/agy-native-invocation.test.js`, `test/cli/agy.test.js` and `test/status/agy-view.test.js`. On the M5, through `aim`: one `--print` turn, one interactive chat, one resume and one `resume-fresh` onto a sign-in all work. `aim agy run` with no label picks the key when it is the only ready account. The telemetry filter refuses the Clearcut connection. `env` in an agent's terminal command shows no key. A fresh key home finishes first-run unattended with sharing off. A key at its tier cap shows as limited and is skipped. Every Mac that runs Antigravity has the v6 runtime bundle before `main` moves. |
| 5 | Status split in `aim`. | Tests in `test/status/` pass. `aim status` and `aim cluster status` on the M5 and on one other machine show the key with the M5's reading and its age. |
| 6 | `machines top`. | The new tests pass, and `machines top --once` before and after shows the two named rows and the key in the Antigravity account table. |
| 7 | Pods. | pod-dashboard tests pass. A throwaway pod seat starts on the key when the key is the only Antigravity account with room on its machine. |
| 8 | Docs. | Updated: README "API-key budget accounts", `docs/ANTIGRAVITY.md`, `skills/aimgr/SKILL.md` (the key is picked automatically, unlike the Claude key), the machines skill, and a key-mode entry in `docs/AI_APP_PRIVACY_INVENTORY.md`. |

Each live test turn uses a few hundred tokens, so the whole test costs well under $1 of the key's credit.

## Live tests on December 11

Run on the M5 through the branch's `aim`, with the v6 launcher installed under `/opt/aimgr-agy-runtime` but not active (the M5's own sessions kept running on v5), starting from a key home that didn't exist yet.

| Test | Result |
| --- | --- |
| `aim keys add gemini` | The key was checked against Google and stored. Google's newer keys start `AQ.` and contain dots, so the key format check accepts dots. |
| `aim keys balance gemini` | Read the eligible credits, the tier and tier cap, and month-to-date spend from AI Studio in one BrowserOS run. BrowserOS returns page text as `{ value }`, and the Spend page draws its figure after its label, so the reader waits for the figure. |
| First launch on a fresh key home | The first try stalled: after the untick the client rewrote only the box, and the check waited for the whole line. Fixed (see "The key as an Antigravity account"). Then setup finished with nobody at the terminal, `/config` read "Enable Telemetry off", and the turn answered. |
| Agent terminal command | `env` inside the agent's terminal tool showed no `GEMINI_API_KEY`. |
| Telemetry | Google's client logged `Post "https://play.googleapis.com/log": Forbidden` on every key run. |
| `aim agy run` with no label | Picked the key, the only ready account. |
| `aim agy resume` (headless) | The resumed conversation answered from its earlier turn. |
| Interactive chat | Opened, answered and closed in a terminal. A new folder gets Google's "trust this folder" prompt, as for any account. |
| `resume-fresh` from the key to a sign-in | The new conversation on the signed-in account answered from the key conversation's history. |
| A sign-in through the branch | Ran a turn on the v6 launcher, so the launcher change leaves sign-ins working. |
| Status on a machine without v6 | Showed the key as `runtime-missing`, like the sign-ins. Before the fix the key showed ready there, so auto-select and the pods would have picked a key that couldn't launch. |

