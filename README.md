# Orca LAN TTS Bridge & Desktop Voice Chat (`lan-tts-bridge`)

A **zero-dependency**, resident [Orca](https://github.com/stablyai/orca) desktop plugin (`trusted-worker`) that adds real-time desktop voice chat (speaker playback + tap-to-record / hands-free raw audio input) and a LAN Edge-TTS HTTP relay (`0.0.0.0:1235`) for mobile voice chat — with **zero modifications** to the official Orca desktop app.

一款**零第三方依赖**的 [Orca](https://github.com/stablyai/orca) 桌面端常驻插件（`trusted-worker`），在不改动官方 Orca 客户端任何源码的前提下，为桌面端提供**实时回复外放**、**点按免长按/免提原声发送**，并同时提供面向局域网手机端的 **Edge-TTS HTTP 中转服务（`0.0.0.0:1235`）** 与跨设备防回声联动。

---

> [!WARNING]
> **免责声明 / Disclaimer**
>
> **Microsoft Edge-TTS 为非官方公共接口，仅供个人学习交流，接口可能随时变动。** 请勿用于商业或高并发生产用途；因上游协议调整导致的不可用需自行适配或替换为官方语音服务。
>
> **Microsoft Edge-TTS is an unofficial public endpoint intended strictly for personal learning and research; the protocol or availability may change at any time without notice.**

---

## Core Features / 核心特性

- **LAN Edge-TTS HTTP Relay (`0.0.0.0:1235`) / 局域网手机 TTS 中转**
  - Backwards-compatible `GET /health`, `POST /tts` (JSON `{ text, voice, rate, pitch }`), and `GET /tts?text=...&voice=...&rate=...` returning `audio/mpeg`.
  - Direct-first outbound connection (compatible with TUN/VPN proxies) with automatic fallback to `HTTPS_PROXY`/`HTTP_PROXY` and Windows WinINET system proxy.
  - 3-way playback routing: **`both`** (phone + desktop, default) / **`desktop`** (PC only) / **`phone`** (mobile only), surfaced in `/health` and `X-Orca-Playback-Route`.
- **Real-Time Desktop Speaker Playback / 电脑端实时外放播报**
  - Connects to the local Orca Named Pipe / Unix Socket NDJSON RPC (`ORCA_USER_DATA_PATH/orca-runtime.json`), supporting both **Follow Active Chat Tab** (`session.tabs.list`) and **Lock Specific Bot Chat** (`bots.roster` / `bots.chats`, filtering out `bot-group-*`).
  - Establishes a `tail` baseline (never replays old history on tab switch), polls `agentSession.history` adaptively (`300ms` active / `1.5s` idle), cleans Markdown/code fences/tables/URLs/paths/hashes, and pipes synthesized MP3 directly to `ffplay -nodisp -autoexit -loglevel quiet -af atempo=... -i pipe:0` (`windowsHide: true`, zero temp files; falls back to hidden STA PowerShell `PresentationCore.MediaPlayer` on Windows).
  - Deduplicates sentences by `(sessionId, itemId, sentenceIndex)`, with instant barge-in stop and **Replay Last**.
- **Tap-to-Record & Hands-Free Raw Audio Upload / 电脑端免长按直传原声**
  - Auto-detects Windows DirectShow microphone **pure-ASCII Alternative Name** (`@device_cm_...`) to avoid non-ASCII device encoding issues (with optional manual override in Settings).
  - Captures 16 kHz mono `s16le` PCM via `ffmpeg` + 400 ms pre-roll ring buffer + pure-TypeScript 300–3400 Hz band-pass VAD & silence watchdog.
  - **Tap mode (default, never hold-to-talk)**: press once to start recording with elapsed seconds, press again to stop & send, or cancel anytime. **Hands-free mode**: automatic VAD capture and commit.
  - Encodes to 48k `.m4a` (automatic `.wav` fallback), uploads via `agentSessionAttachment.uploadStart/Append(384 KiB)/Commit`, settles 200 ms, and delivers `听原声 · <duration>s · <size>：\n<committed.path>` via `agentSession.send` (preserving attachment claim against GC), cleaning up temporary files unconditionally.
- **Cross-Device Echo Guard / 跨设备防回声**
  - Pauses hands-free VAD during desktop playback, followed by a `700ms` cooldown and `500ms` fast noise-floor recalibration.
  - In `both` mode, whenever a LAN phone hits `/tts`, automatically mutes desktop hands-free VAD for `Math.ceil(bytes / 6000) * 1000 + 800` ms (manual tap always interrupts immediately).
- **Status Bar, Shortcuts & Control Panel / 状态栏、快捷键与控制面板**
  - 3 compact status bar controls (`voice-mic`, `voice-route`, `tts-status`) that keep the worker warm (`keepWarm: true`) while enabled.
  - Global shortcuts: **`Ctrl+Shift+V`** (`Cmd+Shift+V` on macOS) to start / stop & send recording; **`Ctrl+Shift+X`** (`Cmd+Shift+X`) to cancel recording or stop playback.
  - Native Orca `components` sidebar panel with target switcher, route/mode controls, live mic meter, one-click mic & TTS self-tests, LAN URLs, hardware/RPC diagnostics, and exportable logs.

---

## Zero Modifications to Official Orca / 零改官方说明

This plugin runs strictly inside Orca's official **Manifest v2 `trusted-worker` plugin system** (`engines.orca: ">=1.4.248"`, `pluginApi: 1`):

- **Zero changes** to the official Orca desktop binary, Electron renderer, or source tree.
- **Zero third-party npm dependencies** (pure Node.js built-ins + TypeScript) and **zero symlinks**, making it compatible with Orca's immutable plugin install and SHA-256 content-hash approval model.
- Declares minimal capabilities (`settings:own` and `workspace:read`) and exits cleanly within Orca's 2 s shutdown grace period by terminating child `ffmpeg`/`ffplay` processes and closing sockets on `deactivate()`.

本插件完全基于官方 Orca **Manifest v2 `trusted-worker` 插件机制**开发：**无需修改、重编译或替换官方 Orca 客户端任何文件**，零第三方 npm 依赖、零符号链接，直接遵循官方内容哈希与 `--approve <fingerprint>` 审批安装机制。

---

## Requirements / 运行前提

- **Orca Desktop** `>= 1.4.248`
- **FFmpeg & FFplay** in `PATH` (or `%LOCALAPPDATA%\ffmpeg\*\bin` / WinGet / Chocolatey on Windows)
  - `ffmpeg` is required for microphone capture and `.m4a` encoding (`.wav` fallback needs no encoder).
  - `ffplay` is used for zero-temp-file pipe playback (on Windows, falls back automatically to built-in PowerShell `PresentationCore.MediaPlayer` if `ffplay` is absent).

---

## Installation / 安装方法

### Option 1: Install from a Local Clone / 本地目录安装

```powershell
# 1. Clone the repository
git clone https://github.com/milissil/orca-lan-tts-plugin.git
cd orca-lan-tts-plugin

# 2. Validate & preview approval fingerprint (does not install yet)
orca plugin validate .
orca plugin install . --json

# 3. Install with the printed approval fingerprint (ap1-...)
orca plugin install . --approve <approvalFingerprint>
```

### Option 2: Install Directly from GitHub / 从 GitHub 仓库安装

```powershell
# 1. Preview permissions and obtain the approval fingerprint
orca plugin install https://github.com/milissil/orca-lan-tts-plugin --json

# 2. Approve and enable
orca plugin install https://github.com/milissil/orca-lan-tts-plugin --approve <approvalFingerprint>
```

Verify the LAN relay after installation / 安装后验证：

```powershell
curl http://127.0.0.1:1235/health
```

---

## Development & Verification / 开发与校验

```powershell
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin inspect .
```

## License

[MIT](./LICENSE) © 2026 milissil
