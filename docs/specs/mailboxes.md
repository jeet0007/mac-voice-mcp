# Mailboxes

Source: `src/mail/broker.ts` (pure), `src/mail/types.ts`, `src/mail/mailroom.ts` (shell). Read alongside
`hooks/voice-files.mjs` (`takeMailbox`), `hooks/buddy-delivery.mjs` and [voice-buddy.md](voice-buddy.md).

What the user says must reach exactly the Claude they are talking to, once, and fast. Several Claude Code
windows can run on one Mac, each with its own voice-mcp server, hook and Voice Buddy. So the server that hears
the words is the only process that decides where they go. It leaves them in a mailbox that belongs to exactly
one window, and each window's readers look only in their own.

## The folder contract

Everything is under `<cache>/voice-mode/sessions/<session>/`, one folder per Claude Code session. `<session>`
is the session id with every character outside `A-Za-z0-9_-` replaced by `_`, cut to 100 characters
(`sessionName` in `hooks/voice-paths.mjs`).

| Path | Only writer | Readers | Content |
|---|---|---|---|
| `inbox/<ms>-<random>.json` | the server that heard the words | the server, the hook, a grant | `{"text", "at"}`: something the user said to this window. Claimed by rename. |
| `grant.json` | the call-holding server | Voice Buddy | `{"epoch", "n", "text", "at"}`: the one batch Voice Buddy may hand to idle Claude now. |
| `buddy.json` | Voice Buddy | the call-holding server | `{"epoch", "seq", "turn", "taking", "done", "outcome"}`: Claude's turn state and the last grant's fate. |

- The words are private. The server makes the session folder `0700` on the first poll that names the holder,
  before any words, and sets it and `inbox/` to `0700` on every write. That also fixes a folder the mod's
  `$.fs.write` created first with looser modes (it creates missing folders). Entries and `grant.json` are `0600`. `buddy.json`
  holds no words.
- An entry's name comes from the server, never from the text, and it is created with `wx`. Text longer than
  1000 characters is cut and ends in an ellipsis.
- `grant.json` is written to a temporary file and renamed, so Voice Buddy never reads half of it. A
  half-written `buddy.json` fails to parse, and the server treats it as no report this poll.
- Entries older than 15 minutes (`INBOX_MAX_AGE_MS`) are stale and dropped when taken.
- A `*.taken` claim older than that limit means its taker died between the rename and the remove. The next
  `takeMailbox` on that mailbox deletes it. It is dropped, not delivered: the words are stale by the same rule,
  and the dead taker may have handed them over already, so delivering could repeat them.
- The hook removes its session's folder at `SessionEnd`.

Before 0.13 every window shared one `inbox/`. The new folder name means an old `voice-buddy` plugin, which
lists `inbox/`, finds nothing to submit.

**Update the server and the plugin together.** An older server writes to the shared `voice-mode/inbox/`, which
the new hook and Voice Buddy never read: words said to it reach Claude only through its own `say` and `listen`.
A new server's words reach an older hook's window the same way, through `say` and `listen` only.

## Routing

`post(text, to)` leaves words for window `to`, or in the server's memory when `to` is null.

- **On a call** the address is the session `call.json` names, read on each 250 ms poll. Until the hook names
  one, the words stay in memory. The call's own `say` and `listen` take them, since that server's window is
  the one the user is talking to. The first poll that sees a session moves them to its mailbox.
- **Work-listen** ("Claude, ...") addresses the session in `listening.state`, or memory when it names none.
- **Taking.** `take()` returns this server's memory and its own window's mailbox, oldest first. The hook's
  `takeInterjections` returns only its own session's mailbox. Each entry is claimed by renaming it to
  `<name>.<pid>.taken`, so only one taker wins.
- **End of a call.** Teardown discards what is still in memory, in the holder's mailbox and in an open grant,
  as before mailboxes. Words still being transcribed at a hand-off are lost, also as before.

## Grants: idle delivery through Voice Buddy

Voice Buddy never claims an entry. The server hands it one batch at a time, and it reports back. So the
server is the one router and the only writer of grants, instead of four claimers (server, hook, `listen`,
Voice Buddy) racing on renames. The mods API reference documents only `read`, `write`, `exists`, `stat` and
`list` on `$.fs`, and the type declarations Claude Code 2.1.317 writes have the same five. Claude Code
2.1.340 and later answer `$.fs.rename` and `$.fs.remove` at run time (2.1.339 doesn't), but neither is
documented or declared. The design doesn't depend on that: one router is simpler than four claimers either
way.

The broker (`step(state, event)`) holds no text. Its state is the epoch, the holder, whether words wait, the
courier (Voice Buddy's last known turn: `unknown`, `idle`, `busy` or `broken`), the last report's `seq`, the
drop count, and the open grant.

| Event | From |
|---|---|
| `posted` | an utterance on the call |
| `polled {holder, waiting, report}` | every 250 ms: `call.json`'s session, whether memory or the holder's mailbox holds words, and the holder's `buddy.json` |
| `granted {n, count}` | the shell, after claiming the mailbox for grant `n` (`count` 0: the hook took everything first) |

The rules:

- **Epoch.** The epoch is `call.json`'s `startedAt`. A report or grant with another epoch is from another call
  and is ignored. A report is fresh only when its `seq` is above the last one read.
- **Grant.** When words wait, a window holds the call, the courier is `idle` and no grant is open, the shell
  claims the holder's mailbox and writes `grant.json`. Words posted while Voice Buddy is idle are granted at
  once, with no poll.
- **Settled.** `done == n` with `entered` removes `grant.json`. With `busy` (a turn started) or `withdrawn`
  (Voice Buddy found it gone), the words go back to the mailbox for the hook or `listen`. With `unknown` (a
  submit that timed out, or a job lost to a reload) they go back with `MAY_REPEAT_NOTE` in front.
- **Taking.** A grant reported `taking` is Voice Buddy's, and the 5 s grant timeout doesn't apply. It goes back
  with the note if Voice Buddy loses the job: a fresh report that neither takes it nor finished it (a reload,
  say), or no settle within 60 s (`TAKE_TIMEOUT_MS`, twice Voice Buddy's own 30 s bound on a submit). Then
  the courier becomes `unknown`, so nothing is granted again until Voice Buddy reports. Words already carrying
  the note get it once.
- **Timeout.** A grant nobody took within 5 s (`GRANT_TIMEOUT_MS`) is withdrawn: `grant.json` is removed and
  the courier becomes `unknown`. The next fresh report decides. If it doesn't take the grant, the words go back
  as they were. If no fresh report comes within another 5 s, they go back with `MAY_REPEAT_NOTE` in front,
  because Voice Buddy may have submitted them after all.
- **Drops.** A `dropped` or `threw` outcome puts the words back and they are granted again. The second one on a
  call makes the courier `broken`, and the call says `DELIVERY_FAILED_NOTICE` out loud once. The words then
  wait for `listen` or the hook.
- **Holder change.** If `call.json` names another session, an untaken grant goes back with the note and a taken
  one is left to the old window's Voice Buddy. When the call moves to a window that held it before, that
  window's `buddy.json` from before the move is not fresh: only a report written after it counts.

Why the requeue after a withdrawal is safe: Voice Buddy writes `taking` before it re-reads `call.json` and
`grant.json`, and submits only if both are still there. If its re-read came before the withdrawal, its
`taking` report is on disk before the server's next read, so the server never requeues. If the re-read came
after, it finds no grant and reports `withdrawn`.

## Logging

With the flight recorder on, every broker step goes to its log as `mail.event` and `mail.effect` lines, each
batch this server takes as a `mail.take` naming the tool that took it, and Voice Buddy's own steps as
`buddy.event` and `buddy.effect` lines copied from its `buddy.json`. Windows are logged by session id, never
the words. The hook doesn't log: it runs in Claude Code's process and can't reach the recorder, and writing a
file of its own for the server to read costs a write on every tool call. It is the only other taker, so a
`polled` whose `waiting` went false with no `mail.take` or `grant` means the hook took them.
[flight-recorder.md](flight-recorder.md) has the fields. With the recorder off, none of this runs.

## Latency

The idle edge (words waited while Claude worked, then its turn ends) costs one server poll plus one Voice
Buddy beat: up to 250 ms for the server to read the idle report, then up to 150 ms for the mod to read the
grant. `test/e2e.test.mjs` measures the server half with the stubs (about 240 ms). Words said while Claude is
already idle skip the server poll.

## Tests

- `test/mail-broker.test.mjs`: every broker rule, events in, effects out, literal values.
- `test/mailroom.test.mjs`: the shell, the hook's claim and Voice Buddy's files interleaved: A to B to A with
  words in flight, hook against grant, a timeout then a late submit, a drop then a retry, a stale epoch, three
  windows, work-listen in one window while a call is in another, a take lost to a reload or a hung submit,
  the holder's folder before any words, and a stale `*.taken` claim.
- `test/mail-flight.test.mjs`: with the recorder on, a grant is logged with no words, takes name their tool,
  Voice Buddy's steps are logged once with stray strings dropped; with it off, no flight folder.
- `test/layers.test.mjs`: the broker imports only its own types and reads no clock, file or process.
