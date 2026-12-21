# AGENTS.md

## 默认部署规范

- 以后修改完后默认在本机、`compiler`、`sat-pc` 这三个设备上直接进行部署。
- **本机 (`lrt-pc`)**：在本仓库执行 `npm run build`，将构建产物部署到 `~/.gemini/config/plugins/cache-monitor/`。
- **`compiler` (`lrt@100.100.10.11`, Linux)**：先将本地改动提交并推送到 GitHub，再 SSH 登录 `compiler`，在 `~/project/agent-tool/agy-cache-monitor` 执行 `git pull` 并使用 nvm Node 24（`~/.nvm/versions/node/v24.24.0/bin`）运行 `npm run build`。
- **`sat-pc` (`13988@100.100.1.12`, Windows)**：直接将 `dist/app.html` 和 `dist/server.mjs` 通过 `scp` 同步到 `sat-pc:.gemini/config/plugins/cache-monitor/dist/`（保留现有 `mcp_config.json`）。
