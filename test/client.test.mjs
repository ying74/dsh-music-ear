/**
 * Client-half self test. Run with: node test/client.test.mjs
 *
 * The client module is a browser script, so the harness fakes window,
 * navigator.mediaDevices, AudioContext, React and fetch, then drives the exposed
 * __test hooks: one analyser frame (pitch mapping), the tempo autocorrelation,
 * a full start → tick → stop cycle, and the source-error mapping.
 */
import assert from 'node:assert/strict'

const posted = []
let captured

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [initial, () => undefined],
  useEffect: () => undefined,
}

function fakeStream({ video = false } = {}) {
  const audio = { kind: 'audio', stopped: false, stop() { this.stopped = true } }
  const videoTrack = video ? { kind: 'video', stopped: false, stop() { this.stopped = true } } : undefined
  return {
    audioTrack: audio,
    videoTrack,
    getTracks: () => (videoTrack === undefined ? [audio] : [audio, videoTrack]),
    getAudioTracks: () => [audio],
    getVideoTracks: () => (videoTrack === undefined ? [] : [videoTrack]),
    removeTrack() {},
  }
}

function fakeAnalyser({ hz = 440, sampleRate = 48000, fftSize = 2048, level = -20 } = {}) {
  const bins = fftSize / 2
  const hzPerBin = sampleRate / 2 / bins
  const peak = Math.round(hz / hzPerBin)
  return {
    fftSize,
    frequencyBinCount: bins,
    smoothingTimeConstant: 0,
    getFloatFrequencyData(target) {
      target.fill(-100)
      target[peak] = level
      target[peak + 1] = level - 6
    },
    getFloatTimeDomainData(target) {
      const omega = (2 * Math.PI * hz) / sampleRate
      for (let index = 0; index < target.length; index += 1) target[index] = 0.25 * Math.sin(omega * index)
    },
  }
}

function fakeAudioContext() {
  const analyser = fakeAnalyser()
  return {
    sampleRate: 48000,
    resume: async () => undefined,
    close: async () => undefined,
    createMediaStreamSource: () => ({ connect() {} }),
    createAnalyser: () => analyser,
  }
}

globalThis.window = {
  __DSH_MUSIC_EAR_TEST__: true,
  AudioContext: function AudioContext() {
    return fakeAudioContext()
  },
  __ModuleLoader__: {
    load(definition) {
      captured = definition
    },
  },
}
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  writable: true,
  value: {
    mediaDevices: {
      getUserMedia: async () => fakeStream(),
      getDisplayMedia: async () => fakeStream({ video: true }),
    },
  },
})
globalThis.fetch = async (url, init) => {
  posted.push({ url, body: init?.body === undefined ? undefined : JSON.parse(init.body) })
  return { ok: true, json: async () => ({}) }
}

await import('../client.js')
assert.ok(captured !== undefined, 'client.js must register itself with __ModuleLoader__')
assert.equal(captured.id, '@local/dsh-music-ear')

const module = captured.factory((name) => {
  if (name === 'react') return fakeReact
  throw new Error(`unexpected require(${name})`)
})
const { readFrame, estimateTempo, start, stop, tick, store, labels } = module.__test
assert.ok(store !== undefined)

// --- pitch class mapping: 440 Hz must land on A (index 9), not C -------------
{
  const current = { analyser: fakeAnalyser({ hz: 440 }), audio: { sampleRate: 48000 } }
  const { frame } = readFrame(current)
  const loudest = frame.chroma.indexOf(Math.max(...frame.chroma))
  assert.equal(loudest, 9, `440 Hz mapped to ${loudest}, expected A = 9`)
  assert.ok(frame.spec.length === 12)
  assert.ok(Math.max(...frame.spec) === 1, 'spectrum bands normalise to the loudest band')
  assert.ok(frame.rms < 0 && frame.rms > -40)
}

// --- tempo: an onset every 12 ticks is 125 BPM ------------------------------
{
  const ring = Array.from({ length: 220 }, (_value, index) => (index % 12 === 0 ? 1 : 0.02))
  const tempo = estimateTempo(ring)
  assert.ok(tempo !== null)
  assert.ok(Math.abs(tempo.bpm - 125) <= 2, `got ${tempo.bpm} BPM, expected 125`)
  assert.ok(tempo.confidence > 0.5)
  assert.equal(estimateTempo([1, 0, 1]), null, 'a short history is not enough')
}

// --- locale labels come from the client locale service ---------------------
{
  assert.equal(labels({ getLocale: () => ({ language: 'zh-CN' }) }).listen, '听')
  assert.equal(labels({ getLocale: () => ({ languages: ['en-US'] }) }).listen, 'Listen')
  assert.equal(labels(undefined).stop, '停止')
}

// --- no system-audio API → a clear error, never a silent failure ------------
{
  const saved = navigator.mediaDevices.getDisplayMedia
  navigator.mediaDevices.getDisplayMedia = undefined
  await start('system')
  assert.equal(store.on, false)
  assert.equal(store.error, 'no-system-audio')
  navigator.mediaDevices.getDisplayMedia = saved
}

// --- system capture keeps its video track alive -----------------------------
{
  const stream = fakeStream({ video: true })
  navigator.mediaDevices.getDisplayMedia = async () => stream
  await start('system')
  assert.equal(store.on, true)
  assert.equal(store.source, 'system')
  assert.equal(stream.videoTrack.stopped, false, 'stopping the video track would end the capture')
  stop()
  assert.equal(stream.videoTrack.stopped, true, 'stop() must release every track')
}

// --- denied permission maps to a readable code ------------------------------
{
  navigator.mediaDevices.getUserMedia = async () => {
    throw Object.assign(new Error('denied'), { name: 'NotAllowedError' })
  }
  await start('mic')
  assert.equal(store.on, false)
  assert.equal(store.error, 'permission-denied')
  navigator.mediaDevices.getUserMedia = async () => fakeStream()
}

// --- microphone cycle -------------------------------------------------------
await start('mic')
assert.equal(store.on, true)
assert.equal(store.source, 'mic')
for (let index = 0; index < 14; index += 1) tick()
assert.ok(store.frames >= 2, `expected frames from 14 ticks, got ${store.frames}`)
assert.ok(store.level > 0)

// One flush happens on the interval; stopping must announce the release.
store.error = null
stop()
assert.equal(store.on, false)
const last = posted[posted.length - 1]
assert.equal(last.url, '/api/dsh-music-ear/ingest')
assert.equal(last.body.state.recording, false)

console.log('client.test.mjs ok')
