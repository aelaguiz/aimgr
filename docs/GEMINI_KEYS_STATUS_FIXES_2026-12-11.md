# Fixing what status shows for Gemini API keys

December 11, 2026. This follows [Gemini API keys in the Antigravity rotation](GEMINI_API_KEYS_FOR_ANTIGRAVITY_2026-12-11.md) ([#93](https://github.com/aelaguiz/aimgr/issues/93), [PR #94](https://github.com/aelaguiz/aimgr/pull/94)).

Ten Gemini API keys are now in the Antigravity rotation, spread across several Google billing accounts. AI Manager and the pods still pick them correctly. What `machines top` shows about them is wrong in five places.

## What is wrong, and why

| # | What `machines top` shows | What is true | Why |
|---|---|---|---|
| 1 | The Antigravity detail screen (`--machine agy`) says "20 in the pool". | 10 Google sign-ins are in the pool. The 10 keys sit outside the weeks. | AI Manager's Antigravity rows include each key, marked `kind: "api-key"`, so that AI Manager's own Antigravity table can list keys. `machines top` counts every row (`agy_pool`: `accounts=len(rows)`). The weeks figures are right, because AI Manager counts only sign-ins. |
| 2 | Each key appears twice on that screen. | Each key should appear once. | Same cause. "With room" lists the key rows with empty week columns and "no reading". "API keys, apart from weeks" then lists them again. |
| 3 | The Gemini API keys row shows a spend rate of hundreds of dollars a day and says the tier cap is reached tomorrow at 1:55am. | This month's spend is under a dollar against a $250 tier cap. | A key's rate is the change between its last two readings, however close together they are (`readGeminiSpend` in `src/pool/budget-spend.js`). One key was read twice, 80 seconds apart, while its spend went from nothing to under a dollar. That change was scaled up to a full day. The forecast then divides the room left under the cap by that rate. |
| 4 | Gemini readings are from 10:08am and 10:20am, and seven keys have never been read. | The scheduled reader should read every key every 15 minutes. | The reader on the M5 refuses keys on more than one billing account ("Gemini console balance requires enrolled projects on the same billing account"). It has failed on every pass since 10:23am, when the new keys were enrolled. |
| 5 | The Gemini row's credits and tier cap. | Those figures cover only the test key's billing account, not the ten keys. | One reading describes one billing account, and the row has no way to show several. |

## Work already done elsewhere

The executive pod's CFO agent has built reading per billing account on the branch `gemini-billing-accounts` ([a541d99](https://github.com/aelaguiz/aimgr/commit/a541d997b38ae1e8031cc2abde8c56d8a13f47ee)). The branch is pushed but has no pull request.

- Each key names the BrowserOS neo profile that is signed in to its Google account: `aim keys browser-profile <label> <name|none>`, or `--browser-profile` on `aim keys add gemini`.
- `aim keys balance gemini` reads each billing account in that profile. A billing account with no profile is skipped, and one failure doesn't stop the others.
- Status gives each key its own billing account's tier cap and room.
- In status JSON, `console.gemini` becomes one reading per billing account, keyed by billing account ID.

That branch fixes item 4 and supplies the data for item 5. `machines top` reads `console.gemini` as a single reading today, so it has to follow the new shape (step 3).

## The fix

### 1. `machines top` counts and lists only sign-ins in the Antigravity pool (psbrain)

- `agy_pool` in `.claude/skills/machines/scripts/machines` leaves out rows with `kind == "api-key"`. The header then says 10, "With room" lists only sign-ins, and each key appears once, under "API keys, apart from weeks".
- Test: a pool with two sign-ins and one key shows "2 in the pool" and lists the key once.

This step doesn't depend on the others, so it goes first.

### 2. AI Manager reads every billing account and works out a real spend rate (aimgr)

- Review and merge the CFO's branch, and tell the CFO, since it is their work.
- Spend rate (`readGeminiSpend`): measure from the oldest reading in the last 24 hours, not from the previous reading, and give no rate until the readings span at least an hour. Carry the span as `spendObservedHours`, as the Claude credit rate does, so a screen can say "over the last 3.2 hours". With the reader running every 15 minutes, a key gets a rate an hour after its first reading.
- Tests: two readings 80 seconds apart give no rate; readings an hour apart give a rate over that hour; readings across a day give a rate over the trailing 24 hours.

### 3. The Gemini row in `machines top` covers every billing account (psbrain)

- Read `console.gemini` keyed by billing account. Also accept today's single reading, because AI Manager and psbrain reach the machines on their own schedules.
- The row's figures:
  - **Credits left:** the sum of every billing account's eligible credits.
  - **Bar:** the unspent share of the summed tier caps.
  - **Spend this month:** the sum across billing accounts.
  - **Rate:** the sum of the keys' rates, with its span.
  - **Forecast:** the soonest of three dates: the summed caps reached at that rate, the credits running out, or the 1st of next month, when the caps reset.
- The row says how many keys have a reading ("3 of 10 keys read"), and gives the oldest reading's time and age.
- `--machine gemini-api-keys` gives one line per billing account: credits, tier, cap, this month's spend, and the reading's age.
- Tests cover each of these.

### 4. The seven unread keys get readings

Cancelled. On December 11, 2026 Amir stopped the scheduled AI Studio reads: for each profile without a window, the reader opened a BrowserOS window on his M5 screen every 15 minutes. He would rather not know the keys' balances until a key fails. The scheduled job now reads only the Anthropic Console, and `aim keys balance gemini` runs only when he asks. The plan below is kept as it was written.

Each of these keys needs its BrowserOS profile named with `aim keys browser-profile`. For each key, find the neo profile signed in to its Google account. A Google account with no signed-in profile needs that sign-in first. That sign-in is a step for Amir only if Google asks for a phone or a passkey.

### 5. Check the live screens

- The Antigravity detail screen says "10 in the pool" and lists each key once, under API keys.
- The Gemini row shows credits and caps for every billing account read. Its rate shows as "-" or is measured over at least an hour. Its forecast is not tomorrow unless the spend really is on course for that.
- `aim keys balance gemini` reads every billing account, and the console balance log on the M5 (`~/.aimgr/logs/console-balance.log`) shows no refusal.

## Order

1. Step 1 first.
2. Step 2, then step 3. Step 3 accepts both shapes of `console.gemini`, so the two can land in either order.
3. Step 4 once step 2 is merged.
4. Step 5 last.
