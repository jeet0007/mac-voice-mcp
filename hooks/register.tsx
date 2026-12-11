// Voice Buddy, the mod half of the plugin: the voice band, type to interrupt, and idle delivery on a call. See docs/specs/voice-buddy.md.
import type { EngineInterface, Register, Timer } from 'claude-code'
import * as paths from './voice-paths.mjs'
import { IDLE_DELIVERY_NOTE } from './voice-texts.mjs'

/** voice-mcp's tools, under any server scope: plugin, user or project. */
const SPEAK = /(^|__)speak_and_listen$/
const CALL = /(^|__)call$/
/** How often, on a call with Claude idle, the inbox is checked. */
const INBOX_POLL_MS = 150
/** How long a spoken update (listen: false) may still be playing after its call returned. */
const UPDATE_PLAYS_MS = 30_000

let running = 0 // speak_and_listen calls of this session in progress
let updateUntil = 0 // a spoken update may be playing until then
let signalled = false // already told voice-mcp, since the last voice turn started
let reported = false // already said once that it couldn't

// --- A call ---
let onCall = false // this window started a call (and hasn't seen it end)
let mainTurn = false // Claude's main loop is in a turn: its tool calls and the hook deliver the inbox then
let delivering = false // one $.prompt.submit at a time
let deliveryBroken = false // $.prompt.submit failed on this call: leave the inbox to listen, say and the hook
let inboxTimer: Timer | null = null
/** When this window's call started (call.json's startedAt), while it's on; null otherwise. */
let callStartedAt: number | null = null

// --- The buddy ---
/** What the buddy shows now; null hides it. */
let mood: Mood | null = null
let timer: Timer | null = null
const REFRESH_MS = 240 // check what the voice turn is doing about 4 times a second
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

type CallHere = { owner: 'none' } | { owner: 'other' } | { owner: 'mine' | 'unbound'; startedAt: number | null }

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

/** When this window's call started, or null when it has none. */
async function callStart($: EngineInterface, dir: string): Promise<number | null> {
  if (!onCall) return null
  const call = await callHere($, dir)
  return call.owner === 'mine' || call.owner === 'unbound' ? call.startedAt : null
}

function leaveCall(): void {
  onCall = false
  inboxTimer?.cancel()
  inboxTimer = null
}

/** 0:42, 12:05 */
function duration(s: number): string {
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** What this window's voice is doing now, or null when it's off here. */
async function currentMood($: EngineInterface): Promise<Mood | null> {
  const dir = await voiceModeDir($)
  if (!dir) return null
  callStartedAt = await callStart($, dir)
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

/** Read the inbox entries that still have words in them, oldest first. */
async function readInbox($: EngineInterface, inbox: string): Promise<Array<{ file: string; text: string }>> {
  let names: string[]
  try {
    names = (await $.fs.list(inbox)).filter((e) => e.kind === 'file' && e.name.endsWith('.json') && e.size > 0).map((e) => e.name)
  } catch {
    return [] // no inbox yet
  }
  const out: Array<{ file: string; text: string }> = []
  for (const name of names.sort()) {
    const file = `${inbox}/${name}`
    try {
      const { text } = JSON.parse(await $.fs.read(file)) as { text?: unknown }
      if (typeof text === 'string') out.push({ file, text })
    } catch {
      /* taken by voice-mcp meanwhile, or not ours */
    }
  }
  return out
}

/** On a call with Claude idle: hand what the user said to Claude as their next message. */
async function deliverInbox($: EngineInterface): Promise<void> {
  if (!onCall || mainTurn || delivering || deliveryBroken) return
  // Taken before the first await, so a poll that starts while this one waits on the disk skips.
  delivering = true
  try {
    const dir = await voiceModeDir($)
    if (!dir) return
    const call = await callHere($, dir)
    // Another window's call, or none: the words aren't for this window, even if the call was here before.
    if (call.owner === 'none' || call.owner === 'other') return leaveCall()
    if (call.owner === 'unbound') return
    const entries = await readInbox($, paths.inboxDir(dir))
    if (!entries.length) return
    // Blanked before submitting, so the hook can't hand the same words over again mid-turn.
    // voice-mcp removes the blank files.
    for (const e of entries) await $.fs.write(e.file, '')
    try {
      const r = await $.prompt.submit({ text: entries.map((e) => e.text).join('\n'), asUser: true })
      if (r.drop !== undefined) throw new Error(r.drop)
    } catch (err) {
      for (const e of entries) await $.fs.write(e.file, JSON.stringify({ text: e.text, at: await $.clock.now() }))
      deliveryBroken = true
      $.ui.toast(`voice-buddy can't pass on what you say while Claude is idle (${err instanceof Error ? err.message : String(err)}); Claude hears it at its next tool call or listen`)
    }
  } finally {
    delivering = false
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
  onCall = true
  deliveryBroken = false
  watchInbox($)
}

function watchInbox($: EngineInterface): void {
  if (inboxTimer) return
  inboxTimer = $.clock.every(INBOX_POLL_MS, () => {
    deliverInbox($).catch(() => {})
  })
}

/** Keep the buddy in step with the voice turn, until voice is off here. */
function animate($: EngineInterface): void {
  if (timer) return
  tick($).catch(() => {})
  timer = $.clock.every(REFRESH_MS, () => {
    tick($).catch(() => {})
  })
}

let shownSecond = -1 // the call duration on screen

async function tick($: EngineInterface): Promise<void> {
  const now = await currentMood($)
  const second = callStartedAt === null ? -1 : Math.max(0, Math.floor(((await $.clock.now()) - callStartedAt) / 1000))
  if (now !== mood || second !== shownSecond) {
    shownSecond = second
    mood = now
    $.ui.invalidate('ui.render')
  }
  if (mood === null) {
    timer?.cancel()
    timer = null
  }
}

export const register: Register = on => {
  on('tool.call', { tool: SPEAK }, async ($, e, next) => {
    running++
    signalled = false
    animate($)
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
    if (action === 'end') onCall = false
    if (action === 'start' && r.deny === undefined && !r.isError) {
      onCall = true
      deliveryBroken = false
      watchInbox($)
      animate($)
      return { ...r, context: [...(r.context ?? []), IDLE_DELIVERY_NOTE] }
    }
    return r
  }).catch(($, e, next) => next(e))

  // Only the main loop's turns count: a subagent's run inside one doesn't change who reads the inbox.
  on('turn.start', ($, e, next) => {
    if (!e.agentId) mainTurn = true
    return next(e)
  })
  on('turn.complete', ($, e, next) => {
    if (!e.agentId) mainTurn = false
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
    animate($)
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
