// Voice Buddy, the mod half of the plugin: the voice band, type to interrupt, and idle delivery on a call. See docs/specs/voice-buddy.md.
import type { EngineInterface, Register, Timer } from 'claude-code'
import * as delivery from './buddy-delivery.mjs'
import type { DeliveryEffect, DeliveryEvent } from './buddy-delivery.mjs'
import * as paths from './voice-paths.mjs'
import { IDLE_DELIVERY_NOTE, MAY_REPEAT_NOTE } from './voice-texts.mjs'
import { CALL, SPEAK } from './voice-tools.mjs'

/** How often the band refreshes and, on a call, this window's mailbox is checked. */
const TICK_MS = 150
/** How long a spoken update (listen: false) may still be playing after its call returned. */
const UPDATE_PLAYS_MS = 30_000

let running = 0 // speak_and_listen calls of this session in progress
let updateUntil = 0 // a spoken update may be playing until then
let signalled = false // already told voice-mcp, since the last voice turn started
let reported = false // already said once that it couldn't

// --- A call ---
let calls = delivery.initial
/** The current job's claimed files, as `<entry>.json` + BUDDY_CLAIM. */
let claimed: { n: number; files: string[] } = { n: 0, files: [] }
let unsupported = false // already said once that this Claude Code can't claim
/** Moves idle delivery on and runs what it asks for. */
function run($: EngineInterface, event: DeliveryEvent): void {
  const r = delivery.step(calls, event)
  calls = r.state
  for (const fx of r.effects) perform($, fx).catch(() => {})
}
let claimable: boolean | null = null
/** $.fs.rename came in Claude Code 2.1.340: an older build throws a TypeError at the call, and idle delivery stays off. */
async function canClaim($: EngineInterface, dir: string): Promise<boolean> {
  if (claimable !== null) return claimable
  const probe = `${dir}/.buddy-probe`
  try {
    await $.fs.rename(probe, probe)
    claimable = true
  } catch (err) {
    claimable = (err as Error | null)?.name !== 'TypeError' // a missing file: rename is there
  }
  return claimable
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

type CallHere = { owner: 'other' | 'none' } | { owner: 'mine' | 'unbound'; startedAt: number | null }

/** Whose call is on: this window's, another window's, or one the hook hasn't named a window for yet. */
async function callHere($: EngineInterface, dir: string): Promise<CallHere> {
  let call: { session?: unknown; startedAt?: unknown }
  try {
    call = JSON.parse(await $.fs.read(paths.callFile(dir)))
  } catch {
    return { owner: 'none' }
  }
  const startedAt = typeof call.startedAt === 'number' ? call.startedAt : null
  if (typeof call.session !== 'string') return { owner: 'unbound', startedAt }
  return call.session === (await $.session.id()) ? { owner: 'mine', startedAt } : { owner: 'other' }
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

/** This window's mailbox: the server leaves what the user says on its call here. */
async function inbox($: EngineInterface, dir: string): Promise<{ dir: string; names: string[] }> {
  const at = paths.mailInbox(dir, await $.session.id())
  try {
    return { dir: at, names: (await $.fs.list(at)).map(e => e.name).sort() }
  } catch {
    return { dir: at, names: [] } // no folder yet: nothing said
  }
}

/** On a call, after a poll: whose call it is, and whether words wait in this window's mailbox. */
async function check($: EngineInterface, dir: string, call: CallHere | null): Promise<void> {
  if (call?.owner !== 'mine' || call.startedAt === null) {
    const owner = call?.owner === 'mine' ? 'unbound' : call?.owner
    run($, { type: 'seen', call: owner && owner !== 'none' ? { epoch: 0, owner } : null, waiting: false })
    return
  }
  const waiting = (await canClaim($, dir)) && (await inbox($, dir)).names.some(n => n.endsWith('.json'))
  run($, { type: 'seen', call: { epoch: call.startedAt, owner: 'mine' }, waiting })
}

/** Right before submitting: is the call still this window's, the one the words were claimed on? */
async function stillMine($: EngineInterface, dir: string): Promise<boolean> {
  const call = await readJson<{ session?: unknown; startedAt?: unknown }>($, paths.callFile(dir))
  return call?.session === (await $.session.id()) && call.startedAt === calls.epoch
}

/** Claim every entry in this window's mailbox by rename (the hook and the server rename too: one wins), then submit. */
async function deliver($: EngineInterface, n: number): Promise<DeliveryEvent> {
  claimed = { n, files: [] }
  const dir = await voiceModeDir($)
  if (!dir) return { type: 'settled', n, outcome: 'empty' }
  const box = await inbox($, dir)
  const now = await $.clock.now()
  const said: Array<{ text: string; at: number }> = []
  for (const name of box.names.filter(f => f.endsWith('.json'))) {
    const file = `${box.dir}/${name}${paths.BUDDY_CLAIM}`
    try {
      await $.fs.rename(`${box.dir}/${name}`, file)
    } catch {
      continue // taken first
    }
    const entry = await readJson<{ text?: unknown; at?: unknown }>($, file)
    if (typeof entry?.text === 'string' && typeof entry.at === 'number' && now - entry.at < paths.INBOX_MAX_AGE_MS) {
      claimed.files.push(file)
      said.push({ text: entry.text, at: entry.at })
    } else await $.fs.remove(file).catch(() => {})
  }
  if (!said.length) return { type: 'settled', n, outcome: 'empty' }
  if (!(await stillMine($, dir))) return { type: 'settled', n, outcome: 'moved' }
  const text = said.sort((a, b) => a.at - b.at).map(e => e.text).join('\n')
  // Whichever settles first wins; delivery ignores the other, as the job is gone by then.
  const timeout = new AbortController()
  $.clock
    .sleep(delivery.SUBMIT_TIMEOUT_MS, { signal: timeout.signal })
    .then(() => run($, { type: 'settled', n, outcome: 'unknown', reason: `Claude Code didn't take it within ${delivery.SUBMIT_TIMEOUT_MS / 1000} s` }))
    .catch(() => {})
  try {
    const r = await $.prompt.submit({ text, asUser: true })
    return r.drop === undefined ? { type: 'settled', n, outcome: 'entered' } : { type: 'settled', n, outcome: 'dropped', reason: r.drop }
  } catch (err) {
    return { type: 'settled', n, outcome: 'threw', reason: err instanceof Error ? err.message : String(err) }
  } finally {
    timeout.abort()
  }
}

/** A claimed entry back under its own name, for the next taker; marked when Claude may have it already. */
async function putBack($: EngineInterface, file: string, mayRepeat: boolean): Promise<void> {
  if (mayRepeat) {
    const entry = await readJson<{ text?: unknown; at?: unknown }>($, file)
    if (typeof entry?.text === 'string' && !entry.text.startsWith(MAY_REPEAT_NOTE)) await $.fs.write(file, JSON.stringify({ ...entry, text: MAY_REPEAT_NOTE + entry.text }))
  }
  await $.fs.rename(file, file.slice(0, -paths.BUDDY_CLAIM.length))
}

async function perform($: EngineInterface, fx: DeliveryEffect): Promise<void> {
  switch (fx.type) {
    case 'watch':
      return wake($)
    case 'claim': {
      const n = fx.n
      return run($, await deliver($, n).catch((): DeliveryEvent => ({ type: 'settled', n, outcome: 'moved' })))
    }
    case 'finish':
    case 'putBack': {
      if (claimed.n !== fx.n) return
      const files = claimed.files.splice(0)
      for (const file of files) await (fx.type === 'finish' ? $.fs.remove(file) : putBack($, file, fx.mayRepeat)).catch(() => {})
      return
    }
    case 'toast':
      return $.ui.toast(fx.text)
  }
}

/**
 * After a reload, which forgets the call start it saw: pick the call back up if it's this window's. Words it
 * had claimed may have reached Claude before the reload: they go back once, marked.
 */
async function resumeCall($: EngineInterface): Promise<void> {
  const dir = await voiceModeDir($)
  if (!dir) return
  try {
    const call = JSON.parse(await $.fs.read(paths.callFile(dir))) as { session?: unknown }
    if (call.session !== (await $.session.id())) return
  } catch {
    return // no call
  }
  if (await canClaim($, dir)) {
    const box = await inbox($, dir)
    for (const name of box.names.filter(f => f.endsWith(paths.BUDDY_CLAIM))) await putBack($, `${box.dir}/${name}`, true).catch(() => {})
  }
  run($, { type: 'call.start' })
}

/** Keep the band in step with the voice turn, and hand over words on a call, until both are off here. */
function wake($: EngineInterface): void {
  if (timer) return
  tick($, false).catch(() => {})
  timer = $.clock.every(TICK_MS, () => {
    tick($, true).catch(() => {})
  })
}

let shownSecond = -1 // the call duration on screen

/** One beat: the band, and with `poll`, this window's mailbox. Both read call.json once. */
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
      const dir = await voiceModeDir($)
      if (dir && (await canClaim($, dir))) return { ...r, context: [...(r.context ?? []), IDLE_DELIVERY_NOTE] }
      if (!unsupported) $.ui.toast('voice-buddy needs Claude Code 2.1.340 or later to hand Claude what you say on a call; Claude hears you when it calls listen')
      unsupported = true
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
