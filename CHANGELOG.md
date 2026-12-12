# Changelog

## 0.6.0 — 2026-12-12

- 手机没有 ffmpeg 时，`music_ear_analyze` / `music_ear_review` 用插件内置解码分析整首 **MP3 / FLAC / WAV**：
  `mpg123-decoder`（WASM）、`@wasm-audio-decoders/flac`（libFLAC WASM）、纯 JS WAV（8/16/24/32-bit PCM、32-bit float）。
- 解码后仍走同一套 DSP（响度/BPM/调性/音色/能量段落/频谱），并按 `seconds`/`startSeconds` 截取。
- 明确拒绝：`.m4a/.aac/.ogg/.opus`、视频、加密 `.mflac/.mgg`。
- 依赖随 `github:` / `file:` 安装自动拉取；本地 `link:` 安装需在插件目录 `npm install`。

## 0.5.0 — 2026-12-12

- Windows SMTC / Android 媒体会话：`music_ear_now`。
- 浏览器收听栏、麦克风/标签页内录、`music_ear_listen`。
- Android 系统内录（DSH Mobile AudioPlaybackCapture）：`music_ear_android_capture`。
- ffmpeg 文件/URL 分析：`music_ear_analyze`。
- 歌词：LRCLIB + 本地 `.lrc/.txt`，引擎 fetch 失败时走 curl：`music_ear_lyrics`。
- 评价素材包：事实/不确定项/rubric/禁止编造清单：`music_ear_review`。
- 可移植 `music-review` skill（`extras/music-review/SKILL.md`）。
