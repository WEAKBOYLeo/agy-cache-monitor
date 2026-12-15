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
  getConversationStats,
  setDataDir,
  startBackgroundSync,
  type CacheStatsResult,
} from './transcript.js';

function parseDataDirArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length);
    }
    if (arg.startsWith('--data_dir=')) {
      return arg.slice('--data_dir='.length);
    }
    if ((arg === '--data-dir' || arg === '--data_dir') && i + 1 < argv.length) {
      return argv[i + 1];
    }
  }
  return undefined;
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
    return `No conversation transcripts found in ${stats.brainDir}.`;
  }
  const { summary, latestStep, todaySummary, globalSummary } = stats;
  const deletedNote =
    globalSummary.deletedConversations > 0
      ? `, incl. ${globalSummary.deletedConversations} deleted`
      : '';
  const lines = [
    `Today (${todaySummary.date}): ${formatPercent(todaySummary.hitRate)} (${todaySummary.totalCacheRead.toLocaleString()} / ${todaySummary.totalInput.toLocaleString()} input, ${todaySummary.totalTokens.toLocaleString()} total tokens, ${todaySummary.conversationCount} conversations)`,
    `All Conversations (${globalSummary.totalConversations}${deletedNote}): ${formatPercent(globalSummary.overallHitRate)} (${globalSummary.totalTokens.toLocaleString()} total tokens: ${globalSummary.totalCacheRead.toLocaleString()} cache / ${globalSummary.totalInput.toLocaleString()} input / ${globalSummary.totalOutput.toLocaleString()} output)`,
    `Active Conversation: ${stats.selectedTitle} (${stats.selectedId})`,
    `Model: ${summary.model}`,
    `Conversation Cache Hit Rate: ${formatPercent(summary.overallHitRate)} (${summary.totalCacheRead.toLocaleString()} / ${summary.totalInput.toLocaleString()} input tokens)`,
    `Uncached Input: ${summary.totalUncachedInput.toLocaleString()} | Output: ${summary.totalOutput.toLocaleString()} | Total: ${summary.totalTokens.toLocaleString()} | Steps: ${summary.stepCount}`,
  ];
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
    version: '1.0.0',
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
            description: 'Maximum recent steps to return (default 40, max 200).',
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
            description: 'Maximum recent steps to return (default 40, max 200).',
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

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: rawArgs } = request.params;
  const args =
    rawArgs && typeof rawArgs === 'object'
      ? (rawArgs as Record<string, unknown>)
      : {};
  const conversationId =
    typeof args.conversation_id === 'string' ? args.conversation_id : undefined;
  const maxSteps =
    typeof args.max_steps === 'number' ? args.max_steps : undefined;

  if (name === 'open_cache_monitor') {
    const stats = getConversationStats(conversationId, maxSteps);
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

  if (name === 'get_cache_stats') {
    const stats = getConversationStats(conversationId, maxSteps);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            selectedId: stats.selectedId,
            overallHitRate: stats.summary.overallHitRate,
            stepCount: stats.summary.stepCount,
          }),
        },
      ],
      structuredContent: stats as unknown as Record<string, unknown>,
    };
  }

  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `Unknown tool: ${name}`,
      },
    ],
  };
});

async function main(): Promise<void> {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  if (dataDir) {
    setDataDir(dataDir);
  }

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
