/**
 * In-process audio decoding for phones without ffmpeg.
 *
 * Scope is deliberately small: WAV (parsed here), MP3 (mpg123 WASM) and FLAC
 * (libFLAC WASM). M4A/AAC and encrypted formats are out of scope; callers get a
 * clear error instead of a silent empty analysis.
 *
 * The decoders are lazily imported so a plugin install without node_modules
 * still activates and can use capture/lyrics; only analyze needs them.
 */
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'

const MAX_FILE_BYTES = 240 * 1024 * 1024

function ascii(bytes, start, end) {
  return bytes.toString('ascii', start, end)
}

function unsupported(ext) {
  return new Error(
    `内置解码不支持 ${ext || '这个格式'}。手机端目前支持 mp3 / flac / wav；m4a、aac、ogg 请转格式，或用桌面 ffmpeg；加密的 .mflac/.mgg 任何解码器都读不了。`,
  )
}

/** Parse a RIFF/WAVE file into mono s16le PCM. */
export function parseWav(bytes) {
  if (bytes.length < 44 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 12) !== 'WAVE') {
    throw new Error('不是合法的 WAV 文件')
  }
  let format
  let dataOffset
  let dataSize
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const id = ascii(bytes, offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ' && body + 16 <= bytes.length) {
      let audioFormat = bytes.readUInt16LE(body)
      const channels = bytes.readUInt16LE(body + 2)
      const sampleRate = bytes.readUInt32LE(body + 4)
      const bitsPerSample = bytes.readUInt16LE(body + 14)
      if (audioFormat === 0xfffe && body + 26 <= bytes.length) {
        // WAVEFORMATEXTENSIBLE: SubFormat GUID starts at body + 24.
        audioFormat = bytes.readUInt16LE(body + 24)
      }
      format = { audioFormat, channels, sampleRate, bitsPerSample }
    } else if (id === 'data') {
      dataOffset = body
      dataSize = Math.min(size, bytes.length - body)
    }
    offset = body + size + (size & 1)
  }
  if (format === undefined || dataOffset === undefined || dataSize === undefined) {
    throw new Error('WAV 缺少 fmt 或 data 块')
  }
  const { audioFormat, channels, sampleRate, bitsPerSample } = format
  if (channels < 1 || channels > 8) throw new Error(`WAV 声道数不支持：${channels}`)
  if (sampleRate < 8000 || sampleRate > 192000) throw new Error(`WAV 采样率不支持：${sampleRate}`)
  const bytesPerSample = bitsPerSample / 8
  if (![1, 2, 3, 4].includes(bytesPerSample)) throw new Error(`WAV 位深不支持：${bitsPerSample}`)
  if (audioFormat !== 1 && audioFormat !== 3) throw new Error(`WAV 编码不支持（format=${audioFormat}）`)
  if (audioFormat === 3 && bytesPerSample !== 4) throw new Error('浮点 WAV 只支持 32-bit')
  const frameBytes = channels * bytesPerSample
  const frames = Math.floor(dataSize / frameBytes)
  const pcm = Buffer.alloc(frames * 2)
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0
    for (let channel = 0; channel < channels; channel += 1) {
      const index = dataOffset + frame * frameBytes + channel * bytesPerSample
      let value
      if (audioFormat === 3) value = bytes.readFloatLE(index)
      else if (bytesPerSample === 1) value = (bytes.readUInt8(index) - 128) / 128
      else if (bytesPerSample === 2) value = bytes.readInt16LE(index) / 32768
      else if (bytesPerSample === 3) value = bytes.readIntLE(index, 3) / 8388608
      else value = bytes.readInt32LE(index) / 2147483648
      sum += value
    }
    const mixed = Math.max(-1, Math.min(1, sum / channels))
    pcm.writeInt16LE(Math.round(mixed * 32767), frame * 2)
  }
  return {
    pcm,
    sampleRate,
    channels: 1,
    sourceChannels: channels,
    durationSeconds: frames / sampleRate,
    formatName: 'wav',
    codec: audioFormat === 3 ? 'pcm_f32le' : `pcm_s${bitsPerSample}le`,
    decoder: 'js',
  }
}

function toMonoPcm(channelData, sampleRate) {
  if (!Array.isArray(channelData) || channelData.length === 0) {
    throw new Error('解码器没有返回音频通道')
  }
  const channels = channelData.length
  const frames = Math.min(...channelData.map((channel) => channel.length))
  if (frames === 0) throw new Error('解码器解出 0 帧音频')
  const pcm = Buffer.alloc(frames * 2)
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0
    for (let channel = 0; channel < channels; channel += 1) sum += channelData[channel][frame]
    const mixed = Math.max(-1, Math.min(1, sum / channels))
    pcm.writeInt16LE(Math.round(mixed * 32767), frame * 2)
  }
  return {
    pcm,
    sampleRate,
    channels: 1,
    sourceChannels: channels,
    durationSeconds: frames / sampleRate,
    decoder: 'js',
  }
}

async function decodeMp3(bytes) {
  let MPEGDecoder
  try {
    ;({ MPEGDecoder } = await import('mpg123-decoder'))
  } catch (error) {
    throw new Error(`缺少 mpg123-decoder 依赖（${error?.message ?? error}）；在插件目录运行 npm install 后重试。`)
  }
  const decoder = new MPEGDecoder()
  await decoder.ready
  let result
  try {
    // mpg123-decoder decodes synchronously; await also accepts a promise form.
    result = await decoder.decode(new Uint8Array(bytes))
  } finally {
    decoder.free()
  }
  if (result === undefined || result === null) throw new Error('MP3 解码失败')
  const mono = toMonoPcm(result.channelData, result.sampleRate)
  return {
    ...mono,
    formatName: 'mp3',
    codec: 'mp3',
    warnings: Array.isArray(result.errors) && result.errors.length > 0 ? result.errors.length : 0,
  }
}

async function decodeFlac(bytes) {
  let FLACDecoder
  try {
    ;({ FLACDecoder } = await import('@wasm-audio-decoders/flac'))
  } catch (error) {
    throw new Error(`缺少 @wasm-audio-decoders/flac 依赖（${error?.message ?? error}）；在插件目录运行 npm install 后重试。`)
  }
  const decoder = new FLACDecoder()
  await decoder.ready
  let result
  try {
    result = await decoder.decode(new Uint8Array(bytes))
  } finally {
    decoder.free()
  }
  if (result === undefined || result === null) throw new Error('FLAC 解码失败')
  const mono = toMonoPcm(result.channelData, result.sampleRate)
  return {
    ...mono,
    formatName: 'flac',
    codec: 'flac',
    bitDepth: result.bitDepth,
    warnings: Array.isArray(result.errors) && result.errors.length > 0 ? result.errors.length : 0,
  }
}

function sniff(bytes) {
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WAVE') return 'wav'
  if (bytes.length >= 4 && ascii(bytes, 0, 4) === 'fLaC') return 'flac'
  if (bytes.length >= 3 && ascii(bytes, 0, 3) === 'ID3') return 'mp3'
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3'
  return undefined
}

/**
 * Decode a local audio file to mono s16le PCM.
 *
 * Supported: `.wav`, `.mp3`/`.mpeg`, `.flac`. The returned `pcm` is ready for
 * `frameFeatures`, and `durationSeconds` is the full file duration.
 */
export async function decodeAudioFile(path) {
  const stat = await import('node:fs/promises').then((fs) => fs.stat(path)).catch(() => undefined)
  if (stat === undefined) throw new Error(`文件不存在：${path}`)
  if (!stat.isFile()) throw new Error(`不是文件：${path}`)
  if (stat.size > MAX_FILE_BYTES) throw new Error(`文件太大（${Math.round(stat.size / 1024 / 1024)} MB），先转成较短片段再分析。`)
  const bytes = await readFile(path)
  const ext = extname(path).toLowerCase()
  let kind
  if (ext === '.wav' || ext === '.wave') kind = 'wav'
  else if (ext === '.mp3' || ext === '.mpeg' || ext === '.mpga') kind = 'mp3'
  else if (ext === '.flac') kind = 'flac'
  else if (ext === '.m4a' || ext === '.aac' || ext === '.mp4' || ext === '.ogg' || ext === '.oga' || ext === '.opus' || ext === '.wma') {
    throw unsupported(ext)
  } else kind = sniff(bytes)
  if (kind === 'wav') return parseWav(bytes)
  if (kind === 'mp3') return decodeMp3(bytes)
  if (kind === 'flac') return decodeFlac(bytes)
  throw unsupported(ext || '未知格式')
}
