/**
 * Decoder self test. Run with: node test/decoder.test.mjs
 *
 * WAV is generated in-process (always runs). MP3/FLAC are generated with
 * ffmpeg when it is available; otherwise those two blocks are skipped. The
 * last block checks that music_ear_analyze falls back to the in-process
 * decoder when ffmpeg is missing, which is the Android path.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { decodeAudioFile, parseWav } from '../decoder.js'
import { frameFeatures, summarizeFrames } from '../dsp.js'

const run = promisify(execFile)
const SR = 44100

function makeWav(samples, sampleRate = SR, channels = 1) {
  const frames = samples.length / channels
  const dataSize = frames * channels * 2
  const buffer = Buffer.alloc(44 + dataSize)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(36 + dataSize, 4)
  buffer.write('WAVE', 8, 'ascii')
  buffer.write('fmt ', 12, 'ascii')
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * channels * 2, 28)
  buffer.writeUInt16LE(channels * 2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36, 'ascii')
  buffer.writeUInt32LE(dataSize, 40)
  for (let index = 0; index < frames * channels; index += 1) {
    buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[index])) * 32767), 44 + index * 2)
  }
  return buffer
}

function sine(seconds = 2, hz = 440) {
  const samples = new Float32Array(Math.floor(SR * seconds))
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = 0.3 * Math.sin((2 * Math.PI * hz * index) / SR)
  }
  return samples
}

function analyze(decoded) {
  const { frames, frameRate, fineOnset, fineOnsetRate } = frameFeatures(decoded.pcm, {
    sampleRate: decoded.sampleRate,
    channels: 1,
  })
  return summarizeFrames(frames, { frameRate, fineOnset, fineOnsetRate })
}

const dir = await mkdtemp(join(tmpdir(), 'music-ear-decoder-'))
try {
  // --- WAV, mono and stereo downmix --------------------------------------
  {
    const mono = makeWav(sine(2), SR, 1)
    const file = join(dir, 'tone.wav')
    await writeFile(file, mono)
    const decoded = await decodeAudioFile(file)
    assert.equal(decoded.decoder, 'js')
    assert.equal(decoded.formatName, 'wav')
    assert.equal(decoded.sampleRate, SR)
    assert.ok(Math.abs(decoded.durationSeconds - 2) < 0.05)
    assert.equal(analyze(decoded).chroma[0].note, 'A')
    assert.equal(parseWav(mono).sourceChannels, 1)
  }
  {
    const stereo = new Float32Array(SR * 2 * 2)
    for (let frame = 0; frame < SR * 2; frame += 1) {
      stereo[frame * 2] = 0.3 * Math.sin((2 * Math.PI * 440 * frame) / SR)
      stereo[frame * 2 + 1] = 0.3 * Math.sin((2 * Math.PI * 440 * frame) / SR)
    }
    const file = join(dir, 'stereo.wav')
    await writeFile(file, makeWav(stereo, SR, 2))
    const decoded = await decodeAudioFile(file)
    assert.equal(decoded.sourceChannels, 2)
    assert.equal(decoded.channels, 1)
    assert.equal(analyze(decoded).chroma[0].note, 'A')
  }

  // --- MP3 / FLAC via ffmpeg when available ------------------------------
  let ffmpeg = true
  try {
    await run('ffmpeg', ['-version'])
  } catch {
    ffmpeg = false
  }
  if (ffmpeg) {
    const mp3 = join(dir, 'tone.mp3')
    const flac = join(dir, 'tone.flac')
    await run('ffmpeg', ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-ac', '2', '-ar', String(SR), mp3, '-y'])
    await run('ffmpeg', ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-ac', '2', '-ar', String(SR), flac, '-y'])
    for (const [file, format] of [[mp3, 'mp3'], [flac, 'flac']]) {
      const decoded = await decodeAudioFile(file)
      assert.equal(decoded.decoder, 'js')
      assert.equal(decoded.formatName, format)
      assert.equal(decoded.sampleRate, SR)
      assert.ok(decoded.durationSeconds > 1.8)
      assert.equal(analyze(decoded).chroma[0].note, 'A')
    }
  } else {
    console.log('decoder.test.mjs: ffmpeg not found, skipping MP3/FLAC decode')
  }

  // --- unsupported / missing ---------------------------------------------
  {
    const file = join(dir, 'x.m4a')
    await writeFile(file, Buffer.from('not really m4a'))
    await assert.rejects(() => decodeAudioFile(file), /不支持/)
    await assert.rejects(() => decodeAudioFile(join(dir, 'missing.mp3')), /文件不存在/)
  }

  // --- music_ear_analyze fallback when ffmpeg is missing ------------------
  {
    const { apply } = await import('../index.js')
    const tools = new Map()
    const disposers = []
    const ctx = {
      effect(callback) {
        const dispose = callback()
        disposers.push(dispose)
        return dispose
      },
      inject(_dependencies, callback) {
        return callback(ctx)
      },
      tools: {
        register(definition) {
          tools.set(definition.name, definition)
          return () => undefined
        },
      },
      webServer: { register: () => () => undefined },
    }
    apply(ctx, { ffmpegPath: '__definitely_missing_ffmpeg__', ffprobePath: '__definitely_missing_ffprobe__' })
    const file = join(dir, 'fallback.wav')
    await writeFile(file, makeWav(sine(2), SR, 1))
    const value = await tools.get('music_ear_analyze').execute({ path: file, seconds: 2 })
    assert.equal(value.decoder, 'js')
    assert.equal(value.formatName, undefined)
    assert.equal(value.media.formatName, 'wav')
    assert.equal(value.chroma[0].note, 'A')
    for (const dispose of disposers) if (typeof dispose === 'function') dispose()
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log('decoder.test.mjs ok')
