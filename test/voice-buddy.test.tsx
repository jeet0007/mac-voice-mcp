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
const INBOX = `${DIR}/inbox`

/** The engine on a call held by this window ('s1'): call.json names it, the inbox holds `entries`, and submits and toasts are recorded. */
function callEngine(on: Parameters<Parameters<typeof test>[1]>[1], entries: Record<string, string>, submit: () => unknown = () => ({ text: '' })) {
  mock.env(on, { HOME: '/home/me' })
  const clock = mock.clock(on, { now: 1_000_000 })
  const files: Record<string, string> = {}
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's1', startedAt: 1_000_000 })
  for (const [name, text] of Object.entries(entries)) files[`${INBOX}/${name}`] = JSON.stringify({ text, at: 1 })
  const submitted: string[] = []
  const toasts: string[] = []
  // Holds the inbox listing open, as a slow disk would, so overlapping polls can be tested.
  const gate = { open: Promise.resolve(), wait: () => gate.open }
  /** sessionIdFailures: how many session id reads throw next; callReads: how often call.json was read. */
  const probe = { sessionIdFailures: 0, callReads: 0 }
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
  on('fs.list', async (_, e) => {
    if (e.path !== INBOX) throw new Error('ENOENT')
    await gate.wait()
    const value = Object.keys(files).map((f) => ({ name: f.slice(INBOX.length + 1), kind: 'file' as const, size: files[f]!.length, mtimeMs: 1, isLink: false }))
    return { value }
  })
  on('fs.read', (_, e) => {
    if (e.path === `${DIR}/call.json`) probe.callReads++
    if (e.path in files) return { value: files[e.path]! }
    throw new Error('ENOENT')
  })
  on('fs.write', (_, e) => {
    files[e.path] = e.text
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
  return { clock, files, submitted, toasts, gate, probe }
}

test('call start tells Claude that Voice Buddy delivers what the user says while it is idle', async ($, on) => {
  callEngine(on, {})
  const r = await $.tool.call({ tool: CALL, action: 'start' } as never)
  expect(r.context).toEqual([
    'Voice Buddy is on in this window: whatever the user says on the call while you are idle is handed to you ' +
      'as a new message from them. So end your turns normally and do not call listen to wait for them.',
  ])
  const again = await $.tool.call({ tool: CALL, action: 'end' } as never)
  expect(again.context).toBeUndefined()
})

test('on a call with Claude idle, an inbox entry is submitted as the user and its file blanked', async ($, on) => {
  const { clock, files, submitted } = callEngine(on, { '1000-a.json': 'use the other branch' })
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(200)
  expect(submitted).toEqual([JSON.stringify({ text: 'use the other branch', origin: 'plugin', asUser: true })])
  expect(files[`${INBOX}/1000-a.json`]).toBe('')
  await clock.advance(200)
  expect(submitted.length).toBe(1)
  // Handing over the user's words is not the user typing: it must not stop Claude's voice.
  expect(files[`${DIR}/stop`]).toBeUndefined()
})

test('while a main turn runs nothing is submitted; after it, the inbox is delivered oldest first', async ($, on) => {
  const { clock, submitted } = callEngine(on, { '1001-b.json': 'and run the tests', '1000-a.json': 'use the other branch' })
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await $.turn.start({ text: 'hi', turnId: 't1' } as never)
  await clock.advance(400)
  expect(submitted).toEqual([])
  await $.turn.start({ text: '', turnId: 'a1', agentId: 'sub' } as never) // a subagent's turn changes nothing
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as never)
  await clock.advance(200)
  expect(submitted).toEqual([JSON.stringify({ text: 'use the other branch\nand run the tests', origin: 'plugin', asUser: true })])
})

test('if submitting fails, the entries are put back, a toast says so once, and idle delivery stops for this call', async ($, on) => {
  const { clock, files, submitted, toasts } = callEngine(on, { '1000-a.json': 'use the other branch' }, () => {
    throw new Error('no prompt here')
  })
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(200)
  expect(submitted.length).toBe(1)
  expect(JSON.parse(files[`${INBOX}/1000-a.json`]!).text).toBe('use the other branch')
  expect(toasts.length).toBe(1)
  expect(toasts[0]).toMatch(/^voice-buddy can't pass on what you say while Claude is idle \(.*\); Claude hears it at its next tool call or listen$/)
  await clock.advance(600)
  expect(submitted.length).toBe(1)
  expect(toasts.length).toBe(1)
})

test("after a reload mid-call, this window's call is picked up again from call.json; another window's isn't", async ($, on) => {
  const { clock, files, submitted } = callEngine(on, { '1000-a.json': 'are you still there' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's2' })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(400)
  expect(submitted).toEqual([])
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's1' })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(400)
  expect(submitted).toEqual([JSON.stringify({ text: 'are you still there', origin: 'plugin', asUser: true })])
})

test("on a call the buddy shows it with the call's duration, and Claude speaking on it as usual", async ($, on) => {
  const { clock, files } = callEngine(on, {})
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
  const { clock, files } = callEngine(on, {})
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await $.prompt.edit(key('h'))
  await clock.settle()
  expect(files[`${DIR}/stop`]).toBeUndefined()
})

test("a window the call moved away from doesn't hand over the user's words", async ($, on) => {
  const { clock, files, submitted } = callEngine(on, {})
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 2, session: 's2', startedAt: 2_000_000 })
  const entry = JSON.stringify({ text: 'meant for the other window', at: 1 })
  files[`${INBOX}/2000-a.json`] = entry
  await clock.advance(600)
  expect(submitted).toEqual([])
  expect(files[`${INBOX}/2000-a.json`]).toBe(entry)
})

test("the buddy doesn't show another window's call as this window's", async ($, on) => {
  const { clock, files } = callEngine(on, {})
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

test('once the call has ended, nothing is handed over', async ($, on) => {
  const { clock, files, submitted } = callEngine(on, {})
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  delete files[`${DIR}/call.json`]
  const entry = JSON.stringify({ text: 'too late', at: 1 })
  files[`${INBOX}/2000-a.json`] = entry
  await clock.advance(600)
  expect(submitted).toEqual([])
  expect(files[`${INBOX}/2000-a.json`]).toBe(entry)
})

test('two polls overlapping on a slow disk hand the same words over once', async ($, on) => {
  const { clock, submitted, gate } = callEngine(on, { '1000-a.json': 'only once' })
  let release!: () => void
  gate.open = new Promise<void>((r) => (release = r))
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(500) // three polls start while the first listing is still pending
  release()
  await clock.advance(300)
  expect(submitted).toEqual([JSON.stringify({ text: 'only once', origin: 'plugin', asUser: true })])
})

test('a submit Claude Code drops counts as failed: the words are put back and a toast says why', async ($, on) => {
  const { clock, files, submitted, toasts } = callEngine(on, { '1000-a.json': 'use the other branch' }, () => ({ drop: 'a turn is running' }))
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(200)
  expect(submitted.length).toBe(1)
  expect(JSON.parse(files[`${INBOX}/1000-a.json`]!).text).toBe('use the other branch')
  expect(toasts).toEqual(["voice-buddy can't pass on what you say while Claude is idle (a turn is running); Claude hears it at its next tool call or listen"])
})

test('a poll whose session read fails gives the delivery slot back, so a later poll still delivers', async ($, on) => {
  const { clock, submitted, probe } = callEngine(on, { '1000-a.json': 'still there?' })
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.settle() // the start's own refresh, which doesn't poll
  probe.sessionIdFailures = 1
  await clock.advance(1000)
  expect(submitted).toEqual([JSON.stringify({ text: 'still there?', origin: 'plugin', asUser: true })])
})

test('after a failed submit, a call that ends without the call tool stops the polling', async ($, on) => {
  const { clock, files, submitted, probe } = callEngine(on, { '1000-a.json': 'use the other branch' }, () => ({ drop: 'a turn is running' }))
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(200)
  expect(submitted.length).toBe(1)
  delete files[`${DIR}/call.json`] // hung up from the call bubble
  await clock.advance(1000)
  const reads = probe.callReads
  await clock.advance(1000)
  expect(probe.callReads).toBe(reads)
})
