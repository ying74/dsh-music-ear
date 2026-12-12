/**
 * DSP self test. Run with: node test/dsp.test.mjs
 *
 * Synthetic audio only for the arithmetic (a 440 Hz sine, a C major triad, a
 * click train), plus one real ffmpeg round trip when ffmpeg is installed.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  analyzeInput,
  decodePcm,
  describeAnalysis,
  displayName,
  estimateKey,
  estimateTempo,
  frameFeatures,
  summarizeFrames,
} from '../dsp.js'
import { parseDshowDevices } from '../index.js'

const run = promisify(execFile)
const SR = 44100

function pcmFrom(fn, seconds) {
  const samples = Math.floor(SR * seconds)
  const buffer = Buffer.alloc(samples * 2)
  for (let index = 0; index < samples; index += 1) {
    const value = Math.max(-1, Math.min(1, fn(index / SR)))
    buffer.writeInt16LE(Math.round(value * 32767), index * 2)
  }
  return buffer
}

function clickTrack(bpm, seconds = 12) {
  const period = 60 / bpm
  let seed = 12345
  const noise = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return (seed / 4294967296) * 2 - 1
  }
  return pcmFrom((t) => {
    const phase = t % period
    if (phase > 0.03) return 0
    return 0.8 * noise() * Math.exp(-phase * 120)
  }, seconds)
}

function analyze(pcm) {
  const decoded = frameFeatures(pcm, { sampleRate: SR, channels: 1 })
  return { ...decoded, summary: summarizeFrames(decoded.frames, decoded) }
}

// --- pitch class and key -----------------------------------------------
{
  const { summary } = analyze(pcmFrom((t) => 0.3 * Math.sin(2 * Math.PI * 440 * t), 2))
  assert.equal(summary.chroma[0].note, 'A', 'a 440 Hz sine must map to A')
  assert.ok(summary.brightness.centroid > 300 && summary.brightness.centroid < 700)
  assert.ok(summary.tonality > 0.5, 'a pure tone is tonal')
}

{
  const trio = pcmFrom(
    (t) => 0.22 * (Math.sin(2 * Math.PI * 261.63 * t) + Math.sin(2 * Math.PI * 329.63 * t) + Math.sin(2 * Math.PI * 392 * t)),
    4,
  )
  const { summary } = analyze(trio)
  assert.equal(summary.key.tonic, 'C')
  assert.equal(summary.key.mode, 'major')
  assert.ok(summary.chroma.some((entry) => entry.note === 'E'))
  assert.ok(summary.chroma.some((entry) => entry.note === 'G'))
}

{
  assert.equal(estimateKey(new Array(12).fill(0)), null, 'an empty chroma vector has no key')
  const minorTrio = pcmFrom(
    (t) => 0.2 * (Math.sin(2 * Math.PI * 220 * t) + Math.sin(2 * Math.PI * 261.63 * t) + Math.sin(2 * Math.PI * 329.63 * t)),
    4,
  )
  const { summary } = analyze(minorTrio)
  assert.equal(summary.key.tonic, 'A')
  assert.equal(summary.key.mode, 'minor')
}

// --- tempo --------------------------------------------------------------
for (const bpm of [90, 120, 128]) {
  const result = analyze(clickTrack(bpm))
  assert.ok(result.summary.tempo !== null, `expected a tempo for ${bpm} BPM`)
  assert.ok(
    Math.abs(result.summary.tempo.bpm - bpm) <= 2,
    `expected ~${bpm} BPM, got ${result.summary.tempo.bpm}`,
  )
  assert.ok(result.summary.tempo.confidence > 0.3)
}

{
  assert.equal(estimateTempo([1, 0, 1], 20), null, 'a short history is not enough')
  assert.equal(estimateTempo(new Array(400).fill(1), 20), null, 'a constant envelope has no tempo')
}

// --- structure and text -------------------------------------------------
{
  const thump = pcmFrom((t) => {
    const beat = t % (60 / 96)
    let value = 0.04 * Math.sin(2 * Math.PI * 110 * t)
    if (beat < 0.07) value += 0.7 * Math.sin(2 * Math.PI * 55 * t) * Math.exp(-beat * 35)
    return value
  }, 16)
  const result = analyze(thump)
  assert.ok(result.summary.energyCurve.length > 10)
  assert.ok(Array.isArray(result.summary.sections))
  assert.ok(result.summary.spectrum.length === 12)
  const text = describeAnalysis({ ...result.summary, name: 'thump.wav', startSeconds: 0, analyzedSeconds: 16 })
  assert.ok(text.includes('响度'), text)
  assert.ok(text.includes('频谱'), text)
  assert.ok(/[▁▂▃▄▅▆▇█]/.test(text), 'energy curve uses block glyphs')
  assert.ok(text.includes('BPM'), text)
}

// --- short and empty inputs --------------------------------------------
{
  const { frames } = frameFeatures(Buffer.alloc(1000), { sampleRate: SR })
  assert.equal(frames.length, 0)
  const summary = summarizeFrames(frames)
  assert.equal(summary.frames, 0)
  assert.ok(describeAnalysis({ ...summary, name: 'empty.wav' }).includes('没有可分析'))
}

// --- names and dshow parsing -------------------------------------------
assert.equal(displayName('D:\\Music\\晴天.flac'), '晴天.flac')
assert.equal(displayName('https://example.com/a.mp3?token=1'), 'a.mp3')

const dshow = parseDshowDevices(`
[in#0 @ 000001] "USB2.0 HD UVC WebCam" (video)
[in#0 @ 000001]   Alternative name "@device_pnp_\\\\?\\usb#vid_2b7e"
[in#0 @ 000001] "麦克风阵列 (Realtek(R) Audio)" (audio)
[in#0 @ 000001] "麦克风 (Realtek(R) Audio)" (audio)
`)
assert.deepEqual(
  dshow,
  [
    { name: 'USB2.0 HD UVC WebCam', kind: 'video' },
    { name: '麦克风阵列 (Realtek(R) Audio)', kind: 'audio' },
    { name: '麦克风 (Realtek(R) Audio)', kind: 'audio' },
  ],
)

// --- real ffmpeg round trip --------------------------------------------
{
  let ffmpeg = true
  try {
    await run('ffmpeg', ['-version'])
  } catch {
    ffmpeg = false
  }
  if (ffmpeg) {
    const dir = await mkdtemp(join(tmpdir(), 'music-ear-dsp-'))
    try {
      const file = join(dir, 'tone.wav')
      await run('ffmpeg', [
        '-hide_banner',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2.5',
        '-ac',
        '1',
        '-ar',
        '44100',
        file,
        '-y',
      ])
      const decoded = await decodePcm(file, { seconds: 5 })
      assert.ok(decoded.pcm.length > 100000)
      const value = await analyzeInput(file, { seconds: 5 })
      assert.ok(Math.abs(value.media.durationSeconds - 2.5) < 0.2, JSON.stringify(value.media))
      assert.equal(value.analyzedSeconds > 2, true)
      assert.equal(value.chroma[0].note, 'A')
      assert.ok(describeAnalysis(value).includes('音乐分析'))
      assert.equal(value.name, 'tone.wav')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  } else {
    console.log('dsp.test.mjs: ffmpeg not found, skipping the decode round trip')
  }
}

console.log('dsp.test.mjs ok')
