/**
 * DSH Mobile (Android) capability-bridge client.
 *
 * The Android app runs this same DSH engine locally and exposes device
 * capabilities on `127.0.0.1:3083` behind `X-DSH-Token` (the token is in
 * `DSH_BRIDGE_TOKEN` in the engine environment). Two endpoints matter here:
 *
 * - `GET /dev/media`  — the system media session (title/artist/album/progress)
 * - `POST /dev/record` — `op=request|audio|audio-stop|audio-status`, where
 *   `op=audio` is an AudioPlaybackCapture recording of other apps' playback.
 *
 * The capture is *file based*: the app records N seconds of raw 16-bit PCM
 * (mono, usually 44.1 kHz) into its private `files/recordings/audio-*.pcm`,
 * then stops. The engine runs as the same uid, so this module reads that file
 * and runs the same DSP as a local file — no ffmpeg involved.
 */
import { readFile, unlink } from 'node:fs/promises'
import { basename } from 'node:path'
import { frameFeatures, summarizeFrames } from './dsp.js'
import { finite, formatClock, round } from './util.js'

export const DEFAULT_BRIDGE_ORIGIN = 'http://127.0.0.1:3083'
export const DEFAULT_SAMPLE_RATE = 44100

/** True when the engine is the Android app's engine, not a desktop one. */
export function isAndroidRuntime(env = process.env, platform = process.platform) {
  if (platform === 'android') return true
  if (env.DSH_ANDROID_BOOT_ID !== undefined) return true
  if (env.DSH_ANDROID_PRIV_MODE !== undefined) return true
  if (env.DSH_ANDROID_USER_DATA !== undefined) return true
  // The token only exists in the Android app's engine environment.
  return typeof env.DSH_BRIDGE_TOKEN === 'string' && env.DSH_BRIDGE_TOKEN !== ''
}

/**
 * Minimal JSON-over-HTTP client. Never throws for transport failures; callers
 * get `{status: 0, error}` and decide whether that is fatal.
 */
export function createBridge(options = {}) {
  const origin = String(options.origin ?? process.env.DSH_BRIDGE_ORIGIN ?? DEFAULT_BRIDGE_ORIGIN).replace(/\/+$/, '')
  const token = options.token ?? process.env.DSH_BRIDGE_TOKEN ?? ''
  const timeoutMs = options.timeoutMs ?? 6000

  async function call(method, path, body) {
    const headers = { accept: 'application/json' }
    if (token !== '') headers['x-dsh-token'] = token
    let payload
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(`${origin}${path}`, { method, headers, body: payload, signal: controller.signal })
      const text = await response.text()
      let parsed
      try {
        parsed = text === '' ? undefined : JSON.parse(text)
      } catch {
        parsed = undefined
      }
      return { status: response.status, payload: parsed, text }
    } catch (error) {
      return { status: 0, error: String(error?.name ?? error?.message ?? error) }
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    origin,
    token,
    get: (path) => call('GET', path),
    post: (path, body) => call('POST', path, body),
  }
}

function textOf(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Flatten `GET /dev/media` (`{ok, items:[...]}`) into the same shape SMTC
 * produces, so `music_ear_now` and the listening bar do not care which OS
 * supplied the track.
 */
export function normalizeAndroidMedia(payload) {
  if (payload === null || typeof payload !== 'object') {
    return { available: false, reason: 'bad-payload' }
  }
  if (payload.ok === false) {
    return {
      available: false,
      reason: payload.capability === undefined ? 'bridge-error' : 'capability-disabled',
      capability: payload.capability,
      detail: textOf(payload.error),
    }
  }
  const items = Array.isArray(payload.items) ? payload.items : []
  if (items.length === 0) {
    return { available: true, playing: false, sessionCount: 0, source: 'android-media-session' }
  }
  const playing = items.find((item) => item?.state === 'playing')
  const active = items.find((item) => item?.active === true)
  const chosen = playing ?? active ?? items[0]
  const title = textOf(chosen.title)
  const artist = textOf(chosen.artist)
  const album = textOf(chosen.album)
  const app = textOf(chosen.package)
  const positionMs = Math.max(0, finite(Number(chosen.position_ms), 0))
  const durationMs = Math.max(0, finite(Number(chosen.duration_ms), 0))
  if (title === undefined && artist === undefined && chosen.state !== 'playing') {
    return {
      available: true,
      playing: false,
      sessionCount: items.length,
      app,
      source: 'android-media-session',
      hint: '媒体会话还在，但没报出曲目信息',
    }
  }
  return {
    available: true,
    playing: chosen.state === 'playing',
    status: textOf(chosen.state),
    title,
    artist,
    album,
    app,
    positionMs,
    durationMs,
    progress: durationMs > 0 ? `${formatClock(positionMs)}/${formatClock(durationMs)}` : undefined,
    sessionCount: items.length,
    source: 'android-media-session',
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function bridgeFailure(result, what) {
  if (result.status === 0) {
    return new Error(`连不上 DSH Mobile 的能力桥（${what}）：${result.error ?? 'unknown'}。这个工具只能跑在手机 DSH 引擎里。`)
  }
  if (result.status === 401 || result.status === 403) {
    const payload = result.payload ?? {}
    if (payload.capability !== undefined) {
      return new Error(
        `Android 内录能力没开（${payload.capability}）。去 DSH Mobile「设置 → 权限中心」打开「屏幕录制」开关，再试一次。`,
      )
    }
    return new Error(
      `能力桥拒绝请求（HTTP ${result.status}）：${payload.error ?? 'unauthorised'}。App 重启后桥 token 会变；重启引擎再试。`,
    )
  }
  return new Error(
    `${what} 失败（HTTP ${result.status}）：${result.payload?.error ?? result.payload?.detail ?? result.text?.slice(0, 160) ?? 'unknown'}`,
  )
}

async function readRecordStatus(bridge) {
  const result = await bridge.get('/dev/record')
  if (result.status !== 200 || result.payload?.ok !== true) throw bridgeFailure(result, '读取 Screen Capture 状态')
  return result.payload
}

/**
 * Record a stretch of *other apps' playback* and summarize it.
 *
 * Flow, forced by Android: `op=request` raises the system MediaProjection
 * dialog, the user taps Start, `op=audio` records N seconds to a raw PCM file,
 * then this module analyzes that file and deletes it.
 *
 * Every call needs a fresh consent: the app clears its pending projection after
 * a capture starts (Android 14+ explicitly forbids reusing one).
 */
export async function runAndroidCapture(bridge, options = {}) {
  const seconds = Math.max(1, Math.min(120, Math.round(finite(options.seconds, 15))))
  const waitSeconds = Math.max(2, Math.min(60, Math.round(finite(options.waitSeconds, 25))))
  const keep = options.keep === true

  let status = await readRecordStatus(bridge)
  if (status.permission_pending !== true) {
    const request = await bridge.post('/dev/record', { op: 'request' })
    if (request.status === 409 && request.payload?.error === 'activity_unavailable') {
      throw new Error(
        '系统授权弹窗需要一个前台 Activity。把 DSH Mobile 切到前台（现在就在聊天页），再调用一次。',
      )
    }
    if (request.status !== 200 || request.payload?.ok !== true) throw bridgeFailure(request, '申请内录授权')

    const deadline = Date.now() + waitSeconds * 1000
    let granted = false
    while (Date.now() < deadline) {
      await sleep(600)
      status = await readRecordStatus(bridge)
      if (status.permission_pending === true) {
        granted = true
        break
      }
    }
    if (!granted) {
      throw new Error(
        `等了 ${waitSeconds}s 没等到系统授权。请在手机屏幕上的弹窗点「开始录制 / 立即开始」；如果没看到弹窗，确认 DSH Mobile 在前台、权限中心的「屏幕录制」已打开。`,
      )
    }
  }

  const start = await bridge.post('/dev/record', { op: 'audio', seconds, sampleRate: DEFAULT_SAMPLE_RATE })
  if (start.status !== 200 || start.payload?.ok !== true) {
    if (start.status === 400) {
      throw new Error(`这台设备录不了系统音频：需要 Android 10（API 29）以上。${start.payload?.error ?? ''}`)
    }
    if (start.status === 409 && start.payload?.error === 'no_permission') {
      throw new Error('授权已经失效或被别的录制消费了（一次授权只能起一个投影）。再调用一次，重新点系统弹窗。')
    }
    throw bridgeFailure(start, '开始内录')
  }

  const file = String(start.payload.file ?? '')
  const sampleRate = Math.max(8000, finite(Number(start.payload.sample_rate), DEFAULT_SAMPLE_RATE))
  const channels = Math.max(1, Math.min(2, finite(Number(start.payload.channels), 1)))
  const expectedBytes = Math.max(0, finite(Number(start.payload.expected_bytes), seconds * sampleRate * 2 * channels))
  if (file === '') throw new Error('内录启动了，但 App 没返回文件路径。')

  // The recording thread stops itself after `seconds`; poll until it reports
  // not recording, the expected byte count is reached, or the clock runs out.
  let audioStatus = { bytes: 0, recording: true }
  const deadline = Date.now() + (seconds + 20) * 1000
  while (Date.now() < deadline) {
    const result = await bridge.post('/dev/record', { op: 'audio-status' })
    if (result.status !== 200 || result.payload?.ok !== true) break
    audioStatus = result.payload
    if (audioStatus.recording !== true) break
    if (expectedBytes > 0 && finite(Number(audioStatus.bytes), 0) >= expectedBytes) break
    await sleep(500)
  }
  if (audioStatus.recording === true) {
    await bridge.post('/dev/record', { op: 'audio-stop' }).catch(() => undefined)
  }

  let pcm
  try {
    pcm = await readFile(file)
  } catch (error) {
    throw new Error(`读不到内录文件 ${file}：${error?.message ?? error}。文件在 App 私有目录，只有同一个 App 的引擎能读。`)
  }
  if (pcm.length === 0) throw new Error('内录文件是 0 字节：授权可能被取消，或目标 App 拒绝被采集。')

  const { frames, frameRate, fineOnset, fineOnsetRate } = frameFeatures(pcm, { sampleRate, channels })
  const summary = summarizeFrames(frames, { frameRate, fineOnset, fineOnsetRate })
  const recordedSeconds = round(pcm.length / (sampleRate * 2 * channels), 1)
  const silent = summary.loudness.mean < -50 || summary.silenceRatio > 0.95

  let now
  const media = await bridge.get('/dev/media')
  if (media.status === 200) now = normalizeAndroidMedia(media.payload)
  else if (media.status === 403) now = { available: false, reason: 'capability-disabled', capability: media.payload?.capability }

  // Only delete a file this endpoint actually created, never an arbitrary path
  // the app might return.
  if (!keep && /^audio-.*\.pcm$/i.test(basename(file))) {
    await unlink(file).catch(() => undefined)
  }

  return {
    source: 'android-audio-capture',
    platform: 'android',
    device: 'Android 内录（AudioPlaybackCapture）',
    file,
    kept: keep,
    bytes: pcm.length,
    expectedBytes,
    sampleRate,
    channels,
    recordedSeconds,
    startSeconds: 0,
    analyzedSeconds: recordedSeconds,
    media: { durationSeconds: recordedSeconds },
    name: 'Android 内录',
    silent,
    ...summary,
    now,
  }
}

/** One `GET /dev/media` read, cached for the bar's polling interval. */
export function createAndroidNowPlaying(bridge, ttlMs = 2500) {
  let cache = { at: 0, value: null }
  let inflight = null

  async function query(fresh = false) {
    if (!fresh && cache.value !== null && Date.now() - cache.at < ttlMs) return cache.value
    if (inflight !== null) return inflight
    inflight = (async () => {
      const result = await bridge.get('/dev/media')
      let value
      if (result.status === 200) value = normalizeAndroidMedia(result.payload)
      else if (result.status === 403) {
        value = { available: false, reason: 'capability-disabled', capability: result.payload?.capability }
      } else if (result.status === 401) {
        value = { available: false, reason: 'token' }
      } else if (result.status === 0) {
        value = { available: false, reason: 'bridge-unreachable', detail: result.error }
      } else if (result.status === 404) {
        value = { available: false, reason: 'endpoint-missing' }
      } else {
        value = { available: false, reason: `http-${result.status}`, detail: result.payload?.error }
      }
      cache = { at: Date.now(), value }
      return value
    })()
    try {
      return await inflight
    } finally {
      inflight = null
    }
  }

  return { query }
}

/** Capability snapshot for `music_ear_inputs`. */
export async function readAndroidCaptureStatus(bridge) {
  const result = await bridge.get('/dev/record')
  if (result.status === 0) return { available: false, reason: 'bridge-unreachable', detail: result.error }
  if (result.status === 401) return { available: false, reason: 'token' }
  if (result.status === 403) {
    return { available: false, reason: 'capability-disabled', capability: result.payload?.capability ?? 'screen_capture' }
  }
  if (result.status !== 200 || result.payload?.ok !== true) {
    return { available: false, reason: `http-${result.status}`, detail: result.payload?.error }
  }
  return {
    available: true,
    enabled: true,
    permissionPending: result.payload.permission_pending === true,
    requiresUserApproval: result.payload.requires_user_approval === true,
    recording: result.payload.recording === true,
    file: result.payload.file,
    bytes: finite(Number(result.payload.bytes), 0),
    elapsedMs: finite(Number(result.payload.elapsed_ms), 0),
    nextStep: result.payload.next_step,
  }
}
