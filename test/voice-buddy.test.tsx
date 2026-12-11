import { expect, mock, test } from 'claude-code/testing'

const SPEAK = 'mcp__plugin_mac-voice-mcp_voice-mcp__speak_and_listen'
const STOP = '/home/me/.cache/mac-voice-mcp/voice-mode/stop'
const LISTENING = '/home/me/.cache/mac-voice-mcp/voice-mode/listening.state'
const PHASE = '/home/me/.cache/mac-voice-mcp/voice-mode/phase.json'
const key = (inputText: string) => ({ origin: { kind: 'composer' as const }, text: '', cursor: 0, start: 0, end: 0, inputText })

/** The engine beneath the mod: env, clock, session id, files; what the mod writes is recorded. */
function engine(on: Parameters<Parameters<typeof test>[1]>[1], listeningSession?: string, phase?: string) {
  mock.env(on, { HOME: '/home/me' })
  const clock = mock.clock(on, { now: 1_000_000 })
  const writes: Array<{ path: string; text: string }> = []
  on('session.id', () => ({ value: 's1' }))
  on('prompt.edit', (_, e) => ({ text: e.text, cursor: e.cursor }))
  on('fs.write', (_, e) => {
    writes.push(e)
    return { value: undefined }
  })
  on('fs.read', (_, e) => {
    if (e.path === LISTENING && listeningSession) return { value: JSON.stringify({ session: listeningSession, at: 1 }) }
    if (e.path === PHASE && phase) return { value: JSON.stringify({ phase, at: 1 }) }
    throw new Error('ENOENT')
  })
  return { clock, writes }
}

test('a keystroke during a voice turn tells voice-mcp to stop, once', async ($, on) => {
  const { clock, writes } = engine(on)
  on('tool.call', async () => {
    await $.prompt.edit(key('h')) // typed while voice-mcp speaks or listens
    await clock.settle()
    await $.prompt.edit(key('e'))
    await clock.settle()
    return { result: {} }
  })
  await $.tool.call({ tool: SPEAK, text_to_speak: 'Shall I start?' } as never)
  expect(writes.length).toBe(1)
  expect(writes[0]?.path).toBe(STOP)
  expect(JSON.parse(writes[0]?.text ?? '{}')).toEqual({ at: 1_000_000, session: 's1' })
})

test('the stop file is found the way voice-mcp finds its cache, under any tool scope', async ($, on) => {
  let env: Record<string, string> = {}
  const writes: string[] = []
  const clock = mock.clock(on, { now: 1_000_000 })
  on('env.get', (_, e) => ({ value: env[e.name] }))
  on('session.id', () => ({ value: 's1' }))
  on('fs.write', (_, e) => {
    writes.push(e.path)
    return { value: undefined }
  })
  on('fs.read', () => {
    throw new Error('ENOENT')
  })
  on('prompt.edit', (_, e) => ({ text: e.text, cursor: e.cursor }))
  on('tool.call', async () => {
    await $.prompt.edit(key('h'))
    await clock.settle()
    return { result: {} }
  })
  const envs: Array<Record<string, string>> = [
    { VOICE_MCP_CACHE_DIR: '/c', XDG_CACHE_HOME: '/x', HOME: '/home/me' },
    { XDG_CACHE_HOME: '/x', HOME: '/home/me' },
    { HOME: '/home/me' },
    { VOICE_MCP_CACHE_DIR: ' /c ', HOME: '/home/me' }, // trimmed, as the server does
    { VOICE_MCP_CACHE_DIR: '  ', HOME: '/home/me' },
  ]
  for (const e of envs) {
    env = e
    await $.tool.call({ tool: 'mcp__voice-mcp__speak_and_listen', text_to_speak: 'Hi' } as never)
  }
  expect(writes).toEqual(['/c/voice-mode/stop', '/x/mac-voice-mcp/voice-mode/stop', STOP, '/c/voice-mode/stop', STOP])
})

test('if the stop file cannot be written, a toast says so once, and typing carries on', async ($, on) => {
  mock.env(on, { HOME: '/home/me' })
  const clock = mock.clock(on, { now: 1_000_000 })
  const toasts: string[] = []
  on('session.id', () => ({ value: 's1' }))
  on('fs.read', () => {
    throw new Error('ENOENT')
  })
  on('fs.write', () => ({ deny: 'disk full' }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('prompt.edit', (_, e) => ({ text: e.text, cursor: e.cursor }))
  on('tool.call', async () => {
    await $.prompt.edit(key('h'))
    await clock.settle()
    await $.prompt.edit(key('e'))
    await clock.settle()
    return { result: {} }
  })
  await $.tool.call({ tool: SPEAK, text_to_speak: 'Hi' } as never)
  expect(toasts.length).toBe(1)
  expect(toasts[0]).toMatch(/^voice-buddy couldn't stop the voice: .*disk full$/)
})

test('typing with no voice turn going on writes nothing, and neither does moving the cursor', async ($, on) => {
  const { clock, writes } = engine(on)
  on('tool.call', async () => {
    await $.prompt.edit(key('')) // a cursor move during the turn
    await clock.settle()
    return { result: {} }
  })
  await $.tool.call({ tool: SPEAK, text_to_speak: 'Hi' } as never)
  await $.prompt.edit(key('h')) // after the turn
  await clock.settle()
  expect(writes.length).toBe(0)
})

test('typing while voice-mcp listens as Claude works stops it, but only for this session', async ($, on) => {
  const here = engine(on, 's1')
  await $.prompt.edit(key('h'))
  await here.clock.settle()
  expect(here.writes.length).toBe(1)
})

test("another session's listening is left alone", async ($, on) => {
  const other = engine(on, 's2')
  await $.prompt.edit(key('h'))
  await other.clock.settle()
  expect(other.writes.length).toBe(0)
})

test('a spoken update still playing is stopped by typing, for 30 s after its call', async ($, on) => {
  const { clock, writes } = engine(on)
  on('tool.call', () => ({ result: {} }))
  await $.tool.call({ tool: SPEAK, text_to_speak: 'Give me a minute.', listen: false } as never)
  await clock.advance(31_000)
  await $.prompt.edit(key('h'))
  await clock.settle()
  expect(writes.length).toBe(0)
  await $.tool.call({ tool: SPEAK, text_to_speak: 'Still on it.', listen: false } as never)
  await clock.advance(5_000)
  await $.prompt.edit(key('h'))
  await clock.settle()
  expect(writes.length).toBe(1)
})

// --- The buddy -------------------------------------------------------------------------------

const BAND = {
  plugin: 'mac-voice-mcp',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: true, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

test('during a voice turn the buddy shows what it is doing, on every surface', async ($, on) => {
  const { clock } = engine(on, undefined, 'listening')
  on('ui.render', ($$, e) => {
    const { Text } = $$.ui.resolve(e)
    return <Text>engine</Text>
  })
  on('tool.call', async () => {
    await clock.advance(100) // the buddy checks what the turn is doing
    const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await terminal.find({ type: 'Text', text: /Listening/ })).toBeDefined()
    await terminal.unmount()
    for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
      const ui = await $.ui.mount({ ...BAND, surface })
      expect(await ui.find({ type: 'Text', text: /Listening/ })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /type to interrupt/ })).toBeDefined()
      await ui.unmount()
    }
    return { result: {} }
  })
  await $.tool.call({ tool: SPEAK, text_to_speak: 'Shall I start?' } as never)
})

test('transcribing and waiting show their label with no typing hint; a survey keeps the band', async ($, on) => {
  let phase = 'transcribing'
  mock.env(on, { HOME: '/home/me' })
  const clock = mock.clock(on, { now: 1_000_000 })
  on('session.id', () => ({ value: 's1' }))
  on('fs.read', (_, e) => {
    if (e.path === PHASE) return { value: JSON.stringify({ phase, at: 1 }) }
    throw new Error('ENOENT')
  })
  on('ui.render', ($$, e) => {
    const { Text } = $$.ui.resolve(e)
    return <Text>engine</Text>
  })
  on('tool.call', async () => {
    for (const [p, label] of [['transcribing', 'Got it, transcribing'], ['waiting', 'Waiting for another voice session']]) {
      phase = p!
      await clock.advance(300)
      const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
      expect(await ui.find({ type: 'Text', text: label! })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: /type to interrupt/ })).toBeUndefined()
      await ui.unmount()
    }
    const survey = await $.ui.mount({ ...BAND, surface: 'terminal', props: { ...BAND.props, hasSurvey: true } })
    expect((await survey.find({ type: 'Text' }))?.text).toBe('engine')
    await survey.unmount()
    return { result: {} }
  })
  await $.tool.call({ tool: SPEAK, text_to_speak: 'Shall I start?' } as never)
})

test('with voice off in this window, the band is left to others', async ($, on) => {
  const { clock } = engine(on, 's2', 'speaking') // another window's turn
  on('ui.render', ($$, e) => {
    const { Text } = $$.ui.resolve(e)
    return <Text>engine</Text>
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(500)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

test('while voice-mcp listens for "Claude, …" here, the buddy says so', async ($, on) => {
  const { clock } = engine(on, 's1')
  on('ui.render', ($$, e) => {
    const { Text } = $$.ui.resolve(e)
    return <Text>engine</Text>
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(100)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Listening for "Claude, …"/ })).toBeDefined()
  await ui.unmount()
})

// --- A call: what the user says while Claude is idle becomes their next message --------------

const CALL = 'mcp__plugin_mac-voice-mcp_voice-mcp__call'
const DIR = '/home/me/.cache/mac-voice-mcp/voice-mode'
const INBOX = `${DIR}/sessions/s1/inbox`
const EPOCH = 1_000_000
const NOTE = "(voice-mcp note: this may repeat a message you already got from the user; don't act on it twice) "
const handed = (text: string) => JSON.stringify({ text, origin: 'plugin', asUser: true })

/**
 * The engine on a call held by this window ('s1'): call.json names it. The server's words are files the test
 * puts in this window's inbox; what the mod submits and toasts, and its renames and removes, are recorded.
 */
function callEngine(on: Parameters<Parameters<typeof test>[1]>[1], submit: () => unknown = () => ({ text: '' })) {
  mock.env(on, { HOME: '/home/me' })
  const clock = mock.clock(on, { now: EPOCH })
  const files: Record<string, string> = {}
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's1', startedAt: EPOCH })
  const submitted: string[] = []
  const toasts: string[] = []
  // Holds reads of claimed words open, as a slow disk would, so overlapping beats can be tested.
  const gate = { open: Promise.resolve(), wait: () => gate.open }
  /** sessionIdFailures: how many session id reads throw next; callReads: how often call.json was read; hook: the hook claims the next file the mod tries to. */
  const probe = { sessionIdFailures: 0, callReads: 0, hook: false }
  let said = 0
  /** The server leaves what the user said in this window's inbox. */
  const say = (text: string, at = EPOCH) => {
    files[`${INBOX}/${at}-${String(++said).padStart(6, '0')}.json`] = JSON.stringify({ text, at })
  }
  const inbox = () => Object.keys(files).filter((f) => f.startsWith(`${INBOX}/`)).map((f) => f.slice(INBOX.length + 1)).sort()
  on('session.id', () => {
    if (probe.sessionIdFailures > 0) {
      probe.sessionIdFailures--
      throw new Error('session gone for a moment')
    }
    return { value: 's1' }
  })
  on('tool.call', () => ({ result: {} }))
  on('prompt.edit', (_, e) => ({ text: e.text, cursor: e.cursor }))
  on('fs.exists', (_, e) => ({ value: e.path in files }))
  on('fs.read', async (_, e) => {
    if (e.path.endsWith('.buddy.taken')) await gate.wait()
    if (e.path === `${DIR}/call.json`) probe.callReads++
    if (e.path in files) return { value: files[e.path]! }
    throw new Error('ENOENT')
  })
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('fs.list', (_, e) => {
    const names = Object.keys(files).filter((f) => f.startsWith(`${e.path}/`)).map((f) => f.slice(e.path.length + 1)).filter((n) => !n.includes('/'))
    if (!names.length) throw new Error('ENOENT')
    return { value: names.map((name) => ({ name, kind: 'file' as const, size: 1, mtimeMs: EPOCH, isLink: false })) }
  })
  on('fs.rename', (_, e) => {
    if (probe.hook) {
      probe.hook = false
      delete files[e.from] // the hook's rename won
    }
    if (!(e.from in files)) throw new Error('ENOENT')
    files[e.to] = files[e.from]!
    delete files[e.from]
    return { value: undefined }
  })
  on('fs.remove', (_, e) => {
    if (!(e.path in files)) throw new Error('ENOENT')
    delete files[e.path]
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => {
    const origin = e.origin as { kind?: unknown; asUser?: unknown }
    submitted.push(JSON.stringify({ text: e.text, origin: origin.kind, asUser: origin.asUser }))
    return submit() as never
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  return { clock, files, submitted, toasts, gate, probe, say, inbox }
}

test('call start tells Claude that Voice Buddy delivers what the user says while it is idle', async ($, on) => {
  callEngine(on)
  const r = await $.tool.call({ tool: CALL, action: 'start' } as never)
  expect(r.context).toEqual([
    'Voice Buddy is on in this window: whatever the user says on the call while you are idle is handed to you ' +
      'as a new message from them. So end your turns normally and do not call listen to wait for them.',
  ])
  const again = await $.tool.call({ tool: CALL, action: 'end' } as never)
  expect(again.context).toBeUndefined()
})

test("on a call, words in this window's inbox while Claude is idle are claimed, submitted as the user once, then removed", async ($, on) => {
  const { clock, files, submitted, say, inbox } = callEngine(on)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(200)
  say('use the other branch')
  say('and skip the slow tests', EPOCH + 1)
  await clock.advance(150)
  expect(submitted).toEqual([handed('use the other branch\nand skip the slow tests')])
  expect(inbox()).toEqual([])
  await clock.advance(300)
  expect(submitted.length).toBe(1)
  // Handing over the user's words is not the user typing: it must not stop Claude's voice.
  expect(files[`${DIR}/stop`]).toBeUndefined()
})

test("during Claude's main turn the words stay in the inbox for the hook; once the turn ends they are handed over", async ($, on) => {
  const { clock, submitted, say, inbox } = callEngine(on)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await $.turn.start({ text: 'hi', turnId: 't1' } as never)
  await $.turn.start({ text: '', turnId: 'a1', agentId: 'sub' } as never) // a subagent's turn changes nothing
  say('use the other branch')
  await clock.advance(300)
  expect(submitted).toEqual([])
  expect(inbox()).toEqual(['1000000-000001.json'])
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as never)
  await clock.advance(150)
  expect(submitted).toEqual([handed('use the other branch')])
})

test('a dropped submit puts the words back with a toast; one more try, then they wait for the hook or listen', async ($, on) => {
  const { clock, submitted, toasts, say, inbox } = callEngine(on, () => ({ drop: 'a turn is running' }))
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  say('use the other branch')
  await clock.advance(200)
  expect(submitted.length).toBe(1)
  expect(inbox()).toEqual(['1000000-000001.json'])
  await clock.advance(1000)
  expect(submitted.length).toBe(2)
  expect(toasts).toEqual([
    "voice-buddy couldn't hand what you said to Claude (a turn is running)",
    "voice-buddy couldn't hand what you said to Claude (a turn is running). Claude gets it at its next tool call or listen.",
  ])
  expect(inbox()).toEqual(['1000000-000001.json'])
})

test('a submit that throws puts the words back, and a toast says why', async ($, on) => {
  const { clock, toasts, say, inbox } = callEngine(on, () => {
    throw new Error('no prompt here')
  })
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  say('use the other branch')
  await clock.advance(200)
  expect(toasts[0]).toMatch(/^voice-buddy couldn't hand what you said to Claude \(.+\)$/)
  expect(inbox()).toEqual(['1000000-000001.json'])
})

test('a submit that never resolves gives the words back after 30 s, marked may-repeat, and the next try hands them over', async ($, on) => {
  let hang = true
  const { clock, files, submitted, toasts, say, inbox } = callEngine(on, () => (hang ? new Promise(() => {}) : { text: '' }))
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  say('use the other branch')
  await clock.advance(200)
  expect(submitted.length).toBe(1)
  expect(inbox()).toEqual(['1000000-000001.json.buddy.taken'])
  hang = false
  await clock.advance(30_000)
  expect(toasts).toEqual(["voice-buddy couldn't hand what you said to Claude (Claude Code didn't take it within 30 s)"])
  expect(submitted.at(-1)).toBe(handed(`${NOTE}use the other branch`))
  expect(inbox()).toEqual([])
  expect(files[`${INBOX}/1000000-000001.json`]).toBeUndefined()
})

test('words the hook claimed first are not handed over twice', async ($, on) => {
  const { clock, submitted, probe, say } = callEngine(on)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  probe.hook = true
  say('use the other branch')
  await clock.advance(400)
  expect(submitted).toEqual([])
})

test('two beats overlapping on a slow disk hand the same words over once', async ($, on) => {
  const { clock, submitted, gate, say } = callEngine(on)
  let release!: () => void
  gate.open = new Promise<void>((r) => (release = r))
  say('only once')
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(500) // three beats run while the first read of the claimed words is still pending
  release()
  await clock.advance(300)
  expect(submitted).toEqual([handed('only once')])
})

test("another window's call, or one that ended, is never handed this window's inbox", async ($, on) => {
  const { clock, files, submitted, say } = callEngine(on)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's2', startedAt: EPOCH })
  say('for the other window')
  await clock.advance(600)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  delete files[`${DIR}/call.json`]
  await clock.advance(600)
  expect(submitted).toEqual([])
})

test('words older than the age limit are dropped, not handed over', async ($, on) => {
  const { clock, submitted, say, inbox } = callEngine(on)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  say('said long ago', EPOCH - 16 * 60_000)
  await clock.advance(300)
  expect(submitted).toEqual([])
  expect(inbox()).toEqual([])
})

test("after a reload mid-call, this window's call is picked up again from call.json; another window's isn't", async ($, on) => {
  const { clock, files, submitted, say } = callEngine(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  say('are you still there')
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's2', startedAt: EPOCH })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(400)
  expect(submitted).toEqual([])
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's1', startedAt: EPOCH })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(400)
  expect(submitted).toEqual([handed('are you still there')])
})

test('after a reload mid-hand-over, the words it had claimed go back once, marked may-repeat', async ($, on) => {
  const { clock, files, submitted, inbox } = callEngine(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  files[`${INBOX}/1000000-000001.json.buddy.taken`] = JSON.stringify({ text: 'maybe already sent', at: EPOCH })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(400)
  expect(submitted).toEqual([handed(`${NOTE}maybe already sent`)])
  expect(inbox()).toEqual([])
})

test('a beat that fails reading the session mid-hand-over puts the words back, so they still reach Claude', async ($, on) => {
  const { clock, submitted, probe, say } = callEngine(on)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(150)
  say('still there?')
  probe.sessionIdFailures = 2 // the claim's own read, then the re-check before submitting
  await clock.advance(600)
  expect(submitted).toEqual([handed('still there?')])
})

test('after a failed submit, a call that ends without the call tool stops the polling', async ($, on) => {
  const { clock, files, submitted, probe, say } = callEngine(on, () => ({ drop: 'a turn is running' }))
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  say('use the other branch')
  await clock.advance(200)
  expect(submitted.length).toBe(1)
  delete files[`${DIR}/call.json`] // hung up from the call bubble
  await clock.advance(1000)
  const reads = probe.callReads
  await clock.advance(1000)
  expect(probe.callReads).toBe(reads)
})

test("on a call the buddy shows it with the call's duration, and Claude speaking on it as usual", async ($, on) => {
  const { clock, files } = callEngine(on)
  on('ui.render', ($$, e) => {
    const { Text } = $$.ui.resolve(e)
    return <Text>engine</Text>
  })
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's1', startedAt: 1_000_000 })
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(65_300) // the buddy refreshes every 240 ms
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^ ?On a call$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^ · 1:05$/ })).toBeDefined()
  await ui.unmount()
  files[`${DIR}/mute`] = '' // the call bubble's mute button
  await clock.advance(300)
  const muted = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await muted.find({ type: 'Text', text: /^ ?🔇 Muted$/ })).toBeDefined()
  expect(await muted.find({ type: 'Text', text: /^ · on a call · 1:05$/ })).toBeDefined()
  await muted.unmount()
  delete files[`${DIR}/mute`]
  files[PHASE] = JSON.stringify({ phase: 'speaking', at: 1 })
  await clock.advance(700)
  const speaking = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await speaking.find({ type: 'Text', text: /Speaking/ })).toBeDefined()
  expect(await speaking.find({ type: 'Text', text: /^ · on a call · 1:06$/ })).toBeDefined()
  await speaking.unmount()
  delete files[`${DIR}/call.json`] // hung up
  await clock.advance(1000)
  const after = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await after.find({ type: 'Text' }))?.text).toBe('engine')
  await after.unmount()
})

test("typing during a call doesn't write the stop file (a typo shouldn't cut Claude off)", async ($, on) => {
  const { clock, files } = callEngine(on)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await $.prompt.edit(key('h'))
  await clock.settle()
  expect(files[`${DIR}/stop`]).toBeUndefined()
})

test("the buddy doesn't show another window's call as this window's", async ($, on) => {
  const { clock, files } = callEngine(on)
  on('ui.render', ($$, e) => {
    const { Text } = $$.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 2, session: 's2', startedAt: 1_000_000 })
  await clock.advance(1000)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})
