# Antigravity in AI Manager

Run `aim agy run` from your project to start a conversation on an available account. The Google client shows the selected account in its terminal. Each new chat picks one available account at random, including enrolled Gemini API keys. Named accounts can run several chats at once, on different models too. Each conversation stays with its original account.

Use `aim agy status` to see which accounts can launch here. To select one by name, run

```sh
aim agy run work
```

Google’s Antigravity CLI owns the terminal, including its composer, model picker,
shortcuts and window resizing. Type `/model` to select a model
or `/usage` to see the current account’s limits.
Interactive and headless sessions start without tool permission prompts.
Commands and local MCP servers run with your normal shell environment and account access.

The native client starts in the directory where you run `aim`, including your
shell home. Choosing an account selects its Google login and private state.
When you start in your home directory, Antigravity can use the usual configured
work folders. Your other home files keep their existing protections.

| Command | What it does |
| --- | --- |
| `aim agy login work` | Enroll a Google account on this machine. |
| `aim agy run work -- --print "Summarize the project"` | Print a single response and exit. |
| `aim agy resume work <conversation-id>` | Reopen the conversation in its original workspace with the same account and machine. Add `-- --print "Continue"` for one response. |
| `aim agy resume-fresh work <conversation-id> --to personal` | Carry the visible working history into a fresh conversation on a different enrolled Google account, then open that conversation in the native terminal. Omit `--to personal` to select another available account. |
| `aim agy status work` | Show the local grant, launch availability, signed-in plan and Gemini usage limits. |
| `aim agy privacy status` | Verify the selected local runtime offline. |
| `aim agy refresh work` | Refresh the plan and Gemini quota windows. |
| `aim cluster status` | See which machines have each account, its plan and its latest Gemini quota. |
| `aim agy logout work` | Ask the native CLI to sign the account out on this machine. |

Pass `--subscription-only` to `aim agy status <label>`, `aim agy run <label>`,
or `aim agy resume <label> <conversation-id>` before any native arguments.
These commands use only that label's Google sign-in on this machine. They skip
the shared Gemini key directory, including keys with the same label. Status
shows the local sign-in and its own quota. Launch and resume require the sign-in
to be ready.

Before opening your project or sending a continuation, AI Manager checks the account’s optional interaction-sharing setting with Google’s client in an empty workspace. It switches sharing off if needed and checks the saved choice again. If Google cannot confirm the setting, AIM stops before sending your task.

Older sessions created by running AIM from `~` used `~/workspace/antigravity/<label>` as their project. To resume or transfer one, run the command in that existing folder. For an earlier cross-account handoff, use the original project's folder with the destination account label. Files and conversations stay where they were created.

A cross-account continuation reads the original client’s visible conversation from the original workspace. It sends that working context to the destination account in one model turn. AI Manager records the new conversation ID locally before submitting the turn so a retry can locate it. The Google account grants and private application stores stay separate. Task text, paths and files you choose to carry can still identify the project or its author.

To enroll, choose a new label and enter the Google email when prompted. Open the
URL in that account’s existing browser profile, verify the address in Google's
chooser, and paste the one-time code into the originating terminal. Enter the
address that Antigravity displays to finish. Additional machines use the same
label and a fresh Google sign-in. Each machine retains its own grant. Running login again on a signed-in label
reuses that grant. After logout, signing in under the same label starts a fresh
local history. AI Manager prints the private archive path for the previous
signed-out home, so the new login never inherits another identity’s history.

## Gemini API keys

Enroll a Gemini key with `aim keys add gemini <label> --project <project-id>
--billing-account <billing-id> --google-account <email>`, piping the key through
standard input. Its label must be distinct from signed-in accounts. There is no
pod seat, AIM budget, or Google sign-in for a key. Run or resume it by label, or
let `aim agy run` select it in the ordinary rotation. Use `resume-fresh` to move
history between different accounts.

On first launch AIM creates the private `~/.aimgr/agy/<label>/home`, selects
the Gemini model provider, preserves existing model and trusted workspace
settings, and completes Google's first-run screens with optional sharing off.
The sharing check still runs on subsequent launches. The API key is read from
Redis for the native launch, not saved in that home or passed to agent commands
and MCP servers.

`aim agy status --json` includes a key's availability, remaining share of the
billing tier cap, and the time and machine of the AI Studio reading. No
`/usage` quota or plan query is needed. The billing tier cap marks a key
limited, and so does Google refusing it for money: no prepaid credit left, or a
billing problem. Google has no API for the prepaid balance, and AI Studio can
show eligible credits on a key it refuses, so AIM asks the key for one token
and shares the answer through Redis. `aim agy status` asks again after 30
minutes. `aim agy run` with no label asks after one minute, and any run on a key
that fails asks at once. A refused key is asked again after 30 minutes, so it
returns by itself. A busy or network error changes nothing, and naming a key
always starts it. Nothing
refreshes Google's spend and eligible credits on a schedule. `aim keys balance
gemini` reads them, but it opens BrowserOS windows on the M5, so run it only
when Amir asks.

The supported runtimes are macOS arm64 and Linux x64.

On a Mac, AI Manager runs Google's client straight from the newest approved
bundle in `~/.local/share/aimgr/runtime-bundles/`: a folder holding `agy` and its
`approval.json`. It starts the client with the system's `sandbox-exec` under a
Seatbelt policy that ships with AI Manager, so a policy change needs no new
bundle. A new Google release reaches a Mac when its bundle is copied into that
folder, with no install step and no sudo. `aim agy privacy status` checks the
executable against the approved hash and Google's signature.
[Why the compiled launcher was removed](https://github.com/aelaguiz/aimgr/issues/101).

On Linux the release installer activates the reviewed bundle, whose root-owned
launcher loads the AppArmor policy and must carry `agy-privacy-v7` in its
approval manifest. From v7 the launcher's interactive entry takes `--model`,
`--effort` and `--mode` (letters, digits, `.`, `_` and `-`, each once) beside
`--conversation`, so `aim agy run <label> -- --model M --effort E` picks the
model for that session only, as on a Mac, and `aim agy privacy status --json`
reports `runtime.terminalModelAndEffort: true`. The CLI uses a separate local
home for each account. The shared account roster holds labels. Google supplies
the model catalog, entitlement and quota windows. If a quota refresh succeeds while the plan is unavailable, status keeps the last verified plan for this enrollment and shows its age once it is five minutes old.

A weekly observation can include `weeklyPace`, `weeklyPace4h` and
`weeklyPace24h` in JSON status. Each `fractionPerDay` measures the net
drop in the account's Gemini weekly quota remaining over the reported `hours`,
ending at that observation. Small increases within the period can offset usage
and the rate floors at zero. A plan change or reset starts a new measurement.
The samples stay in the enrollment's private status file. Fleet status chooses
the best compatible rate separately for each window, preferring fresher
readings with complete history. Fleet status includes short and stale rates
and the forecasts calculated from them, with their coverage and observation
times. Only when no rate overlaps a requested window can the last known
reading represent that window, separately labeled with its age.

[Google's Antigravity CLI documentation](https://antigravity.google/docs/cli/reference/)

On macOS, a SOCKS-assigned account requires the native client to resolve its local listener inside the protected route. With a customized system hosts file the interactive client may stop at startup. AI Manager keeps the assigned route in effect. This limitation applies to accounts with an explicit SOCKS assignment.
