/**
 * Lyrics self test. Run with: node test/lyrics.test.mjs
 *
 * Offline for the parser/local file/ranking; one stubbed fetch for the LRCLIB
 * path, so the suite does not depend on the network.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fetchLyrics,
  findLocalLyrics,
  parseLrc,
  plainFromLrc,
  scoreLyricsCandidate,
} from '../lyrics.js'

// --- LRC parsing ----------------------------------------------------------
{
  const lines = parseLrc('[00:12.34]第一句\n[00:15.00]第二句\n[01:02.5]第三句')
  assert.equal(lines.length, 3)
  assert.equal(lines[0].t, 12340)
  assert.equal(lines[0].text, '第一句')
  assert.equal(lines[2].t, 62500)
  assert.equal(plainFromLrc(lines), '第一句\n第二句\n第三句')
  assert.deepEqual(parseLrc('no timestamps here'), [])
}

// --- local files win ------------------------------------------------------
{
  const dir = await mkdtemp(join(tmpdir(), 'music-ear-lyrics-'))
  try {
    const audio = join(dir, '序列 .mp3')
    await writeFile(audio, 'not really audio')
    await writeFile(join(dir, '序列 .lrc'), '[00:01.00]第一句\n[00:02.00]第二句\n', 'utf8')
    const value = await findLocalLyrics(audio)
    assert.equal(value.found, true)
    assert.equal(value.source, 'local')
    assert.equal(value.lineCount, 2)
    assert.equal(value.syncedLines.length, 2)
    const fetched = await fetchLyrics({ path: audio })
    assert.equal(fetched.found, true)
    assert.equal(fetched.source, 'local')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// --- ranking prefers the exact artist/duration ----------------------------
{
  const want = { title: '简单爱', artist: '周杰伦', duration: 271 }
  const exact = { trackName: '简单爱', artistName: '周杰伦', duration: 271, plainLyrics: 'a\nb', instrumental: false }
  const cover = { trackName: '简单爱', artistName: '朋友翻唱', duration: 168, plainLyrics: 'a\nb', instrumental: false }
  const wrong = { trackName: '七里香', artistName: '周杰伦', duration: 299, plainLyrics: 'x', instrumental: false }
  assert.ok(scoreLyricsCandidate(exact, want) > scoreLyricsCandidate(cover, want))
  assert.ok(scoreLyricsCandidate(cover, want) > scoreLyricsCandidate(wrong, want))
}

// --- no metadata / stubbed LRCLIB ----------------------------------------
{
  const none = await fetchLyrics({})
  assert.equal(none.found, false)
  assert.equal(none.reason, 'no-metadata')
}

{
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return [
        { id: 1, trackName: '简单爱', artistName: '周杰伦', duration: 271, plainLyrics: '说不上为什么\n我变得很主动', instrumental: false },
        { id: 2, trackName: '简单爱', artistName: '翻唱者', duration: 168, plainLyrics: '另一个版本', instrumental: false },
      ]
    },
  })
  try {
    const value = await fetchLyrics({ title: '简单爱', artist: '周杰伦', duration: 271 })
    assert.equal(value.found, true)
    assert.equal(value.source, 'lrclib')
    assert.equal(value.id, 1)
    assert.equal(value.lineCount, 2)
  } finally {
    globalThis.fetch = realFetch
  }
}

{
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error('offline')
  }
  try {
    const value = await fetchLyrics({ title: '__dsh_music_ear_no_such_song_20261212__', artist: 'nobody', duration: 1 })
    assert.equal(value.found, false)
    // fetch may be governed/blocked in the engine; the curl fallback then runs.
    assert.ok(['network', 'not-found'].includes(value.reason), value.reason)
  } finally {
    globalThis.fetch = realFetch
  }
}

console.log('lyrics.test.mjs ok')
