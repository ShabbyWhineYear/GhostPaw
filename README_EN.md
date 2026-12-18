# 🐾 GhostPaw — Phantom Background Computer-Use for Multi-Agent Harnesses

<p align="center">
  <a href="README.md">简体中文</a> | <strong>English</strong>
</p>

<p align="center">
  <img src="./assets/ghostpaw-showcase-banner.png" alt="GhostPaw Neon Hollow Cursor Showcase" width="100%" />
</p>

<p align="center">
  <b>Background Window Activation · Occluded Window Passthrough · Multi-Sub-Agent Parallel Neon Hollow Cursors · Phantom X-Ray Live Mirror</b><br/>
  <sub>Built for <b>DeepSeek Harness (dsh)</b> · <b>Claude Code</b> · <b>OpenAI Codex</b> · <b>Google Antigravity</b> · <b>Cursor</b> · <b>Windsurf</b></sub>
</p>

---

## ✨ Why GhostPaw?

Traditional `computer-use` tools hijack your physical mouse cursor and force target windows to the foreground — making it impossible for you to use your computer while an AI agent works, and impossible for multiple sub-agents to operate different desktop apps in parallel.

**GhostPaw** solves this at the OS window-manager and accessibility level across both **Windows** and **macOS**:

1. **🔇 100% Non-Focus-Stealing Background Launch & Activation (`launch_background`)**:
   - **Windows**: Launches or restores desktop applications in the background via `ShowWindowAsync(SW_SHOWNOACTIVATE)` + Foreground Focus Shield without ever stealing your active keyboard/mouse focus or altering your foreground Z-order.
   - **macOS (`darwin`)**: Launches or attaches to apps via `NSWorkspaceOpenConfiguration (activates = NO)` / `open -g` (plus automatic background `newDocument:` menu invocation and `Open`-panel dismissal for document-based apps like `TextEdit`) while keeping `isActive = 0` and preserving your foreground app focus.
2. **👻 Occluded Window Passthrough & Hardware-Accelerated Capture (`GhostPawWin32BgV6` Persistent Engine & `ghostpaw-macos-helper`)**:
   - **Windows (`v0.2.0` Persistent Engine)**: Runs a warm persistent JSONL worker (`Win32BgDaemon` bound to a Win32 Kill-on-Close Job Object + parent-PID watchdog, cutting warm dispatch latency from ~500 ms down to **~1–20 ms** with zero orphan processes); supports zero-flicker ghost-wake for 100%-occluded Chromium/Electron windows, clicks (with optional `holdMs`), held-input primitives with LIFO reverse-order auto-release (`key_down`/`mouse_down`/`release_held_inputs`), text injection (`EM_REPLACESEL`/`ValuePattern`), UWP `CoreWindow` key passthrough, **zero-yield background execution** (never pauses while you type/mouse in another window, with opt-in `requireInputGap` only for shared global resources), per-HWND `WindowActivityMonitor`, `snapshot(showDiff: true)` incremental diffs, and a 3-tier **WGC (`Windows.Graphics.Capture` + D3D11 cursor-free) $\rightarrow$ `PrintWindow(PW_RENDERFULLCONTENT)` $\rightarrow$ black-frame GhostWake** window capture pipeline.
   - **macOS (`darwin`)**: Bundled Universal (`arm64` + `x86_64`) native engine (`native/darwin-universal/ghostpaw-macos-helper`) performs window-scoped `AXUIElementPerformAction(kAXPressAction)` (including macOS Calculator `AXIdentifier` button fast-path), `AXUIElementSetAttributeValue(kAXValueAttribute)` direct text injection, `CGEventPostToPid` background keyboard/scroll routing, and private `_AXUIElementGetWindow` $\rightarrow$ `screencapture -l <cgWindowId> -x -o` occluded window capture.
3. **🐾 Multi-Sub-Agent Parallel Execution & Neon Hollow GhostPaw Cursor**:
   - Multiple sub-agents (plus the main agent) can operate different desktop windows **at the exact same millisecond** on both **Windows** and **macOS** without interfering with each other or with your physical mouse (zero global `interaction.lock` contention).
   - **100% Click-Through Visual Telemetry**:
     - **Windows**: Per-agent named-pipe layered overlay renderers (`\\.\pipe\agent-desktop-cursor-...`).
     - **macOS**: Unified 60 FPS multi-agent overlay compositor (`GhostPawOverlayView` + `GPAgentOverlayState` running at `NSApplicationActivationPolicyProhibited` + `NSScreenSaverWindowLevel` + `ignoresMouseEvents = YES`), rendering distinct **Neon Hollow GhostPaw Cursors** per agent (Mint-Emerald `#00FFD6`, Cyber-Magenta `#FF248F`, Cyber-Amber `#FBBF24`, etc., with a transparent hollow core so button labels remain readable right through the cursor), expanding click ripples, dark-glass status pills, and a **👻 Phantom X-Ray 12 FPS Live Window Mirror** so you can visually watch occluded background apps update in real time right through a maximized foreground window (auto-hiding after 10 seconds of idle).

---

## 🚀 Quick Start by Harness

### 1. DeepSeek Harness (`dsh`)

#### Option A — Via DSH Decentralized Plugin Market (`market-index.json`)
Add the GhostPaw Market Index URL to your DSH Plugin Market sources:
```text
https://raw.githubusercontent.com/ShabbyWhineYear/GhostPaw/main/market-index.json
```
Then search for **`ghost-paw`** in DSH and click install.

#### Option B — Direct Profile Installation (`cordis.patch.yml`)
Install into your DSH profile (`~/.dsh/profiles/desktop`) and enable in `cordis.patch.yml`:
```yaml
plugins:
  ghost-paw:
    enableSystemPrompt: true
    systemPromptOrder: 45
```

---

### 2. Claude Code (`claude`)

Add GhostPaw as an MCP server with a single command:
```bash
claude mcp add ghost-paw -- npx -y github:ShabbyWhineYear/GhostPaw mcp
```
*(Or copy [`skills/ghost-paw/SKILL.md`](./skills/ghost-paw/SKILL.md) into `~/.claude/skills/ghost-paw/SKILL.md`.)*

---

### 3. OpenAI Codex CLI / App (`codex`)

Add to `~/.codex/config.toml`:
```toml
[mcp_servers.ghost_paw]
command = "npx"
args = ["-y", "github:ShabbyWhineYear/GhostPaw", "mcp"]
```

---

### 4. Google Antigravity (`agy`) / Cursor / Windsurf / Cline

Add to your `mcp_config.json` (or `.cursor/mcp.json`):
```json
{
  "mcpServers": {
    "ghost-paw": {
      "command": "npx",
      "args": ["-y", "github:ShabbyWhineYear/GhostPaw", "mcp"]
    }
  }
}
```

> **macOS Permissions Note**: On macOS, grant **Accessibility** permission to your host terminal/IDE under **System Settings → Privacy & Security → Accessibility** (you can trigger the prompt via `npx ghost-paw permissions --request`). To enable the live **Phantom X-Ray** preview of occluded background windows, also grant **Screen Recording** permission.

---

## 🛠️ Provided Tools (`agent_desktop` & `computer`)

### `agent_desktop` (Semantic + Coordinate Background Engine)

| Action | Description |
| :--- | :--- |
| `launch` | Launch or attach to an app (`app: "calc"`, `headed: false`) in the background without stealing focus; returns `window_id` (`w-<id>`). |
| `list_windows` | List all open desktop windows with `id`, `title`, `app`, `pid`, and `bounds`. |
| `snapshot` | Capture the accessibility tree (`@s1:e1`, `@s1:e2`...) and element bounds of a target `windowId` or `app`; pass `showDiff: true` for compact `+`/`~`/`-` incremental diffs (auto-falls back to full tree if churn $\ge 85\%$). |
| `click` / `double_click` / `right_click` | Click a semantic `ref` (e.g. `"e5"`) or explicit `(x, y)` inside `windowId` in the background (with optional `holdMs` press-and-hold) while presenting the Neon Hollow GhostPaw cursor. |
| `key_down` / `key_up` / `mouse_down` / `mouse_up` / `release_held_inputs` | Hold and release keyboard keys or mouse buttons across turns with automatic LIFO reverse-order cleanup on error, timeout, or process exit. |
| `set_value` / `type` / `clear` | Input or clear text in a background control or editor (`ref` or `x, y` + `windowId`) without stealing keyboard focus. |
| `press` | Send keyboard shortcuts (`key: "ctrl+s"`, `"cmd+s"`, `"return"`, `"escape"`) directly to a background window. |
| `scroll` | Scroll (`direction: "down"`, `amount: 3`) inside a background window. |
| `screenshot` | Capture a background/occluded window (Windows WGC D3D11 + DWM `PrintWindow` + black-frame GhostWake / macOS `CGWindowID`). |
| `batch` | Execute a sequence of background actions atomically with continuous GhostPaw cursor animation. |

### Multi-Sub-Agent Parallel Example

When spawning multiple sub-agents to operate different desktop windows simultaneously, pass a distinct `agentId` and `windowId` (or `app`) per sub-agent:

```json
// Sub-Agent #1 (Operating Calculator in background — Mint-Emerald #00FFD6 GhostPaw cursor)
{
  "action": "click",
  "windowId": "w-31552",
  "ref": "e18",
  "agentId": "subagent-calc",
  "cursorLabel": "subagent-calc · Clicking 9",
  "headed": false
}
```

```json
// Sub-Agent #2 (Operating Notepad / TextEdit at the exact same millisecond — Cyber-Magenta #FF248F GhostPaw cursor)
{
  "action": "set_value",
  "windowId": "w-31555",
  "x": 680,
  "y": 340,
  "value": "Written in parallel without focus conflict!\n",
  "agentId": "subagent-textedit",
  "cursorLabel": "subagent-textedit · Streaming line",
  "headed": false
}
```

---

## 🙏 Acknowledgements & Upstream Credits

**GhostPaw** stands on the shoulders of giants. We gratefully acknowledge the following open-source projects whose architecture, drivers, and design paradigms inspired and powered this project:

1. **[`vercel-labs/agent-desktop`](https://github.com/vercel-labs/agent-desktop)** *(Vercel Labs)*
   - **What we used / borrowed**: Cross-platform OS Accessibility Tree (`Windows UIA` / `macOS AXUIElement` / `Linux AT-SPI`) snapshot engine (`@snapshot_id:eN` semantic refs) and native layered window cursor-overlay IPC protocol (`v1.2.0`).
   - **What GhostPaw adds on top**: Windows occluded-window Win32 message passthrough engine (`GhostPawWin32BgV4`), macOS zero-dependency Universal native background passthrough & unified 60 FPS multi-agent compositor (`ghostpaw-macos-helper` + 12 FPS Phantom X-Ray live mirror), Foreground Focus Shield for non-activating background app launch (`launch_background`), automatic per-window / per-sub-agent parallel cursor pipeline isolation, Linux X11 32-bit ARGB click-through overlay daemon, Windows UAC/DACL automatic self-healing, and the custom **Neon Hollow GhostPaw Cursor**.
2. **[`bytedance/UI-TARS-desktop`](https://github.com/bytedance/UI-TARS-desktop)** (`@ui-tars/operator-nut-js`) & **[`nut-tree-fork/libnut`](https://github.com/nut-tree-fork/libnut)**
   - **What we used / borrowed**: Native C++ N-API desktop automation addon (`libnut.node`), HiDPI logical-to-physical coordinate mapping, and lossless Unicode clipboard paste injection to bypass IME candidate-box character dropping.
3. **[`anthropics/anthropic-quickstarts` (`computer-use-demo`)](https://github.com/anthropics/anthropic-quickstarts/tree/main/computer-use-demo)** *(Anthropic)*
   - **What we used / borrowed**: Unified `computer` tool action schema (`screenshot`, `click`, `double_click`, `triple_click`, `right_click`, `drag`, `scroll`, `type`, `key`, `wait`) and multimodal visual-action loop design.
4. **[`simular-ai/Agent-S`](https://github.com/simular-ai/Agent-S)** *(Simular AI — Agent-S2)*
   - **What we used / borrowed**: Post-action visual grounding feedback with pixel coordinate ruler grids (`Coordinate Grid`) and red click-point crosshair markers (`Red Crosshair`) overlaid onto screenshots.
5. **[`OpenInterpreter/open-interpreter`](https://github.com/OpenInterpreter/open-interpreter)** & **[`asweigart/pyautogui`](https://github.com/asweigart/pyautogui)**
   - **What we used / borrowed**: Physical mouse Fail-Safe emergency stop mechanism — moving the physical mouse to `(0, 0)` or human manual mouse movement (`>160px`) during `headed: true` mode immediately aborts execution and returns control to the user.
6. **[`DeepSeek Harness (dsh)`](https://www.deepseek.com/harness/)** & **[`@deepseek-ai/cordis`](https://www.npmjs.com/package/@deepseek-ai/cordis)**
   - **What we used / borrowed**: Cordis dependency-injection plugin architecture and decentralized `MarketIndex` (Format 1) specification.

---

## 📄 License

[MIT](./LICENSE) © ShabbyWhineYear
