<div align="center">

<img src="assets/logo.svg" width="88" height="88" alt="Cache Hit Monitor logo" />

# Cache Hit Monitor for Antigravity

**适用于 Antigravity 的实时 Token 消耗仪表盘、Prompt 缓存命中率追踪与逐轮明细 MCP App 插件。**

[![CI](https://github.com/WEAKBOYLeo/agy-cache-monitor/actions/workflows/ci.yml/badge.svg)](https://github.com/WEAKBOYLeo/agy-cache-monitor/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.0-339933?logo=nodedotjs&logoColor=white)](package.json)
[![MCP App](https://img.shields.io/badge/MCP-App%20UI-38BDF8)](src/server.ts)
[![Platform](https://img.shields.io/badge/Platform-Linux%20%7C%20macOS%20%7C%20Windows-64748B)](#快速开始)

[English](README.md) · **简体中文**

</div>

---

<p align="center">
  <img src="docs/screenshots/overview.png" alt="Cache Hit Monitor — 总览仪表盘" width="100%" />
</p>

<details>
<summary><b>更多界面截图：多区间趋势 &amp; 逐轮 Token 明细</b></summary>
<br />
<table>
  <tr>
    <td width="50%" align="center">
      <b>多区间 Token 消耗与命中率趋势</b><br /><br />
      <img src="docs/screenshots/trends.png" alt="趋势视图" width="100%" />
    </td>
    <td width="50%" align="center">
      <b>逐轮详情与 Checkpoint 识别</b><br /><br />
      <img src="docs/screenshots/detail.png" alt="逐轮详情视图" width="100%" />
    </td>
  </tr>
</table>
</details>

---

## 为什么做这个工具？

在长对话 Agent 编程中，Prompt Caching 是降低推理延迟和 Token 成本最关键的机制之一。一次前缀失效、意外的上下文 Checkpoint 压缩或冷启动，都可能让缓存命中率瞬间跌到 0%。

**Cache Hit Monitor** 作为本地 [MCP App](https://modelcontextprotocol.io/) 运行在 Antigravity 内，直接解析本地对话日志并渲染交互式 Token 用量与缓存监控面板，所有数据完全留在本地，不经过任何外部网络。

### 核心特性

- **三大交互视图**：
  - **总览（Overview）** — 内置五档时间区间切换（`近 24 小时`、`当天`、`近 7 天`、`近 30 天`、`近 15 周`），提供总消耗核心指标卡（支持较前 7 个完整日日均或区间均值对比）、堆叠柱状趋势图（可在**按构成**与**按模型**间切换，并叠加**缓存命中率折线**）、可点击联动的按模型消耗分布卡片，以及当前时间区间内的活跃对话列表。
  - **全部对话（All Conversations）** — 支持按标题、模型或对话 ID 搜索，按状态（保留中 / 已删除）筛选，并按消耗 Token 总量、最近活跃时间或缓存命中率排序。
  - **逐轮详情（Step Detail）** — 支持自动跟随最新活跃对话或锁定任意历史 / 已删除对话，清晰标注冷启动（`COLD`）与检查点（`CP`），绘制最近最多 200 步堆叠柱状图并提供倒序明细表。
- **静默实时轮询**：面板可见时每 10 秒自动刷新一次（感知 `document.hidden`，异常时自动指数退避），不占用模型对话轮次。
- **删会话不丢统计**：通过跨进程文件锁与原子写入将对话汇总、按模型统计与小时 / 日桶持久化到 `history.json`。已删除的有消耗对话会**永久保留**聚合统计以确保长期趋势准确，其逐轮明细（`recentSteps`）在 14 天后清理，小时桶保留 48 小时，日桶保留 120 天。
- **纯本地、零外网上报**：直接读取本地 `~/.gemini/antigravity/brain` 日志文件，无任何遥测或外部请求。
- **单文件打包、零运行时依赖**：通过 `esbuild` 打包为独立的 `dist/app.html` 与 `dist/server.mjs`，拷贝到任何装有 Node.js `>=22` 的机器即可运行。
- **跨平台 & Remote SSH 友好**：原生支持 Linux、macOS 与 Windows，支持 Antigravity Remote SSH 远程开发主机部署。

---

## 快速开始

### 环境要求

- **Node.js `>=22.0.0`**（推荐 v22、v24 或 v26 LTS）
- **Antigravity** IDE / CLI

### 从源码构建安装

```bash
git clone https://github.com/WEAKBOYLeo/agy-cache-monitor.git
cd agy-cache-monitor
npm install
npm run build
```

`npm run build` 会自动完成前后端打包，并将插件部署到以下目录：

- **Linux / macOS**：`~/.gemini/config/plugins/cache-monitor/`
- **Windows**：`%USERPROFILE%\.gemini\config\plugins\cache-monitor\`

构建完成后，在 Antigravity 中**重新加载窗口（Reload Window）**，打开 **Customizations → Plugins** 确认 **Cache Hit Monitor** 已启用即可。

> [!TIP]
> **通过 Antigravity Remote SSH 连接远程主机？**
> MCP 服务运行在**远程主机**上，请在目标 SSH 主机上执行上述构建命令（或直接把编译后的 `~/.gemini/config/plugins/cache-monitor/` 目录拷贝过去）。Linux/macOS 启动脚本会自动探测非交互式 Shell 下的 `node` 与 `nvm`/`volta`/`fnm` 路径。

### 卸载

删除插件目录并重新加载 Antigravity 窗口即可：

```bash
# Linux / macOS
rm -rf ~/.gemini/config/plugins/cache-monitor
```

```powershell
# Windows (PowerShell)
Remove-Item -Recurse -Force "$env:USERPROFILE\.gemini\config\plugins\cache-monitor"
```

---

## 使用方式与 MCP 接口

插件启用后，可通过以下入口打开监控面板：

1. **侧边栏 / 全局入口**：在 Antigravity 界面插件入口中选择 **Cache Hit Monitor**。
2. **对话触发**：向 Agent 发送 `"Open Cache Hit Monitor to inspect current prompt cache hit rate"`。

| MCP 类型 | 名称 / URI | 可见性 | 说明 |
| :--- | :--- | :--- | :--- |
| Tool | `open_cache_monitor` | Model + UI (`aux_pane`, `global`) | 打开交互式监控面板，返回摘要文本与 `structuredContent`。支持可选参数 `conversation_id` 和 `max_steps`（默认 `40`，范围 `1–200`）。 |
| Tool | `get_cache_stats` | 仅限面板内部 (`["app"]`) | 供 UI 每 10 秒静默轮询刷新数据，不打扰模型上下文。 |
| Resource | `ui://cache-monitor/app.html` | UI (`text/html;profile=mcp-app`) | 单文件自包含的交互式前端面板。 |

---

## 工作原理

```mermaid
flowchart LR
    Logs["~/.gemini/antigravity/brain/<id>/\n.system_generated/logs/transcript.jsonl"] --> Parser["日志解析器\n& 后台增量同步"]
    Parser <--> Store["history.json\n(插件持久化数据目录)"]
    Parser --> Server["MCP Stdio 服务端\ndist/server.mjs"]
    Server <-->|"MCP Tools & UI Resource\n(stdio / postMessage JSON-RPC)"| Host["Antigravity 宿主"]
    Host --> UI["单文件 MCP App 面板\ndist/app.html"]
```

### 命中率计算口径

所有对话、逐时、单日及按周趋势均采用 **Token 加权命中率**：

$$\text{Cache Hit Rate} = \frac{\text{cache\_read\_tokens}}{\text{cache\_read\_tokens} + \text{input\_tokens}_{\text{uncached}}}$$

- **热缓存（`>= 80%`）**：绿色指示
- **中等（`50% – 79.9%`）**：琥珀色指示
- **冷启动 / 偏低（`< 50%`）**：红色指示

---

## 配置项

| 环境变量 / 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `AGY_BRAIN_DIR` | `~/.gemini/antigravity/brain` 与 `~/.gemini/antigravity-cli/brain` | 自定义扫描 Antigravity 对话日志的根目录。支持使用 `:`（Linux/macOS）或 `;`（Windows）分隔多个目录。 |
| `AGY_TIMEZONE` | `Asia/Shanghai` | 用于小时、按日、按周聚合的 IANA 时区名称（无效时回退至固定 UTC+8）。 |
| `CACHE_MONITOR_DATA_DIR` | `~/.gemini/antigravity/plugin_data/cache-monitor` | 自定义 `history.json` 持久化目录（也可通过 `--data-dir=<path>` 指定）。 |
| `CACHE_MONITOR_NODE_BIN` | 自动探测 | 显式指定 Linux/macOS 启动脚本使用的 `node` 可执行文件路径。 |
| `CACHE_MONITOR_HTML` | `dist/app.html` | 可选，覆盖 `ui://cache-monitor/app.html` 返回的本地 HTML 路径（仅限本地可信环境）。 |
| `AGY_PLUGIN_DIR` | `~/.gemini/config/plugins/cache-monitor` | 自定义 `npm run build` / `npm test` 的目标插件目录。 |
| `--bundle-only` | `false` | 仅打包输出到 `./dist`，不部署到 `AGY_PLUGIN_DIR`。 |
| `--plugin-dir=<path>` | — | `scripts/build.mjs` 的命令行参数，作用同 `AGY_PLUGIN_DIR`。 |

---

## 本地开发与测试

```bash
# 运行严格 TypeScript 静态类型检查
npm run typecheck

# 打包并部署到本地 Antigravity 插件目录
npm run build

# 仅生成 ./dist 产物（不修改 ~/.gemini/config/plugins）
npm run build:bundle

# 打包并运行协议、迁移、时区、恢复与并发写入 E2E 测试
npm test
```

> [!NOTE]
> 如需编写针对个人多台设备的部署脚本，请命名为 `*.local.*` 或 `scripts/*.local.*`，`.gitignore` 已自动忽略此类文件，不会随公开仓库提交。

---

## 开源协议

基于 [MIT License](LICENSE) 开源。
