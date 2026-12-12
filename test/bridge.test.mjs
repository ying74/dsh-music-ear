/**
 * Android bridge self test. Run with: node test/bridge.test.mjs
 *
 * No phone and no HTTP server: `runAndroidCapture` takes a bridge-like object,
 * so a fake bridge plays the role of DSH Mobile's `/dev/record` and
 * `/dev/media` endpoints, with a real PCM file on disk standing in for the
 * AudioPlaybackCapture output.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeAndroidMedia, runAndroidCapture } from '../bridge.js'
import { describeAnalysis } from '../dsp.js'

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

function fakeBridge(pcm, { capabilityDisabled = false, apiTooOld = false, noPermission = false, neverPending = false } = {}) {
  const state = { pending: false, recording: false, bytes: 0, written: false, file: '', expected: 0 }
  const status = {
    ok: true,
    recording: false,
    file: '',
    exists: false,
    bytes: 0,
    permission_pending: false,
    requires_user_approval: true,
  }
  return {
    origin: 'http://127.0.0.1:3083',
    token: 'test-token',
    calls: [],
    state,
    async get(path) {
      if (path === '/dev/record') {
        if (capabilityDisabled) {
          return { status: 403, payload: { ok: false, error: 'capability disabled', capability: 'screen_capture' } }
        }
        return { status: 200, payload: { ...status, permission_pending: state.pending } }
      }
      if (path === '/dev/media') {
        return {
          status: 200,
          payload: {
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
          },
        }
      }
      return { status: 404, payload: { ok: false } }
    },
    async post(path, body) {
      this.calls.push({ path, body })
      if (path !== '/dev/record') return { status: 404, payload: { ok: false } }
      const op = body?.op
      if (op === 'request') {
        if (neverPending) return { status: 200, payload: { ok: true, awaiting: 'system_permission_dialog' } }
        state.pending = true
        return { status: 200, payload: { ok: true, awaiting: 'system_permission_dialog' } }
      }
      if (op === 'audio') {
        if (apiTooOld) return { status: 400, payload: { ok: false, error: 'AudioPlaybackCapture requires API 29+' } }
        if (noPermission) return { status: 409, payload: { ok: false, error: 'no_permission' } }
        state.pending = false
        state.recording = true
        state.bytes = 0
        state.expected = pcm.length
        state.written = false
        state.file = join(process.env.MUSIC_EAR_TEST_DIR ?? tmpdir(), 'audio-test.pcm')
        return {
          status: 200,
          payload: {
            ok: true,
            file: state.file,
            seconds: body.seconds,
            sample_rate: SR,
            channels: 1,
            format: 'pcm_s16le_raw',
            expected_bytes: pcm.length,
          },
        }
      }
      if (op === 'audio-status') {
        if (!state.written) {
          await writeFile(state.file, pcm)
          state.written = true
        }
        state.recording = false
        state.bytes = pcm.length
        return { status: 200, payload: { ok: true, recording: state.recording, file: state.file, bytes: state.bytes } }
      }
      if (op === 'audio-stop') {
        state.recording = false
        return { status: 200, payload: { ok: true, was_recording: true, file: state.file, bytes: state.bytes } }
      }
      return { status: 400, payload: { ok: false, error: 'unknown_op' } }
    },
  }
}

// ---------------------------------------------------------------------------
// media session normalization
// ---------------------------------------------------------------------------
{
  const normalized = normalizeAndroidMedia({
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
  assert.equal(normalized.available, true)
  assert.equal(normalized.playing, true)
  assert.equal(normalized.title, '晴天')
  assert.equal(normalized.artist, '周杰伦')
  assert.equal(normalized.progress, '2:13/4:29')
  assert.equal(normalized.source, 'android-media-session')

  const paused = normalizeAndroidMedia({
    ok: true,
    items: [{ package: 'com.netease.cloudmusic', title: '安静', state: 'paused', position_ms: 30000, duration_ms: 60000 }],
  })
  assert.equal(paused.playing, false)
  assert.equal(paused.progress, '0:30/1:00')

  const empty = normalizeAndroidMedia({ ok: true, items: [] })
  assert.equal(empty.available, true)
  assert.equal(empty.playing, false)

  const disabled = normalizeAndroidMedia({ ok: false, error: 'capability disabled', capability: 'media' })
  assert.equal(disabled.available, false)
  assert.equal(disabled.reason, 'capability-disabled')

  const broken = normalizeAndroidMedia(null)
  assert.equal(broken.available, false)
}

// ---------------------------------------------------------------------------
// capture flow, real PCM file
// ---------------------------------------------------------------------------
{
  const dir = await mkdtemp(join(tmpdir(), 'music-ear-bridge-'))
  process.env.MUSIC_EAR_TEST_DIR = dir
  try {
    const tone = pcmFrom((t) => 0.3 * Math.sin(2 * Math.PI * 440 * t), 2)
    const bridge = fakeBridge(tone)
    const result = await runAndroidCapture(bridge, { seconds: 2, waitSeconds: 3 })

    assert.equal(result.source, 'android-audio-capture')
    assert.equal(result.chroma[0].note, 'A', '440 Hz sine must analyze as A')
    assert.ok(result.recordedSeconds >= 1.9 && result.recordedSeconds <= 2.1)
    assert.equal(result.now.title, '晴天')
    assert.equal(result.silent, false)
    assert.equal(result.kept, false)
    assert.equal(existsSync(result.file), false, 'the temporary PCM is deleted after analysis')
    assert.ok(bridge.calls.some((call) => call.body?.op === 'request'))
    assert.ok(bridge.calls.some((call) => call.body?.op === 'audio'))
    assert.ok(describeAnalysis(result).includes('音乐分析'))
  } finally {
    delete process.env.MUSIC_EAR_TEST_DIR
    await rm(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// keep = true leaves the file in place
// ---------------------------------------------------------------------------
{
  const dir = await mkdtemp(join(tmpdir(), 'music-ear-bridge-keep-'))
  process.env.MUSIC_EAR_TEST_DIR = dir
  try {
    const tone = pcmFrom((t) => 0.2 * Math.sin(2 * Math.PI * 440 * t), 1)
    const bridge = fakeBridge(tone)
    const result = await runAndroidCapture(bridge, { seconds: 1, waitSeconds: 3, keep: true })
    assert.equal(result.kept, true)
    assert.equal(existsSync(result.file), true)
    assert.equal(await readFile(result.file).then((buffer) => buffer.length), tone.length)
  } finally {
    delete process.env.MUSIC_EAR_TEST_DIR
    await rm(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// silence is reported, not hidden
// ---------------------------------------------------------------------------
{
  const dir = await mkdtemp(join(tmpdir(), 'music-ear-bridge-silent-'))
  process.env.MUSIC_EAR_TEST_DIR = dir
  try {
    const silence = Buffer.alloc(SR * 2 * 2)
    const bridge = fakeBridge(silence)
    const result = await runAndroidCapture(bridge, { seconds: 2, waitSeconds: 3 })
    assert.equal(result.silent, true)
  } finally {
    delete process.env.MUSIC_EAR_TEST_DIR
    await rm(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// failure paths get actionable messages
// ---------------------------------------------------------------------------
await assert.rejects(
  () => runAndroidCapture(fakeBridge(Buffer.alloc(0), { capabilityDisabled: true }), { seconds: 2 }),
  /屏幕录制/,
)
await assert.rejects(
  () => runAndroidCapture(fakeBridge(Buffer.alloc(0), { apiTooOld: true }), { seconds: 2 }),
  /Android 10/,
)
await assert.rejects(
  () => runAndroidCapture(fakeBridge(Buffer.alloc(0), { noPermission: true }), { seconds: 2 }),
  /授权/,
)
await assert.rejects(
  () => runAndroidCapture(fakeBridge(Buffer.alloc(0), { neverPending: true }), { seconds: 2, waitSeconds: 2 }),
  /没等到系统授权/,
)

// A wrong token is not a capability problem.
{
  const bridge = fakeBridge(Buffer.alloc(0))
  bridge.get = async () => ({ status: 401, payload: { ok: false, error: 'unauthorised' } })
  await assert.rejects(() => runAndroidCapture(bridge, { seconds: 2 }), /token|token 会变|拒绝/)
}

console.log('bridge.test.mjs ok')
