// Voice Buddy, the mod half of the plugin: the voice band, type to interrupt, and idle delivery on a call. See docs/specs/voice-buddy.md.
import type { EngineInterface, Register, Timer } from 'claude-code'
import * as delivery from './buddy-delivery.mjs'
import type { DeliveryEffect, DeliveryEvent, Grant, Report, TracedStep } from './buddy-delivery.mjs'
import * as paths from './voice-paths.mjs'
import { IDLE_DELIVERY_NOTE } from './voice-texts.mjs'
import { CALL, SPEAK } from './voice-tools.mjs'

/** How often the band refreshes and, on a call, the server's grant is checked. */
const TICK_MS = 150
/** How long a spoken update (listen: false) may still be playing after its call returned. */
const UPDATE_PLAYS_MS = 30_000

let running = 0 // speak_and_listen calls of this session in progress
let updateUntil = 0 // a spoken update may be playing until then
let signalled = false // already told voice-mcp, since the last voice turn started
let reported = false // already said once that it couldn't

// --- A call ---
let calls = delivery.initial
/** buddy.json writes, in order: the server must never read an older report after a newer one. */
let writes: Promise<unknown> = Promise.resolve()
/** call.json says voice-mcp's flight recorder is on: buddy.json then carries the last steps, as numbers and enums. */
let flight = false
let untraced: TracedStep[] = []
let traced: Array<TracedStep & { seq: number }> = []
/** Moves idle delivery on and runs what it asks for. */
function run($: EngineInterface, event: DeliveryEvent): void {
  const r = delivery.step(calls, event)
  if (r.state.epoch !== calls.epoch) {
    untraced = []
    traced = []
  }
  if (flight && (r.state !== calls || r.effects.length)) untraced.push(delivery.trace(event, r.effects))
  calls = r.state
  for (const fx of r.effects) perform($, fx).catch(() => {})
}
/** When this window's call started (call.json's startedAt), while it's on; null otherwise. */
let callStartedAt: number | null = null

// --- The buddy ---
/** What the buddy shows now; null hides it. */
let mood: Mood | null = null
let timer: Timer | null = null
type Mood = 'speaking' | 'listening' | 'transcribing' | 'waiting' | 'standby' | 'call' | 'muted'
const LABELS: Record<Mood, string> = {
  speaking: 'Speaking',
  listening: 'Listening',
  transcribing: 'Got it, transcribing',
  waiting: 'Waiting for another voice session',
  standby: 'Listening for "Claude, …"',
  call: 'On a call',
  muted: '🔇 Muted',
}
const PHASES: Record<string, Mood> = { speaking: 'speaking', listening: 'listening', transcribing: 'transcribing', waiting: 'waiting' }

/** voice-mcp's voice-mode folder, resolved the way the server and the hook resolve it. */
async function voiceModeDir($: EngineInterface): Promise<string | undefined> {
  const root = paths.cacheRoot({
    VOICE_MCP_CACHE_DIR: await $.env.get('VOICE_MCP_CACHE_DIR'),
    XDG_CACHE_HOME: await $.env.get('XDG_CACHE_HOME'),
    HOME: await $.env.get('HOME'),
  })
  return root === undefined ? undefined : paths.voiceModeDir(root)
}

/** Is voice-mcp listening while Claude works, for this session? */
async function listeningHere($: EngineInterface, dir: string): Promise<boolean> {
  try {
    const mark = JSON.parse(await $.fs.read(paths.listeningFile(dir))) as { session?: unknown }
    return mark.session === (await $.session.id())
  } catch {
    return false
  }
}

async function userTyped($: EngineInterface): Promise<void> {
  if (signalled) return
  const now = await $.clock.now()
  const dir = await voiceModeDir($)
  if (!dir) throw new Error('no HOME to find voice-mcp in')
  if (running === 0 && now > updateUntil && !(await listeningHere($, dir))) return
  signalled = true
  await $.fs.write(paths.stopFile(dir), JSON.stringify({ at: now, session: await $.session.id() }))
}

/**
 * Never let this get in the way of typing: a failure only means voice-mcp keeps going until the
 * turn ends. Say why, once. (Success needs no message: the voice going quiet is the message.)
 */
function noticeTyping($: EngineInterface): void {
  userTyped($).catch((err: unknown) => {
    signalled = false
    if (reported) return
    reported = true
    $.ui.toast(`voice-buddy couldn't stop the voice: ${err instanceof Error ? err.message : String(err)}`)
  })
}

type CallHere = { owner: 'other' | 'none' } | { owner: 'mine' | 'unbound'; startedAt: number | null; flight: boolean }

/** Whose call is on: this window's, another window's, or one the hook hasn't named a window for yet. */
async function callHere($: EngineInterface, dir: string): Promise<CallHere> {
  let call: { session?: unknown; startedAt?: unknown; flight?: unknown }
  try {
    call = JSON.parse(await $.fs.read(paths.callFile(dir)))
  } catch {
    return { owner: 'none' }
  }
  const startedAt = typeof call.startedAt === 'number' ? call.startedAt : null
  const flight = call.flight === true
  if (typeof call.session !== 'string') return { owner: 'unbound', startedAt, flight }
  return call.session === (await $.session.id()) ? { owner: 'mine', startedAt, flight } : { owner: 'other' }
}

/** 0:42, 12:05 */
function duration(s: number): string {
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** What this window's voice is doing now, or null when it's off here. `call` is null with no call here. */
async function currentMood($: EngineInterface, dir: string, call: CallHere | null): Promise<Mood | null> {
  callStartedAt = call?.owner === 'mine' || call?.owner === 'unbound' ? call.startedAt : null
  if (running > 0 || callStartedAt !== null || (await $.clock.now()) <= updateUntil) {
    try {
      const { phase } = JSON.parse(await $.fs.read(paths.phaseFile(dir))) as { phase?: string }
      const known = phase ? PHASES[phase] : undefined
      if (known) return known
    } catch {
      /* no phase file: between phases, or an older voice-mcp */
    }
    if (running > 0) return 'speaking'
    // The call bubble's mute button (voice-mode/mute): say so here too, so both views agree.
    if (callStartedAt !== null) return (await $.fs.exists(paths.muteFile(dir))) ? 'muted' : 'call'
  }
  return (await listeningHere($, dir)) ? 'standby' : null
}

async function readJson<T>($: EngineInterface, file: string): Promise<T | null> {
  try {
    return JSON.parse(await $.fs.read(file)) as T
  } catch {
    return null // missing, or half-written: no news this beat
  }
}

/** On a call, after a poll: what call.json, the server's grant and this window's last report say now. */
async function check($: EngineInterface, dir: string, call: CallHere | null): Promise<void> {
  const session = await $.session.id()
  const at = await $.clock.now()
  if (call?.owner !== 'mine' || call.startedAt === null) {
    flight = false
    const owner = call?.owner === 'mine' ? 'unbound' : call?.owner
    run($, { type: 'seen', at, call: owner && owner !== 'none' ? { epoch: 0, owner } : null, grant: null, last: null })
    return
  }
  flight = call.flight
  const epoch = call.startedAt
  const grant = await readJson<Grant>($, paths.grantFile(dir, session))
  const last = calls.epoch === epoch ? null : await readJson<Report>($, paths.buddyFile(dir, session))
  run($, { type: 'seen', at, call: { epoch, owner: 'mine' }, grant, last })
}

/** Right before submitting: is the call still this window's, and the grant still out? */
async function stillGranted($: EngineInterface, n: number): Promise<boolean> {
  const dir = await voiceModeDir($)
  if (!dir) return false
  const session = await $.session.id()
  const call = await readJson<{ session?: unknown; startedAt?: unknown }>($, paths.callFile(dir))
  const grant = await readJson<Grant>($, paths.grantFile(dir, session))
  return call?.session === session && call.startedAt === calls.epoch && grant?.epoch === calls.epoch && grant.n === n
}

async function perform($: EngineInterface, fx: DeliveryEffect): Promise<void> {
  switch (fx.type) {
    case 'watch':
      return wake($)
    case 'report': {
      if (flight) traced = [...traced, ...untraced.splice(0).map(t => ({ seq: fx.report.seq, ...t }))].slice(-delivery.TRACE_RING)
      const report = flight ? { ...fx.report, log: traced } : fx.report
      writes = writes
        .then(async () => {
          const dir = await voiceModeDir($)
          if (dir) await $.fs.write(paths.buddyFile(dir, await $.session.id()), JSON.stringify(report))
        })
        .catch(() => {})
      return
    }
    case 'confirm':
      await writes // the server sees "taking" before anything is submitted
      return run($, { type: 'confirmed', ok: await stillGranted($, fx.n).catch(() => false) })
    case 'submit': {
      const n = fx.n
      // Whichever settles first wins; delivery ignores the other, as the job is gone by then.
      const timeout = new AbortController()
      $.clock
        .sleep(delivery.SUBMIT_TIMEOUT_MS, { signal: timeout.signal })
        .then(() => run($, { type: 'settled', n, outcome: 'unknown', reason: `Claude Code didn't take it within ${delivery.SUBMIT_TIMEOUT_MS / 1000} s` }))
        .catch(() => {})
      let settled: DeliveryEvent
      try {
        const r = await $.prompt.submit({ text: fx.text, asUser: true })
        settled = r.drop === undefined ? { type: 'settled', n, outcome: 'entered' } : { type: 'settled', n, outcome: 'dropped', reason: r.drop }
      } catch (err) {
        settled = { type: 'settled', n, outcome: 'threw', reason: err instanceof Error ? err.message : String(err) }
      }
      timeout.abort()
      return run($, settled)
    }
    case 'toast':
      return $.ui.toast(fx.text)
  }
}

/** After a reload, which forgets the call start it saw: pick the call back up if it's this window's. */
async function resumeCall($: EngineInterface): Promise<void> {
  const dir = await voiceModeDir($)
  if (!dir) return
  try {
    const call = JSON.parse(await $.fs.read(paths.callFile(dir))) as { session?: unknown }
    if (call.session !== (await $.session.id())) return
  } catch {
    return // no call
  }
  run($, { type: 'call.start' })
}

/** Keep the band in step with the voice turn, and run grants on a call, until both are off here. */
function wake($: EngineInterface): void {
  if (timer) return
  tick($, false).catch(() => {})
  timer = $.clock.every(TICK_MS, () => {
    tick($, true).catch(() => {})
  })
}

let shownSecond = -1 // the call duration on screen

/** One beat: the band, and with `poll`, the server's grant. Both read call.json once. */
async function tick($: EngineInterface, poll: boolean): Promise<void> {
  const dir = await voiceModeDir($)
  const call = dir && calls.call !== 'off' ? await callHere($, dir) : null
  if (poll && dir && calls.call === 'on') check($, dir, call).catch(() => {})
  const now = dir ? await currentMood($, dir, call) : null
  const second = callStartedAt === null ? -1 : Math.max(0, Math.floor(((await $.clock.now()) - callStartedAt) / 1000))
  if (now !== mood || second !== shownSecond) {
    shownSecond = second
    mood = now
    $.ui.invalidate('ui.render')
  }
  if (mood === null && calls.call === 'off') {
    timer?.cancel()
    timer = null
  }
}

export const register: Register = on => {
  on('tool.call', { tool: SPEAK }, async ($, e, next) => {
    running++
    signalled = false
    wake($)
    try {
      return await next(e)
    } finally {
      running--
      if ((e as { listen?: unknown }).listen === false) updateUntil = (await $.clock.now()) + UPDATE_PLAYS_MS
    }
  }).catch(($, e, next) => next(e)) // never in the way of the call itself

  on('tool.call', { tool: CALL }, async ($, e, next) => {
    signalled = false
    const r = await next(e)
    const action = (e as { action?: unknown }).action
    if (action === 'end') run($, { type: 'call.end' })
    if (action === 'start' && r.deny === undefined && !r.isError) {
      run($, { type: 'call.start' })
      return { ...r, context: [...(r.context ?? []), IDLE_DELIVERY_NOTE] }
    }
    return r
  }).catch(($, e, next) => next(e))

  on('turn.start', ($, e, next) => {
    run($, { type: 'turn.start', agentId: e.agentId })
    return next(e)
  })
  on('turn.complete', ($, e, next) => {
    run($, { type: 'turn.complete', agentId: e.agentId })
    return next(e)
  })

  // The first key that puts text in the box (not a cursor move), or a paste.
  on('prompt.edit', ($, e, next) => {
    if (e.inputText !== '') noticeTyping($)
    return next(e)
  })

  // Enter with text already in the box (typed before the turn began, or a queued prompt).
  on('prompt.submit', ($, e, next) => {
    // A prompt a plugin submitted (ours hands over what the user said on a call) isn't the user typing.
    if (e.origin.kind !== 'plugin') noticeTyping($)
    return next(e)
  }).catch(($, e, next) => next(e)) // never in the way of the prompt

  // A new window, or a reload, while voice-mcp listens for "Claude, …" here: show the buddy.
  // After a reload mid-call, carry on delivering what the user says.
  on('session.start', async ($, e, next) => {
    wake($)
    await resumeCall($).catch(() => {})
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
    if (e.props.hasSurvey || mood === null) return next(e)
    const shown = mood
    const hint =
      shownSecond >= 0
        ? `${shown === 'call' ? '' : ' · on a call'} · ${duration(shownSecond)}`
        : shown === 'speaking' || shown === 'listening'
          ? ' · type to interrupt'
          : ''
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="row">
        <Text>{LABELS[shown]}</Text>
        <Text dimColor>{hint}</Text>
      </Box>
    )
  })
}
