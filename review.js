/**
 * Turn analysis into a review brief.
 *
 * The point is not to generate a score — it is to hand the model a packet that
 * separates measured facts from guesses, lists what must NOT be claimed, and
 * gives a rubric. The agent writes the actual review from this packet.
 */
import { formatClock, round } from './util.js'

const RUBRIC = [
  {
    id: 'identity',
    label: '身份与语境',
    questions: ['这是原唱、翻唱、改编还是剪辑？', '原曲/原唱是谁，哪一年，什么风格？', '和原版相比改了什么（调性、速度、编曲、人声）？'],
    evidence: '曲名/歌手/专辑/时长、歌词、原曲资料（可检索）',
  },
  {
    id: 'composition',
    label: '旋律与和声',
    questions: ['主歌/副歌的旋律轮廓有没有记忆点？', '副歌有没有抬高或转调？', '和弦进行（若可靠）是套路还是有意思？'],
    evidence: '音域、调性、BPM、可靠的和弦时间线、段落',
  },
  {
    id: 'arrangement',
    label: '编曲与结构',
    questions: ['配器是几层？什么时候加/减？', '段落之间有没有对比和呼吸？', '器乐断口/尾奏是否服务于情绪？'],
    evidence: '结构段、能量曲线、起音密度、频谱',
  },
  {
    id: 'production',
    label: '录音与混音',
    questions: ['整体响度/动态是否适合发行？', '中频是否拥挤？人声是否被埋？', '空间感（干/湿）和音色是否统一？'],
    evidence: 'RMS/峰值/动态范围、质心、低中高占比、频谱',
  },
  {
    id: 'vocal',
    label: '人声与演绎',
    questions: ['音域、音准、气息、咬字如何？', '情绪是唱出来的还是贴出来的？', '和歌词的语气匹配吗？'],
    evidence: '人声音域（若测到）、人声覆盖率、歌词',
  },
  {
    id: 'lyrics',
    label: '歌词与主题',
    questions: ['歌词讲了什么，意象是否具体？', '副歌的 hook 句是否成立？', '词和曲的情绪是否互相成全？'],
    evidence: '可信歌词全文/时间轴',
  },
  {
    id: 'originality',
    label: '原创性与参照',
    questions: ['它像谁/像哪一类作品？', '改编有没有自己的处理？', '是安全牌还是有取舍？'],
    evidence: '原曲资料、风格参照（可检索）',
  },
  {
    id: 'impact',
    label: '听感与受众',
    questions: ['适合什么场景/心情？', '会不会想再听？', '目标听众是谁？'],
    evidence: '能量、音色、动态、人声、歌词',
  },
]

function textOf(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function numberOrUndefined(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

/** Extract the few metrics that CixiSound reports in prose. */
export function parseSoundReport(report) {
  const text = typeof report === 'string' ? report : ''
  if (text.trim() === '') return { provided: false, chordsReliable: undefined }
  const bpmMatch = text.match(/(\d{2,3})\s*BPM/i)
  const keyMatch = text.match(/调性[：:]\s*([A-G][#b]?\s*(?:major|minor|大调|小调)?)/i)
  const rangeMatch = text.match(/音域\s*([A-G][#b]?\d\s*[–—\-]\s*[A-G][#b]?\d)/i)
  const voiceMatch = text.match(/人声[^\n]{0,60}/)
  const chordBlock = text.includes('和弦') ? text.slice(text.indexOf('和弦')) : ''
  const chordNames = [...chordBlock.matchAll(/([A-G][#b]?(?:m|maj|min|dim|aug|sus)?\d?(?:maj7|m7|7|9)?)/g)]
    .map((match) => match[1])
    .filter((name) => name.length > 0)
  const uniqueChords = [...new Set(chordNames)]
  const oneSegment = /1\s*段/.test(chordBlock) || uniqueChords.length <= 1
  const chordsReliable = chordBlock === '' ? undefined : !(oneSegment || /不可信|失败/.test(chordBlock))
  return {
    provided: true,
    bpm: bpmMatch === null ? undefined : Number(bpmMatch[1]),
    key: keyMatch === null ? undefined : keyMatch[1].trim(),
    vocalRange: rangeMatch === null ? undefined : rangeMatch[1].replace(/\s+/g, ''),
    voice: voiceMatch === null ? undefined : voiceMatch[0],
    uniqueChords: uniqueChords.slice(0, 8),
    chordsReliable,
    chordBlock: chordBlock.slice(0, 400),
  }
}

function identityOf(analysis, now) {
  const tags = analysis?.tags ?? {}
  const title = textOf(tags.title) ?? textOf(now?.title) ?? textOf(analysis?.name)
  const artist = textOf(tags.artist) ?? textOf(now?.artist)
  const album = textOf(tags.album) ?? textOf(now?.album)
  const durationSeconds =
    numberOrUndefined(analysis?.media?.durationSeconds) ??
    (numberOrUndefined(now?.durationMs) === undefined ? undefined : numberOrUndefined(now?.durationMs) / 1000)
  const analyzedSeconds = numberOrUndefined(analysis?.analyzedSeconds)
  const source = textOf(analysis?.source) ?? (now === undefined || now === null ? 'none' : 'now-playing')
  const segment =
    source === 'android-audio-capture' ||
    (analyzedSeconds !== undefined && durationSeconds !== undefined && analyzedSeconds < durationSeconds - 2)
  return {
    title,
    artist,
    album,
    durationSeconds,
    durationLabel: durationSeconds === undefined ? undefined : formatClock(durationSeconds * 1000),
    analyzedSeconds,
    source,
    file: textOf(analysis?.file) ?? textOf(analysis?.input),
    segment,
  }
}

function evidenceOf(analysis) {
  if (analysis === null || typeof analysis !== 'object') return {}
  const evidence = {}
  if (analysis.tempo !== null && typeof analysis.tempo === 'object') {
    evidence.tempo = { bpm: analysis.tempo.bpm, confidence: analysis.tempo.confidence }
  }
  if (analysis.key !== null && typeof analysis.key === 'object') {
    evidence.key = { label: analysis.key.label, confidence: analysis.key.confidence }
  }
  if (analysis.loudness !== null && typeof analysis.loudness === 'object') {
    evidence.loudness = {
      meanDbfs: analysis.loudness.mean,
      peakDbfs: analysis.loudness.peak,
      dynamicRangeDb: analysis.loudness.dynamicRange ?? analysis.loudness.range,
      silenceRatio: analysis.silenceRatio,
    }
  }
  if (analysis.brightness !== null && typeof analysis.brightness === 'object') {
    evidence.timbre = {
      centroidHz: analysis.brightness.centroid,
      rolloffHz: analysis.brightness.rolloff,
      onsetPerSecond: analysis.brightness.onsetRate,
      flux: analysis.brightness.flux,
      tonality: analysis.tonality,
    }
  }
  if (analysis.bands !== null && typeof analysis.bands === 'object') evidence.bands = analysis.bands
  if (typeof analysis.energyCurve === 'string' && analysis.energyCurve !== '') evidence.energyCurve = analysis.energyCurve
  if (Array.isArray(analysis.sections) && analysis.sections.length > 0) {
    evidence.sections = analysis.sections.map((section) => ({
      start: section.startSeconds,
      end: section.endSeconds,
      level: section.level,
    }))
  }
  if (Array.isArray(analysis.mood) && analysis.mood.length > 0) evidence.mood = analysis.mood
  if (Array.isArray(analysis.chroma) && analysis.chroma.length > 0) evidence.topNotes = analysis.chroma
  return evidence
}

/**
 * Build the packet. `soundReport` is the optional text from CixiSound's
 * `sound_read`/`sound_structure`; it enriches vocals/structure/chords but is
 * never trusted blindly.
 */
export function buildReviewPacket(options = {}) {
  const analysis = options.analysis ?? null
  const now = options.now ?? null
  const lyrics = options.lyrics ?? null
  const sound = parseSoundReport(options.soundReport)
  const identity = identityOf(analysis, now)
  const evidence = evidenceOf(analysis)
  const uncertainties = []
  const doNotClaim = []

  if (analysis === null || typeof analysis !== 'object' || (evidence.tempo === undefined && evidence.loudness === undefined)) {
    uncertainties.push('没有音频证据：没有分析到任何一段声音。')
    doNotClaim.push('不要评价音色、混音、人声、节奏或结构——没有测量。')
  }
  if (identity.segment === true) {
    uncertainties.push(
      `只分析了 ${identity.analyzedSeconds ?? '?'} 秒，不是整首${identity.durationLabel === undefined ? '' : `（全长 ${identity.durationLabel}）`}。`,
    )
    doNotClaim.push('不要声称“整首”的结构或动态；把结论限定在你听到的这一段。')
  }
  if (evidence.tempo !== undefined && evidence.tempo.confidence < 0.4) {
    uncertainties.push(`BPM ${evidence.tempo.bpm} 置信度只有 ${evidence.tempo.confidence.toFixed(2)}，可能有半速/倍速歧义。`)
    doNotClaim.push('不要用单一 BPM 下结论；不确定就写“约 X–Y BPM”。')
  }
  if (evidence.key !== undefined && evidence.key.confidence < 0.3) {
    uncertainties.push(`调性 ${evidence.key.label} 置信度只有 ${evidence.key.confidence.toFixed(2)}，不可断言。`)
    doNotClaim.push('不要断言具体调性；最多说“A 小调 / C 大调附近，低置信”。')
  }
  if (sound.provided === true && sound.chordsReliable === false) {
    uncertainties.push('和弦检测不可信：CixiSound 只报了一个和弦（或自评失败），与和声变化矛盾。')
    doNotClaim.push('不要写和弦进行；不要用“整首一个和弦”评价编曲。')
  }
  if (lyrics === null || typeof lyrics !== 'object' || lyrics.found !== true) {
    uncertainties.push('没有拿到歌词；主题/叙事层面的判断没有文本依据。')
    doNotClaim.push('不要编歌词，不要假装知道歌词讲了什么。')
  }
  if (identity.title === undefined) {
    uncertainties.push('曲名/歌手未知，身份与语境需要用户确认。')
  }
  if (identity.source === 'android-audio-capture') {
    doNotClaim.push('这是手机内录的一段，可能包含其他 App 的声音；不要把它当成录音室母带。')
  }

  const focus = textOf(options.focus)
  const rubric = RUBRIC.map((criterion) => ({ ...criterion }))
  if (focus !== undefined) {
    const index = rubric.findIndex((criterion) => criterion.id === focus)
    if (index > 0) {
      const [selected] = rubric.splice(index, 1)
      rubric.unshift(selected)
    }
  }

  return {
    identity,
    evidence,
    sound: sound.provided === true ? sound : { provided: false },
    lyrics:
      lyrics !== null && typeof lyrics === 'object'
        ? {
            found: lyrics.found === true,
            source: lyrics.source,
            title: lyrics.title,
            artist: lyrics.artist,
            lineCount: lyrics.lineCount,
            synced: Array.isArray(lyrics.syncedLines) && lyrics.syncedLines.length > 0,
            plainLyrics: typeof lyrics.plainLyrics === 'string' ? lyrics.plainLyrics.slice(0, 6000) : undefined,
            syncedLines: Array.isArray(lyrics.syncedLines) ? lyrics.syncedLines.slice(0, 200) : undefined,
          }
        : null,
    focus,
    audience: textOf(options.audience),
    language: textOf(options.language) ?? 'zh',
    uncertainties,
    doNotClaim,
    rubric,
    output: {
      sections: [
        '一句话结论（它是什么、值不值得听）',
        '你听到的（引用时间戳/数字/歌词短句，事实与判断分开）',
        '亮点（2–3 条，具体到段落或处理）',
        '问题/可改进（2–3 条，具体、可操作）',
        '和谁比 / 适合谁（原曲、同类作品、场景）',
        '分项评分 + 总评（可保留；没有证据的维度不要打分）',
      ],
      rules: [
        '事实用证据里的数字/时间戳/歌词支撑，形容词标明是主观判断。',
        '没有测量到的维度直接说“没测到”，不要补故事。',
        '翻唱/改编要说明原唱/原曲，不要把原唱的特征算到这一版头上。',
        '不要复述整段歌词，引用 1–2 句短句即可。',
        'BPM/调性低置信时写范围或“约”，不要写成精确值。',
        '默认 400–800 字；用户要短评就压到 150 字以内。',
      ],
    },
  }
}

/** Text rendering for the tool result (what the agent reads). */
export function renderReviewPacket(packet) {
  if (packet === null || typeof packet !== 'object') return '评价素材包为空。'
  const lines = []
  const id = packet.identity
  const head = [id.title ?? '（未知曲名）', id.artist, id.album].filter(Boolean).join(' · ')
  lines.push(`# 评价素材包：${head}`)
  if (id.durationLabel !== undefined) lines.push(`时长：${id.durationLabel}${id.segment ? `（只分析了 ${id.analyzedSeconds}s）` : ''}`)
  if (id.source !== undefined) lines.push(`证据来源：${id.source}${id.file === undefined ? '' : `（${id.file}）`}`)

  const evidence = packet.evidence
  if (evidence.tempo !== undefined) lines.push(`速度：${evidence.tempo.bpm} BPM（置信度 ${evidence.tempo.confidence.toFixed(2)}）`)
  if (evidence.key !== undefined) lines.push(`调性：${evidence.key.label}（置信度 ${evidence.key.confidence.toFixed(2)}）`)
  if (evidence.loudness !== undefined) {
    lines.push(
      `响度：RMS 平均 ${evidence.loudness.meanDbfs} dBFS / 峰值 ${evidence.loudness.peakDbfs} / 动态 ${evidence.loudness.dynamicRangeDb} dB / 静音 ${(evidence.loudness.silenceRatio * 100).toFixed(0)}%`,
    )
  }
  if (evidence.timbre !== undefined) {
    lines.push(
      `音色：质心 ${evidence.timbre.centroidHz} Hz / 滚降 ${evidence.timbre.rolloffHz} Hz / 起音 ${evidence.timbre.onsetPerSecond}/s / 调性感 ${evidence.timbre.tonality}`,
    )
  }
  if (evidence.bands !== undefined) lines.push(`低/中/高：${evidence.bands.low} / ${evidence.bands.mid} / ${evidence.bands.high}`)
  if (evidence.mood !== undefined) lines.push(`感觉词：${evidence.mood.join('、')}`)
  if (evidence.energyCurve !== undefined) lines.push(`能量走向：${evidence.energyCurve}`)
  if (evidence.sections !== undefined) {
    lines.push(`能量段落：${evidence.sections.map((s) => `${formatClock(s.start * 1000)}-${formatClock(s.end * 1000)} ${s.level}`).join('；')}`)
  }
  if (packet.sound.provided === true) {
    if (packet.sound.vocalRange !== undefined) lines.push(`人声音域（CixiSound）：${packet.sound.vocalRange}`)
    if (packet.sound.chordsReliable === false) lines.push('和弦：检测不可信，已剔除')
    else if (packet.sound.uniqueChords !== undefined && packet.sound.uniqueChords.length > 0) {
      lines.push(`和弦（CixiSound，根音可信度有限）：${packet.sound.uniqueChords.join(' / ')}`)
    }
  }

  if (packet.lyrics !== null && packet.lyrics.found === true) {
    lines.push('')
    lines.push(`## 歌词（${packet.lyrics.source}，${packet.lyrics.lineCount} 行${packet.lyrics.synced ? '，带时间轴' : ''}）`)
    const preview = String(packet.lyrics.plainLyrics ?? '').split(/\r?\n/).filter(Boolean)
    for (const line of preview.slice(0, 6)) lines.push(`  ${line}`)
    if (preview.length > 6) lines.push(`  …（共 ${preview.length} 行）`)
  } else {
    lines.push('')
    lines.push('## 歌词：没有拿到（不要编造歌词/主题）')
  }

  if (packet.uncertainties.length > 0) {
    lines.push('')
    lines.push('## 不确定项（写评价时必须承认）')
    for (const item of packet.uncertainties) lines.push(`- ${item}`)
  }
  if (packet.doNotClaim.length > 0) {
    lines.push('')
    lines.push('## 禁止编造')
    for (const item of packet.doNotClaim) lines.push(`- ${item}`)
  }

  lines.push('')
  lines.push('## 评分维度（逐项问自己，没证据就跳过）')
  for (const criterion of packet.rubric) {
    lines.push(`### ${criterion.label}`)
    for (const question of criterion.questions) lines.push(`- ${question}`)
  }

  lines.push('')
  lines.push('## 输出结构')
  for (const section of packet.output.sections) lines.push(`- ${section}`)
  lines.push('')
  lines.push('## 写作规则')
  for (const rule of packet.output.rules) lines.push(`- ${rule}`)
  if (packet.focus !== undefined) lines.push(`\n用户特别关注：${packet.focus}`)
  if (packet.audience !== undefined) lines.push(`目标读者：${packet.audience}`)
  return lines.join('\n')
}

/** Small helper for tests/tools: keep numbers tidy. */
export function reviewSummary(packet) {
  return {
    title: packet?.identity?.title,
    hasAudio: packet?.evidence?.loudness !== undefined,
    lyrics: packet?.lyrics?.found === true,
    uncertainties: packet?.uncertainties?.length ?? 0,
    sample: round(packet?.evidence?.loudness?.meanDbfs ?? 0, 1),
  }
}
