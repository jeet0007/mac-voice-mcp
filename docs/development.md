# Development

[← README](../README.md) · [Install](install.md) · [Voices](voices.md) · [Using it](usage.md) · [Configuration](configuration.md) · [Troubleshooting](troubleshooting.md) · [Privacy & security](privacy-security.md) · [Development](development.md)

```bash
npm install
npm test               # build + unit tests, end-to-end tests over MCP with stub binaries, and release-metadata checks
npm run audit          # known-vulnerability and signature checks on dependencies
npm run setup          # check what's installed; offers to install what's missing
npm run test:voice     # one real speak → listen → transcribe turn
npm run doctor         # objective self-check on this Mac: PASS / WARN / FAIL per stage, JSON report
npm run test:local     # the full server on this Mac's speakers and mic, with speed and memory numbers
npm run dev:plugin     # try this checkout in Claude Code as the "mac-voice-mcp-dev" plugin
npm run inspect        # MCP Inspector
```

`npm install` also turns on a pre-push hook (`.githooks/pre-push`) that runs `npm test` before every push that sends commits (a push that only deletes branches skips it). It includes the timing limits that CI skips, because shared CI runners are too uneven for them, and Voice Buddy's mod tests (`claude plugin test .`) when Claude Code is installed. Skip it once with `git push --no-verify`.

## Testing on your Mac before a merge

CI has no speakers or mic, so it runs everything against stub binaries. Before merging anything that touches audio, timing or the protocol, run the real thing:

```bash
npm run test:local                       # this checkout
npm run test:local -- --compare 0.7.0    # side by side with a published version
```

It packs this checkout and installs it the way npm users get it, starts the server, and talks to it over MCP as Claude does. The voice turns run by themselves: while the server listens, the script says a known sentence through the speakers and scores the transcript. It also checks speak-only replies, typing to interrupt, and cancelling. It prints a table of install time and size, startup, reply time after you stop talking, transcription time, word errors, and memory and CPU use, and saves it to `local-test-results/`.

To find out why a turn was slow, run it with `VOICE_MCP_FLIGHT_RECORDER=audio`. Any turn that replies more than 5 s after the test speaker stopped is then flagged through the server's `flag` tool, and its audio is saved as a WAV in the flight recorder's flags folder on this Mac. The test prints the path. Without audio mode, it only says that the turn was slow.

Turn the volume up, keep the room quiet, and stop voice mode in other sessions while it runs. It uses the settings in your shell, not your Claude config, so set the ones you use, for example `VOICE_MCP_VOICE="Voice 4" npm run test:local`.

| Module | Responsibility |
|---|---|
| `config.ts` | Environment settings, logging, the PATH fix-up for GUI apps |
| `speech-text.ts` | Rewriting screen text for speech, cleaning up transcripts (pure, unit-tested) |
| `endpointer.ts` | Turn-taking voice-activity detection (pure, unit-tested) |
| `audio/device.ts`, `audio/process.ts`, `audio/mic.ts` | The audio port. Input: `openAudio(purpose)` takes the mic and gives an `AudioSession` whose `frames()` are 30 ms of 16 kHz PCM, each flagged `echo` when the user can't be heard in it (our reply on speakers, or mute); `close()` resolves once the recorder has exited and the mic is given back. Output: `play()` a speech, voice or cue sound and get a `Playback` to duck, stop or wait on. `process.ts` (the recorder, SoX `play`, `afplay`, the built-in voice with a standby, SIGSTOP for a duck, headphone detection) and `mic.ts` (the mic lock across every session on the Mac, the work listener giving way to a turn or a call, `exclusive()`) are internal: a test fails any import of them from outside `src/audio/` |
| `listen/utterances.ts` | The one frame loop: frames through the endpointer into onset, utterance (its WAV in memory) and blip events; one turn, or a call's open mic |
| `speech/synthesize.ts`, `speech/replies.ts` | Text to speech (Kokoro's PCM or the built-in voice), voice choice, speech into a WAV file; `speak()` plays a reply and falls back to the built-in voice for what Kokoro didn't say |
| `cues.ts` | The sounds for a turn and a call (tick, pop, purr, thud, the mic chime, the thinking tick) and the one-time spoken error lines |
| `kokoro.ts`, `kokoro-worker.ts`, `kokoro-protocol.ts` | The optional Kokoro voice: install, a warm worker process, and a background warm-up at the start of a call and a listen. `kokoro-protocol.ts` holds the messages between them |
| `kokoro-text.ts`, `pcm.ts` | Pronunciation fixes and sentence chunks for Kokoro, PCM conversion (pure, unit-tested) |
| `model.ts` | Finding, symlinking or downloading the model |
| `stt.ts` | The warm `whisper-server` with orphan guard, and the `whisper-cli` fallback. A turn is transcribed from memory (`transcribeBuffer`); only `whisper-cli` needs a temp file |
| `flight.ts` | The opt-in flight recorder: event log, flags, audio ring, retention. Off = no-ops; imports no network module (tested) |
| `setup.ts` | Requirement checks and consent-based background installs |
| `native-build.ts` | Builds every native binary (`native/*.swift`: the call bubble, the audio worker) with the user's `swiftc` after consent; the source hash is the opt-in |
| `audio/protocol.ts` | The wire protocol of `native/audio-worker.swift`, defined once: commands, events, parsing. The test stub (`test/stubs/audio-worker.mjs`) imports it and `test/audio-worker-contract.test.mjs` runs the real worker against it |
| `state/voice-mode.ts` | The voice-mode folder's files shared with the plugin hook and Voice Buddy (call, phase, mute, levels, listening, stop) |
| `mail/` | Where the user's words go. `mailroom.ts` is the only writer of the per-window mailboxes: `post`, `take`, and `CallMail`, which routes a call's words to the window holding it. See `docs/specs/mailboxes.md` |
| `worklisten.ts` | Listening for "Claude, …" while Claude works |
| `call/engine/` | Every rule of a call, pure: `step(state, event)` returns the next state and the effects to run, `nextWake(state)` the next deadline. When a reply plays, waits, pauses or stops, the thinking ticks, hang-up phrases and fillers (`words.ts`), the idle limit. No text or audio in its state, events or effects, so each step goes to the flight recorder as it is. Imports nothing outside the directory (tested) |
| `call/session.ts` | A call: one open mic until the user hangs up. The shell around the engine: the audio session, transcription, the texts of the replies, the call's mail, `call.json`, one timer; `start`, `say`, `listen`, `end` |
| `mcp.ts` | A small MCP server over stdio: JSON-RPC, tools, prompts, progress, cancellation |
| `proc.ts` | Child-process helpers: PATH lookup, a promise-based runner, and error types |
| `json.ts` | `Json`, a value as `JSON.parse` returns it: the input type of every parser of raw JSON |
| `doctor.ts` | `mac-voice-mcp doctor`: a self-check of the voice pipeline, PASS, WARN or FAIL against fixed limits |
| `wer.ts` | Word error rate, the yardstick for doctor and the round-trip tests (pure, unit-tested) |
| `texts.ts` | Everything the model reads: speaking rules, server instructions, tool descriptions and prompts |
| `bubble.ts` | Starting and stopping the call bubble, and sending it the live transcript |
| `voice.ts`, `server.ts`, `index.ts` | The round trip, the MCP tools and prompts, and the CLI |
| `skills/`, `hooks/` | The Claude Code plugin's `/mac-voice-mcp:talk`, `:call`, `:hangup` and `:setup` commands, the `voice-help` skill, and the stay-in-voice hook (`voice-mode-lib.mjs`) |
| `hooks/register.tsx`, `hooks/buddy-delivery.mjs`, `hooks/voice-tools.mjs` | Voice Buddy, the plugin's mod: the voice band, type to interrupt, and idle delivery on a call. `buddy-delivery.mjs` is the pure state machine that decides when to claim this window's mailbox and what to do with a claim that failed. Tests: `test/voice-buddy.test.tsx` (`claude plugin test .`) and `test/buddy-delivery.test.mjs` |
| `hooks/voice-paths.mjs`, `hooks/voice-shapes.mjs`, `hooks/voice-texts.mjs` | Node-free names and parsed shapes of the voice-mode files and of voice-mcp's tool inputs, `errorMessage` and `toError`, and what the model reads from the hook and mod. The server, hook and mod all import them; `voice-files.mjs`, `proc.ts` and `texts.ts` re-export them |

The package installs two commands: `mac-voice-mcp` (the one `npx -y mac-voice-mcp` runs), and `voice-mcp`.

## No unknowns

Everything is typed. `unknown` appears in `src/` and `hooks/` in three places only:

- The input of a parser that narrows raw data into a precise type: the `parse*` functions in `hooks/voice-shapes.mjs`. Parsers of JSON in `src/` take `Json` (`json.ts`) instead.
- A caught error or a rejection, which only goes to `errorMessage` (a string) or `toError` (an `Error` to keep or pass on), is narrowed with `instanceof`, or is thrown on unchanged.
- A raw JSON read (`readJson`) whose result goes straight into a parser.

No `as { x?: unknown }` casts, `Record<string, unknown>` for a known shape, `Promise<unknown>`, or `as unknown as`. `test/no-unknown.test.mjs` enforces it, with a small allowlist of the parsers by name.

## Testing changes

 Three layers; none of them depend on anyone's ears.

1. **`npm test`** runs everywhere, with stub binaries. It covers the MCP tools, turn-taking, setup, the mic lock, the plugin hook and the release metadata.
2. **The "Speech round trip" workflow** (`.github/workflows/speech.yml`) runs on a real Mac: on pull requests that change speech or transcription code, on every push to `main`, weekly, and by hand. The everyday "Tests" workflow runs the suite on macOS with Node 22 and Linux with Node 26. Our own `setup --install` puts in SoX, whisper.cpp and the model. Then `doctor --no-loopback` runs, and `test/roundtrip.test.mjs` speaks known sentences with the real voice and transcribes them with the real whisper.cpp. The build fails if too many words come back wrong or transcription is too slow. The same job then installs the Kokoro voice with `setup --kokoro` and repeats the round trip with it, which also checks how soon Kokoro starts talking. On a pull request that pass runs only when Kokoro's code, `src/speech/`, the lockfile or the workflow changed, since it is about half the job's 15 minutes. GitHub's Macs have only basic voices and no GPU for whisper.cpp, so the limits there are looser: it guards against breakage, and doctor on a real Mac is the quality bar. The numbers are kept as a build artifact.
3. **`npm run doctor`** on your own Mac adds the one thing CI can't test, your speakers and microphone. It plays a sentence through the speakers, records it and transcribes it. Each stage gets PASS, WARN or FAIL against fixed limits, and the report is saved under `~/.cache/mac-voice-mcp/doctor/`.

## Reviewing the call bubble without a mic

`native/call-bubble.swift` runs without a call or a server. `scripts/bubble-demo.sh [out-dir]` builds it with your own `swiftc` into a temp folder, starts `call-bubble --demo` (a pill that needs no `call.json`, plus a scripted talk: short partials, a final, a long three-line tail-fit, a clear), and takes a screenshot every 2 s of just the screen corner where the bubble sits (not the whole screen), into `out-dir` (default: a new temp folder, printed when it starts, so nothing lands in the repo). macOS asks to let your terminal record the screen the first time; the shots can show the on-screen words, so delete them when you're done. The script also repeats one partial after the idle fade, to show the panel stays hidden instead of blinking. It never touches your real cache or a real call. To drive it yourself:

```bash
swiftc -O native/call-bubble.swift -o /tmp/call-bubble
printf '%s\n' '{"type":"partial","text":"so I think we"}' '{"type":"final","text":"So I think we should ship it."}' \
  | VOICE_MCP_CACHE_DIR=$(mktemp -d) /tmp/call-bubble --demo --no-script   # one JSON object per line: partial, final, clear
```

Stdin lines are `{"type":"partial"|"final","text":"…"}` and `{"type":"clear"}`. Check Reduce Motion, Increase Contrast and Reduce Transparency in System Settings → Accessibility → Display while it runs: the panel re-reads them live. `npm test` covers the server side (partial scheduling, the bubble's stdin, no new files) with a stub bubble that records its stdin; the Swift panel itself is only compile-checked there.

## Trying the plugin from a checkout

 run `npm run dev:plugin`, then the `claude --plugin-dir …` command it prints. This loads a throwaway plugin, "mac-voice-mcp-dev", that runs this checkout's build with `node`. Its own name means it doesn't clash with an installed mac-voice-mcp. It also works inside this repo, where `npx mac-voice-mcp@<this version>` would find the checkout instead of the package and fail with `CONNECTION_CLOSED`.

## Releasing

- **First release:** `bash publish.sh`. It asks before each public step and uses your own GitHub and npm logins. It creates the GitHub repo, publishes to npm, and lists the server in the [official MCP Registry](https://registry.modelcontextprotocol.io), which Smithery, Glama, PulseMCP and mcp.so pick up from.
- **Later releases:**
  1. Add a section to `CHANGELOG.md` for the new version, in [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format, dated today.
  2. Run `npm version patch` (bug fixes), `npm version minor` (new features) or `npm version major` (breaking changes), per [semver](https://semver.org). It updates `package.json`, `package-lock.json`, `server.json` and the plugin (including the npm version the plugin runs), commits, and tags `v<version>`.
  3. Run `git push --follow-tags`.

  The Publish workflow then runs the tests, which also check that every version and the changelog entry match. It publishes to npm with provenance, lists the release in the MCP Registry, and creates a GitHub Release from the changelog section. It needs no secrets: npm and the registry both use GitHub's OIDC identity, once you've set the package's *Trusted Publisher* on npmjs.com (`publish.sh` prints the steps). If a step fails, fix the cause and use **Re-run failed jobs**. Steps that already finished are skipped.
