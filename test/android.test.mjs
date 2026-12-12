/**
 * End-to-end Android path: a real HTTP server stands in for DSH Mobile's
 * capability bridge, the plugin runs with the Android env markers, and the
 * actual tools are executed.
 *
 * Run with: node test/android.test.mjs
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SR = 44100

function pcmFrom(fn, seconds) {
  const samples = Math.floor(SR * seconds)
  const buffer = Buffer.alloc(samples * 2)
  for (let index = 0; index < samples; index += 1) {
    buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, fn(index / SR))) * 32767), index * 2)
  }
  return buffer
}

const dir = await mkdtemp(join(tmpdir(), 'music-ear-android-'))
const captureFile = join(dir, 'audio-test.pcm')
const tone = pcmFrom((t) => 0.3 * Math.sin(2 * Math.PI * 440 * t), 2)

const state = { pending: false, recording: false, written: false, bytes: 0 }

function json(response, status, value) {
  response.statusCode = status
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify(value))
}

function recordStatus() {
  return {
    ok: true,
    recording: false,
    file: '',
    exists: false,
    bytes: 0,
    elapsed_ms: 0,
    permission_pending: state.pending,
    requires_user_approval: true,
    next_step: state.pending ? 'POST op=audio' : 'POST op=request, then tap Start',
  }
}

const server = http.createServer(async (request, response) => {
  const { pathname } = new URL(request.url, 'http://127.0.0.1')
  if (request.headers['x-dsh-token'] !== 'test-token') {
    json(response, 401, { ok: false, error: 'unauthorised' })
    return
  }
  if (pathname === '/dev/media' && request.method === 'GET') {
    json(response, 200, {
      ok: true,
      items: [
        {
          package: 'com.tencent.qqmusic',
          title: '晴天',
          artist: '周杰伦',
          album: '叶惠美',
          duration_ms: 269000,
          state: 'playing',
          position_ms: 133000,
          active: true,
        },
      ],
    })
    return
  }
  if (pathname === '/dev/record' && request.method === 'GET') {
    json(response, 200, recordStatus())
    return
  }
  if (pathname === '/dev/record' && request.method === 'POST') {
    let body = ''
    for await (const chunk of request) body += chunk
    let op = 'status'
    try {
      op = JSON.parse(body).op ?? op
    } catch {
      // keep status
    }
    if (op === 'request') {
      state.pending = true
      json(response, 200, { ok: true, awaiting: 'system_permission_dialog' })
      return
    }
    if (op === 'audio') {
      if (!state.written) {
        await writeFile(captureFile, tone)
        state.written = true
      }
      state.pending = false
      state.recording = true
      json(response, 200, {
        ok: true,
        file: captureFile,
        seconds: 2,
        sample_rate: SR,
        channels: 1,
        format: 'pcm_s16le_raw',
        expected_bytes: tone.length,
      })
      return
    }
    if (op === 'audio-status') {
      state.recording = false
      json(response, 200, { ok: true, recording: false, file: captureFile, bytes: tone.length })
      return
    }
    if (op === 'audio-stop') {
      state.recording = false
      json(response, 200, { ok: true, was_recording: true, file: captureFile, bytes: tone.length })
      return
    }
    json(response, 400, { ok: false, error: 'unknown_op', op })
    return
  }
  json(response, 404, { ok: false, error: 'not found' })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

// The plugin decides "Android" from these markers, which the app injects.
process.env.DSH_ANDROID_BOOT_ID = 'test'
process.env.DSH_ANDROID_PRIV_MODE = 'normal'
process.env.DSH_BRIDGE_ORIGIN = `http://127.0.0.1:${port}`
process.env.DSH_BRIDGE_TOKEN = 'test-token'

const { apply } = await import('../index.js')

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
apply(ctx, {})

const tool = (name) => registered.tools.find((entry) => entry.name === name)
assert.ok(tool('music_ear_android_capture'), 'Android runs expose the capture tool')
assert.deepEqual(
  registered.tools.map((entry) => entry.name),
  ['music_ear_listen', 'music_ear_now', 'music_ear_android_capture', 'music_ear_analyze', 'music_ear_inputs', 'music_ear_record', 'music_ear_lyrics', 'music_ear_review'],
)

// --- the capture tool -----------------------------------------------------
const capture = tool('music_ear_android_capture')
const value = await capture.execute({ seconds: 2, waitSeconds: 4 })
assert.equal(value.source, 'android-audio-capture')
assert.equal(value.chroma[0].note, 'A')
assert.equal(value.now.title, '晴天')
assert.equal(value.kept, false)
assert.equal(existsSync(captureFile), false, 'the PCM is removed after analysis')
const text = capture.output.render({}, value)[0].text
assert.ok(text.includes('Android 内录'), text)
assert.ok(text.includes('音乐分析'), text)

// --- now playing through /dev/media --------------------------------------
const now = await tool('music_ear_now').execute()
assert.equal(now.available, true)
assert.equal(now.title, '晴天')
assert.equal(now.source, 'android-media-session')

// --- inputs reports the bridge, not COM ports ----------------------------
const inputs = await tool('music_ear_inputs').execute()
assert.equal(inputs.platform, 'android')
assert.equal(inputs.bridge.token, 'present')
assert.equal(inputs.androidCapture.available, true)

// --- cleanup --------------------------------------------------------------
for (const dispose of disposers) if (typeof dispose === 'function') dispose()
server.close()
delete process.env.DSH_ANDROID_BOOT_ID
delete process.env.DSH_ANDROID_PRIV_MODE
delete process.env.DSH_BRIDGE_ORIGIN
delete process.env.DSH_BRIDGE_TOKEN
await rm(dir, { recursive: true, force: true })

console.log('android.test.mjs ok')
