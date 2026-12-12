/**
 * Host-half self test. Run with: node test/host.test.mjs
 *
 * No engine and no PowerShell: apply() gets a fake ctx that stands in for the
 * tool registry and the web server. The Windows media reader is only exercised
 * through its pure normalization function.
 */
import assert from 'node:assert/strict'

const { apply } = await import('../index.js')
const { normalizeNowPlaying } = await import('../smtc.js')
const { toJson } = await import('../util.js')

/** The tool executor rejects anything that is not lossless JSON. */
function assertJsonSafe(value, path = 'value') {
  if (value === null) return
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertJsonSafe(entry, `${path}[${index}]`))
    return
  }
  if (typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      assert.notEqual(entry, undefined, `${path}.${key} is undefined`)
      assertJsonSafe(entry, `${path}.${key}`)
    }
    return
  }
  assert.ok(
    typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)),
    `${path} is not JSON: ${String(value)}`,
  )
}

function makeContext() {
  const registered = { tools: [], routes: [] }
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
        registered.tools.push(definition)
        return () => undefined
      },
    },
    webServer: {
      register(route) {
        registered.routes.push(route)
        return () => undefined
      },
    },
  }
  return { ctx, registered, dispose: () => disposers.forEach((entry) => typeof entry === 'function' && entry()) }
}

const { ctx, registered, dispose } = makeContext()
apply(ctx, {})

assert.deepEqual(
  registered.routes.map((route) => route.path),
  ['/api/dsh-music-ear/ingest', '/api/dsh-music-ear/now'],
)
assert.deepEqual(
  registered.tools.map((tool) => tool.name),
  ['music_ear_listen', 'music_ear_now', 'music_ear_analyze', 'music_ear_inputs', 'music_ear_record', 'music_ear_lyrics', 'music_ear_review'],
)

const tool = (name) => registered.tools.find((entry) => entry.name === name)

// --- live frames through the ingest route --------------------------------
{
  const now = Date.now()
  const frames = []
  for (let index = 0; index < 100; index += 1) {
    const chroma = new Array(12).fill(0)
    chroma[0] = 5 // C
    chroma[4] = 3 // E
    chroma[7] = 4 // G
    frames.push({
      t: now - 20000 + index * 200,
      rms: -24 + Math.sin(index / 5) * 4,
      centroid: 1800,
      flux: index % 5 === 0 ? 0.6 : 0.1,
      low: 0.52,
      mid: 0.32,
      high: 0.16,
      chroma,
      spec: Array.from({ length: 12 }, (_value, band) => (band < 4 ? 0.9 : 0.2)),
    })
  }
  const ingest = registered.routes.find((route) => route.path === '/api/dsh-music-ear/ingest')
  const body = JSON.stringify({
    state: { recording: true, source: 'microphone', error: null, tempo: { bpm: 96, confidence: 0.55 } },
    frames,
  })
  const request = {
    method: 'POST',
    on(event, listener) {
      if (event === 'data') listener(Buffer.from(body))
      if (event === 'end') setImmediate(listener)
      return request
    },
    destroy() {},
  }
  const response = { statusCode: 0, headers: {}, end() {} }
  await ingest.handler(request, response)
  assert.equal(response.statusCode, 204)
}

const listen = tool('music_ear_listen')
const value = await listen.execute({ windowSeconds: 20 })
assertJsonSafe(value, 'listen')
assert.equal(value.status, 'listening')
assert.ok(value.frames >= 95, `expected the window to keep nearly every frame, got ${value.frames}`)
assert.equal(value.tempo.bpm, 96)
assert.equal(value.key.tonic, 'C')
assert.equal(value.key.mode, 'major')
assert.equal(value.spectrum.length, 12)
assert.ok(value.mood.includes('低频厚'))
const listenText = listen.output.render({}, { ...value, now: { available: true, playing: true, title: '晴天', artist: '周杰伦', progress: '2:13/4:29' } })[0].text
assert.ok(listenText.includes('调性 C 大调'), listenText)
assert.ok(listenText.includes('频谱'), listenText)
assert.ok(/[█▓▒░]/.test(listenText), 'spectrogram rows use block characters')
assert.ok(listenText.includes('《晴天》'), listenText)

// Stopping clears the buffer, so nothing is fabricated afterwards.
{
  const ingest = registered.routes.find((route) => route.path === '/api/dsh-music-ear/ingest')
  const body = JSON.stringify({ state: { recording: false, source: 'none' }, frames: [] })
  const request = {
    method: 'POST',
    on(event, listener) {
      if (event === 'data') listener(Buffer.from(body))
      if (event === 'end') setImmediate(listener)
      return request
    },
    destroy() {},
  }
  await ingest.handler(request, { statusCode: 0, end() {} })
}
const quiet = await listen.execute({ windowSeconds: 20 })
assertJsonSafe(quiet, 'quiet')
assert.equal(quiet.status, 'idle')
assert.equal(quiet.frames, 0)
assert.equal(quiet.spectrum.length, 0)
assert.ok(listen.output.render({}, quiet)[0].text.includes('没开'))

// --- media session normalization ----------------------------------------
{
  const playing = normalizeNowPlaying({
    available: true,
    playing: true,
    status: 'playing',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    app: 'Spotify.exe',
    positionMs: 133000,
    durationMs: 269000,
    sessionCount: 1,
  })
  assert.equal(playing.available, true)
  assert.equal(playing.playing, true)
  assert.equal(playing.title, '晴天')
  assert.equal(playing.progress, '2:13/4:29')
  assert.equal(playing.app, 'Spotify.exe')
  assert.equal(playing.source, 'windows-smtc')

  const idle = normalizeNowPlaying({ available: true, playing: false, sessionCount: 0 })
  assert.equal(idle.available, true)
  assert.equal(idle.playing, false)
  assert.equal(idle.title, undefined)

  const paused = normalizeNowPlaying({
    available: true,
    playing: false,
    status: 'paused',
    title: '安静',
    positionMs: 30000,
    durationMs: 60000,
  })
  assert.equal(paused.playing, false)
  assert.equal(paused.progress, '0:30/1:00')

  const broken = normalizeNowPlaying({ available: false, reason: 'smtc-error', detail: 'boom' })
  assert.equal(broken.available, false)
  assert.equal(broken.reason, 'smtc-error')

  const nowText = tool('music_ear_now').output.render({}, {
    ...playing,
    ear: { recording: false, source: 'none', frames: 0, caps: {} },
  })[0].text
  assert.ok(nowText.includes('正在播放'), nowText)
  assert.ok(nowText.includes('Spotify'), nowText, 'the .exe suffix is dropped for display')
  assert.ok(nowText.includes('没在听'), nowText)
}

// --- analyze refuses a missing file -------------------------------------
await assert.rejects(
  () => tool('music_ear_analyze').execute({ path: 'D:\\nope\\missing-song.flac' }),
  /文件不存在/,
)
await assert.rejects(() => tool('music_ear_analyze').execute({ path: '  ' }), /path 不能为空/)

// --- recording can be switched off --------------------------------------
{
  const second = makeContext()
  apply(second.ctx, { allowMicRecording: false })
  await assert.rejects(
    () => second.registered.tools.find((entry) => entry.name === 'music_ear_record').execute({ seconds: 3 }),
    /被关掉了/,
  )
  second.dispose()
}

// --- Android runtime gets the extra capture tool -------------------------
{
  const previous = process.env.DSH_ANDROID_BOOT_ID
  process.env.DSH_ANDROID_BOOT_ID = 'test'
  const third = makeContext()
  apply(third.ctx, {})
  const names = third.registered.tools.map((entry) => entry.name)
  assert.ok(names.includes('music_ear_android_capture'), names.join(','))
  assert.equal(names.length, 8, names.join(','))
  await assert.rejects(
    () => third.registered.tools.find((entry) => entry.name === 'music_ear_record').execute({ seconds: 1 }),
    /Android 上没有/,
  )
  third.dispose()
  if (previous === undefined) delete process.env.DSH_ANDROID_BOOT_ID
  else process.env.DSH_ANDROID_BOOT_ID = previous
}

// The live listen tool may have started the PowerShell media helper; release
// it or the test process never exits.
dispose()

// --- JSON sanitizing -----------------------------------------------------
assert.deepEqual(toJson({ a: 1, b: undefined, c: Number.NaN, d: [undefined, 2] }), { a: 1, c: null, d: [2] })
assert.deepEqual(toJson({ nested: { gone: undefined, kept: 'x' } }), { nested: { kept: 'x' } })

console.log('host.test.mjs ok')
