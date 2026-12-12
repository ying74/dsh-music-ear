/**
 * Host-side audio analysis.
 *
 * The Client half already sends compact feature frames for live capture. This
 * module is the other half of the ear: it decodes an audio file (or a stream
 * URL) with ffmpeg, computes the same kind of features from the real samples,
 * and summarizes them into something an agent can talk about.
 *
 * Everything here is dependency-free: the FFT, the pitch-class projection, the
 * Krumhansl-Schmuckler key fit and the onset-autocorrelation tempo estimate are
 * plain arithmetic. ffmpeg is only used as a decoder; if it is missing the
 * error says so instead of pretending the file is silent.
 */
import { spawn } from 'node:child_process'
import { clamp01, finite, formatClock, mean, round } from './util.js'

const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
const BAND_EDGES = [40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 16000]
const SPEC_BANDS = BAND_EDGES.length - 1
const RAMP = [' ', '·', '░', '▒', '▓', '█']
const ENERGY_RAMP = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█']
const DEFAULT_SAMPLE_RATE = 44100
const FFT_SIZE = 4096
const HOP_SIZE = 2048
const MAX_FRAMES = 30_000
const MAX_PCM_SECONDS = 900

/** Krumhansl-Schmuckler key profiles, one weight per pitch class. */
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

function ffmpegFailure(error, stderr, fallbackPath) {
  if (error?.code === 'ENOENT') {
    return new Error(
      `找不到 ffmpeg（${fallbackPath}）。装一份 ffmpeg 并放进 PATH，或在本插件的 config 里把 ffmpegPath 指到 ffmpeg.exe。`,
    )
  }
  const detail = String(stderr ?? '').trim().split(/\r?\n/).slice(-4).join('\n')
  return new Error(`ffmpeg 解码失败：${error?.message ?? 'unknown error'}${detail === '' ? '' : `\n${detail}`}`)
}

/**
 * Decode any input ffmpeg can read into mono 16-bit PCM.
 *
 * `seconds` is a hard cap (the decoder is killed past it), so a 3-hour mix
 * cannot balloon the engine's memory. `startSeconds` seeks before decoding.
 */
export function decodePcm(input, options = {}) {
  const ffmpeg = options.ffmpegPath ?? 'ffmpeg'
  const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE
  const channels = options.channels ?? 1
  const startSeconds = Math.max(0, finite(options.startSeconds, 0))
  const seconds = Math.min(MAX_PCM_SECONDS, Math.max(0.5, finite(options.seconds, 180)))
  const maxBytes = Math.ceil(sampleRate * channels * 2 * (seconds + 2))

  const args = ['-hide_banner', '-nostdin', '-v', 'error']
  if (startSeconds > 0) args.push('-ss', String(startSeconds))
  args.push('-i', input, '-t', String(seconds), '-vn', '-ac', String(channels), '-ar', String(sampleRate), '-f', 's16le', '-')

  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      reject(ffmpegFailure(error, '', ffmpeg))
      return
    }
    const chunks = []
    let size = 0
    let stderr = ''
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    child.stdout.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        try {
          child.kill()
        } catch {
          // already gone
        }
        fail(new Error(`解码出的音频超过上限（${Math.round(maxBytes / 1024 / 1024)} MB），请用 seconds 只取一段。`))
        return
      }
      chunks.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => fail(ffmpegFailure(error, stderr, ffmpeg)))
    child.on('close', (code) => {
      if (settled) return
      if (code !== 0) {
        fail(ffmpegFailure({ message: `退出码 ${code}` }, stderr, ffmpeg))
        return
      }
      settled = true
      resolve({ pcm: Buffer.concat(chunks), sampleRate, channels })
    })
  })
}

/** Read container/tag metadata. Never fatal: an unreadable tag is just absent. */
export function probeMedia(input, options = {}) {
  const ffprobe = options.ffprobePath ?? 'ffprobe'
  const timeoutMs = options.timeoutMs ?? 15000
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', input], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch {
      resolve(undefined)
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // already gone
      }
      finish(undefined)
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += chunk
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += chunk
    })
    child.on('error', () => {
      clearTimeout(timer)
      finish(undefined)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        finish(undefined)
        return
      }
      try {
        const parsed = JSON.parse(stdout)
        const stream = (parsed.streams ?? []).find((entry) => entry.codec_type === 'audio')
        const format = parsed.format ?? {}
        const tags = { ...(format.tags ?? {}), ...(stream?.tags ?? {}) }
        const lower = {}
        for (const [key, value] of Object.entries(tags)) lower[key.toLowerCase()] = value
        const durationSeconds = finite(Number(format.duration), 0) || finite(Number(stream?.duration), 0) || 0
        finish({
          formatName: format.format_name,
          formatLongName: format.format_long_name,
          durationSeconds: round(durationSeconds, 1),
          bitrateKbps: format.bit_rate === undefined ? undefined : round(Number(format.bit_rate) / 1000),
          codec: stream?.codec_name,
          sampleRate: stream?.sample_rate === undefined ? undefined : Number(stream.sample_rate),
          channels: stream?.channels,
          title: lower.title,
          artist: lower.artist ?? lower.album_artist ?? lower.albumartist,
          album: lower.album,
          date: lower.date ?? lower.year,
          genre: lower.genre,
          comment: lower.comment,
        })
      } catch {
        finish(undefined)
      }
    })
  })
}

// ---------------------------------------------------------------------------
// FFT and per-frame features
// ---------------------------------------------------------------------------

function fft(re, im) {
  const size = re.length
  for (let i = 1, j = 0; i < size; i += 1) {
    let bit = size >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const tr = re[i]
      re[i] = re[j]
      re[j] = tr
      const ti = im[i]
      im[i] = im[j]
      im[j] = ti
    }
  }
  for (let len = 2; len <= size; len <<= 1) {
    const angle = (-2 * Math.PI) / len
    const stepRe = Math.cos(angle)
    const stepIm = Math.sin(angle)
    const half = len >> 1
    for (let start = 0; start < size; start += len) {
      let curRe = 1
      let curIm = 0
      for (let k = 0; k < half; k += 1) {
        const aRe = re[start + k]
        const aIm = im[start + k]
        const bRe = re[start + k + half] * curRe - im[start + k + half] * curIm
        const bIm = re[start + k + half] * curIm + im[start + k + half] * curRe
        re[start + k] = aRe + bRe
        im[start + k] = aIm + bIm
        re[start + k + half] = aRe - bRe
        im[start + k + half] = aIm - bIm
        const nextRe = curRe * stepRe - curIm * stepIm
        curIm = curRe * stepIm + curIm * stepRe
        curRe = nextRe
      }
    }
  }
}

export function hannWindow(size) {
  const window = new Float32Array(size)
  for (let index = 0; index < size; index += 1) {
    window[index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / (size - 1))
  }
  return window
}

function bandOfHz(hz) {
  if (hz < BAND_EDGES[0] || hz >= BAND_EDGES[BAND_EDGES.length - 1]) return -1
  for (let band = 0; band < SPEC_BANDS; band += 1) {
    if (hz < BAND_EDGES[band + 1]) return band
  }
  return SPEC_BANDS - 1
}

/**
 * Split PCM into analysis frames and derive one feature vector per frame.
 *
 * A frame is ~93 ms (4096 samples at 44.1 kHz) with a 46 ms hop, which gives a
 * 21.5 Hz onset envelope: fast enough for tempo, cheap enough to decode a whole
 * song in a couple of seconds.
 */
export function frameFeatures(pcm, options = {}) {
  const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE
  const channels = options.channels ?? 1
  const frameSize = options.frameSize ?? FFT_SIZE
  const hopSize = options.hopSize ?? HOP_SIZE
  const totalSamples = Math.floor(pcm.length / (2 * channels))
  if (totalSamples < frameSize) return { frames: [], frameRate: sampleRate / hopSize, sampleRate }

  const window = hannWindow(frameSize)
  const re = new Float64Array(frameSize)
  const im = new Float64Array(frameSize)
  const bins = frameSize / 2
  const hzPerBin = sampleRate / frameSize
  const chromaBin = new Int8Array(bins)
  const specBand = new Int8Array(bins)
  for (let bin = 1; bin < bins; bin += 1) {
    const hz = bin * hzPerBin
    specBand[bin] = bandOfHz(hz)
    if (hz >= 55 && hz <= 5000) {
      const midi = 69 + 12 * Math.log2(hz / 440)
      chromaBin[bin] = ((Math.round(midi) % 12) + 12) % 12
    } else {
      chromaBin[bin] = -1
    }
  }

  const frames = []
  const previous = new Float32Array(bins)
  const frameSeconds = hopSize / sampleRate
  for (let offset = 0; offset + frameSize <= totalSamples; offset += hopSize) {
    let energy = 0
    for (let index = 0; index < frameSize; index += 1) {
      const sample = pcm.readInt16LE((offset + index) * 2 * channels) / 32768
      energy += sample * sample
      re[index] = sample * window[index]
      im[index] = 0
    }
    const rms = Math.sqrt(energy / frameSize)
    fft(re, im)

    const chroma = new Array(12).fill(0)
    const spec = new Array(SPEC_BANDS).fill(0)
    let total = 0
    let weighted = 0
    let low = 0
    let mid = 0
    let high = 0
    let flux = 0
    let logSum = 0
    let toneSum = 0
    let toneCount = 0
    const magnitudes = new Float32Array(bins)
    for (let bin = 1; bin < bins; bin += 1) {
      const hz = bin * hzPerBin
      if (hz > 16000) {
        magnitudes[bin] = 0
        continue
      }
      const magnitude = Math.hypot(re[bin], im[bin])
      magnitudes[bin] = magnitude
      const delta = magnitude - previous[bin]
      if (delta > 0) flux += delta
      if (hz < 40) continue
      total += magnitude
      weighted += hz * magnitude
      const band = specBand[bin]
      if (band >= 0) spec[band] += magnitude
      if (hz < 250) low += magnitude
      else if (hz < 2000) mid += magnitude
      else if (hz < 8000) high += magnitude
      if (hz >= 200 && hz <= 8000) {
        logSum += Math.log(magnitude + 1e-12)
        toneSum += magnitude
        toneCount += 1
      }
      const pitchClass = chromaBin[bin]
      if (pitchClass >= 0) chroma[pitchClass] += magnitude
    }
    previous.set(magnitudes)

    let accumulated = 0
    let rolloff = 0
    for (let bin = 1; bin < bins; bin += 1) {
      accumulated += magnitudes[bin]
      if (accumulated >= total * 0.85) {
        rolloff = bin * hzPerBin
        break
      }
    }

    let specPeak = 0
    for (const value of spec) if (value > specPeak) specPeak = value
    const specNormalized = spec.map((value) => (specPeak > 0 ? Math.sqrt(clamp01(value / specPeak)) : 0))

    const bandTotal = low + mid + high
    const arithmetic = toneCount > 0 ? toneSum / toneCount : 0
    const geometric = toneCount > 0 ? Math.exp(logSum / toneCount) : 0
    const flatness = arithmetic > 0 ? geometric / arithmetic : 0
    frames.push({
      t: round(offset / sampleRate, 3),
      rms: rawDbfs(rms),
      centroid: total > 0 ? weighted / total : 0,
      flux: total > 0 ? flux / total : 0,
      low: bandTotal > 0 ? low / bandTotal : 0,
      mid: bandTotal > 0 ? mid / bandTotal : 0,
      high: bandTotal > 0 ? high / bandTotal : 0,
      flatness: clamp01(flatness),
      rolloff,
      chroma,
      spec: specNormalized,
    })
  }

  // Tempo wants finer timing than one frame per 46 ms: at 21.5 frames/s the
  // best lag for 120 BPM is 10.77, so the naive reading is 117. A second RMS
  // pass at a 5.8 ms hop gives a 172 Hz onset envelope for a fraction of the
  // cost of a full FFT, and the interval estimate then lands on the beat.
  const fineHop = options.fineHopSize ?? 256
  const fineWindow = options.fineWindowSize ?? 1024
  const fineOnset = []
  let previousDb = -120
  for (let offset = 0; offset + fineWindow <= totalSamples; offset += fineHop) {
    let energy = 0
    for (let index = 0; index < fineWindow; index += 1) {
      const sample = pcm.readInt16LE((offset + index) * 2 * channels) / 32768
      energy += sample * sample
    }
    const db = 10 * Math.log10(energy / fineWindow + 1e-12)
    const delta = db - previousDb
    fineOnset.push(delta > 0 ? Math.min(delta, 30) : 0)
    previousDb = db
  }
  return {
    frames,
    frameRate: 1 / frameSeconds,
    sampleRate,
    fineOnset,
    fineOnsetRate: sampleRate / fineHop,
  }
}

function rawDbfs(rms) {
  return 20 * Math.log10(rms + 1e-9)
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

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

/** Best-fitting key from a summed chroma vector, with a confidence gap. */
export function estimateKey(chroma) {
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
    confidence: round(clamp01((best.score - second.score) * 4), 2),
    notes: topNotes(chroma).map((entry) => ({ note: entry.note, share: round(entry.share, 2) })),
  }
}

/**
 * Tempo by normalized autocorrelation of the onset envelope.
 *
 * The raw argmax over lags favours half-time (every other beat), so each
 * candidate is weighted by a broad prior centred near 110 BPM; 60/120/180 still
 * all stay reachable, which is what `confidence` is there to expose.
 */
export function estimateTempo(onset, frameRate) {
  if (!Array.isArray(onset) || onset.length < 64) return null
  const average = mean(onset)
  const signal = onset.map((value) => value - average)
  const minLag = Math.max(2, Math.round((frameRate * 60) / 240))
  const maxLag = Math.min(signal.length - 8, Math.round((frameRate * 60) / 40))
  if (maxLag <= minLag) return null
  const scores = []
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let numerator = 0
    let left = 0
    let right = 0
    for (let index = lag; index < signal.length; index += 1) {
      numerator += signal[index] * signal[index - lag]
      left += signal[index] * signal[index]
      right += signal[index - lag] * signal[index - lag]
    }
    const denominator = Math.sqrt(left * right)
    const correlation = denominator > 0 ? numerator / denominator : 0
    const bpm = (60 * frameRate) / lag
    // Broad log-normal prior: strong enough to stop the autocorrelation from
    // locking onto a 2×/4× multiple at 220+ BPM, soft enough that genuinely
    // fast tracks (150–170) still beat their half-time reading.
    const prior = Math.max(0.5, Math.exp(-0.5 * (Math.log2(bpm / 120) / 1.1) ** 2))
    scores.push({ lag, bpm, correlation, weighted: correlation * prior })
  }
  scores.sort((a, b) => b.weighted - a.weighted)
  const best = scores[0]
  if (best.correlation <= 0.02) return null
  const rawMean = mean(scores.map((entry) => entry.correlation))

  // Integer lags quantize tempo coarsely (21.5 frames/s means 117 or 129 BPM
  // around 120). Refine the winning lag on a fractional grid first.
  const correlationAt = (lagFloat) => {
    let numerator = 0
    let left = 0
    let right = 0
    for (let index = Math.ceil(lagFloat); index < signal.length; index += 1) {
      const position = index - lagFloat
      const low = Math.floor(position)
      const fraction = position - low
      const shifted = low < 0 ? 0 : signal[low] * (1 - fraction) + (signal[low + 1] ?? signal[low]) * fraction
      numerator += signal[index] * shifted
      left += signal[index] * signal[index]
      right += shifted * shifted
    }
    const denominator = Math.sqrt(left * right)
    return denominator > 0 ? numerator / denominator : 0
  }
  let refined = best.lag
  let refinedScore = best.correlation
  let refinedWeighted = best.weighted
  const priorAt = (bpmValue) => Math.max(0.5, Math.exp(-0.5 * (Math.log2(bpmValue / 120) / 1.1) ** 2))
  // The best integer lag may be the half-time reading: check its half and
  // double on the same fractional grid, since a click every 0.375 s also
  // correlates at 0.75 s and the prior alone cannot always break the tie.
  for (const base of [best.lag / 2, best.lag, best.lag * 2]) {
    if (!(base >= minLag - 1 && base <= maxLag + 1)) continue
    for (let lagFloat = base - 0.8; lagFloat <= base + 0.8; lagFloat += 0.02) {
      const score = correlationAt(lagFloat)
      const weighted = score * priorAt((60 * frameRate) / lagFloat)
      if (weighted > refinedWeighted) {
        refinedWeighted = weighted
        refinedScore = score
        refined = lagFloat
      }
    }
  }

  let bpm = (60 * frameRate) / refined

  // Even the fractional lag can land between two onset peaks. Onset-peak
  // spacings (with parabolic sub-sample interpolation) give the cleanest
  // answer, so when they agree with the autocorrelation reading, use them.
  const peakTimes = []
  if (onset.length >= 16) {
    const level = mean(onset)
    const deviation = Math.sqrt(mean(onset.map((value) => (value - level) ** 2)))
    const threshold = level + deviation * 0.4
    for (let index = 1; index < onset.length - 1; index += 1) {
      if (onset[index] < threshold) continue
      if (!(onset[index] >= onset[index - 1] && onset[index] > onset[index + 1])) continue
      const left = onset[index - 1]
      const right = onset[index + 1]
      const denominator = left - 2 * onset[index] + right
      const shift = denominator === 0 ? 0 : (0.5 * (left - right)) / denominator
      peakTimes.push((index + shift) / frameRate)
    }
  }
  if (peakTimes.length >= 8) {
    const roughPeriod = 60 / bpm
    const intervals = []
    for (let index = 1; index < peakTimes.length; index += 1) {
      const gap = peakTimes[index] - peakTimes[index - 1]
      if (gap >= roughPeriod * 0.4 && gap <= roughPeriod * 2.2) intervals.push(gap)
    }
    if (intervals.length >= 6) {
      const median = percentile(intervals, 0.5)
      if (median > 0) {
        let candidate = 60 / median
        while (candidate > 200) candidate /= 2
        while (candidate < 50) candidate *= 2
        const ratio = Math.abs(Math.log2(candidate / bpm))
        const candidateScore = correlationAt((60 * frameRate) / candidate)
        // Accept the peak spacing outright when it agrees, and accept the
        // double-time reading when the autocorrelation supports it too — that
        // is how a 160 BPM click train beats its correct-looking 80 BPM half.
        if (ratio < 0.12 || (candidate <= 180 && ratio < 1.15 && candidateScore >= refinedScore * 0.85)) {
          bpm = candidate
          refinedScore = candidateScore
        }
      }
    }
  }
  while (bpm > 200) bpm /= 2
  while (bpm < 50) bpm *= 2
  return {
    bpm: Math.round(bpm),
    confidence: round(clamp01((refinedScore - rawMean) / 0.45), 2),
    periodSeconds: round(60 / bpm, 3),
  }
}

function percentile(values, fraction) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = clamp01(fraction) * (sorted.length - 1)
  const low = Math.floor(index)
  const high = Math.ceil(index)
  if (low === high) return sorted[low]
  return sorted[low] + (sorted[high] - sorted[low]) * (index - low)
}

/** Text spectrogram: bands high→low, one column per time bucket. */
export function spectrumRows(frames, columns = 48) {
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

/** Coarse loudness curve, one glyph per bucket of the analysed stretch. */
export function energyCurve(frames, columns = 48) {
  if (frames.length < 4) return ''
  const levels = frames.map((frame) => frame.rms)
  const low = percentile(levels, 0.05)
  const high = percentile(levels, 0.95)
  const span = Math.max(1, high - low)
  const bucket = Math.max(1, Math.ceil(frames.length / columns))
  let text = ''
  for (let start = 0; start < frames.length; start += bucket) {
    let sum = 0
    let count = 0
    for (let index = start; index < Math.min(start + bucket, frames.length); index += 1) {
      sum += frames[index].rms
      count += 1
    }
    const level = clamp01((sum / Math.max(count, 1) - low) / span)
    text += ENERGY_RAMP[Math.min(ENERGY_RAMP.length - 1, Math.round(level * (ENERGY_RAMP.length - 1)))]
  }
  return text
}

/** Energy-based sections. Labels describe loudness, not song form. */
export function energySections(frames, frameRate, options = {}) {
  if (frames.length < 40) return []
  const minSeconds = options.minSeconds ?? 3
  const smoothing = Math.max(1, Math.round(frameRate * 1.5))
  const smoothed = []
  for (let index = 0; index < frames.length; index += 1) {
    let sum = 0
    let count = 0
    for (let cursor = Math.max(0, index - smoothing); cursor <= Math.min(frames.length - 1, index + smoothing); cursor += 1) {
      sum += frames[cursor].rms
      count += 1
    }
    smoothed.push(sum / Math.max(count, 1))
  }
  const lowCut = percentile(smoothed, 0.3)
  const highCut = percentile(smoothed, 0.72)
  const labelAt = (value) => (value <= lowCut ? 'quiet' : value >= highCut ? 'loud' : 'mid')

  const sections = []
  let start = 0
  let current = labelAt(smoothed[0])
  for (let index = 1; index <= smoothed.length; index += 1) {
    const label = index < smoothed.length ? labelAt(smoothed[index]) : undefined
    if (label === current) continue
    const startSeconds = round(start / frameRate, 1)
    const endSeconds = round(index / frameRate, 1)
    if (endSeconds - startSeconds >= minSeconds) {
      sections.push({ startSeconds, endSeconds, level: current })
    }
    start = index
    current = label
  }
  return sections.slice(0, 24)
}

function moodTags(value) {
  const tags = []
  if (value.loudness.mean < -45) tags.push('几乎静音')
  else if (value.loudness.mean > -18) tags.push('很响')
  if (value.loudness.range > 18) tags.push('起伏大')
  if (value.bands.low > 0.45) tags.push('低频厚')
  if (value.bands.high > 0.32) tags.push('高频亮')
  if (value.brightness.centroid > 3200) tags.push('刺/亮')
  else if (value.brightness.centroid > 0 && value.brightness.centroid < 900) tags.push('闷/暖')
  if (value.brightness.onsetRate >= 3.2) tags.push('鼓点密')
  else if (value.brightness.onsetRate > 0 && value.brightness.onsetRate < 0.8) tags.push('长音、舒缓')
  if (value.silenceRatio > 0.3) tags.push('有停顿')
  if (value.tonality > 0.6) tags.push('音高清楚')
  else if (value.tonality > 0 && value.tonality < 0.25) tags.push('噪声感强')
  return tags
}

/** Onset peaks per second in a fine envelope, with a 60 ms refractory gap. */
export function onsetDensityFromEnvelope(onset, frameRate) {
  if (!Array.isArray(onset) || onset.length < 8) return 0
  const level = mean(onset)
  const deviation = Math.sqrt(mean(onset.map((value) => (value - level) ** 2)))
  const threshold = level + Math.max(deviation * 0.6, 0.2)
  let peaks = 0
  let lastPeak = -Infinity
  for (let index = 1; index < onset.length - 1; index += 1) {
    if (onset[index] < threshold) continue
    if (!(onset[index] > onset[index - 1] && onset[index] >= onset[index + 1])) continue
    const time = index / frameRate
    if (time - lastPeak < 0.06) continue
    peaks += 1
    lastPeak = time
  }
  return peaks / Math.max(onset.length / frameRate, 1)
}

function onsetDensity(frames, frameRate) {
  if (frames.length < 4) return 0
  const flux = frames.map((frame) => frame.flux)
  const average = mean(flux)
  const deviation = Math.sqrt(mean(flux.map((value) => (value - average) ** 2)))
  const threshold = average + Math.max(deviation * 0.5, 0.01)
  let peaks = 0
  for (let index = 1; index < frames.length - 1; index += 1) {
    if (flux[index] >= threshold && flux[index] >= flux[index - 1] && flux[index] >= flux[index + 1]) peaks += 1
  }
  return peaks / Math.max(frames.length / frameRate, 1)
}

/** Summarize decoded frames into the shape the tools and the text renderer use. */
export function summarizeFrames(frames, options = {}) {
  const frameRate = options.frameRate ?? DEFAULT_SAMPLE_RATE / HOP_SIZE
  const value = {
    frames: frames.length,
    coveredSeconds: round(frames.length / frameRate, 1),
    loudness: { mean: 0, peak: 0, range: 0, dynamicRange: 0 },
    brightness: { centroid: 0, rolloff: 0, flux: 0, onsetRate: 0 },
    tonality: 0,
    bands: { low: 0, mid: 0, high: 0 },
    tempo: null,
    key: null,
    silenceRatio: 0,
    chroma: [],
    spectrum: [],
    energyCurve: '',
    sections: [],
    mood: [],
  }
  if (frames.length === 0) return value

  const levels = frames.map((frame) => frame.rms)
  const meanLevel = mean(levels)
  value.loudness = {
    mean: round(meanLevel, 1),
    peak: round(Math.max(...levels), 1),
    range: round(Math.max(...levels) - Math.min(...levels), 1),
    dynamicRange: round(percentile(levels, 0.9) - percentile(levels, 0.1), 1),
  }
  const centroids = frames.map((frame) => frame.centroid).filter((entry) => entry > 0)
  const rolloffs = frames.map((frame) => frame.rolloff).filter((entry) => entry > 0)
  value.brightness = {
    centroid: round(mean(centroids)),
    rolloff: round(mean(rolloffs)),
    flux: round(mean(frames.map((frame) => frame.flux)), 2),
    onsetRate: round(onsetDensity(frames, frameRate), 1),
  }
  value.tonality = round(clamp01(1 - mean(frames.map((frame) => finite(frame.flatness)))), 2)
  value.bands = {
    low: round(mean(frames.map((frame) => frame.low)), 2),
    mid: round(mean(frames.map((frame) => frame.mid)), 2),
    high: round(mean(frames.map((frame) => frame.high)), 2),
  }
  value.silenceRatio = round(frames.filter((frame) => frame.rms < -50).length / frames.length, 2)
  const tempoOnset =
    Array.isArray(options.fineOnset) && options.fineOnset.length > 0 ? options.fineOnset : frames.map((frame) => frame.flux)
  const tempoRate = options.fineOnsetRate ?? frameRate
  value.tempo = estimateTempo(tempoOnset, tempoRate)
  if (Array.isArray(options.fineOnset) && options.fineOnset.length > 0) {
    value.brightness.onsetRate = round(onsetDensityFromEnvelope(options.fineOnset, tempoRate), 1)
  }
  if (frames.every((frame) => frame.chroma.length === 12)) {
    const summed = new Array(12).fill(0)
    for (const frame of frames) {
      for (let index = 0; index < 12; index += 1) summed[index] += frame.chroma[index]
    }
    value.key = estimateKey(summed)
    value.chroma = topNotes(summed).map((entry) => ({ note: entry.note, share: round(entry.share, 2) }))
  }
  value.spectrum = spectrumRows(frames)
  value.energyCurve = energyCurve(frames)
  value.sections = energySections(frames, frameRate)
  value.mood = moodTags(value)
  return value
}

// ---------------------------------------------------------------------------
// One-call analysis of a file or URL
// ---------------------------------------------------------------------------

export function displayName(input) {
  if (typeof input !== 'string') return ''
  const clean = input.split('?')[0].split('#')[0]
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || clean
}

/**
 * Decode + probe + summarize one input.
 *
 * `seconds` caps what is decoded; the file's own duration is reported
 * separately so the agent can tell "the whole song" from "the first minute".
 */
export async function analyzeInput(input, options = {}) {
  const media = await probeMedia(input, options)
  const wanted = finite(options.seconds, 0)
  const duration = media?.durationSeconds ?? 0
  const seconds = wanted > 0 ? wanted : duration > 0 ? duration : 180
  const decoded = await decodePcm(input, { ...options, seconds })
  const { frames, frameRate, fineOnset, fineOnsetRate } = frameFeatures(decoded.pcm, {
    sampleRate: decoded.sampleRate,
    channels: decoded.channels,
    frameSize: options.frameSize,
    hopSize: options.hopSize,
  })
  if (frames.length > MAX_FRAMES) frames.length = MAX_FRAMES
  const analysis = summarizeFrames(frames, { frameRate, fineOnset, fineOnsetRate })
  const analyzedSeconds = round(frames.length / frameRate, 1)
  const tags = {}
  for (const key of ['title', 'artist', 'album', 'date', 'genre', 'comment']) {
    if (typeof media?.[key] === 'string' && media[key] !== '') tags[key] = media[key]
  }
  return {
    source: 'file',
    input,
    name: displayName(input),
    startSeconds: round(finite(options.startSeconds, 0), 1),
    analyzedSeconds,
    media: media
      ? {
          durationSeconds: media.durationSeconds,
          formatName: media.formatName,
          formatLongName: media.formatLongName,
          bitrateKbps: media.bitrateKbps,
          codec: media.codec,
          sampleRate: media.sampleRate,
          channels: media.channels,
        }
      : undefined,
    tags: Object.keys(tags).length > 0 ? tags : undefined,
    ...analysis,
  }
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

function levelWord(level) {
  if (level === 'quiet') return '安静'
  if (level === 'loud') return '高潮'
  return '平稳'
}

export function describeAnalysis(value) {
  if (value === null || typeof value !== 'object') return '分析结果为空。'
  if (value.frames === 0) {
    return `这段音频里没有可分析的样本（${value.name ?? value.input}）。可能文件是空的、损坏的，或者解出来全是静音。`
  }
  const parts = []
  const title = value.tags?.title
  const artist = value.tags?.artist
  const head =
    title !== undefined
      ? `《${title}》${artist === undefined ? '' : ` - ${artist}`}`
      : value.name ?? value.input ?? ''
  const media = value.media
  const facts = []
  if (media?.durationSeconds > 0) facts.push(formatClock(media.durationSeconds * 1000))
  if (media?.codec !== undefined) facts.push(`${media.codec}${media.bitrateKbps === undefined ? '' : ` ${media.bitrateKbps}kbps`}`)
  if (media?.sampleRate !== undefined) facts.push(`${media.sampleRate}Hz ${media.channels ?? 1}ch`)
  parts.push(`音乐分析：${head}${facts.length > 0 ? `（${facts.join(' · ')}）` : ''}`)
  parts.push(
    `分析区间：${formatClock(value.startSeconds * 1000)} 起 ${value.analyzedSeconds}s` +
      (value.media?.durationSeconds > 0 && value.analyzedSeconds < value.media.durationSeconds - 1 ? '（不是整首）' : ''),
  )
  const loudness = value.loudness
  parts.push(
    `响度：平均 ${loudness.mean.toFixed(1)} dBFS，峰值 ${loudness.peak.toFixed(1)}，动态范围 ${loudness.dynamicRange.toFixed(1)} dB，静音占比 ${(value.silenceRatio * 100).toFixed(0)}%`,
  )
  if (value.tempo === null) parts.push('速度：估不出来（太短，或没有明显节拍）')
  else {
    parts.push(`速度：约 ${value.tempo.bpm} BPM（置信度 ${value.tempo.confidence.toFixed(2)}；也可能是它的一半/两倍）`)
  }
  if (value.key === null) parts.push('调性：看不出来')
  else parts.push(`调性：${value.key.label}（置信度 ${value.key.confidence.toFixed(2)}）`)
  const notes = value.chroma.map((entry) => `${entry.note} ${entry.share.toFixed(2)}`).join(' / ')
  if (notes !== '') parts.push(`主要音级：${notes}`)
  parts.push(
    `音色：亮度 ${value.brightness.centroid} Hz 质心、85% 滚降 ${value.brightness.rolloff} Hz、起音 ${value.brightness.onsetRate.toFixed(1)}/s、通量 ${value.brightness.flux.toFixed(2)}、调性感 ${value.tonality.toFixed(2)}`,
  )
  parts.push(
    `低/中/高：${value.bands.low.toFixed(2)} / ${value.bands.mid.toFixed(2)} / ${value.bands.high.toFixed(2)}`,
  )
  if (value.mood.length > 0) parts.push(`感觉：${value.mood.join('、')}`)
  if (value.energyCurve !== '') parts.push(`能量走向（左→右，共 ${value.analyzedSeconds}s）：${value.energyCurve}`)
  if (value.sections.length > 0) {
    const sections = value.sections
      .map((section) => `${formatClock(section.startSeconds * 1000)}-${formatClock(section.endSeconds * 1000)} ${levelWord(section.level)}`)
      .join('；')
    parts.push(`能量段落：${sections}`)
  }
  if (value.spectrum.length > 0) {
    parts.push('频谱（上=高频，下=低频，左→右=时间）：')
    for (const row of value.spectrum) parts.push(`  ${row}`)
  }
  return parts.join('\n')
}
