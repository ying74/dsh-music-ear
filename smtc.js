/**
 * Windows "now playing" bridge.
 *
 * The System Media Transport Controls (SMTC) session is what the Windows media
 * flyout shows: the track playing in Spotify, QQ 音乐, NetEase, a browser tab,
 * foobar2000 and so on. It needs no audio capture at all, which is exactly what
 * an ear needs when the user is on headphones.
 *
 * PowerShell does the reading (scripts/nowplaying.ps1). A long-lived helper
 * process answers one query per stdin line so a 5s poll does not spawn a new
 * PowerShell each time; a one-shot spawn is the fallback when the helper dies.
 */
import { execFile, spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { finite, formatClock } from './util.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'scripts', 'nowplaying.ps1')
const DEFAULT_TTL_MS = 2500
const DEFAULT_TIMEOUT_MS = 4500

/** Turn the helper's JSON into the flat shape the tools and the bar consume. */
export function normalizeNowPlaying(payload) {
  if (payload === null || typeof payload !== 'object') {
    return { available: false, reason: 'bad-payload' }
  }
  if (payload.available === false) {
    return {
      available: false,
      reason: payload.reason ?? 'unknown',
      detail: typeof payload.detail === 'string' ? payload.detail : undefined,
    }
  }
  const text = (value) => {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  const title = text(payload.title)
  const artist = text(payload.artist)
  const album = text(payload.album)
  const app = text(payload.app)
  const positionMs = Math.max(0, finite(payload.positionMs, 0))
  const durationMs = Math.max(0, finite(payload.durationMs, 0))
  const playing = payload.playing === true
  const status = text(payload.status)
  const sessionCount = finite(payload.sessionCount, 0)
  if (title === undefined && artist === undefined && playing !== true) {
    // "No sessions" is not the same as "a session with no metadata": the
    // former is simply nothing playing and must not look like a warning.
    if (sessionCount <= 0) return { available: true, playing: false, status, sessionCount: 0 }
    return {
      available: true,
      playing: false,
      status,
      app,
      sessionCount,
      hint: '媒体会话还在，但没报出曲目信息',
    }
  }
  return {
    available: true,
    playing,
    status,
    title,
    artist,
    album,
    app,
    positionMs,
    durationMs,
    progress: durationMs > 0 ? `${formatClock(positionMs)}/${formatClock(durationMs)}` : undefined,
    sessionCount: finite(payload.sessionCount, 0),
    source: 'windows-smtc',
  }
}

function firstJsonLine(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      return JSON.parse(trimmed)
    } catch {
      // a banner or a partial line; keep looking
    }
  }
  return undefined
}

/** One-shot read; slow (~1s) but immune to a wedged helper. */
function readOnce(command, scriptPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        const payload = firstJsonLine(stdout)
        if (payload !== undefined) {
          resolve(normalizeNowPlaying(payload))
          return
        }
        if (error !== null && error !== undefined) {
          reject(new Error(`${error.message}${stderr === '' ? '' : `: ${String(stderr).trim()}`}`))
          return
        }
        reject(new Error('media helper returned no JSON'))
      },
    )
  })
}

/**
 * Cached reader over the own long-lived helper.
 *
 * `query(fresh = false)` resolves the normalized track, never throws for an
 * unreachable helper (that becomes `{available:false}`), and is safe to call
 * concurrently: an in-flight read is shared.
 */
export function createNowPlaying(options = {}) {
  const command = options.command ?? 'powershell.exe'
  const scriptPath = options.scriptPath ?? SCRIPT
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const platform = options.platform ?? process.platform

  const cache = { at: 0, value: null }
  let helper = null
  let inflight = null
  let disposed = false

  function stopHelper() {
    if (helper === null) return
    const current = helper
    helper = null
    if (current.waiting !== null) {
      clearTimeout(current.waiting.timer)
      current.waiting.reject(new Error('media helper stopped'))
      current.waiting = null
    }
    try {
      current.child.stdin.end()
    } catch {
      // already gone
    }
    try {
      current.child.kill()
    } catch {
      // already gone
    }
  }

  function startHelper() {
    const child = spawn(command, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Serve'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const state = { child, buffer: '', waiting: null }
    helper = state

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (helper !== state) return
      state.buffer += chunk
      let index = state.buffer.indexOf('\n')
      while (index >= 0) {
        const line = state.buffer.slice(0, index).trim()
        state.buffer = state.buffer.slice(index + 1)
        index = state.buffer.indexOf('\n')
        if (!line.startsWith('{')) continue
        let payload
        try {
          payload = JSON.parse(line)
        } catch {
          continue
        }
        const waiting = state.waiting
        state.waiting = null
        if (waiting !== null) {
          clearTimeout(waiting.timer)
          waiting.resolve(normalizeNowPlaying(payload))
        }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', () => {
      // PowerShell warnings are not answers; the timeout path reports failure.
    })
    child.on('error', () => {
      if (helper === state) stopHelper()
    })
    child.on('exit', () => {
      if (helper !== state) return
      const waiting = state.waiting
      state.waiting = null
      helper = null
      if (waiting !== null) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error('media helper exited'))
      }
    })
    return state
  }

  function askHelper() {
    if (inflight !== null) return inflight
    inflight = new Promise((resolve) => {
      let state
      try {
        state = helper ?? startHelper()
      } catch {
        resolve({ available: false, reason: 'helper-unavailable' })
        return
      }
      const timer = setTimeout(() => {
        if (state.waiting !== null) state.waiting = null
        if (helper === state) stopHelper()
        resolve({ available: false, reason: 'timeout' })
      }, timeoutMs)
      state.waiting = { resolve, reject: () => resolve({ available: false, reason: 'helper-failed' }), timer }
      try {
        state.child.stdin.write('q\n')
      } catch {
        clearTimeout(timer)
        state.waiting = null
        if (helper === state) stopHelper()
        resolve({ available: false, reason: 'helper-unavailable' })
      }
    }).finally(() => {
      inflight = null
    })
    return inflight
  }

  async function query(fresh = false) {
    if (platform !== 'win32') return { available: false, reason: 'platform-unsupported' }
    if (disposed) return { available: false, reason: 'disposed' }
    if (!fresh && cache.value !== null && Date.now() - cache.at < ttlMs) return cache.value

    let value = await askHelper()
    if (value.available === false && (value.reason === 'helper-failed' || value.reason === 'timeout')) {
      // The helper can be stuck on a wedged player; one standalone read is
      // slower but it cannot be poisoned by the previous conversation.
      try {
        value = await readOnce(command, scriptPath, timeoutMs)
      } catch (error) {
        value = { available: false, reason: 'bridge-unreachable', detail: String(error?.message ?? error) }
      }
    }
    cache.value = value
    cache.at = Date.now()
    return value
  }

  return {
    query,
    dispose() {
      disposed = true
      stopHelper()
    },
  }
}
