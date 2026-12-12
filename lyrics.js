/**
 * Lyrics lookup: LRCLIB (free, no API key) with a local `.lrc`/`.txt` override.
 *
 * Why this exists: a review without the words can only talk about the mix. The
 * phone can capture audio but has no Whisper, so lyrics have to come from a
 * lookup or a file the user drops next to the song.
 */
import { execFile } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { formatClock } from './util.js'

const API = 'https://lrclib.net/api'
const TIMEOUT_MS = 9000
const CACHE_TTL_MS = 10 * 60 * 1000
const cache = new Map()
// The engine's global fetch can be governed/blocked (it is not the shell's
// network); after it fails, go through curl, which the Windows shell and the
// Android engine both provide. Reset after a while so a fixed fetch is retried.
let fetchBrokenUntil = 0

function cacheGet(key) {
  const hit = cache.get(key)
  if (hit === undefined) return undefined
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key)
    return undefined
  }
  return hit.value
}

function cacheSet(key, value) {
  cache.set(key, { at: Date.now(), value })
}

function normalizeText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]/g, ' ')
    .replace(/\b(feat|ft|featuring|remaster(ed)?|live|cover|version)\b.*$/i, ' ')
    .replace(/[\s\-_·・,，。.、'’"“”‘’/\\]+/g, '')
    .trim()
}

/** Parse LRC into absolute-time lines. Supports multiple stamps per line. */
export function parseLrc(text) {
  const lines = []
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)]
    if (stamps.length === 0) continue
    const lyric = raw.replace(/\[[^\]]*\]/g, '').trim()
    if (lyric === '') continue
    for (const stamp of stamps) {
      const minutes = Number(stamp[1])
      const seconds = Number(stamp[2])
      const fraction = stamp[3] === undefined ? 0 : Number(stamp[3].padEnd(3, '0').slice(0, 3))
      lines.push({ t: (minutes * 60 + seconds) * 1000 + fraction, text: lyric })
    }
  }
  return lines.sort((a, b) => a.t - b.t)
}

export function plainFromLrc(lines) {
  return lines.map((line) => line.text).join('\n')
}

function fromLrcText(text, extra = {}) {
  const syncedLines = parseLrc(text)
  const plainLyrics = syncedLines.length > 0 ? plainFromLrc(syncedLines) : String(text ?? '').trim()
  return {
    found: plainLyrics !== '',
    source: 'local',
    plainLyrics,
    syncedLyrics: syncedLines.length > 0 ? String(text) : undefined,
    syncedLines,
    lineCount: syncedLines.length > 0 ? syncedLines.length : plainLyrics.split(/\r?\n/).filter(Boolean).length,
    instrumental: false,
    ...extra,
  }
}


/** Look for `<basename>.lrc`, `<basename>.txt`, or a matching .lrc in the folder. */
export async function findLocalLyrics(audioPath) {
  if (typeof audioPath !== 'string' || audioPath === '') return { found: false, reason: 'no-path' }
  const ext = extname(audioPath).toLowerCase()
  if (ext === '.lrc' || ext === '.txt') {
    try {
      const text = await readFile(audioPath, 'utf8')
      return fromLrcText(text, { file: audioPath })
    } catch (error) {
      return { found: false, reason: 'read-failed', detail: String(error?.message ?? error) }
    }
  }
  const dir = dirname(audioPath)
  const base = basename(audioPath, extname(audioPath))
  const exact = [join(dir, `${base}.lrc`), join(dir, `${base}.txt`), join(dir, `${base}.LRCLIB.txt`)]
  for (const file of exact) {
    try {
      const text = await readFile(file, 'utf8')
      return fromLrcText(text, { file })
    } catch {
      // try the next candidate
    }
  }
  try {
    const entries = await readdir(dir)
    const wanted = normalizeText(base)
    const match = entries.find((entry) => {
      const lower = entry.toLowerCase()
      return (lower.endsWith('.lrc') || lower.endsWith('.txt')) && normalizeText(entry.replace(/\.(lrc|txt)$/i, '')).startsWith(wanted)
    })
    if (match !== undefined) {
      const file = join(dir, match)
      return fromLrcText(await readFile(file, 'utf8'), { file })
    }
  } catch {
    // directory may be inaccessible
  }
  return { found: false, reason: 'no-local-lyrics' }
}

function curlJson(url, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      'curl',
      ['-sS', '--max-time', String(Math.max(3, Math.ceil(timeoutMs / 1000))), '-H', 'accept: application/json', '-H', 'user-agent: dsh-music-ear/0.5.0', url],
      { timeout: timeoutMs + 3000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null && error !== undefined) {
          resolve({ status: 0, error: `curl: ${String(stderr || error.message).trim().slice(0, 160)}` })
          return
        }
        try {
          resolve({ status: 200, payload: JSON.parse(String(stdout)) })
        } catch (parseError) {
          resolve({ status: 0, error: `curl: bad JSON (${String(parseError?.message ?? parseError).slice(0, 80)})` })
        }
      },
    )
  })
}

async function requestJson(url, timeoutMs) {
  if (Date.now() < fetchBrokenUntil) return curlJson(url, timeoutMs)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      headers: {
        accept: 'application/json',
        'user-agent': 'dsh-music-ear/0.5.0 (local, no telemetry)',
      },
      signal: controller.signal,
    })
    if (response.status === 404) return { status: 404 }
    if (!response.ok) return { status: response.status, error: `HTTP ${response.status}` }
    return { status: response.status, payload: await response.json() }
  } catch (error) {
    fetchBrokenUntil = Date.now() + 10 * 60 * 1000
    const viaCurl = await curlJson(url, timeoutMs)
    if (viaCurl.status === 200) return viaCurl
    return { status: 0, error: String(error?.name ?? error?.message ?? error) }
  } finally {
    clearTimeout(timer)
  }
}

/** Rank a LRCLIB result against what we know about the track. */
export function scoreLyricsCandidate(candidate, want) {
  if (candidate === null || typeof candidate !== 'object') return -Infinity
  const title = normalizeText(candidate.trackName)
  const artist = normalizeText(candidate.artistName)
  const wantTitle = normalizeText(want.title)
  const wantArtist = normalizeText(want.artist)
  let score = 0
  if (wantTitle !== '' && title !== '') {
    if (title === wantTitle) score += 10
    else if (title.includes(wantTitle) || wantTitle.includes(title)) score += 5
    else score -= 8
  }
  if (wantArtist !== '' && artist !== '') {
    if (artist === wantArtist) score += 6
    else if (artist.includes(wantArtist) || wantArtist.includes(artist)) score += 3
  }
  const wantDuration = Number(want.duration)
  const duration = Number(candidate.duration)
  if (Number.isFinite(wantDuration) && wantDuration > 0 && Number.isFinite(duration) && duration > 0) {
    const diff = Math.abs(wantDuration - duration)
    if (diff <= 2) score += 6
    else if (diff <= 10) score += 3
    else score -= Math.min(6, diff / 20)
  }
  if (candidate.instrumental === true) score -= 4
  if (typeof candidate.plainLyrics === 'string' && candidate.plainLyrics.trim() !== '') score += 2
  return score
}

function normalizeResult(candidate) {
  const syncedLyrics = typeof candidate.syncedLyrics === 'string' ? candidate.syncedLyrics : undefined
  const syncedLines = syncedLyrics === undefined ? [] : parseLrc(syncedLyrics)
  let plainLyrics = typeof candidate.plainLyrics === 'string' ? candidate.plainLyrics : ''
  if (plainLyrics.trim() === '' && syncedLines.length > 0) plainLyrics = plainFromLrc(syncedLines)
  return {
    found: plainLyrics.trim() !== '',
    source: 'lrclib',
    id: candidate.id,
    title: candidate.trackName,
    artist: candidate.artistName,
    album: candidate.albumName,
    duration: candidate.duration,
    instrumental: candidate.instrumental === true,
    plainLyrics,
    syncedLyrics,
    syncedLines,
    lineCount: syncedLines.length > 0 ? syncedLines.length : plainLyrics.split(/\r?\n/).filter(Boolean).length,
    durationLabel: Number.isFinite(Number(candidate.duration)) ? formatClock(Number(candidate.duration) * 1000) : undefined,
  }
}

/**
 * Fetch lyrics. Local files win; otherwise LRCLIB search.
 *
 * `path` is an audio file (to look for a sibling `.lrc`) or a `.lrc/.txt`
 * itself. `title`/`artist`/`duration` usually come from the media session.
 */
export async function fetchLyrics(options = {}) {
  const path = typeof options.path === 'string' ? options.path : ''
  if (path !== '') {
    const local = await findLocalLyrics(path)
    if (local.found === true) return local
  }
  const title = typeof options.title === 'string' ? options.title.trim() : ''
  const artist = typeof options.artist === 'string' ? options.artist.trim() : ''
  if (title === '') return { found: false, reason: 'no-metadata' }

  const key = JSON.stringify([normalizeText(title), normalizeText(artist), Math.round(Number(options.duration) || 0)])
  const cached = cacheGet(key)
  if (cached !== undefined) return cached

  const params = new URLSearchParams({ track_name: title })
  if (artist !== '') params.set('artist_name', artist)
  const searchUrl = `${API}/search?${params.toString()}`
  const search = await requestJson(searchUrl, options.timeoutMs ?? TIMEOUT_MS)
  if (search.status === 0) {
    const value = { found: false, reason: 'network', detail: search.error }
    cacheSet(key, value)
    return value
  }
  if (search.status !== 200 || !Array.isArray(search.payload)) {
    const value = { found: false, reason: 'lookup-failed', detail: search.error ?? `HTTP ${search.status}` }
    cacheSet(key, value)
    return value
  }
  const want = { title, artist, duration: Number(options.duration) || 0 }
  const ranked = search.payload
    .map((candidate) => ({ candidate, score: scoreLyricsCandidate(candidate, want) }))
    .sort((a, b) => b.score - a.score)
  if (ranked.length === 0 || ranked[0].score < 4) {
    const value = { found: false, reason: 'not-found', candidates: ranked.slice(0, 3).map((entry) => entry.candidate.trackName) }
    cacheSet(key, value)
    return value
  }
  const value = normalizeResult(ranked[0].candidate)
  cacheSet(key, value)
  return value
}

/** Human summary line for a lyrics result. */
export function describeLyrics(value) {
  if (value === null || typeof value !== 'object') return '歌词：没查'
  if (value.found !== true) {
    if (value.reason === 'no-metadata') return '歌词：没有曲名/歌手信息，没法查'
    if (value.reason === 'network') return `歌词：连不上 LRCLIB（${value.detail ?? '网络错误'}）`
    if (value.reason === 'not-found') return '歌词：LRCLIB 没找到（翻唱/冷门曲可放同名 .lrc）'
    return `歌词：没拿到（${value.reason ?? '未知原因'}）`
  }
  const head = value.title === undefined ? '' : `${value.title}${value.artist === undefined ? '' : ` - ${value.artist}`}`
  return `歌词：${head}（${value.source}，${value.lineCount} 行${value.syncedLines?.length > 0 ? '，带时间轴' : ''}）`
}
