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
const GRANT = `${DIR}/sessions/s1/grant.json`
const BUDDY = `${DIR}/sessions/s1/buddy.json`
const EPOCH = 1_000_000
const grant = (n: number, text: string, epoch = EPOCH) => JSON.stringify({ epoch, n, text, at: 1 })

/**
 * The engine on a call held by this window ('s1'): call.json names it. The server's grant is a file the test
 * writes; what the mod reports to buddy.json, what it submits and what it toasts are recorded in order.
 */
function callEngine(on: Parameters<Parameters<typeof test>[1]>[1], submit: () => unknown = () => ({ text: '' })) {
  mock.env(on, { HOME: '/home/me' })
  const clock = mock.clock(on, { now: EPOCH })
  const files: Record<string, string> = {}
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's1', startedAt: EPOCH })
  const submitted: string[] = []
  const toasts: string[] = []
  const log: string[] = []
  const reports = () => log.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))
  // Holds reads of the grant open, as a slow disk would, so overlapping polls can be tested.
  const gate = { open: Promise.resolve(), wait: () => gate.open }
  // What the server does the moment the mod reports (a withdrawal, say).
  const server = { onReport: (_report: { taking: unknown }) => {} }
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
  on('fs.read', async (_, e) => {
    if (e.path === GRANT) await gate.wait()
    if (e.path === `${DIR}/call.json`) probe.callReads++
    if (e.path in files) return { value: files[e.path]! }
    throw new Error('ENOENT')
  })
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    if (e.path === BUDDY) {
      log.push(e.text)
      server.onReport(JSON.parse(e.text))
    }
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => {
    const origin = e.origin as { kind?: unknown; asUser?: unknown }
    submitted.push(JSON.stringify({ text: e.text, origin: origin.kind, asUser: origin.asUser }))
    log.push(`submit ${e.text}`)
    return submit() as never
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  return { clock, files, submitted, toasts, log, reports, gate, server, probe }
}

const report = (seq: number, fields: Record<string, unknown> = {}) => ({ epoch: EPOCH, seq, turn: 'idle', taking: null, done: 0, outcome: null, ...fields })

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

test("on a call it reports Claude idle; a grant is reported taken, then submitted as the user, then reported entered", async ($, on) => {
  const { clock, files, submitted, log } = callEngine(on)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(200)
  expect(log).toEqual([JSON.stringify(report(EPOCH + 150))])
  files[GRANT] = grant(1, 'use the other branch')
  await clock.advance(150)
  expect(log.slice(1)).toEqual([
    JSON.stringify(report(EPOCH + 151, { taking: 1 })),
    'submit use the other branch',
    JSON.stringify(report(EPOCH + 152, { done: 1, outcome: 'entered' })),
  ])
  expect(submitted).toEqual([JSON.stringify({ text: 'use the other branch', origin: 'plugin', asUser: true })])
  await clock.advance(300)
  expect(submitted.length).toBe(1)
  // Handing over the user's words is not the user typing: it must not stop Claude's voice.
  expect(files[`${DIR}/stop`]).toBeUndefined()
})

test("Claude's main turns are reported; a grant seen during one goes back to the server for the hook", async ($, on) => {
  const { clock, files, submitted, reports } = callEngine(on)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(200)
  await $.turn.start({ text: 'hi', turnId: 't1' } as never)
  await $.turn.start({ text: '', turnId: 'a1', agentId: 'sub' } as never) // a subagent's turn changes nothing
  files[GRANT] = grant(1, 'use the other branch')
  await clock.advance(150)
  expect(submitted).toEqual([])
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as never)
  await clock.settle()
  expect(reports()).toEqual([report(EPOCH + 150), report(EPOCH + 151, { turn: 'busy' }), report(EPOCH + 152, { turn: 'busy', done: 1, outcome: 'busy' }), report(EPOCH + 153, { done: 1, outcome: 'busy' })])
})

test('if submitting fails, it is reported for the server to retry, and a toast says why', async ($, on) => {
  const { clock, files, submitted, toasts, reports } = callEngine(on, () => {
    throw new Error('no prompt here')
  })
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  files[GRANT] = grant(1, 'use the other branch')
  await clock.advance(200)
  expect(submitted.length).toBe(1)
  expect(reports().at(-1)).toEqual(report(EPOCH + 152, { done: 1, outcome: 'threw' }))
  expect(toasts.length).toBe(1)
  expect(toasts[0]).toMatch(/^voice-buddy couldn't hand what you said to Claude \(.+\)$/)
  await clock.advance(600)
  expect(submitted.length).toBe(1)
})

test('a submit Claude Code drops is reported dropped, with a toast saying why', async ($, on) => {
  const { clock, files, submitted, toasts, reports } = callEngine(on, () => ({ drop: 'a turn is running' }))
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  files[GRANT] = grant(1, 'use the other branch')
  await clock.advance(200)
  expect(submitted.length).toBe(1)
  expect(reports().at(-1)).toEqual(report(EPOCH + 152, { done: 1, outcome: 'dropped' }))
  expect(toasts).toEqual(["voice-buddy couldn't hand what you said to Claude (a turn is running)"])
})

test('a grant the server withdraws while the mod reports taking it is not submitted', async ($, on) => {
  const { clock, files, submitted, server, reports } = callEngine(on)
  server.onReport = (r) => {
    if (r.taking === 1) delete files[GRANT] // the server's grant timed out at that moment
  }
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  files[GRANT] = grant(1, 'use the other branch')
  await clock.advance(200)
  expect(submitted).toEqual([])
  expect(reports().at(-1)).toEqual(report(EPOCH + 152, { done: 1, outcome: 'withdrawn' }))
})

test("a grant from an earlier call, or in a window the call moved away from, is never submitted", async ($, on) => {
  const { clock, files, submitted } = callEngine(on)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's1', startedAt: EPOCH + 5 })
  files[GRANT] = grant(1, 'meant for the last call')
  await clock.advance(600)
  expect(submitted).toEqual([])
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 2, session: 's2', startedAt: EPOCH + 9 })
  files[GRANT] = grant(2, 'meant for the other window', EPOCH + 9)
  await clock.advance(600)
  expect(submitted).toEqual([])
})

test("after a reload mid-call, this window's call is picked up again from call.json; another window's isn't", async ($, on) => {
  const { clock, files, submitted } = callEngine(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  files[GRANT] = grant(1, 'are you still there')
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's2', startedAt: EPOCH })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(400)
  expect(submitted).toEqual([])
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's1', startedAt: EPOCH })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(400)
  expect(submitted).toEqual([JSON.stringify({ text: 'are you still there', origin: 'plugin', asUser: true })])
})

test('after a reload, a grant this window already finished is not submitted again', async ($, on) => {
  const { clock, files, submitted } = callEngine(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  files[GRANT] = grant(1, 'only once')
  files[BUDDY] = JSON.stringify(report(EPOCH + 5000, { done: 1, outcome: 'entered' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(400)
  expect(submitted).toEqual([])
})

test('after a reload mid-take, the grant it was taking is reported unknown and never submitted again', async ($, on) => {
  const { clock, files, submitted, reports } = callEngine(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  files[GRANT] = grant(1, 'maybe already sent')
  files[BUDDY] = JSON.stringify(report(EPOCH + 5000, { taking: 1 }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true } as never)
  await clock.advance(600)
  expect(submitted).toEqual([])
  expect(reports()).toEqual([report(EPOCH + 5001, { done: 1, outcome: 'unknown' })])
})

test('a submit that never resolves is reported unknown after 30 s, so the server can give the words back', async ($, on) => {
  const { clock, files, submitted, toasts, reports } = callEngine(on, () => new Promise(() => {}))
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  files[GRANT] = grant(1, 'use the other branch')
  await clock.advance(200)
  expect(submitted.length).toBe(1)
  expect(reports().at(-1)).toEqual(report(EPOCH + 151, { taking: 1 }))
  await clock.advance(30_000)
  expect(reports().at(-1)).toEqual(report(EPOCH + 152, { done: 1, outcome: 'unknown' }))
  expect(toasts).toEqual(["voice-buddy couldn't hand what you said to Claude (Claude Code didn't take it within 30 s)"])
  await clock.advance(600)
  expect(submitted.length).toBe(1)
})

test('once the call has ended, nothing is handed over', async ($, on) => {
  const { clock, files, submitted } = callEngine(on)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  delete files[`${DIR}/call.json`]
  files[GRANT] = grant(1, 'too late')
  await clock.advance(600)
  expect(submitted).toEqual([])
})

test('two polls overlapping on a slow disk hand the same words over once', async ($, on) => {
  const { clock, files, submitted, gate } = callEngine(on)
  let release!: () => void
  gate.open = new Promise<void>((r) => (release = r))
  files[GRANT] = grant(1, 'only once')
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(500) // three polls start while the first read of the grant is still pending
  release()
  await clock.advance(300)
  expect(submitted).toEqual([JSON.stringify({ text: 'only once', origin: 'plugin', asUser: true })])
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

test('a beat that fails reading the session mid-hand-over gives the grant back, so the next grant still delivers', async ($, on) => {
  const { clock, files, submitted, server, probe, reports } = callEngine(on)
  server.onReport = (r) => {
    if (r.taking === 1) probe.sessionIdFailures = 1 // the re-check before submitting can't read the session
  }
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  files[GRANT] = grant(1, 'still there?')
  await clock.advance(200)
  expect(submitted).toEqual([])
  expect(reports().at(-1)).toEqual(report(EPOCH + 152, { done: 1, outcome: 'withdrawn' }))
  files[GRANT] = grant(2, 'still there?')
  await clock.advance(300)
  expect(submitted).toEqual([JSON.stringify({ text: 'still there?', origin: 'plugin', asUser: true })])
})

test('after a failed submit, a call that ends without the call tool stops the polling', async ($, on) => {
  const { clock, files, submitted, probe } = callEngine(on, () => ({ drop: 'a turn is running' }))
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  files[GRANT] = grant(1, 'use the other branch')
  await clock.advance(200)
  expect(submitted.length).toBe(1)
  delete files[`${DIR}/call.json`] // hung up from the call bubble
  await clock.advance(1000)
  const reads = probe.callReads
  await clock.advance(1000)
  expect(probe.callReads).toBe(reads)
})

test("with voice-mcp's flight recorder on, buddy.json carries the last steps as enums and numbers, never the words", async ($, on) => {
  const { clock, files, reports } = callEngine(on)
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's1', startedAt: EPOCH, flight: true })
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(200)
  files[GRANT] = grant(1, 'use the other branch')
  await clock.advance(150)
  const last = reports().at(-1)
  expect(last.log).toEqual([
    { seq: EPOCH + 150, event: { type: 'seen', owner: 'mine', epoch: EPOCH }, effects: [{ type: 'report', seq: EPOCH + 150, turn: 'idle', taking: null, done: 0, outcome: null }] },
    { seq: EPOCH + 151, event: { type: 'seen', owner: 'mine', epoch: EPOCH, grant: 1 }, effects: [{ type: 'report', seq: EPOCH + 151, turn: 'idle', taking: 1, done: 0, outcome: null }, { type: 'confirm', n: 1 }] },
    { seq: EPOCH + 152, event: { type: 'confirmed', ok: true }, effects: [{ type: 'submit', n: 1 }] },
    { seq: EPOCH + 152, event: { type: 'settled', outcome: 'entered' }, effects: [{ type: 'report', seq: EPOCH + 152, turn: 'idle', taking: null, done: 1, outcome: 'entered' }] },
  ])
  expect(JSON.stringify(reports()).includes('branch')).toBe(false)
})

test("with the flight recorder on, a second call's log starts empty: the last call's steps aren't sent again", async ($, on) => {
  const { clock, files, reports } = callEngine(on)
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's1', startedAt: EPOCH, flight: true })
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(200)
  files[GRANT] = grant(1, 'use the other branch')
  await clock.advance(150)
  await $.tool.call({ tool: CALL, action: 'end' } as never)
  delete files[GRANT]
  files[`${DIR}/call.json`] = JSON.stringify({ pid: 1, session: 's1', startedAt: EPOCH + 10_000, flight: true })
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(200)
  const log = reports().at(-1).log
  expect(log.every((row: { event: { epoch?: number } }) => row.event.epoch === undefined || row.event.epoch === EPOCH + 10_000)).toBe(true)
  expect(log.some((row: { event: { type: string } }) => row.event.type === 'settled')).toBe(false)
})

test('with the flight recorder off (call.json says nothing), buddy.json has no log', async ($, on) => {
  const { clock, files, reports } = callEngine(on)
  await $.tool.call({ tool: CALL, action: 'start' } as never)
  await clock.advance(200)
  files[GRANT] = grant(1, 'use the other branch')
  await clock.advance(150)
  expect(reports().length).toBe(3)
  expect(reports().some((r: object) => 'log' in r)).toBe(false)
})
