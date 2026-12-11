# Mailboxes

Source: `src/mail/mailroom.ts`, `src/mail/types.ts`. Read alongside `hooks/voice-files.mjs` (`takeMailbox`),
`hooks/register.tsx` and [voice-buddy.md](voice-buddy.md).

What the user says must reach exactly the Claude they are talking to, once, and fast. Several Claude Code
windows can run on one Mac, each with its own voice-mcp server, hook and Voice Buddy. So the server that hears
the words is the only process that decides where they go. It leaves them in a mailbox that belongs to exactly
one window, and each window's readers look only in their own.

## The folder contract

Everything is under `<cache>/voice-mode/sessions/<session>/`, one folder per Claude Code session. `<session>`
is the session id with every character outside `A-Za-z0-9_-` replaced by `_`, cut to 100 characters
(`sessionName` in `hooks/voice-paths.mjs`).

| Path | Only writer | Takers | Content |
|---|---|---|---|
| `inbox/<ms>-<random>.json` | the server that heard the words | the server, the hook, Voice Buddy | `{"text", "at"}`: something the user said to this window. |

- The words are private. The server sets the session folder and `inbox/` to `0700` on every write, also when
  an older version or the mod made them with looser modes. Entries are `0600`. Nothing is written there
  before the first words, so a window that never hears any has no folder.
- An entry's name comes from the server, never from the text. It is written to `.<entry>.tmp` (created with
  `wx`, `0600`), a name no taker matches, then renamed into place, so no taker reads half of it. Text longer
  than 1000 characters is cut and ends in an ellipsis.
- Entries older than 15 minutes (`INBOX_MAX_AGE_MS`) are stale and dropped when taken.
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
  the one the user is talking to. The first poll that sees a session moves them to its mailbox, and later words
  go straight there.
- **Work-listen** ("Claude, ...") addresses the session in `listening.state`, or memory when it names none.
- **End of a call.** Teardown discards what is still in memory and in the holder's mailbox, Voice Buddy's
  claims included, as before mailboxes. Words still being transcribed at a hand-off are lost, also as before.

The call counts words as waiting (`waiting`, which decides when the engine hears `inbox.drained`) while any are
in memory, in the holder's mailbox, or claimed by its Voice Buddy and not yet removed. A Voice Buddy claim whose
entry is older than the age limit plus a minute (`STUCK_CLAIM_MS`; a claim lives at most a 30 s submit) is
stuck, from a mod that crashed or was turned off, and doesn't count. It is judged by the file's time, which is
the entry's: a rename keeps a file's modification time (checked on macOS), and the claim is never rewritten
except to add the may-repeat note just before it is put back.

Every reader parses an entry and `call.json` with `parseEntry` and `parseCall` in `hooks/voice-shapes.mjs`
(Node-free, so the mod uses them too): an entry is `{text, at}` with a string and a finite number, anything
else is dropped; `call.json` gives its `pid`, `session` and `startedAt`, each null when missing or of the wrong
type, and nothing else. The hook's own rewrite of `call.json` keeps the raw file, so it never drops a field.
`listening.state` and `stop` go through `parseMark` (a finite `at`, and a `session` or null), `phase.json`
through `parsePhase`. `test/voice-shapes.test.mjs` checks them all.

## Taking: a claim by rename

Three takers read a mailbox, and each claims an entry by renaming it before reading it. A rename of a name that
is already gone fails, so exactly one taker gets each entry.

| Taker | When | Claimed name |
|---|---|---|
| the server (`take()`: `say`, `listen`, `speak_and_listen`) | Claude calls one of them | `<entry>.<pid>.taken` |
| the hook (`takeInterjections`) | after a tool call, or when Claude tries to stop | `<entry>.<pid>.taken` |
| Voice Buddy | Claude is idle on a call in this window | `<entry>.buddy-claim` (`BUDDY_CLAIM`) |

The server and the hook read the claimed file and remove it at once. Voice Buddy keeps its claim until Claude
Code has taken the words, then removes it; if the hand-over fails it renames the entry back for the next taker
([voice-buddy.md](voice-buddy.md)). The hook and the server take only `*.json`, so they never touch Voice
Buddy's claim.

A `<entry>.<pid>.taken` claim older than the age limit means its taker died between the rename and the remove.
The next `takeMailbox` on that mailbox deletes it. It is dropped, not delivered: the words are stale by the same
rule, and the dead taker may have handed them over already, so delivering could repeat them.

The sweep matches only `*.taken`, so it never touches Voice Buddy's `*.buddy-claim`: a rename keeps the
entry's file time, so an old entry may be mid-submit, and Voice Buddy puts it back if the submit fails. Its leftovers are settled elsewhere: a Voice Buddy
that reloads while the call is still its window's puts them back, marked may-repeat, and the call's end removes
them ([voice-buddy.md](voice-buddy.md)).

## Logging

With the flight recorder on, each post is a `mail.post` naming the window it went to, and each batch this
server takes is a `mail.take` naming the tool that took it, how many and how old. Windows are logged by
session id, never the words. The hook and Voice Buddy run in Claude Code's process and can't reach the
recorder: words that leave a mailbox with no `mail.take` went to one of them.
[flight-recorder.md](flight-recorder.md) has the fields. With the recorder off, none of this runs.

## Latency

Words said while Claude is idle reach Voice Buddy on its next beat (up to 150 ms). Words that waited while
Claude worked go at the first beat after its turn ends. There is no server poll in between.

## Tests

- `test/mailroom.test.mjs`: the server's routing and the hook's claim across windows: A to B to A, three
  windows, work-listen in one window while a call is in another, files private before any words, the end of a
  call, a stale `*.taken` claim, and Voice Buddy's claim counted as waiting and left alone by the hook.
- `test/mail-flight.test.mjs`: with the recorder on, posts and takes are logged with no words, and a window id
  that isn't a session id is dropped; with it off, no flight folder.
- `test/buddy-delivery.test.mjs` and `test/voice-buddy.test.tsx`: Voice Buddy's side ([voice-buddy.md](voice-buddy.md)).
- `test/e2e.test.mjs`: a real call's words land only in the holding window's mailbox, and a claim takes them once.
