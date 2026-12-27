<div align="center">

<img src="assets/logo.svg" width="88" height="88" alt="Cache Hit Monitor logo" />

# Cache Hit Monitor for Antigravity

**Real-time token usage dashboard, prompt cache hit rate tracker, and per-step breakdown MCP App plugin for Antigravity.**

[![CI](https://github.com/WEAKBOYLeo/agy-cache-monitor/actions/workflows/ci.yml/badge.svg)](https://github.com/WEAKBOYLeo/agy-cache-monitor/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.0-339933?logo=nodedotjs&logoColor=white)](package.json)
[![MCP App](https://img.shields.io/badge/MCP-App%20UI-38BDF8)](src/server.ts)
[![Platform](https://img.shields.io/badge/Platform-Linux%20%7C%20macOS%20%7C%20Windows-64748B)](#quick-start)
[![M8ven Score](https://m8ven.ai/badge/mcp/weakboyleo-agy-cache-monitor-8cuk82?v=e363a5a839d895c05fed0e95032763a0)](https://m8ven.ai/mcp/weakboyleo-agy-cache-monitor-8cuk82?s=readme)

**English** · [简体中文](README.zh-CN.md)

</div>

---

<p align="center">
  <img src="docs/screenshots/overview.png" alt="Cache Hit Monitor — Overview Dashboard" width="100%" />
</p>

<details>
<summary><b>More Screenshots: Multi-Range Trends &amp; Per-Step Breakdown</b></summary>
<br />
<table>
  <tr>
    <td width="50%" align="center">
      <b>Multi-Range Token &amp; Hit-Rate Trends</b><br /><br />
      <img src="docs/screenshots/trends.png" alt="Trends View" width="100%" />
    </td>
    <td width="50%" align="center">
      <b>Per-Step Breakdown &amp; Checkpoint Detection</b><br /><br />
      <img src="docs/screenshots/detail.png" alt="Step Detail View" width="100%" />
    </td>
  </tr>
</table>
</details>

---

## Why Cache Hit Monitor?

Prompt caching is one of the highest-leverage cost and latency optimizations in long agentic coding sessions. A single unstable prefix, unexpected checkpoint compaction, or cold cache restart can silently drop hit rates from 95% to 0%.

**Cache Hit Monitor** runs as a lightweight local [MCP App](https://modelcontextprotocol.io/) inside Antigravity, turning local conversation transcripts into an interactive token usage and cache observability panel without sending any telemetry outside your machine.

### Key Features

- **3 Interactive Views**:
  - **Overview** — Token usage and cache hit rate dashboard with a 5-range switcher (`24h`, `Today`, `7d`, `30d`, `15w`), hero total consumption KPI (compared against the prior 7-day completed daily average or period average), stacked bar trend chart (toggleable between **Composition** and **By Model**, with an optional **Cache Hit Rate** line overlay), clickable per-model consumption breakdown filter, and top active conversations in the selected window.
  - **All Conversations** — Search by title, model, or conversation ID; filter by active/deleted status; sort by total tokens, recency, or cache hit rate.
  - **Step Detail** — Auto-follows the active conversation (or pins any historical/deleted thread), highlights cold starts (`COLD`) and context checkpoints (`CP`), and plots up to 200 recent steps with a reverse-chronological breakdown table.
- **Silent Live Polling**: Refreshes automatically every 10 seconds while the panel is visible (`document.hidden` aware, with exponential backoff on errors) without triggering model turns.
- **Deletion-Resilient Persistence**: Persists conversation summaries, per-model totals, and daily/hourly token buckets to `history.json` with atomic cross-process writes. Deleted conversations with token usage keep their aggregate summaries permanently for long-term analytics, while their per-step `recentSteps` are pruned after 14 days (and hourly buckets after 48 hours; daily buckets after 120 days).
- **100% Local & Privacy-First**: Reads transcripts directly from your local Antigravity brain directory (`~/.gemini/antigravity/brain`). Zero external network calls.
- **Zero Runtime Dependencies**: Compiled with `esbuild` into two standalone artifacts (`dist/app.html` and `dist/server.mjs`) — copy the built plugin folder to any machine with Node.js `>=22` and it works immediately.
- **Cross-Platform & Remote SSH Ready**: Works natively on Linux, macOS, and Windows, including Antigravity Remote SSH hosts (install onto the remote host where the MCP server executes).

---

## Quick Start

### Prerequisites

- **Node.js `>=22.0.0`** (v22, v24, or v26 LTS recommended)
- **Antigravity** IDE / CLI

### Install from Source

```bash
git clone https://github.com/WEAKBOYLeo/agy-cache-monitor.git
cd agy-cache-monitor
npm install
npm run build
```

`npm run build` compiles the browser UI and MCP server and deploys the plugin bundle directly to:

- **Linux / macOS**: `~/.gemini/config/plugins/cache-monitor/`
- **Windows**: `%USERPROFILE%\.gemini\config\plugins\cache-monitor\`

After building, **Reload Window** in Antigravity and verify **Cache Hit Monitor** is enabled under **Customizations → Plugins**.

> [!TIP]
> **Using Antigravity Remote SSH?**
> MCP servers run on the **remote machine**. Run the build commands above on your SSH host (or copy the built `~/.gemini/config/plugins/cache-monitor/` folder there). On Linux/macOS hosts using `nvm`, `volta`, or `fnm`, the generated wrapper automatically discovers `node` even in non-interactive shells.

### Uninstall

Remove the deployed plugin directory and reload Antigravity:

```bash
# Linux / macOS
rm -rf ~/.gemini/config/plugins/cache-monitor
```

```powershell
# Windows (PowerShell)
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\config\plugins\cache-monitor"
```

---

## Usage & MCP Surface

Once enabled, open the dashboard from any Antigravity entrypoint:

1. **Aux Pane / Global UI Entrypoint**: Click **Cache Hit Monitor** in the Antigravity UI panel menu.
2. **Chat Prompt**: Ask the agent `"Open Cache Hit Monitor to inspect current prompt cache hit rate"`.

| MCP Primitive | Name / URI | Visibility | Description |
| :--- | :--- | :--- | :--- |
| Tool | `open_cache_monitor` | Model + UI (`aux_pane`, `global`) | Opens the interactive dashboard and returns a concise text summary plus `structuredContent`. Supports optional `conversation_id` and `max_steps` (default `40`, range `1–200`). |
| Tool | `get_cache_stats` | App-only (`["app"]`) | Polled silently by the UI every 10s to refresh metrics without consuming agent context. |
| Resource | `ui://cache-monitor/app.html` | UI (`text/html;profile=mcp-app`) | Self-contained single-file HTML/CSS/TS dashboard rendered in the host sandbox. |

---

## Architecture

```mermaid
flowchart LR
    Logs["~/.gemini/antigravity/brain/<id>/\n.system_generated/logs/transcript.jsonl"] --> Parser["Transcript Parser\n& Background Sync"]
    Parser <--> Store["history.json\n(Plugin Data Dir)"]
    Parser --> Server["MCP Stdio Server\ndist/server.mjs"]
    Server <-->|"MCP Tools & UI Resource\n(JSON-RPC over stdio / postMessage)"| Host["Antigravity Host"]
    Host --> UI["Single-File MCP App UI\ndist/app.html"]
```

### Hit Rate Formula

All conversation, hourly, daily, and weekly rates are **token-weighted**:

$$\text{Cache Hit Rate} = \frac{\text{cache\_read\_tokens}}{\text{cache\_read\_tokens} + \text{input\_tokens}_{\text{uncached}}}$$

- **Warm Cache (`>= 80%`)**: Green indicator
- **Moderate (`50% – 79.9%`)**: Amber indicator
- **Cold / Low (`< 50%`)**: Red indicator

---

## Configuration

| Option / Env Var | Default | Description |
| :--- | :--- | :--- |
| `AGY_BRAIN_DIR` | `~/.gemini/antigravity/brain` and `~/.gemini/antigravity-cli/brain` | Override the directory(s) scanned for Antigravity conversation transcripts. Accepts multiple paths separated by `:` (Linux/macOS) or `;` (Windows). |
| `AGY_TIMEZONE` | `Asia/Shanghai` | IANA timezone used for hourly, daily, and weekly bucket boundaries (falls back to UTC+8 if invalid). |
| `CACHE_MONITOR_DATA_DIR` | `~/.gemini/antigravity/plugin_data/cache-monitor` | Override where `history.json` is stored (also configurable via `--data-dir=<path>`). |
| `CACHE_MONITOR_NODE_BIN` | Auto-detected | Explicit path to the `node` binary used by the Linux/macOS launcher wrapper. |
| `CACHE_MONITOR_HTML` | `dist/app.html` | Optional local path override for the HTML UI resource served by `ui://cache-monitor/app.html` (trusted local environment only). |
| `AGY_PLUGIN_DIR` | `~/.gemini/config/plugins/cache-monitor` | Override the target plugin installation directory during `npm run build` / `npm test`. |
| `--bundle-only` | `false` | Build `dist/app.html` and `dist/server.mjs` only without deploying to `AGY_PLUGIN_DIR`. |
| `--plugin-dir=<path>` | — | CLI flag equivalent to `AGY_PLUGIN_DIR` for `scripts/build.mjs`. |

---

## Development & Testing

```bash
# Run strict TypeScript typecheck
npm run typecheck

# Bundle and deploy to local Antigravity plugins directory
npm run build

# Bundle to ./dist only (without touching ~/.gemini/config/plugins)
npm run build:bundle

# Build bundle and run MCP protocol, migration, timezone, recovery, and concurrency E2E tests
npm test
```

> [!NOTE]
> Personal deployment or multi-host sync scripts matching `*.local.*` or `scripts/*.local.*` are ignored by `.gitignore`, keeping machine-specific hosts and paths out of Git history.

---

## License

Licensed under the [MIT License](LICENSE).
