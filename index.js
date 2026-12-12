/**
 * Music ear — Host half.
 *
 * Three ways to hear, because one is never enough on a desktop:
 *
 * 1. The browser (Client half) shares a microphone or a tab's audio, computes
 *    compact feature frames and posts them to /api/dsh-music-ear/ingest. That is
 *    the live "listen while it plays" path.
 * 2. Windows exposes the System Media Transport Controls session, i.e. exactly
 *    what the media flyout shows: title, artist, album, progress, app. No audio
 *    is touched, so this still works over headphones. That is "what is playing".
 * 3. ffmpeg decodes a file (or URL) and the same analysis runs on the real
 *    samples. That is "listen to this song properly", with structure and
 *    timbre, and it works even when nothing is playing right now.
 *
 * Nothing is persisted: frames live in memory and are dropped when capture
 * stops.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { analyzeInput, describeAnalysis, frameFeatures, summarizeFrames } from './dsp.js'
import { decodeAudioFile } from './decoder.js'
import { createNowPlaying } from './smtc.js'
import { describeLyrics, fetchLyrics } from './lyrics.js'
import { buildReviewPacket, renderReviewPacket } from './review.js'
import {
  createAndroidNowPlaying,
  createBridge,
  isAndroidRuntime,
  normalizeAndroidMedia,
  readAndroidCaptureStatus,
  runAndroidCapture,
} from './bridge.js'
import { clamp01, finite, mean, round, toJson } from './util.js'

export const inject = ['tools']

const WINDOW_MS = 60_000
const MAX_FRAMES = 900
const BODY_LIMIT = 384 * 1024
const SPEC_BANDS = 12
const RAMP = [' ', '·', '░', '▒', '▓', '█']
const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

const DEFAULTS = {
  ffmpegPath: 'ffmpeg',
  ffprobePath: 'ffprobe',
  // A whole song is fine; ten minutes is the cap before the tool has to be told
  // which slice matters, mostly so one call cannot chew through a DJ set.
  maxAnalyzeSeconds: 600,
  defaultAnalyzeSeconds: 180,
  // Room recording is a separate, explicit tool call; keep the switch so a
  // profile can disable microphone access without uninstalling the plugin.
  allowMicRecording: true,
  micDevice: '',
  maxRecordSeconds: 30,
  // DSH Mobile (Android): capability bridge + whether to keep the raw PCM.
  bridgeOrigin: '',
  bridgeToken: '',
  keepAndroidCaptures: false,
}

function settings(config = {}) {
  const merged = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    const value = config?.[key]
    if (value !== undefined && value !== null && value !== '') merged[key] = value
  }
  merged.maxAnalyzeSeconds = Math.max(10, Math.round(finite(merged.maxAnalyzeSeconds, 600)))
  merged.defaultAnalyzeSeconds = Math.max(
    5,
    Math.min(merged.maxAnalyzeSeconds, Math.round(finite(merged.defaultAnalyzeSeconds, 180))),
  )
  merged.maxRecordSeconds = Math.max(1, Math.min(120, Math.round(finite(merged.maxRecordSeconds, 30))))
  merged.allowMicRecording = merged.allowMicRecording !== false
  // A YAML number for a path would otherwise reach spawn() as a non-string.
  merged.ffmpegPath = String(merged.ffmpegPath)
  merged.ffprobePath = String(merged.ffprobePath)
  merged.micDevice = typeof merged.micDevice === 'string' ? merged.micDevice : String(merged.micDevice)
  merged.bridgeOrigin = String(merged.bridgeOrigin)
  merged.bridgeToken = String(merged.bridgeToken)
  merged.keepAndroidCaptures = merged.keepAndroidCaptures === true
  return merged
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > BODY_LIMIT) {
        reject(new Error('music-ear: payload too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function normalizeFrame(raw) {
  if (typeof raw !== 'object' || raw === null) return undefined
  const chroma = Array.isArray(raw.chroma) ? raw.chroma.map((value) => finite(value)).slice(0, 12) : []
  const spec = Array.isArray(raw.spec) ? raw.spec.map((value) => clamp01(finite(value))).slice(0, SPEC_BANDS) : []
  return {
    t: finite(raw.t, Date.now()),
    rms: finite(raw.rms, -90),
    centroid: finite(raw.centroid),
    flux: finite(raw.flux),
    low: finite(raw.low),
    mid: finite(raw.mid),
    high: finite(raw.high),
    chroma,
    spec,
  }
}

function topNotes(chroma) {
  const total = chroma.reduce((sum, value) => sum + value, 0)
  if (total <= 0) return []
  return chroma
    .map((value, index) => ({ note: NOTES[index], share: value / total }))
    .sort((a, b) => b.share - a.share)
    .slice(0, 3)
}

function pearson(a, b) {
  const size = Math.min(a.length, b.length)
  if (size === 0) return 0
  const meanA = mean(a.slice(0, size))
  const meanB = mean(b.slice(0, size))
  let numerator = 0
  let da = 0
  let db = 0
  for (let index = 0; index < size; index += 1) {
    const x = a[index] - meanA
    const y = b[index] - meanB
    numerator += x * y
    da += x * x
    db += y * y
  }
  const denominator = Math.sqrt(da * db)
  return denominator > 0 ? numerator / denominator : 0
}

const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]

/** Key from the live frame buffer (the file path uses the shared DSP version). */
function estimateKey(chroma) {
  const total = chroma.reduce((sum, value) => sum + value, 0)
  if (chroma.length !== 12 || total <= 0) return null
  const scores = []
  for (let tonic = 0; tonic < 12; tonic += 1) {
    const rotated = chroma.map((_, index) => chroma[(index + tonic) % 12])
    for (const [mode, profile] of [
      ['major', MAJOR_PROFILE],
      ['minor', MINOR_PROFILE],
    ]) {
      scores.push({ tonic, mode, score: pearson(rotated, profile) })
    }
  }
  scores.sort((a, b) => b.score - a.score)
  const best = scores[0]
  const second = scores[1] ?? { score: 0 }
  const tonicName = NOTES[best.tonic]
  return {
    tonic: tonicName,
    mode: best.mode,
    label: best.mode === 'major' ? `${tonicName} 大调` : `${tonicName} 小调`,
    confidence: round(clamp01((best.score - second.score) * 3), 2),
  }
}

function spectrumRowsForFrames(frames, columns = 36) {
  const usable = frames.filter((frame) => frame.spec.length === SPEC_BANDS)
  if (usable.length < 4) return []
  const bucket = Math.max(1, Math.ceil(usable.length / columns))
  const lines = []
  for (let band = SPEC_BANDS - 1; band >= 0; band -= 1) {
    let line = ''
    for (let start = 0; start < usable.length; start += bucket) {
      let sum = 0
      let count = 0
      for (let index = start; index < Math.min(start + bucket, usable.length); index += 1) {
        sum += usable[index].spec[band]
        count += 1
      }
      const level = sum / Math.max(count, 1)
      line += RAMP[Math.min(RAMP.length - 1, Math.round(clamp01(level) * (RAMP.length - 1)))]
    }
    lines.push(line)
  }
  return lines
}

function moodTags(value) {
  const tags = []
  if (value.loudness.mean < -45) tags.push('几乎静音')
  else if (value.loudness.mean > -18) tags.push('很响')
  if (value.loudness.peak - value.loudness.mean > 18) tags.push('起伏大')
  if (value.bands.low > 0.45) tags.push('低频厚')
  if (value.bands.high > 0.32) tags.push('高频亮')
  if (value.brightness.centroid > 3200) tags.push('刺/亮')
  else if (value.brightness.centroid > 0 && value.brightness.centroid < 900) tags.push('闷/暖')
  if (value.brightness.onsetRate >= 3.2) tags.push('鼓点密')
  else if (value.brightness.onsetRate > 0 && value.brightness.onsetRate < 0.8) tags.push('长音、舒缓')
  if (value.silenceRatio > 0.3) tags.push('有停顿')
  return tags
}

function summarize(frames, windowSeconds, state) {
  const since = Date.now() - windowSeconds * 1000
  const window = frames.filter((frame) => frame.t >= since)
  const value = {
    status: state.recording ? 'listening' : state.error ? 'error' : 'idle',
    source: state.source ?? 'none',
    sourceLabel:
      state.source === 'system'
        ? '浏览器内录（共享标签页/系统音频）'
        : state.source === 'microphone'
          ? '麦克风（听房间里的声音）'
          : '未开始',
    error: state.error ?? null,
    windowSeconds,
    frames: window.length,
    coveredSeconds: 0,
    secondsSinceFrame: null,
    loudness: { mean: 0, peak: 0, range: 0 },
    brightness: { centroid: 0, flux: 0, onsetRate: 0 },
    bands: { low: 0, mid: 0, high: 0 },
    tempo: null,
    key: null,
    silenceRatio: 0,
    chroma: [],
    spectrum: [],
    mood: [],
  }
  if (frames.length > 0) value.secondsSinceFrame = round((Date.now() - frames[frames.length - 1].t) / 1000, 1)
  if (window.length === 0) return value

  value.coveredSeconds = round((window[window.length - 1].t - window[0].t) / 1000, 1)
  const rmsValues = window.map((frame) => frame.rms)
  value.loudness = {
    mean: round(mean(rmsValues), 1),
    peak: round(Math.max(...rmsValues), 1),
    range: round(Math.max(...rmsValues) - Math.min(...rmsValues), 1),
  }
  const centroids = window.map((frame) => frame.centroid).filter((entry) => entry > 0)
  value.brightness = {
    centroid: round(mean(centroids)),
    flux: round(mean(window.map((frame) => frame.flux)), 2),
    onsetRate: round(window.filter((frame) => frame.flux > 0.3).length / Math.max(value.coveredSeconds, 1), 1),
  }
  value.bands = {
    low: round(mean(window.map((frame) => frame.low)), 2),
    mid: round(mean(window.map((frame) => frame.mid)), 2),
    high: round(mean(window.map((frame) => frame.high)), 2),
  }
  value.silenceRatio = round(window.filter((frame) => frame.rms < -50).length / window.length, 2)
  if (typeof state.tempo === 'object' && state.tempo !== null) {
    const bpm = finite(state.tempo.bpm)
    if (bpm > 20 && bpm < 260) {
      value.tempo = { bpm: Math.round(bpm), confidence: clamp01(finite(state.tempo.confidence)) }
    }
  }
  if (window.every((frame) => frame.chroma.length === 12)) {
    const summed = new Array(12).fill(0)
    for (const frame of window) {
      for (let index = 0; index < 12; index += 1) summed[index] += frame.chroma[index]
    }
    value.chroma = topNotes(summed).map((entry) => ({ note: entry.note, share: round(entry.share, 2) }))
    value.key = estimateKey(summed)
  }
  value.spectrum = spectrumRowsForFrames(window)
  value.mood = moodTags(value)
  return value
}

function describe(value) {
  if (value.status === 'idle') {
    return '音乐之耳没开。让用户在输入框上方点「听」（麦克风）或「内录」（共享标签页音频）；如果只想确认在放什么，直接问曲目（music_ear_now）就够，不需要开采集。'
  }
  if (value.status === 'error') {
    return `音乐之耳开不了：${value.error}。让用户检查麦克风权限，或换一个支持共享音频的浏览器（Chrome/Edge）。`
  }
  if (value.frames === 0) {
    return `耳朵开着（${value.sourceLabel}），但最近 ${value.windowSeconds}s 一帧音频都没收到。可能麦克风被静音、页面在后台，或共享标签页时没勾「分享音频」。`
  }
  const lines = [
    `音乐之耳：${value.sourceLabel} · 最近 ${value.windowSeconds}s 里采到 ${value.coveredSeconds}s`,
  ]
  if (value.secondsSinceFrame !== null && value.secondsSinceFrame > 8) {
    lines.push(`注意：最近一帧是 ${value.secondsSinceFrame}s 前的，采集可能已经断了。`)
  }
  lines.push(`响度 ${value.loudness.mean.toFixed(1)} dBFS（峰值 ${value.loudness.peak.toFixed(1)}，落差 ${value.loudness.range.toFixed(1)}）`)
  if (value.tempo !== null) {
    lines.push(`速度约 ${value.tempo.bpm} BPM（置信度 ${value.tempo.confidence.toFixed(2)}）`)
  } else {
    lines.push('速度未估出（采样还不够，或没有明显节拍）')
  }
  lines.push(value.key === null ? '调性看不出来' : `调性 ${value.key.label}（置信度 ${value.key.confidence.toFixed(2)}）`)
  lines.push(
    `亮度 ${value.brightness.centroid} Hz 质心、起音 ${value.brightness.onsetRate.toFixed(1)}/s、频谱通量 ${value.brightness.flux.toFixed(2)}`,
  )
  lines.push(
    `低/中/高 ${value.bands.low.toFixed(2)} / ${value.bands.mid.toFixed(2)} / ${value.bands.high.toFixed(2)}，静音占比 ${(value.silenceRatio * 100).toFixed(0)}%`,
  )
  const notes = value.chroma.map((entry) => `${entry.note} ${entry.share.toFixed(2)}`).join(' / ')
  lines.push(notes === '' ? '音级分布不可用' : `主要音级 ${notes}`)
  if (value.mood.length > 0) lines.push(`感觉：${value.mood.join('、')}`)
  if (value.spectrum.length > 0) {
    lines.push('频谱（上=高频，下=低频，左→右=时间）：')
    for (const row of value.spectrum) lines.push(`  ${row}`)
  }
  return lines.join('\n')
}

function describeNow(now) {
  if (now === null || typeof now !== 'object') return '系统媒体：还没读到'
  if (now.available === false) {
    if (now.reason === 'platform-unsupported') {
      return '系统媒体：这个平台读不到（Windows 走 SMTC，Android 走 DSH Mobile 媒体会话）。'
    }
    if (now.reason === 'bridge-unreachable' || now.reason === 'helper-unavailable') {
      if (isAndroidRuntime()) {
        return '系统媒体：连不上 DSH Mobile 的能力桥（127.0.0.1:3083）。确认 App 引擎在跑、token 没过期（App 重启会换 token）。'
      }
      return '系统媒体：读取器没起来（PowerShell 不在或被安全策略挡住）。可以用 music_ear_analyze 直接分析音频文件。'
    }
    if (now.reason === 'capability-disabled') {
      return `系统媒体：Android 的「${now.capability ?? 'media'}」能力没开。去权限中心打开对应开关。`
    }
    if (now.reason === 'token') {
      return '系统媒体：能力桥 token 失效（App 重启后会重新生成）。重启引擎再试。'
    }
    if (now.reason === 'endpoint-missing') {
      return '系统媒体：这个 App 版本没有 /dev/media 端点。'
    }
    if (now.reason === 'timeout') return '系统媒体：读取超时，播放器可能卡住了。'
    return `系统媒体：读不到（${now.reason ?? '未知原因'}${now.detail === undefined ? '' : `：${now.detail}`}）`
  }
  if (now.playing !== true && now.title === undefined) {
    return '系统媒体：这会儿没有在放东西'
  }
  const name =
    now.title === undefined
      ? '（播放器没报曲名）'
      : now.artist === undefined
        ? `《${now.title}》`
        : `《${now.title}》 - ${now.artist}`
  const parts = [now.playing ? '正在播放' : '暂停在', name]
  if (now.progress !== undefined) parts.push(now.progress)
  if (now.app !== undefined) parts.push(`来自 ${now.app.replace(/\.exe$/i, '')}`)
  return `系统媒体：${parts.join(' ')}`
}

// ---------------------------------------------------------------------------
// Microphone capture (Host side)
// ---------------------------------------------------------------------------

function execFileText(command, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

const DEVICE_TTL_MS = 60_000

/** Parse `ffmpeg -list_devices true -f dshow -i dummy` output. */
export function parseDshowDevices(text) {
  const devices = []
  for (const line of String(text).split(/\r?\n/)) {
    if (line.includes('Alternative name')) continue
    const match = line.match(/"([^"]+)"\s+\((audio|video)\)/)
    if (match === null) continue
    const device = { name: match[1], kind: match[2] }
    if (!devices.some((entry) => entry.name === device.name && entry.kind === device.kind)) devices.push(device)
  }
  return devices
}

export function createCapture(settingsValue) {
  const devices = { at: 0, value: null }
  let pendingDevices = null

  async function listDevices() {
    if (process.platform !== 'win32') return { available: false, reason: 'platform-unsupported', devices: [] }
    if (devices.value !== null && Date.now() - devices.at < DEVICE_TTL_MS) return devices.value
    if (pendingDevices !== null) return pendingDevices
    pendingDevices = (async () => {
      const { error, stderr } = await execFileText(
        settingsValue.ffmpegPath,
        ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'],
        8000,
      )
      const text = stderr
      if (error !== null && error !== undefined && error.code === 'ENOENT') {
        return { available: false, reason: 'ffmpeg-missing', devices: [] }
      }
      const all = parseDshowDevices(text)
      return { available: true, devices: all.filter((entry) => entry.kind === 'audio'), all }
    })()
    try {
      const value = await pendingDevices
      devices.value = value
      devices.at = Date.now()
      return value
    } finally {
      pendingDevices = null
    }
  }

  function capture(deviceName, seconds) {
    if (process.platform !== 'win32') {
      return Promise.reject(new Error('Host 侧麦克风录制只在 Windows 上实现；其他平台请用浏览器「听」按钮。'))
    }
    const args = [
      '-hide_banner',
      '-nostdin',
      '-v',
      'error',
      '-f',
      'dshow',
      '-i',
      `audio=${deviceName}`,
      '-t',
      String(seconds),
      '-ac',
      '1',
      '-ar',
      '44100',
      '-f',
      's16le',
      '-',
    ]
    return new Promise((resolve, reject) => {
      let child
      try {
        child = spawn(settingsValue.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      } catch (error) {
        reject(new Error(`启动 ffmpeg 失败：${error?.message ?? error}`))
        return
      }
      const chunks = []
      let stderr = ''
      let settled = false
      const fail = (message) => {
        if (settled) return
        settled = true
        reject(new Error(message))
      }
      child.stdout.on('data', (chunk) => chunks.push(chunk))
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 8192) stderr += chunk.toString('utf8')
      })
      child.on('error', (error) => {
        if (error?.code === 'ENOENT') {
          fail('找不到 ffmpeg（ffmpegPath），没法录麦克风。')
          return
        }
        fail(`录麦克风失败：${error?.message ?? error}`)
      })
      child.on('close', (code) => {
        if (settled) return
        if (code !== 0) {
          const detail = stderr.trim().split(/\r?\n/).slice(-3).join('\n')
          fail(`录麦克风失败（ffmpeg 退出码 ${code}）。设备可能被别的程序占用。${detail === '' ? '' : `\n${detail}`}`)
          return
        }
        settled = true
        resolve(Buffer.concat(chunks))
      })
    })
  }

  return { listDevices, capture }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  const conf = settings(config)
  const frames = []
  const state = {
    recording: false,
    source: 'none',
    error: null,
    tempo: null,
    caps: {},
    startedAt: 0,
    updatedAt: 0,
    lastCapture: null,
  }
  const android = isAndroidRuntime()
  const bridge = createBridge({
    origin: conf.bridgeOrigin === '' ? undefined : conf.bridgeOrigin,
    token: conf.bridgeToken === '' ? undefined : conf.bridgeToken,
  })
  const androidNow = android ? createAndroidNowPlaying(bridge) : null
  const nowPlaying = android ? null : createNowPlaying()
  const readNow = (fresh = false) => (android ? androidNow.query(fresh) : nowPlaying.query(fresh))
  const capture = createCapture(conf)
  const analysis = { active: 0 }

  function isFfmpegMissing(error) {
    const message = String(error?.message ?? error)
    return /找不到 ffmpeg/.test(message) || (/ffmpeg|ffprobe/.test(message) && /ENOENT/.test(message))
  }

  /** Decode with the in-process decoders, then run the same DSP as a file. */
  async function analyzeWithDecoder(input, options = {}) {
    const decoded = await decodeAudioFile(input)
    const startSeconds = Math.max(0, finite(options.startSeconds, 0))
    const wanted = Math.max(1, finite(options.seconds, 180))
    const totalFrames = decoded.pcm.length / 2
    const startFrame = Math.min(totalFrames, Math.floor(startSeconds * decoded.sampleRate))
    const endFrame = Math.min(totalFrames, startFrame + Math.floor(wanted * decoded.sampleRate))
    const pcm = decoded.pcm.subarray(startFrame * 2, endFrame * 2)
    const { frames, frameRate, fineOnset, fineOnsetRate } = frameFeatures(pcm, {
      sampleRate: decoded.sampleRate,
      channels: 1,
    })
    const summary = summarizeFrames(frames, { frameRate, fineOnset, fineOnsetRate })
    return {
      source: 'file',
      input,
      name: basename(input),
      startSeconds: round(startFrame / decoded.sampleRate, 1),
      analyzedSeconds: round((endFrame - startFrame) / decoded.sampleRate, 1),
      media: {
        durationSeconds: round(decoded.durationSeconds, 1),
        formatName: decoded.formatName,
        formatLongName: decoded.formatName,
        codec: decoded.codec,
        sampleRate: decoded.sampleRate,
        channels: decoded.sourceChannels,
      },
      decoder: 'js',
      ...summary,
    }
  }

  async function analyzeSmart(input, options = {}) {
    try {
      return await analyzeInput(input, options)
    } catch (error) {
      if (!isFfmpegMissing(error)) throw error
      return analyzeWithDecoder(input, options)
    }
  }

  const push = (raw) => {
    const frame = normalizeFrame(raw)
    if (frame === undefined) return
    frames.push(frame)
    const cutoff = Date.now() - WINDOW_MS
    while (frames.length > MAX_FRAMES || (frames.length > 0 && frames[0].t < cutoff)) frames.shift()
  }

  function earSnapshot() {
    return {
      recording: state.recording,
      source: state.source,
      frames: frames.length,
      caps: state.caps,
    }
  }

  // Route registration: optional so the tools still work in a profile that has
  // no browser at all (headless runs).
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () =>
        webCtx.webServer.register({
          kind: 'exact',
          path: '/api/dsh-music-ear/ingest',
          handler: async (req, res) => {
            if (req.method !== 'POST') {
              res.statusCode = 405
              res.setHeader('Allow', 'POST')
              res.end()
              return
            }
            let payload
            try {
              payload = JSON.parse(await readBody(req))
            } catch {
              res.statusCode = 400
              res.end()
              return
            }
            if (typeof payload !== 'object' || payload === null) {
              res.statusCode = 400
              res.end()
              return
            }
            if (Array.isArray(payload.frames)) for (const frame of payload.frames.slice(0, 200)) push(frame)
            if (typeof payload.state === 'object' && payload.state !== null) {
              const next = payload.state
              if (typeof next.recording === 'boolean') {
                if (next.recording && !state.recording) state.startedAt = Date.now()
                if (!next.recording && state.recording) {
                  frames.length = 0
                  state.error = null
                  state.tempo = null
                }
                state.recording = next.recording
              }
              if (typeof next.source === 'string') state.source = next.source
              if (next.error === null || typeof next.error === 'string') state.error = next.error
              if (typeof next.tempo === 'object' && next.tempo !== null) state.tempo = next.tempo
              if (typeof next.caps === 'object' && next.caps !== null) state.caps = next.caps
              state.updatedAt = Date.now()
            }
            res.statusCode = 204
            res.end()
          },
        }),
      'music-ear ingest route',
    )

    webCtx.effect(
      () =>
        webCtx.webServer.register({
          kind: 'exact',
          path: '/api/dsh-music-ear/now',
          handler: async (req, res) => {
            if (req.method !== 'GET') {
              res.statusCode = 405
              res.setHeader('Allow', 'GET')
              res.end()
              return
            }
            const now = await readNow()
            res.setHeader('content-type', 'application/json')
            res.setHeader('cache-control', 'no-store')
            res.statusCode = 200
            res.end(JSON.stringify({ now, ear: earSnapshot() }))
          },
        }),
      'music-ear now route',
    )
  })

  ctx.effect(() => () => nowPlaying?.dispose(), 'music-ear now-playing reader')

  function registerTool(definition) {
    ctx.effect(() => ctx.tools.register(definition), `music-ear tool ${definition.name}`)
  }

  registerTool({
    name: 'music_ear_listen',
    description:
      "Summarize what the browser's ear picked up recently: loudness, spectral brightness, low/mid/high balance, onset rate, estimated tempo and key, pitch classes and a text spectrogram. Only has audio while the user has started capture in the bar under the composer (microphone or a shared tab). Pair it with music_ear_now.",
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        windowSeconds: {
          type: 'integer',
          minimum: 1,
          maximum: 60,
          description: 'How many recent seconds to summarize. Defaults to 20.',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const now = value?.now
        return [{ type: 'text', text: `${describe(value)}\n${describeNow(now)}` }]
      },
    },
    async execute(args) {
      const requested = typeof args?.windowSeconds === 'number' ? args.windowSeconds : 20
      const windowSeconds = Math.min(60, Math.max(1, Math.round(requested)))
      const now = await readNow()
      const value = summarize(frames, windowSeconds, state)
      value.now = now
      return toJson(value)
    },
  })

  registerTool({
    name: 'music_ear_now',
    description:
      'Read the system media session: which track is playing, the artist, the album, progress, playback state and the app it comes from. Uses Windows SMTC on desktop and the Android media session on DSH Mobile. Works without any microphone or system-audio capture, so it also follows music played into headphones. Use it when the user asks what song is on, or before guessing what a captured stretch is.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [
          {
            type: 'text',
            text: `${describeNow(value)}\n音乐之耳：${value?.ear?.recording ? `正在听（${value.ear.source}）` : '没在听'}`,
          },
        ]
      },
    },
    async execute() {
      const now = await readNow(true)
      return toJson({ ...now, ear: earSnapshot() })
    },
  })

  if (android) {
    registerTool({
      name: 'music_ear_android_capture',
      description:
        'Record a stretch of what OTHER apps are playing on this Android phone (AudioPlaybackCapture) and analyze it: loudness, tempo, key, timbre, pitch classes and a text spectrum. Android shows a MediaProjection consent dialog; the user must tap Start, and every call needs a fresh consent. The recording is a raw PCM file that the plugin deletes after analysis. Use it when the user says "listen to what is playing" on the phone; pair it with music_ear_now.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          seconds: {
            type: 'integer',
            minimum: 1,
            maximum: 120,
            description: 'Capture length in seconds. Defaults to 15.',
          },
          waitSeconds: {
            type: 'integer',
            minimum: 2,
            maximum: 60,
            description: 'How long to wait for the user to approve the system dialog. Defaults to 25.',
          },
        },
      },
      timeoutMs: 180_000,
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          const lines = [
            `Android 内录：${value.recordedSeconds}s · ${value.sampleRate}Hz ${value.channels}ch · ${value.bytes} 字节`,
            describeAnalysis(value),
          ]
          if (value.now !== undefined) lines.push(describeNow(value.now))
          if (value.silent) {
            lines.push(
              '几乎没录到声音：目标 App 可能设置了 allowAudioPlaybackCapture=false，或内容是 DRM 保护。换一个 App/视频再试，或让用户确认系统弹窗点的是「开始录制」。',
            )
          }
          if (value.kept === false) lines.push('（临时 PCM 已删除；要保留把 config.keepAndroidCaptures 设为 true）')
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args) {
        const seconds = typeof args?.seconds === 'number' ? args.seconds : 15
        const waitSeconds = typeof args?.waitSeconds === 'number' ? args.waitSeconds : 25
        const result = await runAndroidCapture(bridge, {
          seconds,
          waitSeconds,
          keep: conf.keepAndroidCaptures,
        })
        // Keep the analysis around so music_ear_review can review the same
        // capture without asking the user to approve another projection.
        state.lastCapture = { at: Date.now(), value: result }
        return toJson(result)
      },
    })
  }

  registerTool({
    name: 'music_ear_analyze',
    description:
      'Analyze an audio or video file (or an http(s) URL) directly with ffmpeg: duration, tags, loudness, tempo, key, timbre, low/mid/high balance, energy curve, coarse sections and a text spectrogram. Use it when the user points at a song file or asks how a specific track sounds; no microphone or browser capture is involved. Uses ffmpeg when available; without ffmpeg (Android), mp3/flac/wav are decoded in-process. Decoding stops at `seconds` (default 180, max configured).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Local file path or http(s) URL of the audio/video to analyze.' },
        seconds: {
          type: 'number',
          minimum: 1,
          maximum: 600,
          description:
            'How many seconds to decode from startSeconds. Defaults to config.defaultAnalyzeSeconds (180), so a long track may be analyzed partially.',
        },
        startSeconds: { type: 'number', minimum: 0, maximum: 36000, description: 'Skip this many seconds before decoding.' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const text = describeAnalysis(value)
        return [
          {
            type: 'text',
            text:
              value?.decoder === 'js'
                ? `${text}
（本次用内置 JS 解码：mp3/flac/wav；m4a/aac/加密格式需转格式或桌面 ffmpeg）`
                : text,
          },
        ]
      },
    },
    async execute(args) {
      const input = typeof args?.path === 'string' ? args.path.trim() : ''
      if (input === '') throw new Error('path 不能为空：给一个音频/视频文件路径或 http(s) 地址。')
      const isUrl = /^https?:\/\//i.test(input)
      if (!isUrl && !existsSync(input)) {
        throw new Error(`文件不存在：${input}。Windows 路径里的反斜杠保持原样即可；如果路径有空格，整串作为 path 传进来。`)
      }
      const startSeconds = Math.max(0, finite(args?.startSeconds, 0))
      const requested = finite(args?.seconds, 0)
      const seconds = Math.min(
        conf.maxAnalyzeSeconds,
        requested > 0 ? requested : conf.defaultAnalyzeSeconds,
      )
      if (analysis.active >= 2) {
        throw new Error('已经有两段音频在分析了，等它们跑完再试（一次分析几十秒的音频通常 1–3 秒就结束）。')
      }
      analysis.active += 1
      try {
        return toJson(
          await analyzeSmart(input, {
            ffmpegPath: conf.ffmpegPath,
            ffprobePath: conf.ffprobePath,
            startSeconds,
            seconds,
          }),
        )
      } finally {
        analysis.active -= 1
      }
    },
  })

  registerTool({
    name: 'music_ear_inputs',
    description:
      'List what the ear can capture with: on Windows the microphones and ffmpeg; on Android (DSH Mobile) the capability bridge and the AudioPlaybackCapture switch. Use it when a listen attempt produced no sound and the source needs checking.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        if (value.platform === 'android') {
          const cap = value.androidCapture ?? {}
          const lines = [
            `平台：Android（DSH Mobile） · 能力桥 ${value.bridge?.origin ?? ''}（token ${value.bridge?.token === 'present' ? '已注入' : '缺失'}）`,
            `Android 内录：${cap.available ? '已开启（每次仍需系统弹窗授权）' : '未开启'}`,
            `授权状态：${cap.permissionPending ? '已拿到，可以直接开始' : '未拿到，调用 music_ear_android_capture 会拉起系统弹窗'}`,
            `录屏占用：${cap.recording ? '正在录屏（一次授权只能起一个投影）' : '没有在录'}`,
            `ffmpeg：${value.ffmpegAvailable ? '可用' : '找不到（不影响内录；文件分析会用内置解码）'}`,
            `内置解码：mp3 / flac / wav（m4a/aac/加密格式不支持）`,
            `浏览器采集：麦克风 ${value.browser?.mic ? '可用' : '不可用'}，标签页/系统内录 ${value.browser?.systemAudio ? '可用' : '不可用'}`,
          ]
          if (cap.available !== true) {
            if (cap.reason === 'capability-disabled') lines.push('去「设置 → 权限中心 → 屏幕录制」打开开关。')
            else lines.push(`原因：${cap.reason ?? '未知'}${cap.detail ? `（${cap.detail}）` : ''}`)
          }
          lines.push('内录会把所有媒体音频（其他 App + 本 App）混在一起录，最长 120 秒/次，每次都要用户点系统弹窗。')
          return [{ type: 'text', text: lines.join('\n') }]
        }
        const lines = [
          `ffmpeg：${value.ffmpegPath}（${value.ffmpegAvailable ? '可用' : '找不到；mp3/flac/wav 会用内置解码'}）`,
          `浏览器采集：麦克风 ${value.browser?.mic ? '可用' : '不可用'}，标签页/系统内录 ${value.browser?.systemAudio ? '可用' : '不可用'}`,
          `浏览器当前：${value.ear.recording ? `正在采集（${value.ear.source}）` : '没在采集'}`,
        ]
        if (value.devicesError !== undefined) lines.push(`输入设备：${value.devicesError}`)
        else if (value.devices.length === 0) lines.push('输入设备：没有找到麦克风')
        else {
          lines.push(`输入设备（${value.devices.length}）：`)
          for (const device of value.devices) lines.push(`  ${device.selected ? '→ ' : '  '}${device.name}`)
        }
        lines.push(
          `Host 侧录音：${value.allowMicRecording ? `可用（最长 ${value.maxRecordSeconds}s）` : '已关闭（config.allowMicRecording）'}`,
        )
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute() {
      if (android) {
        const [status, media, ffmpeg] = await Promise.all([
          readAndroidCaptureStatus(bridge),
          bridge.get('/dev/media'),
          execFileText(conf.ffmpegPath, ['-version'], 5000),
        ])
        return toJson({
          platform: 'android',
          bridge: { origin: bridge.origin, token: bridge.token === '' ? 'missing' : 'present' },
          androidCapture: status,
          nowPlaying:
            media.status === 200
              ? normalizeAndroidMedia(media.payload)
              : { available: false, reason: media.status === 403 ? 'capability-disabled' : `http-${media.status}` },
          ffmpegAvailable: ffmpeg.error === null || ffmpeg.error === undefined,
          jsDecoder: { mp3: true, flac: true, wav: true, m4a: false },
          browser: state.caps,
          ear: earSnapshot(),
        })
      }
      const [devicesInfo, ffmpeg] = await Promise.all([
        capture.listDevices(),
        execFileText(conf.ffmpegPath, ['-version'], 5000),
      ])
      const wanted = conf.micDevice
      const devices = (devicesInfo.devices ?? []).map((device) => ({
        name: device.name,
        selected: wanted !== '' ? device.name === wanted : false,
      }))
      return toJson({
        platform: process.platform,
        ffmpegPath: conf.ffmpegPath,
        ffmpegAvailable: ffmpeg.error === null || ffmpeg.error === undefined,
        jsDecoder: { mp3: true, flac: true, wav: true, m4a: false },
        devices,
        devicesError:
          devicesInfo.available === true
            ? undefined
            : devicesInfo.reason === 'ffmpeg-missing'
              ? 'ffmpeg 找不到，列不出设备'
              : '这个平台不支持 Host 侧设备枚举',
        allowMicRecording: conf.allowMicRecording,
        maxRecordSeconds: conf.maxRecordSeconds,
        micDevice: wanted === '' ? undefined : wanted,
        browser: state.caps,
        ear: earSnapshot(),
      })
    },
  })

  registerTool({
    name: 'music_ear_record',
    description:
      'Record N seconds from the computer microphone on the Host and analyze it: loudness, tempo, key, timbre, pitch classes, spectrum. Use it when the user asks the agent to listen to music coming out of speakers; warn them that headphones make the microphone hear nothing, and that the room is recorded. Prefer music_ear_analyze for a file.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        seconds: {
          type: 'integer',
          minimum: 1,
          maximum: 120,
          description: 'Recording length in seconds. Defaults to 8; capped by config.maxRecordSeconds.',
        },
        device: { type: 'string', description: 'Exact microphone name from music_ear_inputs. Omit for the configured/default one.' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const lines = [
          `麦克风录音：${value.device} · ${value.recordedSeconds}s`,
          describeAnalysis({
            ...value,
            name: value.device,
            startSeconds: 0,
            analyzedSeconds: value.recordedSeconds,
            media: { durationSeconds: value.recordedSeconds },
          }),
        ]
        if (value.silent) {
          lines.push('几乎没录到声音：戴耳机时麦克风听不到音乐，或者麦克风静音/选错了设备。')
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      if (android) {
        throw new Error('Android 上没有 dshow 麦克风录制。麦克风请用浏览器收听栏的「听」；系统音频用 music_ear_android_capture。')
      }
      if (!conf.allowMicRecording) throw new Error('Host 侧录音被关掉了（config.allowMicRecording=false）。')
      const requested = typeof args?.seconds === 'number' ? args.seconds : 8
      const seconds = Math.max(1, Math.min(conf.maxRecordSeconds, Math.round(requested)))
      const devicesInfo = await capture.listDevices()
      if (devicesInfo.available !== true) {
        throw new Error(
          devicesInfo.reason === 'ffmpeg-missing'
            ? '找不到 ffmpeg，没法录麦克风。装 ffmpeg 或设置 config.ffmpegPath。'
            : '这个平台不支持 Host 侧麦克风录制。',
        )
      }
      const wanted = (typeof args?.device === 'string' && args.device.trim() !== '') ? args.device.trim() : conf.micDevice
      const chosen =
        wanted !== ''
          ? devicesInfo.devices.find((device) => device.name === wanted)
          : devicesInfo.devices[0]
      if (chosen === undefined) {
        const names = devicesInfo.devices.map((device) => device.name).join('、')
        throw new Error(
          wanted === ''
            ? '没找到麦克风。用 music_ear_inputs 看看设备列表，或在 config.micDevice 里指定。'
            : `没有叫「${wanted}」的麦克风。可用：${names === '' ? '（无）' : names}`,
        )
      }
      const pcm = await capture.capture(chosen.name, seconds)
      const { frames: captured, frameRate, fineOnset, fineOnsetRate } = frameFeatures(pcm, {
        sampleRate: 44100,
        channels: 1,
      })
      const value = summarizeFrames(captured, { frameRate, fineOnset, fineOnsetRate })
      return toJson({
        source: 'microphone',
        device: chosen.name,
        recordedSeconds: round(captured.length / frameRate, 1),
        startSeconds: 0,
        analyzedSeconds: round(captured.length / frameRate, 1),
        ...value,
        silent: value.loudness.mean < -45 || value.frames === 0,
        now: await readNow(),
      })
    },
  })

  registerTool({
    name: 'music_ear_lyrics',
    description:
      'Look up the lyrics of a track: a local .lrc/.txt next to the audio file wins, otherwise LRCLIB (free, no API key) is searched by title/artist. With no args it uses the current media session. Use it before writing a review, or when the user asks what the song says. Covers/unknown tracks may miss; pass the original title/artist explicitly.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: 'Track title; for a cover you can pass the ORIGINAL title.' },
        artist: { type: 'string', description: 'Artist; for a cover you can pass the original artist.' },
        album: { type: 'string', description: 'Optional album.' },
        duration: { type: 'number', description: 'Track duration in seconds (helps pick the right match).' },
        path: { type: 'string', description: 'Optional audio file (looks for a sibling .lrc/.txt) or a .lrc/.txt file directly.' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const lines = [describeLyrics(value)]
        if (value?.found === true) {
          lines.push('')
          const preview = String(value.plainLyrics ?? '').split(/\r?\n/).filter(Boolean)
          for (const line of preview.slice(0, 8)) lines.push(`  ${line}`)
          if (preview.length > 8) lines.push(`  …（共 ${preview.length} 行；完整文本在返回值的 plainLyrics）`)
          if (Array.isArray(value.syncedLines) && value.syncedLines.length > 0) lines.push('（带时间轴，可按时间戳引用）')
        } else {
          lines.push('提示：把同名 .lrc 放在音频旁边，或传 title/artist（翻唱建议传原曲信息）。')
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const path = typeof args?.path === 'string' ? args.path.trim() : ''
      let title = typeof args?.title === 'string' && args.title.trim() !== '' ? args.title.trim() : undefined
      let artist = typeof args?.artist === 'string' && args.artist.trim() !== '' ? args.artist.trim() : undefined
      let album = typeof args?.album === 'string' && args.album.trim() !== '' ? args.album.trim() : undefined
      let duration = typeof args?.duration === 'number' ? args.duration : undefined
      if (path === '' && title === undefined) {
        const now = await readNow()
        title = now?.title
        artist = now?.artist
        album = now?.album
        duration = now?.durationMs === undefined ? undefined : Number(now.durationMs) / 1000
      }
      if (title === undefined && path !== '') title = basename(path, extname(path))
      return toJson(await fetchLyrics({ title, artist, album, duration, path }))
    },
  })

  registerTool({
    name: 'music_ear_review',
    description:
      "Assemble a review brief for a track from measured audio + lyrics + optional CixiSound output: identity, evidence, uncertainties, a scoring rubric, and an explicit do-not-claim list. It does NOT write the review; the agent writes it from this packet. Use music_ear_analyze (file) or music_ear_android_capture (phone) first, then this; pass soundReport with CixiSound's text on desktop.",
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Audio/video file to analyze for evidence. Omit to use the last Android capture or live frames.' },
        seconds: { type: 'number', minimum: 1, maximum: 600, description: 'How much of the file to analyze. Defaults to config.defaultAnalyzeSeconds.' },
        focus: {
          type: 'string',
          enum: ['overall', 'production', 'vocal', 'lyrics', 'arrangement', 'composition', 'impact'],
          description: 'Which rubric dimension to put first. Default overall.',
        },
        audience: { type: 'string', description: 'Who the review is for (e.g. the singer, a playlist, a forum).' },
        language: { type: 'string', description: 'Output language, default zh.' },
        soundReport: { type: 'string', description: 'Optional text from CixiSound sound_read/sound_structure (desktop). Only parsed for BPM/key/vocal range/chord reliability.' },
        title: { type: 'string', description: 'Override the track title (useful for a cover: pass the original title so lyrics can be found).' },
        artist: { type: 'string', description: 'Override the artist (original artist for a cover).' },
        album: { type: 'string', description: 'Override the album.' },
        duration: { type: 'number', description: 'Override the duration in seconds (helps the lyrics match).' },
        useLastCapture: { type: 'boolean', description: 'Android: use the most recent music_ear_android_capture (within 15 minutes). Default true.' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: renderReviewPacket(value) }]
      },
    },
    timeoutMs: 300_000,
    async execute(args) {
      const path = typeof args?.path === 'string' ? args.path.trim() : ''
      let summary
      let analysisError
      if (path !== '') {
        const requested = finite(args?.seconds, 0)
        const seconds = Math.min(conf.maxAnalyzeSeconds, requested > 0 ? requested : conf.defaultAnalyzeSeconds)
        if (analysis.active >= 2) throw new Error('已经有两段音频在分析了，等它们跑完再试。')
        analysis.active += 1
        try {
          summary = await analyzeSmart(path, {
            ffmpegPath: conf.ffmpegPath,
            ffprobePath: conf.ffprobePath,
            seconds,
          })
        } catch (error) {
          analysisError = String(error?.message ?? error)
        } finally {
          analysis.active -= 1
        }
      }
      if (summary === undefined && android && args?.useLastCapture !== false && state.lastCapture !== null) {
        if (Date.now() - state.lastCapture.at <= 15 * 60 * 1000) summary = state.lastCapture.value
      }
      if (summary === undefined && state.recording && frames.length > 0) {
        const live = summarize(frames, 60, state)
        summary = {
          ...live,
          source: 'live',
          name: 'live',
          analyzedSeconds: live.coveredSeconds,
          media: { durationSeconds: live.coveredSeconds },
        }
      }

      let now = await readNow()
      if (args?.title !== undefined || args?.artist !== undefined || args?.album !== undefined) {
        now = {
          ...(now ?? {}),
          title: args.title ?? now?.title,
          artist: args.artist ?? now?.artist,
          album: args.album ?? now?.album,
        }
      }
      const fileTitle = path === '' ? undefined : basename(path, extname(path))
      const title = args?.title ?? summary?.tags?.title ?? now?.title ?? fileTitle
      const artist = args?.artist ?? summary?.tags?.artist ?? now?.artist
      const album = args?.album ?? summary?.tags?.album ?? now?.album
      const duration =
        typeof args?.duration === 'number'
          ? args.duration
          : summary?.media?.durationSeconds ?? (now?.durationMs === undefined ? undefined : Number(now.durationMs) / 1000)
      let lyrics
      try {
        lyrics = await fetchLyrics({ title, artist, album, duration, path })
      } catch (error) {
        lyrics = { found: false, reason: 'lookup-failed', detail: String(error?.message ?? error) }
      }

      const focusAlias = {
        mix: 'production',
        production: 'production',
        vocal: 'vocal',
        lyrics: 'lyrics',
        arrangement: 'arrangement',
        composition: 'composition',
        impact: 'impact',
      }
      const focus = focusAlias[args?.focus] ?? undefined
      const packet = buildReviewPacket({
        analysis: summary ?? null,
        now,
        lyrics,
        soundReport: typeof args?.soundReport === 'string' ? args.soundReport : undefined,
        focus,
        audience: args?.audience,
        language: args?.language,
      })
      if (args?.title !== undefined) packet.identity.title = args.title
      if (args?.artist !== undefined) packet.identity.artist = args.artist
      if (args?.album !== undefined) packet.identity.album = args.album
      if (analysisError !== undefined) {
        packet.uncertainties.push(`音频分析失败：${analysisError}`)
        packet.doNotClaim.push('没有音频证据，不要评价音色、混音、人声、节奏或结构。')
      }
      if (summary === undefined && analysisError === undefined) {
        packet.uncertainties.push('没有可用的音频证据：先 music_ear_analyze（文件）或 music_ear_android_capture（手机）再评价。')
      }
      return toJson(packet)
    },
  })
}
