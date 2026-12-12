# 音乐之耳 (dsh-music-ear)

给 DSH 的 agent 装一只耳朵。三条听法，各管一段：

1. **输入框下方的收听栏** —— 点「听」用麦克风，点「内录」共享一个标签页的声音（桌面 Chrome/Edge），本地算出这一段的结构特征，agent 用 `music_ear_listen` 读。
2. **Windows 媒体会话（SMTC）** —— 不碰音频，直接读系统「正在播放」：曲名、歌手、专辑、进度、播放状态、来源 App。戴耳机也照样知道在放什么，agent 用 `music_ear_now` 读。
3. **直接分析音频文件** —— 用 ffmpeg（桌面）或内置 MP3/FLAC/WAV 解码（手机）读取本地文件或 http(s) 地址，算响度、速度、调性、音色、能量走向、粗略段落和文字频谱，agent 用 `music_ear_analyze` 读。这是「让 AI 真正听一首歌」最可靠的一条：不需要浏览器开着，也不需要恰好正在播放。

4. **手机系统内录（Android / DSH Mobile）** —— 通过开源 App [DSH Mobile](https://github.com/Soodok/Deepseek-Harness-Local-Android) 的能力桥，用 Android 的 AudioPlaybackCapture 录下别的 App 正在放的声音（包括耳机里的），再用同一套 DSP 分析。每次内录需要用户在系统弹窗点一次授权，agent 用 `music_ear_android_capture` 读。

另有一个 `music_ear_record`：从本机麦克风录 N 秒再分析（外放时有用，戴耳机时什么都听不到）。

## 安装

本仓库自带 bundle patch（`cordis.patch.yml`），两种装法：

1. **本地目录**：把本目录放进一个稳定位置（例如 `D:\DSH\plugins\dsh-music-ear`），在 DSH「设置 → 插件 → 添加插件」里选这个目录；或在 profile 的 `cordis.patch.yml` 追加：
   ```yaml
   - insert:
       - id: dsh-music-ear
         name: '@local/dsh-music-ear'
   ```
   然后重启引擎（设置 → 重启引擎）。
2. **远端**：`github.com/<owner>/<repo>`，装完完全退出 DSH 再打开。

装完在「设置 → 插件」里应能看到「音乐之耳」，输入框下方出现收听栏。

> 依赖：桌面 `music_ear_analyze` / `music_ear_record` 用 PATH 里的 `ffmpeg` / `ffprobe`（不在 PATH 就用 config 指定）。手机上即使没有 ffmpeg，`.mp3/.flac/.wav` 也能用插件内置解码分析整首文件；两个 WASM 依赖会随插件自动安装。收听栏、`music_ear_now`、Android 内录不需要 ffmpeg。

## 手机（Android / DSH Mobile）

宿主 App 是开源的 [DSH Mobile](https://github.com/Soodok/Deepseek-Harness-Local-Android)：它在手机本地跑 DSH 引擎（`127.0.0.1:3080`），另有能力桥 `127.0.0.1:3083`（带 `X-DSH-Token`，token 在引擎环境变量 `DSH_BRIDGE_TOKEN` 里）。

**这个插件不用改 App，也不用重新编译 APK。** Android 内录是 App 已经实现好的 `POST /dev/record` `op=audio`：

1. 把插件装进手机的 DSH profile（`github:owner/repo`、本地 `file:` 目录都行；插件市场/PluginCenter 支持这些 spec）。
2. 用**原生引擎模式**（默认；别切到 Linux 容器——容器里拿不到 `DSH_BRIDGE_TOKEN`，调不了能力桥）。
3. 在 App 里打开「设置 → 权限中心 → 屏幕录制」开关（它同时管 AudioPlaybackCapture）。
4. 对 agent 说「听一下现在放的这首歌」→ `music_ear_android_capture` 会拉起系统授权弹窗，你点「开始录制/立即开始」（如果弹窗里有「分享音频」，保持勾选），它录 N 秒（默认 15，最长 120）再分析。
5. `music_ear_now` 在手机上走 Android 媒体会话（`GET /dev/media`），和你手机上放的是同一首歌。

**限制（Android 规则，不是插件能绕的）：**

- 每次内录都要用户点一次系统弹窗；一次授权只能起一个投影，和录屏共用。
- 目标 App 可以设置 `allowAudioPlaybackCapture=false`，或内容是 DRM，录出来是静音；接口会返回实际字节数，插件会标 `silent`。
- 当前端点按音频 usage 录**所有媒体音频**，不按 App 过滤；一次最长 120 秒，是「录一段」不是「持续听」。
- 需要 Android 10（API 29）以上；App 必须在前台才能弹窗。
- 内录文件是 App 私有目录里的裸 PCM（16-bit 单声道 44.1kHz），插件分析完默认删除（`config.keepAndroidCaptures=true` 可保留）。

## 用法

**听正在放的音乐（外放）**

1. 点收听栏的「听」，允许麦克风，把音乐外放。
2. 问 agent：「刚才那段在放什么？」「这段好听在哪？」

**听浏览器/任意标签页的声音（内录，桌面）**

1. 点「内录」→ 选标签页/窗口，勾上「分享音频」。
2. 这一路采到的就是那条音轨本身；agent 用 `music_ear_listen` 分析。

**知道在放什么歌（戴耳机 / 不用开采集）**

- 直接问：「现在在放哪首歌？」agent 调 `music_ear_now`，读 Windows SMTC。
- 支持 Spotify、QQ 音乐、网易云、浏览器标签页、foobar2000 等所有往系统媒体浮窗报信息的播放器。

**分析一首歌（文件）**

- 「听听 D:\Music\晴天.flac，什么调、多少 BPM、结构怎样？」→ `music_ear_analyze`。
- 长歌默认只分析前 180 秒（`config.defaultAnalyzeSeconds`），可以传 `startSeconds` / `seconds` 指定某一段。

## 工具

| 工具 | 用途 | 依赖 |
|---|---|---|
| `music_ear_listen(windowSeconds)` | 收听栏最近采到的声音摘要 | 用户先点「听/内录」 |
| `music_ear_now()` | Windows 媒体会话：曲目/歌手/进度/App | 无 |
| `music_ear_analyze(path, seconds?, startSeconds?)` | 解码文件/URL 并做完整分析；手机无 ffmpeg 时用内置 MP3/FLAC/WAV 解码 | ffmpeg（桌面）或内置解码 |
| `music_ear_inputs()` | 列麦克风、ffmpeg 是否可用、浏览器采集能力 | ffmpeg（列设备时） |
| `music_ear_record(seconds?, device?)` | Host 侧录麦克风再分析（Windows） | ffmpeg + 麦克风 |
| `music_ear_android_capture(seconds?, waitSeconds?)` | Android 系统内录（AudioPlaybackCapture）并分析；每次系统弹窗授权 | DSH Mobile + Android 10+ |
| `music_ear_lyrics(title?, artist?, path?)` | 歌词：本地 .lrc/.txt 优先，否则 LRCLIB（免费无 key）；无参数时用当前媒体会话 | 网络或本地歌词文件 |
| `music_ear_review(path?, ...)` | 评价素材包：身份/证据/不确定项/评分 rubric/禁止编造清单；**不直接写评价**，由 agent 写 | 先有 analyze 或 Android 内录；歌词可选 |

分析结果里有什么：响度（平均/峰值/动态范围/静音占比）、速度 + 置信度、调性 + 置信度、主要音级、亮度（质心/85% 滚降/起音密度/通量/调性感）、低中高占比、能量走向曲线、按能量切的粗略段落、文字频谱、中文感觉词；文件分析还带时长、编码、码率、采样率、标签（标题/歌手/专辑/年份/流派）。

## 评价工作流

**桌面（Windows）**

1. 有歌的文件：`music_ear_review path=D:Music某歌.flac`；它会自己分析、查歌词、出素材包。
2. 想更深：先调 CixiSound 的 `sound_read` / `sound_structure`，把它的文本作为 `soundReport` 传给 `music_ear_review`（BPM/人声/和弦可靠性会被交叉检查）。
3. 让 agent 按素材包里的 rubric 写评价；没证据的维度会明确标「没测到」。

**手机（DSH Mobile）**

1. 问 agent「现在在放什么」，确认曲目（`music_ear_now`）。
2. `music_ear_android_capture seconds=30` 录一段（最好包含副歌），系统弹窗点「开始」。
3. `music_ear_lyrics`：媒体会话里的翻唱名可能查不到，传原曲的 title/artist（例如「简单爱/周杰伦」），或把同名 `.lrc` 放在文件旁边。
4. `music_ear_review useLastCapture=true`：用刚才那段 + 歌词出素材包。
5. 让 agent 写评价。

手机端限制：一次内录最长 120 秒（每次都要授权），所以「内录评价」是基于一段的听感。要整首，可以分析手机里的 `.mp3/.flac/.wav` 文件（0.6.0 起内置解码，见下）；`.m4a/.aac` 和视频仍需桌面 ffmpeg 或先转格式。

### 手机整首文件（0.6.0，内置解码）

没有 ffmpeg 时，`music_ear_analyze` / `music_ear_review path=...` 会自动用插件内置解码：

- **MP3**：mpg123 WASM
- **FLAC**：libFLAC WASM
- **WAV**：纯 JS（8/16/24/32-bit PCM 与 32-bit float）

两个 WASM 依赖（`mpg123-decoder`、`@wasm-audio-decoders/flac`）在装插件时由 pnpm 自动拉取，不需要系统 ffmpeg。

**不支持**：`.m4a/.aac/.ogg/.opus`、视频文件、QQ 音乐加密的 `.mflac/.mgg`。这些请转成 mp3/flac/wav，或用桌面 ffmpeg。整首解码到内存后按 `seconds` 截取分析，3–5 分钟的歌通常几秒；超长文件建议分段。

## 配置

在 profile 的 `cordis.patch.yml` 里按行 id 覆盖：

```yaml
- id: dsh-music-ear
  config:
    ffmpegPath: 'D:\ffmpeg\bin\ffmpeg.exe'
    ffprobePath: 'D:\ffmpeg\bin\ffprobe.exe'
    defaultAnalyzeSeconds: 180
    maxAnalyzeSeconds: 600
    allowMicRecording: true
    micDevice: '麦克风 (Realtek(R) Audio)'
    maxRecordSeconds: 30
    bridgeOrigin: 'http://127.0.0.1:3083'   # 手机才用；Windows 不需要
    keepAndroidCaptures: false
```

| 键 | 默认 | 说明 |
|---|---|---|
| `ffmpegPath` / `ffprobePath` | `ffmpeg` / `ffprobe` | 可执行文件名或绝对路径 |
| `defaultAnalyzeSeconds` | `180` | 没传 `seconds` 时分析多长 |
| `maxAnalyzeSeconds` | `600` | 单次分析上限 |
| `allowMicRecording` | `true` | 关掉后 `music_ear_record` 直接拒绝 |
| `micDevice` | 空 | 空 = 第一个输入设备 |
| `maxRecordSeconds` | `30` | 录音上限（硬上限 120） |
| `bridgeOrigin` / `bridgeToken` | 空 | 一般不用填：手机默认 `127.0.0.1:3083` + `DSH_BRIDGE_TOKEN` 环境变量 |
| `keepAndroidCaptures` | `false` | 内录的裸 PCM 分析后是否保留 |

## 结构

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半边：环形缓冲、两条路由、工具注册、麦克风录制 |
| `dsp.js` | 纯算术分析：FFT、音级、K-S 调性、起音包络/速度、能量段落、文字频谱 |
| `smtc.js` | Windows 媒体会话桥（PowerShell 长驻助手 + 一次性兜底 + 缓存） |
| `bridge.js` | DSH Mobile 能力桥：`/dev/media`、`/dev/record` 内录流程、PCM 分析 |
| `lyrics.js` | LRCLIB + 本地 .lrc/.txt 歌词，LRC 解析与匹配 |
| `review.js` | 评价素材包：事实/不确定项/rubric/禁止编造清单 |
| `scripts/nowplaying.ps1` | 读 SMTC 的 PowerShell 脚本（ASCII-only，stdin 一问一答） |
| `client.js` | Client 半边：收听栏、麦克风/内录采集、浏览器侧 DSP |
| `util.js` | 数字/时间格式化小工具 |
| `test/*.test.mjs` | 自测：`npm test` 或逐个 `node test/*.test.mjs` |
| `locale/*.json` | 插件管理页的标题与描述 |
| `docs/DETAIL.md` | 插件详情页 |

## 隐私

- 采集只在点「听/内录」后开始，停止立即释放；帧只在内存里，不落盘。
- 发到 Host 的只有统计量（响度/频谱/音级等），不是音频。
- 文件分析只读取指定文件；URL 由 ffmpeg 直接拉流（手机内置解码只处理本地 mp3/flac/wav）。
- SMTC 只读元数据（曲名/歌手/进度），不碰音频。
- 麦克风录制是显式工具调用，默认最长 30 秒。
- Android 内录由系统弹窗逐次授权；录到的是 App 私有目录里的裸 PCM，分析后默认删除。
- 歌词查询只把曲名/歌手发给 LRCLIB；本地 .lrc 优先，不发送文件。

## 限制

- 桌面「内录」只有 Chrome/Edge 的标签页共享；手机浏览器没有 `getDisplayMedia`，手机内录走 DSH Mobile 的原生桥。
- `music_ear_now` 在 Windows 走 SMTC、在 DSH Mobile 走 Android 媒体会话；其他平台会明确说不可用。
- 速度/调性都是估算：短样本、无鼓点、和弦密集时置信度会很低，看 `confidence` 别硬信。
- 不做「听歌识曲」（不认陌生音频），曲目身份来自媒体会话或文件标签。
- 手机内置解码只覆盖 mp3/flac/wav；m4a/aac/ogg/opus/视频和加密格式需要先转码。
- 麦克风路径在 DSH 位于前台、外放时才有意义；戴耳机时它听不到音乐。
