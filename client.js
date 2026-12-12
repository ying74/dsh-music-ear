/**
 * Client half of the music ear: the bar under the composer.
 *
 * It owns the audio the browser is allowed to share (microphone, or a tab's
 * audio on desktop Chrome/Edge), turns it into compact feature frames every
 * 240 ms, and posts the frames to the Host twice a second and a bit. The bar
 * also polls the Host for the Windows media session so the user sees what the
 * agent will see ("♪ 晴天 - 周杰伦").
 *
 * Why the DSP lives here: the samples never leave the machine and never leave
 * this tab; only loudness/spectrum/pitch summaries travel over localhost.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-music-ear',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const INGEST = '/api/dsh-music-ear/ingest'
    const STATUS = '/api/dsh-music-ear/now'

    // 40ms per tick keeps the onset envelope fine enough for a tempo estimate;
    // one analysis frame is kept every 6 ticks (240ms), which is plenty for the
    // loudness/spectrum side of the summary.
    const TICK_MS = 40
    const FRAME_EVERY = 6
    const FLUSH_MS = 1600
    const POLL_PLAYING_MS = 8000
    const POLL_IDLE_MS = 25000
    const POLL_PAUSED_MS = 1000
    const ONSET_TICKS = 240
    const TICK_SECONDS = TICK_MS / 1000
    const BPM_MIN_LAG = 7
    const BPM_MAX_LAG = 25
    const SPEC_EDGES = [40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 16000]

    // Android WebView has no getDisplayMedia, but the Host can capture system
    // audio through DSH Mobile's capability bridge; the bar points at that.
    const ANDROID_UA = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)

    const store = {
      on: false,
      source: null,
      level: 0,
      frames: 0,
      since: 0,
      error: null,
      tempo: null,
      now: null,
      caps: {},
      locale: undefined,
      hidden: false,
    }
    const listeners = new Set()
    const emit = () => {
      for (const listener of listeners) listener()
    }

    let session = null
    let pending = []
    let pollTimer = undefined

    function clamp01(value) {
      return Math.min(1, Math.max(0, value))
    }

    function release() {
      if (session === null) return
      const current = session
      session = null
      if (current.ticker !== undefined) clearInterval(current.ticker)
      if (current.flush !== undefined) clearInterval(current.flush)
      try {
        for (const track of current.stream.getTracks()) track.stop()
      } catch {
        // the stream may already be gone
      }
      current.audio.close().catch(() => undefined)
    }

    function post(payload) {
      return fetch(INGEST, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(() => undefined)
    }

    function stop() {
      if (!store.on) return
      release()
      pending = []
      store.on = false
      store.source = null
      store.level = 0
      store.error = null
      store.tempo = null
      emit()
      post({ state: { recording: false, source: 'none', error: null }, frames: [] })
    }

    /** Log-spaced bin → spectrum band table, computed once per session. */
    function makeBandOf(bins, sampleRate) {
      const bandOf = new Uint8Array(bins)
      const hzPerBin = sampleRate / 2 / bins
      for (let index = 0; index < bins; index += 1) {
        const hz = index * hzPerBin
        let band = 0
        while (band < SPEC_EDGES.length - 2 && hz >= SPEC_EDGES[band + 1]) band += 1
        bandOf[index] = hz >= SPEC_EDGES[0] && hz < SPEC_EDGES[SPEC_EDGES.length - 1] ? band : 255
      }
      return bandOf
    }

    /**
     * One analysis frame from the analyser.
     *
     * Chroma uses the MIDI mapping (A4 = 440 Hz is pitch class 9, not 0 — the
     * 0.1.0 build was three semitones off, which poisoned every key estimate).
     */
    function readFrame(current) {
      const analyser = current.analyser
      const sampleRate = current.audio.sampleRate
      const bins = analyser.frequencyBinCount
      const db = new Float32Array(bins)
      analyser.getFloatFrequencyData(db)
      const time = new Float32Array(analyser.fftSize)
      analyser.getFloatTimeDomainData(time)

      let energy = 0
      for (let index = 0; index < time.length; index += 1) energy += time[index] * time[index]
      const rms = Math.sqrt(energy / time.length)

      const hzPerBin = sampleRate / 2 / bins
      const bandOf = current.bandOf ?? makeBandOf(bins, sampleRate)
      const mags = new Float32Array(bins)
      const chroma = new Array(12).fill(0)
      const spec = new Array(12).fill(0)
      let total = 0
      let weighted = 0
      let low = 0
      let mid = 0
      let high = 0

      for (let index = 2; index < bins; index += 1) {
        const magnitude = 10 ** (db[index] / 20)
        mags[index] = magnitude
        total += magnitude
        const band = bandOf[index]
        if (band !== 255) spec[band] += magnitude
        const hz = index * hzPerBin
        if (hz > 8000) continue
        weighted += hz * magnitude
        if (hz < 250) low += magnitude
        else if (hz < 2000) mid += magnitude
        else high += magnitude
        if (hz >= 60) {
          const pc = (((Math.round(12 * Math.log2(hz / 440)) + 9) % 12) + 12) % 12
          chroma[pc] += magnitude
        }
      }

      let flux = 0
      if (current.previous !== undefined && current.previous.length === bins) {
        for (let index = 2; index < bins; index += 1) {
          const delta = mags[index] - current.previous[index]
          if (delta > 0) flux += delta
        }
      }
      current.previous = mags

      let specPeak = 0
      for (const value of spec) if (value > specPeak) specPeak = value
      for (let index = 0; index < spec.length; index += 1) {
        spec[index] = specPeak > 0 ? Math.sqrt(clamp01(spec[index] / specPeak)) : 0
      }

      const bandTotal = low + mid + high
      const frame = {
        t: Date.now(),
        rms: 20 * Math.log10(rms + 1e-9),
        centroid: total > 0 ? weighted / total : 0,
        flux: total > 0 ? flux / total : 0,
        low: bandTotal > 0 ? low / bandTotal : 0,
        mid: bandTotal > 0 ? mid / bandTotal : 0,
        high: bandTotal > 0 ? high / bandTotal : 0,
        chroma,
        spec,
      }
      return { frame, onset: frame.flux }
    }

    /**
     * Autocorrelation on the 25 Hz onset envelope. Lags of 7–25 ticks cover
     * roughly 60–214 BPM; the result is folded into 60–180 so a half-time
     * reading does not look like a different song. A perfectly periodic signal
     * scores just as well at twice its period, so the shortest near-best lag wins.
     */
    function estimateTempo(values) {
      if (!Array.isArray(values) || values.length < 80) return null
      const average = values.reduce((sum, value) => sum + value, 0) / values.length
      const signal = values.map((value) => value - average)
      const scores = []
      let bestScore = 0
      let scoreSum = 0
      for (let lag = BPM_MIN_LAG; lag <= BPM_MAX_LAG; lag += 1) {
        let acc = 0
        for (let index = lag; index < signal.length; index += 1) acc += signal[index] * signal[index - lag]
        acc /= signal.length - lag
        scores.push({ lag, score: acc })
        scoreSum += acc
        if (acc > bestScore) bestScore = acc
      }
      if (bestScore <= 0) return null
      const meanScore = scoreSum / Math.max(scores.length, 1)
      const chosen = scores.find((entry) => entry.score >= bestScore * 0.85) ?? scores[scores.length - 1]
      const confidence = clamp01((chosen.score - meanScore) / (bestScore + 1e-9))
      let bpm = 60 / (chosen.lag * TICK_SECONDS)
      while (bpm > 180) bpm /= 2
      while (bpm < 60) bpm *= 2
      return { bpm: Math.round(bpm), confidence: Math.round(confidence * 100) / 100 }
    }

    function capsSnapshot() {
      const media = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
      return {
        mic: typeof media?.getUserMedia === 'function',
        systemAudio: typeof media?.getDisplayMedia === 'function',
      }
    }

    function tick() {
      if (session === null) return
      const current = session
      try {
        const { frame, onset } = readFrame(current)
        current.onset.push(onset)
        if (current.onset.length > ONSET_TICKS) current.onset.shift()
        current.ticks += 1

        store.level = clamp01((frame.rms + 60) / 60)
        if (current.ticks % FRAME_EVERY === 0) {
          pending.push(frame)
          store.frames += 1
        }
        if (current.ticks % 8 === 0) {
          const tempo = estimateTempo(current.onset)
          if (tempo !== null) store.tempo = tempo
        }
        if (current.ticks % 3 === 0) emit()
      } catch (error) {
        store.error = String(error?.message ?? error)
        emit()
      }
    }

    function flush() {
      if (pending.length === 0) return
      const frames = pending
      pending = []
      post({
        state: {
          recording: true,
          source: store.source === 'system' ? 'system' : 'microphone',
          error: null,
          tempo: store.tempo,
          caps: store.caps,
        },
        frames,
      })
    }

    function errorCode(code) {
      if (code === 'NotAllowedError' || code === 'SecurityError') return 'permission-denied'
      if (code === 'NotFoundError' || code === 'DevicesNotFoundError') return 'no-device'
      if (code === 'NotReadableError' || code === 'TrackStartError') return 'device-busy'
      if (code === 'NotSupportedError') return 'not-supported'
      return code
    }

    async function start(source) {
      store.error = null
      if (store.on) stop()
      const media = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined
      if (media === undefined) {
        store.error = 'no-media-api'
        emit()
        return
      }
      const wanted = source === 'system' ? 'system' : 'mic'
      try {
        let stream
        if (wanted === 'system') {
          if (typeof media.getDisplayMedia !== 'function') {
            store.error = 'no-system-audio'
            emit()
            return
          }
          // Chrome only hands out an audio track together with a video track,
          // and stopping that video track ends the whole capture — so it stays
          // alive (unconnected) until stop() releases everything.
          stream = await media.getDisplayMedia({
            video: true,
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          })
          if (stream.getAudioTracks().length === 0) {
            for (const track of stream.getTracks()) track.stop()
            store.error = 'no-system-track'
            emit()
            return
          }
        } else {
          stream = await media.getUserMedia({
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          })
        }

        const AudioContextCtor = window.AudioContext ?? window.webkitAudioContext
        if (AudioContextCtor === undefined) {
          for (const track of stream.getTracks()) track.stop()
          store.error = 'no-audio-context'
          emit()
          return
        }
        const audio = new AudioContextCtor()
        await audio.resume().catch(() => undefined)
        const node = audio.createMediaStreamSource(stream)
        const analyser = audio.createAnalyser()
        analyser.fftSize = 2048
        analyser.smoothingTimeConstant = 0.35
        node.connect(analyser)

        session = {
          stream,
          audio,
          analyser,
          source: wanted,
          previous: undefined,
          bandOf: makeBandOf(analyser.frequencyBinCount, audio.sampleRate),
          onset: [],
          ticks: 0,
          ticker: undefined,
          flush: undefined,
        }
        for (const track of stream.getAudioTracks()) {
          track.onended = () => {
            if (session !== null && session.stream === stream) stop()
          }
        }
        store.on = true
        store.source = wanted
        store.since = Date.now()
        store.frames = 0
        store.tempo = null
        store.caps = capsSnapshot()
        emit()

        session.ticker = setInterval(tick, TICK_MS)
        session.flush = setInterval(flush, FLUSH_MS)
      } catch (error) {
        const code = String(error?.name ?? error?.message ?? error)
        store.on = false
        store.source = null
        store.error = errorCode(code)
        emit()
      }
    }

    function pollNow() {
      clearTimeout(pollTimer)
      fetch(STATUS, { headers: { accept: 'application/json' } })
        .then((response) => (response.ok ? response.json() : undefined))
        .then((body) => {
          if (body === null || typeof body !== 'object') return
          if (body.now !== undefined) store.now = body.now
          if (body.ear !== null && typeof body.ear === 'object' && body.ear.caps !== undefined) {
            store.caps = body.ear.caps
          }
          emit()
        })
        .catch(() => undefined)
        .finally(() => {
          if (store.hidden === true) {
            pollTimer = setTimeout(pollNow, 60000)
            return
          }
          const delay =
            store.on || store.now?.playing === true
              ? POLL_PLAYING_MS
              : store.now?.available === false
                ? POLL_IDLE_MS
                : POLL_IDLE_MS
          pollTimer = setTimeout(pollNow, delay)
        })
    }

    function nowTitle() {
      const now = store.now
      if (now === null || now === undefined || now.available !== true) return ''
      if (typeof now.title !== 'string' || now.title === '') return ''
      return typeof now.artist === 'string' && now.artist !== '' ? `${now.title} - ${now.artist}` : now.title
    }

    function labels(locale) {
      const dictionary = {
        zh: {
          listen: '听',
          listening: '聆听中',
          system: '内录',
          systemOn: '内录中',
          stop: '停止',
          hint: '麦克风 · 仅前台',
          nowPrefix: '♪',
          mediaOff: '系统媒体读不到（不影响听声音）',
          androidHint: '手机内录：对 agent 说「听一下现在放的」',
          androidTitle: 'Android 内录由 agent 调用 music_ear_android_capture，系统弹窗点「开始录制」',
          listenTitle: '用麦克风听（外放时有效；戴耳机听不到）',
          systemTitle: '共享一个标签页的声音（桌面 Chrome/Edge，勾选「分享音频」）',
          errors: {
            'permission-denied': '麦克风权限被拒',
            'no-device': '没有可用的麦克风',
            'device-busy': '麦克风被别的程序占用',
            'no-media-api': '页面没有录音接口',
            'no-system-audio': '这个浏览器不支持共享音频（用桌面 Chrome/Edge）',
            'no-system-track': '共享时没勾「分享音频」，没分到音轨',
            'no-audio-context': '页面没有 AudioContext',
            'not-supported': '这个来源不支持采集',
            'android-capture-hint': '手机内录：对 agent 说「听一下现在放的」',
          },
        },
        en: {
          listen: 'Listen',
          listening: 'Listening',
          system: 'Capture',
          systemOn: 'Capturing',
          stop: 'Stop',
          hint: 'Microphone · foreground only',
          nowPrefix: '♪',
          mediaOff: 'media session unavailable (audio still works)',
          androidHint: 'phone capture: ask the agent to listen',
          androidTitle: 'Android capture runs through music_ear_android_capture and asks for system consent',
          listenTitle: 'Listen through the microphone (speakers only; headphones are silent)',
          systemTitle: 'Share a tab’s audio (desktop Chrome/Edge, tick “share audio”)',
          errors: {
            'permission-denied': 'microphone permission denied',
            'no-device': 'no microphone available',
            'device-busy': 'the microphone is used by another program',
            'no-media-api': 'this page has no recording API',
            'no-system-audio': 'this browser cannot share audio (use desktop Chrome/Edge)',
            'no-system-track': 'the capture has no audio track (no “share audio” ticked)',
            'no-audio-context': 'this page has no AudioContext',
            'not-supported': 'this source cannot be captured',
            'android-capture-hint': 'phone capture: ask the agent to listen',
          },
        },
      }
      let language = 'zh'
      try {
        const snapshot = locale?.getLocale?.() ?? locale?.getSnapshot?.()
        const first = Array.isArray(snapshot?.languages) ? snapshot.languages[0] : snapshot?.language
        if (typeof first === 'string' && first.toLowerCase().startsWith('en')) language = 'en'
      } catch {
        language = 'zh'
      }
      return dictionary[language] ?? dictionary.zh
    }

    const css = [
      '.dsh-ear-bar{display:flex;align-items:center;gap:6px;padding:4px 2px;font-size:12px;min-width:0;',
      'color:var(--dsw-alias-label-secondary);}',
      '.dsh-ear-button{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;flex:none;',
      'border-radius:13px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);',
      'color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;}',
      '.dsh-ear-button:hover{border-color:var(--dsw-alias-border-l2);}',
      '.dsh-ear-button[data-ghost="true"]{opacity:.6;}',
      '.dsh-ear-button[data-live="true"]{border-color:var(--dsw-alias-state-success-primary);}',
      '.dsh-ear-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);}',
      '.dsh-ear-dot[data-on="true"]{background:var(--dsw-alias-state-success-primary);}',
      '.dsh-ear-meter{position:relative;width:56px;height:4px;flex:none;border-radius:2px;overflow:hidden;',
      'background:var(--dsw-alias-bg-layer-2);}',
      '.dsh-ear-meter>i{position:absolute;inset:0 auto 0 0;width:0;border-radius:2px;',
      'background:var(--dsw-alias-brand-primary);transition:width 120ms linear;}',
      '.dsh-ear-text{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dsh-ear-error{color:var(--dsw-alias-state-error-primary);}',
    ].join('')

    function EarBar() {
      const [, force] = React.useState(0)
      React.useEffect(() => {
        const listener = () => force((value) => value + 1)
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }, [])
      React.useEffect(() => {
        const onVisibility = () => {
          store.hidden = document.visibilityState === 'hidden'
          if (store.hidden !== true) pollNow()
        }
        document.addEventListener('visibilitychange', onVisibility)
        pollNow()
        return () => {
          document.removeEventListener('visibilitychange', onVisibility)
          clearTimeout(pollTimer)
          pollTimer = undefined
        }
      }, [])
      React.useEffect(() => () => stop(), [])

      const t = labels(store.locale)
      const caps = store.caps ?? {}
      const seconds = store.on ? Math.max(0, Math.round((Date.now() - store.since) / 1000)) : 0
      const title = nowTitle()
      const tempo = store.on && store.tempo !== null ? ` · ${store.tempo.bpm} BPM` : ''

      let status
      if (store.error !== null) {
        status = t.errors[store.error] ?? store.error
      } else if (store.on) {
        const head = store.source === 'system' ? t.systemOn : t.listening
        status = `${head} ${seconds}s${tempo}${title === '' ? '' : ` · ${t.nowPrefix} ${title}`}`
      } else if (title !== '') {
        status = `${t.nowPrefix} ${title}`
      } else if (store.now?.available === false && store.now.reason === 'platform-unsupported') {
        status = t.mediaOff
      } else {
        status = t.hint
      }

      const systemKnown = caps.systemAudio === true
      const children = [
        h('style', { key: 'style' }, css),
        h(
          'button',
          {
            key: 'listen',
            type: 'button',
            className: 'dsh-ear-button',
            title: t.listenTitle,
            'data-live': String(store.on && store.source === 'mic'),
            'aria-pressed': store.on && store.source === 'mic',
            onClick: () => (store.on && store.source === 'mic' ? stop() : start('mic')),
          },
          h('span', { className: 'dsh-ear-dot', 'data-on': String(store.on && store.source === 'mic'), 'aria-hidden': true }),
          store.on && store.source === 'mic' ? t.stop : t.listen,
        ),
      ]
      if (systemKnown) {
        children.push(
          h(
            'button',
            {
              key: 'system',
              type: 'button',
              className: 'dsh-ear-button',
              title: t.systemTitle,
              'data-live': String(store.on && store.source === 'system'),
              'aria-pressed': store.on && store.source === 'system',
              onClick: () => (store.on && store.source === 'system' ? stop() : start('system')),
            },
            store.on && store.source === 'system' ? t.stop : t.system,
          ),
        )
      } else {
        children.push(
          h(
            'button',
            {
              key: 'system-ghost',
              type: 'button',
              className: 'dsh-ear-button',
              'data-ghost': 'true',
              title: ANDROID_UA ? t.androidTitle : t.errors['no-system-audio'],
              onClick: () => {
                store.error = ANDROID_UA ? 'android-capture-hint' : 'no-system-audio'
                emit()
              },
            },
            t.system,
          ),
        )
      }
      children.push(
        h('div', { key: 'meter', className: 'dsh-ear-meter', role: 'presentation' }, h('i', { style: { width: `${Math.round(store.level * 100)}%` } })),
        h('span', { key: 'text', className: store.error !== null ? 'dsh-ear-text dsh-ear-error' : 'dsh-ear-text' }, status),
      )
      return h('div', { className: 'dsh-ear-bar' }, children)
    }

    const pluginModule = {
      inject: ['slots'],
      apply(ctx) {
        try {
          store.locale = ctx.get('locale')
        } catch {
          store.locale = undefined
        }
        store.caps = capsSnapshot()
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            { name: 'conversation.composer.dock', id: 'dsh-music-ear', order: 20 },
            EarBar,
          ),
        )
      },
    }

    if (typeof window !== 'undefined' && window.__DSH_MUSIC_EAR_TEST__ === true) {
      pluginModule.__test = { readFrame, estimateTempo, makeBandOf, capsSnapshot, store, start, stop, tick, labels }
    }

    return pluginModule
  },
})
