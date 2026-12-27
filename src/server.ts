import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  setHubClientConfig,
  type HubClientConfig,
} from './sync-client.js';
import {
  getConversationStats,
  setDataDir,
  startBackgroundSync,
  type CacheStatsResult,
} from './transcript.js';

const SERVER_VERSION =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : '1.0.0';
const MAX_STEPS_MIN = 1;
const MAX_STEPS_MAX = 200;

function parseCliArgs(argv: string[]): {
  dataDir?: string;
  hubConfig: HubClientConfig;
} {
  let dataDir: string | undefined;
  const hubConfig: HubClientConfig = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg.startsWith('--data_dir=')) {
      dataDir = arg.slice('--data_dir='.length);
    } else if ((arg === '--data-dir' || arg === '--data_dir') && i + 1 < argv.length) {
      dataDir = argv[++i];
    } else if (arg.startsWith('--hub-url=')) {
      hubConfig.hubUrl = arg.slice('--hub-url='.length);
    } else if (arg === '--hub-url' && i + 1 < argv.length) {
      hubConfig.hubUrl = argv[++i];
    } else if (arg.startsWith('--hub-token=')) {
      hubConfig.token = arg.slice('--hub-token='.length);
    } else if (arg === '--hub-token' && i + 1 < argv.length) {
      hubConfig.token = argv[++i];
    } else if (arg.startsWith('--device-id=')) {
      hubConfig.deviceId = arg.slice('--device-id='.length);
    } else if (arg === '--device-id' && i + 1 < argv.length) {
      hubConfig.deviceId = argv[++i];
    } else if (arg.startsWith('--device-name=')) {
      hubConfig.deviceName = arg.slice('--device-name='.length);
    } else if (arg === '--device-name' && i + 1 < argv.length) {
      hubConfig.deviceName = argv[++i];
    }
  }
  return { dataDir, hubConfig };
}

const APP_URI = 'ui://cache-monitor/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

function resolveHtmlPath(): string {
  if (process.env.CACHE_MONITOR_HTML) {
    return process.env.CACHE_MONITOR_HTML;
  }
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(dir, 'app.html');
}

function formatPercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return 'N/A';
  return `${(rate * 100).toFixed(1)}%`;
}

function formatSummaryText(stats: CacheStatsResult): string {
  if (!stats.selectedId) {
    const dirs =
      stats.brainDirs && stats.brainDirs.length > 0
        ? stats.brainDirs.join(', ')
        : stats.brainDir;
    return `No conversation transcripts found in ${dirs}.`;
  }
  const { summary, latestStep, todaySummary, globalSummary } = stats;
  const deletedNote =
    globalSummary.deletedConversations > 0
      ? `, incl. ${globalSummary.deletedConversations} deleted`
      : '';
  const lines = [
    `Today (${todaySummary.date}, ${stats.timezone}): ${formatPercent(todaySummary.hitRate)} (${todaySummary.totalCacheRead.toLocaleString()} / ${todaySummary.totalInput.toLocaleString()} input, ${todaySummary.totalTokens.toLocaleString()} total tokens, ${todaySummary.conversationCount} conversations)`,
    `All Conversations (${globalSummary.totalConversations}${deletedNote}): ${formatPercent(globalSummary.overallHitRate)} (${globalSummary.totalTokens.toLocaleString()} total tokens: ${globalSummary.totalCacheRead.toLocaleString()} cache / ${globalSummary.totalInput.toLocaleString()} input / ${globalSummary.totalOutput.toLocaleString()} output)`,
    `Active Conversation: ${stats.selectedTitle} (${stats.selectedId})`,
    `Model: ${summary.model}`,
    `Conversation Cache Hit Rate: ${formatPercent(summary.overallHitRate)} (${summary.totalCacheRead.toLocaleString()} / ${summary.totalInput.toLocaleString()} input tokens)`,
    `Uncached Input: ${summary.totalUncachedInput.toLocaleString()} | Output: ${summary.totalOutput.toLocaleString()} | Total: ${summary.totalTokens.toLocaleString()} | Steps: ${summary.stepCount}`,
  ];
  if (stats.requestedNotFound) {
    lines.push(
      'Note: Requested conversation_id was not found; showing latest active conversation instead.',
    );
  }
  if (stats.modelUsage.length > 0) {
    const topModels = stats.modelUsage
      .slice(0, 4)
      .map(
        (m) =>
          `${m.model}: ${m.totalTokens.toLocaleString()} (${formatPercent(m.hitRate)} hit)`,
      )
      .join(' | ');
    lines.push(`Top Models: ${topModels}`);
  }
  if (latestStep) {
    lines.push(
      `Latest Step #${latestStep.stepIndex} (${latestStep.type}): ${formatPercent(latestStep.hitRate)} (${latestStep.cacheRead.toLocaleString()} cached / ${latestStep.totalInput.toLocaleString()} total input)`,
    );
  }
  return lines.join('\n');
}

const server = new Server(
  {
    name: 'cache-monitor',
    version: SERVER_VERSION,
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'Cache Hit Monitor',
      description:
        'Real-time prompt cache hit rate dashboard for Antigravity conversations',
      mimeType: APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Unknown resource URI: ${request.params.uri}`,
    );
  }

  const htmlPath = resolveHtmlPath();
  let html: string;
  try {
    html = fs.readFileSync(htmlPath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new McpError(
      ErrorCode.InternalError,
      `Failed to load MCP App HTML from ${htmlPath}: ${message}`,
    );
  }

  if (!html.trim()) {
    throw new McpError(
      ErrorCode.InternalError,
      `MCP App HTML file is empty: ${htmlPath}`,
    );
  }

  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME_TYPE,
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'open_cache_monitor',
      title: 'Cache Hit Monitor',
      description:
        'Open the Cache Hit Monitor UI panel to view real-time prompt cache hit rates and token breakdowns for Antigravity conversations.',
      inputSchema: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'string',
            description:
              'Optional conversation ID; omit to follow the latest active conversation.',
          },
          max_steps: {
            type: 'number',
            minimum: MAX_STEPS_MIN,
            maximum: MAX_STEPS_MAX,
            description: 'Maximum recent steps to return (default 40, range 1–200).',
          },
          device_id: {
            type: 'string',
            description:
              'Optional device ID filter (omit or "all" to aggregate across all synced devices).',
          },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Cache Hit Monitor' },
            { type: 'global', title: 'Cache Hit Monitor' },
          ],
        },
      },
    },
    {
      name: 'get_cache_stats',
      title: 'Get Cache Stats',
      description:
        'Fetch latest prompt cache hit rate metrics from local conversation transcripts (app-only polling tool).',
      inputSchema: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'string',
            description:
              'Optional conversation ID; omit to follow the latest active conversation.',
          },
          max_steps: {
            type: 'number',
            minimum: MAX_STEPS_MIN,
            maximum: MAX_STEPS_MAX,
            description: 'Maximum recent steps to return (default 40, range 1–200).',
          },
          device_id: {
            type: 'string',
            description:
              'Optional device ID filter (omit or "all" to aggregate across all synced devices).',
          },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
  ],
}));

function parseToolArgs(rawArgs: unknown): {
  conversationId?: string;
  maxSteps?: number;
  deviceId?: string;
  error?: string;
} {
  const args =
    rawArgs && typeof rawArgs === 'object'
      ? (rawArgs as Record<string, unknown>)
      : {};

  let conversationId: string | undefined;
  if (args.conversation_id !== undefined) {
    if (typeof args.conversation_id !== 'string') {
      return { error: 'Invalid conversation_id: expected a string.' };
    }
    conversationId = args.conversation_id;
  }

  let deviceId: string | undefined;
  if (args.device_id !== undefined) {
    if (typeof args.device_id !== 'string') {
      return { error: 'Invalid device_id: expected a string.' };
    }
    deviceId = args.device_id;
  }

  let maxSteps: number | undefined;
  if (args.max_steps !== undefined) {
    if (
      typeof args.max_steps !== 'number' ||
      !Number.isFinite(args.max_steps) ||
      args.max_steps < MAX_STEPS_MIN ||
      args.max_steps > MAX_STEPS_MAX
    ) {
      return {
        error: `Invalid max_steps: expected a number between ${MAX_STEPS_MIN} and ${MAX_STEPS_MAX}.`,
      };
    }
    maxSteps = Math.floor(args.max_steps);
  }

  return { conversationId, maxSteps, deviceId };
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: rawArgs } = request.params;
  if (name !== 'open_cache_monitor' && name !== 'get_cache_stats') {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `Unknown tool: ${name}`,
        },
      ],
    };
  }

  const parsed = parseToolArgs(rawArgs);
  if (parsed.error) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: parsed.error,
        },
      ],
    };
  }

  try {
    const stats = getConversationStats(
      parsed.conversationId,
      parsed.maxSteps,
      parsed.deviceId,
    );
    if (name === 'open_cache_monitor') {
      return {
        content: [
          {
            type: 'text',
            text: formatSummaryText(stats),
          },
        ],
        structuredContent: stats as unknown as Record<string, unknown>,
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            selectedId: stats.selectedId,
            overallHitRate: stats.summary.overallHitRate,
            stepCount: stats.summary.stepCount,
            requestedNotFound: stats.requestedNotFound,
          }),
        },
      ],
      structuredContent: stats as unknown as Record<string, unknown>,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `Failed to compute cache stats: ${message}`,
        },
      ],
    };
  }
});

async function main(): Promise<void> {
  const { dataDir, hubConfig } = parseCliArgs(process.argv.slice(2));
  if (dataDir) {
    setDataDir(dataDir);
  }
  setHubClientConfig(hubConfig);

  const bgSync = startBackgroundSync();
  const cleanup = () => {
    bgSync.stop();
  };

  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });

  const transport = new StdioServerTransport();
  transport.onclose = cleanup;
  await server.connect(transport);
}

main().catch((err) => {
  console.error('cache-monitor server error:', err);
  process.exit(1);
});
