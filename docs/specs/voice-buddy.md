# Voice Buddy

Source: `hooks/register.tsx`, `hooks/buddy-delivery.mjs`. Read alongside [voice-mode.md](voice-mode.md) and
[call-mode.md](call-mode.md).

Voice Buddy is the mod half of the mac-voice-mcp plugin for Claude Code. It does three things:

- **The band.** A one-line status above the prompt shows what this window's voice is doing.
- **Type to interrupt.** The user's first keystroke during a voice turn writes the `stop` file.
- **Idle delivery on a call.** While Claude is idle, the mod hands what the user says to Claude as their next
  message, with `$.prompt.submit({ text, asUser: true })`.

## One plugin

Up to 0.12 Voice Buddy was a second plugin, `plugins/voice-buddy`. From 0.13 the mod ships in the main plugin:
`hooks/hooks.json` lists `./register.tsx` under `modules` beside the settings hooks under `hooks`.
`plugins/voice-buddy` stays in the marketplace for one release with no hooks, so a user who updates it stops
running the old copy beside the new one. Its description tells them to uninstall it.

These facts decide the layout. Each was checked on Claude Code 2.1.345.

- **Mods need Claude Code 2.1.287, or 2.1.286 in Desktop.** The mods overview gives these as the first
  versions with mods. Whether an older Claude Code ignores or rejects the `modules` key in `hooks.json` is not
  documented: neither the mods pages nor the hooks pages say what an older version does with an unknown key.

- **One `hooks.json` holds both.** The mods reference says `hooks/hooks.json` "can also hold settings hooks
  under `hooks`". `claude plugin validate .` passes on the merged plugin and lists the mod's hooks and the
  settings hooks.
- **The mod imports the plugin's own `.mjs` files.** A hooks module may import files inside the plugin by
  relative path, with `import` declarations only. `claude plugin validate` type-checks the module, so each
  imported `.mjs` needs a `.d.mts` beside it, or it fails with TS7016.
- **The mod runtime has no Node.** In `claude plugin test`, `typeof process`, `require` and `Buffer` are all
  `undefined`. A module the mod imports must not use Node: `voice-paths.mjs`, `voice-texts.mjs`,
  `voice-tools.mjs` and `buddy-delivery.mjs` import nothing. The mod tests import all four through `register.tsx`, so a Node
  import in them fails those tests.
- **Tests run from the repo root.** `claude plugin test .` runs every `*.test.ts(x)` under the folder:
  `test/voice-buddy.test.tsx`. The root `tsconfig.json` (for `src/`) doesn't get in its way.

## Shared names and texts

- `hooks/voice-paths.mjs` owns the cache folder lookup and every voice-mode file name. The mod passes it
  what `$.env.get` returns. `hooks/voice-files.mjs` re-exports it for the server and the hook, with
  `HOME` from `os.homedir()`. `test/voice-mode-hook.test.mjs` and `test/voice-buddy.test.tsx` check the same
  literal paths from each side, including a trimmed `VOICE_MCP_CACHE_DIR`.
- `hooks/voice-tools.mjs` holds the mod's `SPEAK` and `CALL` tool matchers. `test/voice-tools.test.mjs` checks
  each matches exactly one tool `src/server.ts` registers, under the plugin's and the dev plugin's scope.
- `hooks/voice-texts.mjs` holds what the model reads from the hook and the mod: `STOP_REASON`,
  `interjectionReason`, `IDLE_DELIVERY_NOTE` and `MAY_REPEAT_NOTE`. `src/texts.ts` re-exports it.

## Idle delivery

The call-holding server leaves what the user says in this window's mailbox ([mailboxes.md](mailboxes.md) has
the folder contract and the routing). While Claude is idle, Voice Buddy claims those entries the way the hook
and the server do, by rename, and hands them to Claude as the user (`asUser: true`). Claude's main turn is the
hook's time: after each tool call it takes the same mailbox, so Voice Buddy leaves it alone then.

**Needs `$.fs.rename` and `$.fs.remove`.** The mods API declares both (`rename` moves one regular file in one
step; `remove` removes one name and rejects when it is missing). Claude Code 2.1.340 is the first build that
answers them; 2.1.339 doesn't. The mod's compiler refuses reading `$.fs.rename` as a value, and a call this
build lacks throws a TypeError where it is made, so the mod probes once with a rename of a missing file in the
voice-mode folder: a TypeError means no rename. Then idle delivery stays off, one toast says so, and the call
start leaves out `IDLE_DELIVERY_NOTE`, so Claude keeps calling `listen` and hears the user that way.

`hooks/buddy-delivery.mjs` decides. `step(state, event)` returns the next state and the effects to run.
`register.tsx` feeds it events and runs the effects. The step holds no words: the shell keeps the claimed
file names.

| Part | Meaning |
|---|---|
| `call` | `on` from a call start here until `call end`, or until a beat sees another window's call or none. |
| `callStartedAt` | The call's `startedAt`, once a beat saw `call.json` name this window. |
| `mainTurn` | Claude's main loop is in a turn (a subagent's turn doesn't count). |
| `job` | The claim being handed over now: its number `n` and the `callStartedAt` it was claimed on. |
| `failures` | Submits on this call that were dropped or threw. At `MAX_FAILURES` (2) idle delivery stops for the call. |

| Event | From | Effect |
|---|---|---|
| `call.start` | `call` tool, action `start`, not denied or an error; or a reload while `call.json` names this window | `watch`: start the timer |
| `call.end` | `call` tool, action `end` | none |
| `turn.start`, `turn.complete` | every turn; ignored with an `agentId` | none |
| `seen` | each beat while the call is on: whose call `call.json` names, its `startedAt`, and whether this window's mailbox holds a `*.json` entry | `claim` when words wait, Claude is idle, no job runs and `failures` is under the limit |
| `settled` | the shell's hand-over ended; carries the job's `n`, and one for another job is ignored | see below |

A `claim` runs in the shell. It renames each `*.json` entry to `<entry>.buddy-claim`; a rename that fails means
the hook or the server took that entry first, and it is skipped. A claimed entry that is stale or unreadable is
removed. Then it re-reads `call.json`: only if the call is still this window's, with the same `startedAt`, does it submit
the entries together, oldest first, one per line. It settles with one outcome:

| Outcome | When | Effect |
|---|---|---|
| `entered` | Claude Code took the words | `finish`: remove the claims |
| `empty` | nothing was left to claim | none |
| `moved` | the call left this window before the submit, or a read threw | `putBack`: rename the claims back |
| `dropped`, `threw` | `$.prompt.submit` answered `{drop}` or threw | `putBack` and a toast; the second on a call says Claude gets it at its next tool call or listen |
| `unknown` | no answer in 30 s (`SUBMIT_TIMEOUT_MS`) | `putBack` with the may-repeat note, and a toast |

The submit and the 30 s timer race once, and the first to finish is the claim's only `settled`: a late answer
from Claude Code is dropped in the shell, never stepped.

The outcome decides even when the call ended or moved to another window while the submit was in flight
(`callStartedAt` is then cleared, not changed): the words are only removed once entered. Only a job claimed on
an earlier call that settles after a new call here has begun (`newCallBegan`: a set `callStartedAt` that
differs from the job's) is removed
whatever its outcome, so a new call never hands over the last call's words. Words put back after a hang-up are
discarded at the next call's end or once stale, like any entry. `$.prompt.submit` resolves only when its turn starts: if a submit was
only waiting for a turn the user started, Claude may get the words twice, the second time marked.

The job is set inside `step`, so a second beat while the first waits on the disk claims nothing. Every exit from
a claim settles it, including a throw. A beat that sees the call gone or another window's turns `call` off, even
right after a failed submit, so the timer stops when the call ends from the bubble or idle.

**After a reload** the mod has lost its job, and the words it had claimed may have reached Claude before the
reload. When it picks the call back up it renames its own `*.buddy-claim` files back, each once with
`MAY_REPEAT_NOTE` in front (shared in `hooks/voice-texts.mjs`), and the next beat hands them over.

**A mod that crashed or was turned off** leaves its claims. Nobody else sweeps them ([mailboxes.md](mailboxes.md)):
a reload while the call is still this window's puts them back as above, and the call's end removes them. A
claim whose entry is older than 16 minutes stops counting as waiting for the server, so a stuck claim can't keep
the call waiting.

Voice Buddy runs in Claude Code's process and can't reach voice-mcp's flight recorder. Its hand-overs show in
the log only as words that left the mailbox with no `mail.take`.

## The timer

One `$.clock.every(150)` timer drives both the band and the mailbox check. Each beat reads `call.json` once,
for both. The first beat runs at once and only draws the band, so the mailbox is first checked 150 ms after a
call starts. The timer stops when the band has nothing to show and the call is off here.

## Tests

- `test/buddy-delivery.test.mjs`: every rule of the step function, in `npm test` and CI.
- `test/voice-buddy.test.tsx`, with `claude plugin test .` (in the pre-push hook; CI has no Claude Code): the
  band, type to interrupt, and idle delivery against an in-memory disk: a hand-over, a main turn, a drop and
  its retry, a throw, a hung submit, the hook claiming first, overlapping beats, another window's call, stale
  words, a reload mid-call and mid-hand-over, and a failed session read.

## Type-checking

When Claude Code loads the repo with `claude --plugin-dir .` in an interactive session, it writes the mods
type declarations to `.claude-plugin/types/` (ignored by git). Then `npx tsc -p hooks/tsconfig.json`
checks `register.tsx` and its tests. Declarations older than the installed Claude Code report errors on
APIs that exist, such as `$.prompt.edit`.
