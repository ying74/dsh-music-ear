/**
 * Review-packet self test. Run with: node test/review.test.mjs
 */
import assert from 'node:assert/strict'
import { buildReviewPacket, parseSoundReport, renderReviewPacket } from '../review.js'

const analysis = {
  source: 'file',
  name: '序列 .mp3',
  analyzedSeconds: 30,
  media: { durationSeconds: 30 },
  tags: { title: '简单爱', artist: '周杰伦' },
  tempo: { bpm: 96, confidence: 0.25 },
  key: { label: 'A 小调', confidence: 0.26 },
  loudness: { mean: -25.5, peak: -12.5, dynamicRange: 21, range: 21 },
  silenceRatio: 0,
  brightness: { centroid: 1857, rolloff: 3487, onsetRate: 6.6, flux: 0.35 },
  tonality: 0.66,
  bands: { low: 0.2, mid: 0.53, high: 0.26 },
  energyCurve: '▄▆▅▆▇▆▆▅▆▆▆▇',
  sections: [{ startSeconds: 0, endSeconds: 30, level: 'mid' }],
  chroma: [{ note: 'A', share: 0.1 }],
  mood: ['起伏大', '鼓点密'],
}

const lyrics = {
  found: true,
  source: 'lrclib',
  title: '简单爱',
  artist: '周杰伦',
  lineCount: 2,
  plainLyrics: '说不上为什么\n我变得很主动',
  syncedLines: [{ t: 0, text: '说不上为什么' }],
}

const soundReport = `
# 和弦：167.9s · 1 段 · 源=伴奏
    0s  Am7(0.0)
# 旋律：音域 C#3–C#4
`

// --- sound report parsing ------------------------------------------------
{
  const parsed = parseSoundReport(soundReport)
  assert.equal(parsed.provided, true)
  assert.equal(parsed.vocalRange, 'C#3–C#4')
  assert.equal(parsed.chordsReliable, false)
  assert.equal(parseSoundReport('').provided, false)
}

// --- full packet ---------------------------------------------------------
{
  const packet = buildReviewPacket({ analysis, lyrics, soundReport })
  assert.equal(packet.identity.title, '简单爱')
  assert.equal(packet.evidence.tempo.bpm, 96)
  assert.ok(packet.uncertainties.some((value) => value.includes('BPM')))
  assert.ok(packet.uncertainties.some((value) => value.includes('调性')))
  assert.ok(packet.uncertainties.some((value) => value.includes('和弦')))
  assert.ok(packet.doNotClaim.some((value) => value.includes('和弦')))
  assert.equal(packet.lyrics.found, true)
  assert.ok(packet.rubric.length >= 6)
  const text = renderReviewPacket(packet)
  assert.ok(text.includes('评价素材包'))
  assert.ok(text.includes('禁止编造'))
  assert.ok(text.includes('不确定项'))
  assert.ok(text.includes('C#3–C#4'))
}

// --- no audio ------------------------------------------------------------
{
  const packet = buildReviewPacket({ lyrics: null })
  assert.ok(packet.uncertainties.some((value) => value.includes('没有音频证据')))
  assert.ok(packet.doNotClaim.some((value) => value.includes('不要评价')))
  assert.ok(renderReviewPacket(packet).includes('没有拿到'))
}

// --- a segment is labelled as a segment ----------------------------------
{
  const segment = { ...analysis, source: 'android-audio-capture', analyzedSeconds: 15, media: { durationSeconds: 168 } }
  const packet = buildReviewPacket({ analysis: segment, lyrics })
  assert.equal(packet.identity.segment, true)
  assert.ok(packet.uncertainties.some((value) => value.includes('只分析了 15 秒')))
  assert.ok(packet.doNotClaim.some((value) => value.includes('整首')))
}

// --- focus moves the rubric ----------------------------------------------
{
  const packet = buildReviewPacket({ analysis, lyrics, focus: 'production' })
  assert.equal(packet.rubric[0].id, 'production')
}

console.log('review.test.mjs ok')
