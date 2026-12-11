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
  `interjectionReason` and `IDLE_DELIVERY_NOTE`. `src/texts.ts` re-exports it.

## Idle delivery

Voice Buddy never takes the user's words itself. The call-holding server is the one router: it decides, and
it alone writes grants. The documented `$.fs` has no rename or remove to claim with anyway
([mailboxes.md](mailboxes.md) has the version details). Voice Buddy reports Claude's turn to it, and runs the one
batch the server grants this window ([mailboxes.md](mailboxes.md) has the folder contract and the server's
rules).

`hooks/buddy-delivery.mjs` decides. `step(state, event)` returns the next state and the effects to run.
`register.tsx` feeds it events and runs the effects.

| Part | Meaning |
|---|---|
| `call` | `on` from a call start here until `call end`, or until a beat sees another window's call or none. |
| `epoch` | The call's `startedAt`, once a beat saw `call.json` name this window. Grants of any other epoch are ignored. |
| `mainTurn` | Claude's main loop is in a turn (a subagent's turn doesn't count). |
| `job` | The grant being submitted now. |
| `done`, `outcome` | The last grant finished, and how: `entered`, `busy`, `withdrawn`, `dropped`, `threw` or `unknown`. |
| `seq` | The last report's number. |

| Event | From | Effect |
|---|---|---|
| `call.start` | `call` tool, action `start`, not denied or an error; or a reload while `call.json` names this window | `watch`: start the timer |
| `call.end` | `call` tool, action `end` | none |
| `turn.start`, `turn.complete` | every turn; ignored with an `agentId` | `report` |
| `seen` | each beat while the call is on: whose call `call.json` names and its `startedAt`, `grant.json`, and on a new epoch this window's last `buddy.json` | `report` on a new epoch; for a new grant, see below |
| `confirmed` | the re-read after reporting `taking` | `submit`, or `report` it `withdrawn` |
| `settled` | `$.prompt.submit` resolved or threw, or 30 s passed (`SUBMIT_TIMEOUT_MS`, outcome `unknown`); carries the grant's `n`, and one for another job is ignored | `report` the outcome; `toast` for `dropped`, `threw` and `unknown` |

A new grant (this epoch, `n` above `done`, no job running) is handled at once:

- During a main turn it is reported `busy`, and the server puts it back for the hook.
- Otherwise the mod reports `taking`, waits for that write, and re-reads `call.json` and `grant.json`. Only if
  the call is still this window's at the same epoch and the grant is still there does it submit, as the user
  (`asUser: true`). Then it reports the outcome. A re-read that throws (an env or session read) counts as
  `withdrawn`, so the job is freed and the next grant still runs.

The job is set inside `step`, so a second beat that reads the same grant while the first waits on the disk does
nothing. Every exit from a job settles it: `confirmed` false, or `settled` from a submit that resolved or threw.
A beat that sees the call gone or another window's turns `call` off, even right after a failed submit, so the
timer stops when the call ends from the bubble or idle. Reports go out through one write chain, in order. Each report holds the whole state, and `seq` is the
clock at the first report of a call, then one more each time. After a reload the mod reads its own last report
and carries on from its `seq` and `done`, so it never submits a finished grant again. A grant that report was
still `taking` may have been submitted before the reload, so the mod never submits it either: it reports it
done with `unknown`, and the server gives the words back with the may-repeat note.

`$.prompt.submit` resolves only when its turn starts. A submit that hasn't settled in 30 s is reported
`unknown` the same way, and its late result is ignored. If it was only waiting for a turn the user started,
Claude may get the words twice, the second time marked.

## Flight recorder

When voice-mcp's flight recorder is on, `call.json` carries `"flight": true`. Each beat that reads it sets the
mod's switch, and any beat that finds the call isn't this window's turns it off. With it on, `run()` adds `trace(event, effects)` for every step that changed the state or decided
something, and each report writes the last 20 of them in a `log` array in `buddy.json`, stamped with the
report's `seq`. The ring empties when the epoch changes, so a new call never resends the last call's steps. A trace holds enums and numbers only: no grant text, submit text, toast or failure reason. The
server copies new rows into its log ([flight-recorder.md](flight-recorder.md)). With the switch off the mod
traces nothing and `buddy.json` is exactly the report.

## The timer

One `$.clock.every(150)` timer drives both the band and the grant check. Each beat reads `call.json` once, for
both. The first beat runs at once and only draws the band, so the grant is first checked 150 ms after a
call starts. The timer stops when the band has nothing to show and the call is off here.

## Type-checking

When Claude Code loads the repo with `claude --plugin-dir .` in an interactive session, it writes the mods
type declarations to `.claude-plugin/types/` (ignored by git). Then `npx tsc -p hooks/tsconfig.json`
checks `register.tsx` and its tests. Declarations older than the installed Claude Code report errors on
APIs that exist, such as `$.prompt.edit`.
