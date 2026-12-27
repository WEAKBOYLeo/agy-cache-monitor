import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const distDir = path.join(projectRoot, 'dist');
const pkg = JSON.parse(
  fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'),
);

function parseBuildArgs(argv) {
  let bundleOnly = false;
  let customPluginDir = process.env.AGY_PLUGIN_DIR?.trim() || '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--bundle-only') {
      bundleOnly = true;
    } else if (arg.startsWith('--plugin-dir=')) {
      const value = arg.slice('--plugin-dir='.length).trim();
      if (!value) {
        throw new Error('--plugin-dir requires a non-empty directory path');
      }
      customPluginDir = value;
    } else if (arg === '--plugin-dir') {
      const next = argv[i + 1]?.trim();
      if (!next || next.startsWith('-')) {
        throw new Error('--plugin-dir requires a directory path argument');
      }
      customPluginDir = next;
      i += 1;
    }
  }
  const pluginDir = customPluginDir
    ? path.resolve(customPluginDir)
    : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'cache-monitor');
  return { bundleOnly, pluginDir };
}

function escapeInlineScript(jsCode) {
  return jsCode
    .replace(/<\/script/gi, '<\\/script')
    .replace(/<!--/g, '<\\!--');
}

function writeManagedJsonFile(filePath, content) {
  if (fs.existsSync(filePath)) {
    try {
      const existing = fs.readFileSync(filePath, 'utf8');
      if (existing !== content) {
        const backupPath = `${filePath}.bak`;
        fs.writeFileSync(backupPath, existing, 'utf8');
      }
    } catch {
      // ignore backup read failure
    }
  }
  fs.writeFileSync(filePath, content, 'utf8');
}

function buildUnixWrapperScript() {
  return `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
if [[ -n "\${NODE_EXTRA_CA_CERTS:-}" && ! -f "\${NODE_EXTRA_CA_CERTS}" ]]; then
  unset NODE_EXTRA_CA_CERTS
fi

is_supported_node() {
  local bin="$1"
  local major
  major="$("$bin" -p 'parseInt(process.versions.node.split(".")[0], 10)' 2>/dev/null || echo 0)"
  [[ "$major" =~ ^[0-9]+$ ]] && (( major >= 22 ))
}

resolve_node_bin() {
  if [[ -n "\${CACHE_MONITOR_NODE_BIN:-}" && -x "\${CACHE_MONITOR_NODE_BIN}" ]]; then
    printf '%s\n' "\${CACHE_MONITOR_NODE_BIN}"
    return 0
  fi
  local fallback_node=""
  if command -v node >/dev/null 2>&1; then
    local sys_node
    sys_node="$(command -v node)"
    if is_supported_node "$sys_node"; then
      printf '%s\n' "$sys_node"
      return 0
    fi
    fallback_node="$sys_node"
  fi
  local nvm_root="\${NVM_DIR:-\${HOME}/.nvm}"
  local candidate
  for candidate in \\
    "\${nvm_root}/current/bin/node" \\
    "\${HOME}/.volta/bin/node" \\
    "\${HOME}/.fnm/current/bin/node" \\
    "/opt/homebrew/bin/node" \\
    "/usr/local/bin/node"; do
    if [[ -x "$candidate" ]]; then
      if is_supported_node "$candidate"; then
        printf '%s\n' "$candidate"
        return 0
      fi
      if [[ -z "$fallback_node" ]]; then
        fallback_node="$candidate"
      fi
    fi
  done
  local nvm_nodes=()
  local p
  for p in "\${nvm_root}"/versions/node/*/bin/node; do
    if [[ -x "$p" ]]; then
      nvm_nodes+=("$p")
    fi
  done
  if (( \${#nvm_nodes[@]} > 0 )); then
    local sorted_nodes=()
    local line
    if printf '%s\n' "\${nvm_nodes[@]}" | sort -V >/dev/null 2>&1; then
      while IFS= read -r line; do
        [[ -n "$line" ]] && sorted_nodes+=("$line")
      done < <(printf '%s\n' "\${nvm_nodes[@]}" | sort -V)
    else
      while IFS= read -r line; do
        [[ -n "$line" ]] && sorted_nodes+=("$line")
      done < <(printf '%s\n' "\${nvm_nodes[@]}" | sort)
    fi
    local i
    for (( i=\${#sorted_nodes[@]}-1; i>=0; i-- )); do
      if is_supported_node "\${sorted_nodes[i]}"; then
        printf '%s\n' "\${sorted_nodes[i]}"
        return 0
      fi
    done
    if [[ -n "$fallback_node" ]]; then
      printf '%s\n' "$fallback_node"
      return 0
    fi
    printf '%s\n' "\${sorted_nodes[\${#sorted_nodes[@]}-1]}"
    return 0
  fi
  if [[ -n "$fallback_node" ]]; then
    printf '%s\n' "$fallback_node"
    return 0
  fi
  return 1
}

if ! NODE_BIN="$(resolve_node_bin)"; then
  echo "Node.js binary not found. Set CACHE_MONITOR_NODE_BIN or add node to PATH." >&2
  exit 1
fi

exec "$NODE_BIN" "\${SCRIPT_DIR}/../dist/server.mjs" "$@"
`;
}

async function build() {
  const { bundleOnly, pluginDir } = parseBuildArgs(process.argv.slice(2));
  fs.mkdirSync(distDir, { recursive: true });

  const define = {
    __APP_VERSION__: JSON.stringify(pkg.version),
  };

  // 1. Bundle browser app into single inline <script> inside dist/app.html
  const appBuild = await esbuild.build({
    entryPoints: [path.join(projectRoot, 'src', 'app.ts')],
    bundle: true,
    write: false,
    minify: true,
    platform: 'browser',
    format: 'iife',
    target: ['es2022'],
    define,
  });

  const appJs = escapeInlineScript(appBuild.outputFiles[0].text);
  // Validate compiled JS syntax before embedding into HTML
  await esbuild.transform(appJs, { loader: 'js' });

  const htmlTemplate = fs.readFileSync(
    path.join(projectRoot, 'src', 'app.html'),
    'utf8',
  );
  if (!htmlTemplate.includes('<!-- APP_SCRIPT -->')) {
    throw new Error('src/app.html is missing <!-- APP_SCRIPT --> placeholder');
  }
  const bundledHtml = htmlTemplate.replace(
    '<!-- APP_SCRIPT -->',
    () => `<script id="app-script">${appJs}</script>`,
  );
  if (bundledHtml.includes('<!-- APP_SCRIPT -->')) {
    throw new Error('dist/app.html still contains <!-- APP_SCRIPT --> placeholder');
  }
  fs.writeFileSync(path.join(distDir, 'app.html'), bundledHtml, 'utf8');

  // 2. Bundle Node MCP server into single dist/server.mjs
  await esbuild.build({
    entryPoints: [path.join(projectRoot, 'src', 'server.ts')],
    outfile: path.join(distDir, 'server.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: ['node22'],
    define,
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  });

  // 2b. Bundle Node Hub server into single dist/hub.mjs
  await esbuild.build({
    entryPoints: [path.join(projectRoot, 'src', 'hub.ts')],
    outfile: path.join(distDir, 'hub.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: ['node22'],
    define,
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  });

  const htmlSizeKb = (Buffer.byteLength(bundledHtml, 'utf8') / 1024).toFixed(1);
  const serverSizeKb = (
    fs.statSync(path.join(distDir, 'server.mjs')).size / 1024
  ).toFixed(1);
  const hubSizeKb = (
    fs.statSync(path.join(distDir, 'hub.mjs')).size / 1024
  ).toFixed(1);

  if (bundleOnly) {
    console.log(
      `Bundled cache-monitor: app.html=${htmlSizeKb} KiB, server.mjs=${serverSizeKb} KiB, hub.mjs=${hubSizeKb} KiB -> ${distDir}`,
    );
    return;
  }

  // 3. Deploy plugin bundle to Antigravity plugins directory
  const pluginDistDir = path.join(pluginDir, 'dist');
  const pluginAssetsDir = path.join(pluginDir, 'assets');
  fs.mkdirSync(pluginDistDir, { recursive: true });
  fs.mkdirSync(pluginAssetsDir, { recursive: true });

  fs.copyFileSync(
    path.join(distDir, 'app.html'),
    path.join(pluginDistDir, 'app.html'),
  );
  fs.copyFileSync(
    path.join(distDir, 'server.mjs'),
    path.join(pluginDistDir, 'server.mjs'),
  );
  fs.copyFileSync(
    path.join(projectRoot, 'assets', 'logo.svg'),
    path.join(pluginAssetsDir, 'logo.svg'),
  );

  const pluginJson = {
    name: 'cache-monitor',
    displayName: 'Cache Hit Monitor',
    version: pkg.version,
    description:
      'Real-time prompt cache hit rate dashboard and token breakdown monitor for Antigravity conversations.',
    author: {
      name: 'WEAKBOYLeo',
      url: 'https://github.com/WEAKBOYLeo',
    },
    homepage: 'https://github.com/WEAKBOYLeo/agy-cache-monitor',
    repository: 'https://github.com/WEAKBOYLeo/agy-cache-monitor',
    logo: 'assets/logo.svg',
    suggestedPrompts: [
      'Open Cache Hit Monitor to inspect current prompt cache hit rate',
      'Check why prompt cache hit rate dropped in recent steps',
      'Compare cache hit rates across recent conversations',
    ],
  };
  writeManagedJsonFile(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify(pluginJson, null, 2) + '\n',
  );

  const isWindows = process.platform === 'win32';
  const mcpConfig = isWindows
    ? {
        mcpServers: {
          monitor: {
            command: 'node',
            args: [
              '${PLUGIN_ROOT}/dist/server.mjs',
              '--data-dir=${PLUGIN_DATA}',
            ],
          },
        },
      }
    : {
        mcpServers: {
          monitor: {
            command: 'bash',
            args: [
              '${PLUGIN_ROOT}/bin/cache-monitor-server',
              '--data-dir=${PLUGIN_DATA}',
            ],
          },
        },
      };
  writeManagedJsonFile(
    path.join(pluginDir, 'mcp_config.json'),
    JSON.stringify(mcpConfig, null, 2) + '\n',
  );

  const pluginBinDir = path.join(pluginDir, 'bin');
  const wrapperPath = path.join(pluginBinDir, 'cache-monitor-server');
  if (!isWindows) {
    fs.mkdirSync(pluginBinDir, { recursive: true });
    fs.writeFileSync(wrapperPath, buildUnixWrapperScript(), 'utf8');
    fs.chmodSync(wrapperPath, 0o755);
  } else if (fs.existsSync(wrapperPath)) {
    // Clean up stale Unix wrapper if rebuilding on Windows
    fs.rmSync(wrapperPath, { force: true });
  }

  console.log(
    `Built & deployed cache-monitor: app.html=${htmlSizeKb} KiB, server.mjs=${serverSizeKb} KiB -> ${pluginDir}`,
  );
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
