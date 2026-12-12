# 音乐之耳

在输入框下方加一条收听栏，并给 agent 八个工具。它把「听音乐」拆成四条互补的路径，因为任何单独一条都不够：

| 路径 | 拿到什么 | 什么时候用 |
|---|---|---|
| 收听栏（麦克风 / 标签页音频） | 实时声学特征帧 | 音乐正在放，想让 agent 跟着听 |
| Windows 媒体会话（SMTC） | 曲名、歌手、专辑、进度、播放状态、来源 App | 只想确认「在放什么」，戴耳机也行 |
| ffmpeg / 内置解码文件 | 完整分析：响度、速度、调性、音色、能量段落、频谱；手机可用内置 MP3/FLAC/WAV 解码 | 用户点名一首歌，或想认真分析一首 |
| Android 系统内录（DSH Mobile） | 其他 App 正在放的 PCM → 同样的完整分析 | 手机上戴耳机听歌，想让 agent 真的听到 |

## 用法

1. 点收听栏的「听」→ 允许麦克风 → 外放音乐；或点「内录」→ 选标签页并勾「分享音频」（桌面 Chrome/Edge）。
2. 直接问 agent：「现在在放什么？」（读媒体会话，不采集）。
3. 或者：「分析一下 D:\Music\晴天.flac」「这段的调性和 BPM 是多少？」（ffmpeg 解码）。
4. 再点「停止」，采集立即释放。

## agent 读到什么

`music_ear_listen(windowSeconds)`：覆盖时长、响度均值/峰值/落差、速度 BPM + 置信度、调性 + 置信度、频谱质心/通量/起音密度、低中高占比、主要音级、文字频谱、感觉词，外加当前媒体会话。

`music_ear_now()`：曲名、歌手、专辑、进度 `2:13/4:29`、播放状态、来源 App。

`music_ear_analyze(path, seconds?, startSeconds?)`：

| 字段 | 含义 |
|---|---|
| `media` / `tags` | 时长、编码、码率、采样率、声道；标题/歌手/专辑/年份/流派 |
| `loudness` | dBFS 均值、峰值、动态范围、静音帧占比 |
| `tempo` | BPM + 置信度（起音包络自相关 + 峰值间隔修正） |
| `key` | 调性（Krumhansl-Schmuckler 模板相关）+ 置信度 |
| `brightness` | 质心、85% 滚降、通量、起音密度 |
| `tonality` | 1 − 频谱平坦度，越高越「有音高」 |
| `bands` / `chroma` | 低中高占比 / 占比最高的三个音级 |
| `energyCurve` / `sections` | 能量走向（▁▂▃▄▅▆▇█）与按能量切的粗略段落 |
| `spectrum` | 12 行文字频谱（上=高频，左→右=时间） |
| `mood` | 由上面几项推的中文感觉词（低频厚、鼓点密…） |

`music_ear_inputs()`：ffmpeg 是否可用、输入设备列表、浏览器采集能力、当前采集状态；Android 上换成能力桥状态与内录开关状态。

`music_ear_lyrics(title?, artist?, path?)`：本地 .lrc/.txt 优先，否则 LRCLIB；返回纯文本/带时间轴歌词与行数。翻唱可传原曲信息。

`music_ear_review(...)`：把声学证据、歌词、可选的 CixiSound 文本合成评价素材包：身份、事实、不确定项、评分 rubric、禁止编造清单。它**不写评价**，只给 agent 写评价的依据。

`music_ear_android_capture(seconds?, waitSeconds?)`：通过 DSH Mobile 的能力桥录一段其他 App 的声音并做上面的完整分析；返回文件大小、实际采样率、是否静音，以及当时媒体会话里的曲目。每次调用都会拉起系统授权弹窗，需要用户点「开始录制」。

`music_ear_record(seconds?, device?)`：从本机麦克风录 N 秒并返回同样的分析结果；`silent` 会提示「几乎没录到声音」。

## 评价工作流

- 桌面：`music_ear_analyze`（或 CixiSound 的 `sound_read`/`sound_structure`）→ `music_ear_lyrics` → `music_ear_review` → agent 按 rubric 写评价。
- 手机：`music_ear_now` → `music_ear_android_capture`（20–40 秒，含副歌）→ `music_ear_lyrics`（翻唱传原曲名）→ `music_ear_review useLastCapture=true`。
- 素材包会明确标出不能引用的东西：低置信 BPM/调性、检测失败的和弦、缺失的歌词、只分析了一段而不是整首。

## 手机内录（Android）

宿主是开源的 DSH Mobile（[GitHub](https://github.com/Soodok/Deepseek-Harness-Local-Android)）：手机本地跑 DSH 引擎，能力桥在 `127.0.0.1:3083`，token 在 `DSH_BRIDGE_TOKEN`。App 已经实现了 `POST /dev/record` 的 `op=audio`（AudioPlaybackCapture），所以：

- 用原生引擎模式（默认）；Linux 容器模式拿不到 `DSH_BRIDGE_TOKEN`，调不了能力桥；
- 插件只做「请求授权 → 轮询状态 → 读 PCM → 分析」，不碰 App 源码，也不用重编 APK；
- 在权限中心打开「屏幕录制」开关（同时管音频回环）；
- 每次内录都要用户在系统弹窗点一次（有「分享音频」选项就保持勾选）；一次授权只能起一个投影；
- 目标 App 可以拒绝被采集，DRM 内容录不到，插件会标 `silent`；
- 端点是「录 N 秒（1–120）」而不是持续流；录制文件是 App 私有目录的裸 PCM，分析后默认删除。

## 手机整首文件（0.6.0 内置解码）

没有 ffmpeg 时，`music_ear_analyze` / `music_ear_review path=...` 自动用插件内置解码：MP3（mpg123 WASM）、FLAC（libFLAC WASM）、WAV（8/16/24/32-bit PCM 与 32-bit float）。依赖随插件安装，不需要系统 ffmpeg。

不支持 `.m4a/.aac/.ogg/.opus`、视频，以及 QQ 音乐加密的 `.mflac/.mgg`；这些要先转成 mp3/flac/wav，或用桌面 ffmpeg。整首解码到内存后按 `seconds` 截取分析；3–5 分钟的歌通常几秒。

## 为什么是这三条腿

**Windows 媒体会话**是唯一能「戴耳机也知道在放什么」的信息源，而且不需要任何音频权限：它读的就是系统媒体浮窗里的元数据。插件用一个长驻 PowerShell 助手（`scripts/nowplaying.ps1`）读 WinRT 的 `GlobalSystemMediaTransportControlsSessionManager`，一问一答走 stdin/stdout，避免每次轮询都付一次 PowerShell 启动成本；助手挂了会退化成一次性调用。

**文件解码**是唯一能「认真分析一首歌」的路径：拿到的是真实样本，不是压缩过的特征帧。桌面走 ffmpeg；手机没有 ffmpeg 时，MP3（mpg123 WASM）、FLAC（libFLAC WASM）、WAV（纯 JS）在插件进程内解码。解码成 44.1 kHz 单声道 s16le 后，FFT 帧 4096/跳 2048 算频谱与音级；再加一遍 5.8 ms 跳的 RMS 包络专门给速度用——21.5 帧/秒的粗包络会把 120 BPM 读成 117，细包络 + 峰值间隔修正能读回 120。

**浏览器采集**是唯一「跟着正在放的流」的路径：`getDisplayMedia` 在桌面 Chrome/Edge 上能把标签页音轨直接交给 Web Audio，特征帧经 localhost HTTP 送回 Host。手机 WebView 没有这个接口，所以手机上只有媒体会话这一条。

## 限制

- 桌面内录只有 Chrome/Edge 的标签页共享；手机 WebView 没有 `getDisplayMedia`，手机内录走 DSH Mobile 的原生 AudioPlaybackCapture。
- `music_ear_now` 在 Windows 走 SMTC、在 DSH Mobile 走 Android 媒体会话；其他平台会明确报不可用。
- 不做「听歌识曲」：曲目身份来自媒体会话或文件标签，不来自音频指纹。
- 速度/调性都是估算：短样本、无鼓点、和弦密集时置信度会很低，看 `confidence` 别硬信；BPM 存在半速/倍速歧义。
- 麦克风路径在 DSH 前台、外放时才有意义；戴耳机时它听不到音乐，应该用媒体会话、文件分析或 Android 内录。

## 隐私

- 采集只在点「听/内录」后开始，停止即释放；音频帧只在内存里，不落盘。
- 发给 Host 的只有统计量（响度/频谱/音级），不是音频本身。
- 媒体会话只读元数据；文件分析只读指定路径；URL 由 ffmpeg 直接拉流（手机内置解码只处理本地 mp3/flac/wav）。
- 麦克风录制是显式工具调用，最长 30 秒（可配置，硬上限 120）。
- Android 内录逐次弹窗授权；录到的 PCM 分析后默认删除（`keepAndroidCaptures` 可保留）。
- 手机内录评价基于一段（最长 120 秒/次）；要整首可分析手机里的 mp3/flac/wav（内置解码），m4a/aac/视频仍需转格式或桌面。
