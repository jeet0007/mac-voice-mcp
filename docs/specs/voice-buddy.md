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

`hooks/buddy-delivery.mjs` decides. `step(state, event)` returns the next state and the effects to run.
`register.tsx` feeds it events and runs the effects. The state has three parts.

| Part | Values | Meaning |
|---|---|---|
| `call` | `off` | No call in this window. |
| | `unbound` | A call started here, and no poll has seen `call.json` name this window yet. |
| | `mine` | The last poll saw `call.json` name this window. |
| | `broken` | A submit failed on this call. Delivery stays off until the next call start; a beat that sees the call gone or another window's turns it `off`, so the timer stops. |
| `mainTurn` | boolean | Claude's main loop is in a turn. Its tool calls and the hook deliver then. |
| `delivering` | boolean | A poll holds the one delivery slot. |

| Event | From | Effect |
|---|---|---|
| `call.start` | `call` tool, action `start`, not denied or an error; or a reload while `call.json` names this window | `watch`: start the timer |
| `call.end` | `call` tool, action `end` | none |
| `turn.start`, `turn.complete` | the main loop only (no `agentId`) | none |
| `poll` | each timer beat | `check`, when the call is on, Claude is idle and no poll holds the slot |
| `call.seen` | the beat that took the slot, with whose call `call.json` names; any beat while `broken` | `submit` for this window's call; `other` or `none` turns delivery off |
| `submit.settled` | `ok`, `skipped` (no words), `dropped` or `threw` | for `dropped` and `threw`: `restore` the entries and `toast` once |

The poll takes the slot before its first `await`, so a beat that starts while another waits on the disk
skips. A beat that took the slot and fails before `call.seen` (an env or session read throws) gives it back
with `submit.settled` `skipped`, so the next beat can deliver. The shell blanks each entry before submitting it, so the hook can't hand the same words over again
mid-turn, and the server removes blank files. A call that ends while a beat checks hands nothing over.

## The timer

One `$.clock.every(150)` timer drives both the band and the inbox poll. Each beat reads `call.json` once, for
both. The first beat runs at once and only draws the band, so the inbox is first checked 150 ms after a
call starts, as before. The timer stops when the band has nothing to show and the call is off here.

## Type-checking

When Claude Code loads the repo with `claude --plugin-dir .` in an interactive session, it writes the mods
type declarations to `.claude-plugin/types/` (ignored by git). Then `npx tsc -p hooks/tsconfig.json`
checks `register.tsx` and its tests. Declarations older than the installed Claude Code report errors on
APIs that exist, such as `$.prompt.edit`.
