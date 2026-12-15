import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import esbuild from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const pluginDir = process.env.AGY_PLUGIN_DIR?.trim()
  ? path.resolve(process.env.AGY_PLUGIN_DIR.trim())
  : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'cache-monitor');
const isWindows = process.platform === 'win32';
const serverBin = path.join(pluginDir, 'bin', 'cache-monitor-server');
const serverDist = path.join(pluginDir, 'dist', 'server.mjs');

async function withClient(args, extraEnv, fn) {
  const env = { ...process.env, ...extraEnv };
  const transport = new StdioClientTransport({
    command: isWindows ? process.execPath : 'bash',
    args: isWindows ? [serverDist, ...args] : [serverBin, ...args],
    env,
    stderr: 'pipe',
  });

  const stderrChunks = [];
  if (transport.stderr) {
    transport.stderr.on('data', (chunk) => {
      stderrChunks.push(chunk.toString('utf8'));
    });
  }

  const client = new Client(
    { name: 'cache-monitor-test', version: '1.0.0' },
    { capabilities: {} },
  );

  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close();
    if (stderrChunks.length > 0) {
      console.error('Server stderr:', stderrChunks.join(''));
    }
  }
}

function writeFakeTranscript(brainDir, id, title, steps) {
  const logsDir = path.join(brainDir, id, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const nowIso = new Date().toISOString();
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: nowIso,
      content: `<USER_REQUEST>\n${title}\n</USER_REQUEST>`,
    }),
  ];
  steps.forEach((s, idx) => {
    lines.push(
      JSON.stringify({
        step_index: idx + 1,
        type: s.type || 'PLANNER_RESPONSE',
        model: s.model || 'gemini-4-neon-high',
        created_at: nowIso,
        input_tokens: s.uncached,
        cache_read_tokens: s.cacheRead,
        output_tokens: s.output || 100,
      }),
    );
  });
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    lines.join('\n') + '\n',
    'utf8',
  );
}

function hasRealTranscripts() {
  if (process.env.CI === 'true') {
    return false;
  }
  const brainDir =
    process.env.AGY_BRAIN_DIR?.trim() ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (!fs.existsSync(brainDir)) {
    return false;
  }
  try {
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    return entries.some(
      (entry) =>
        entry.isDirectory() &&
        fs.existsSync(
          path.join(
            brainDir,
            entry.name,
            '.system_generated',
            'logs',
            'transcript.jsonl',
          ),
        ),
    );
  } catch {
    return false;
  }
}

async function testProtocolAndRealData() {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-real-data-'));
  let tmpBrain = null;
  const extraEnv = {};
  if (!hasRealTranscripts()) {
    tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-synth-brain-'));
    writeFakeTranscript(tmpBrain, 'synth-conv-1', 'Synthetic CI benchmark session', [
      { uncached: 4200, cacheRead: 0, output: 180 },
      { uncached: 320, cacheRead: 4200, output: 240 },
      { uncached: 280, cacheRead: 4700, output: 210 },
    ]);
    extraEnv.AGY_BRAIN_DIR = tmpBrain;
  }
  try {
    await withClient([`--data-dir=${tmpData}`], extraEnv, async (client) => {
      // 1. Verify tools/list and _meta metadata
      const toolsResp = await client.listTools();
      const openTool = toolsResp.tools.find(
        (t) => t.name === 'open_cache_monitor',
      );
      const statsTool = toolsResp.tools.find(
        (t) => t.name === 'get_cache_stats',
      );

      assert.ok(openTool, 'open_cache_monitor tool must exist');
      assert.ok(statsTool, 'get_cache_stats tool must exist');

      assert.equal(
        openTool._meta?.ui?.resourceUri,
        'ui://cache-monitor/app.html',
        'open_cache_monitor must declare ui.resourceUri',
      );
      const entrypoints =
        openTool._meta?.['com.google.antigravity/ui']?.entrypoints;
      assert.ok(Array.isArray(entrypoints), 'entrypoints must be an array');
      assert.ok(
        entrypoints.some((e) => e.type === 'aux_pane'),
        'entrypoints must include aux_pane',
      );
      assert.ok(
        entrypoints.some((e) => e.type === 'global'),
        'entrypoints must include global',
      );
      assert.deepEqual(
        statsTool._meta?.ui?.visibility,
        ['app'],
        'get_cache_stats must be app-only visibility',
      );

      // 2. Verify resources/list and resources/read
      const resourcesResp = await client.listResources();
      const appRes = resourcesResp.resources.find(
        (r) => r.uri === 'ui://cache-monitor/app.html',
      );
      assert.ok(appRes, 'ui://cache-monitor/app.html resource must be listed');
      assert.equal(appRes.mimeType, 'text/html;profile=mcp-app');

      const readResp = await client.readResource({
        uri: 'ui://cache-monitor/app.html',
      });
      assert.equal(readResp.contents.length, 1);
      const content = readResp.contents[0];
      assert.equal(content.mimeType, 'text/html;profile=mcp-app');
      assert.ok(
        typeof content.text === 'string' && content.text.includes('<script>'),
        'HTML resource must contain inline <script>',
      );
      assert.ok(
        !content.text.includes('<!-- APP_SCRIPT -->'),
        'HTML resource must not contain leftover <!-- APP_SCRIPT --> placeholder',
      );
      const scriptMatch = content.text.match(/<script>([\s\S]*)<\/script>/);
      assert.ok(
        scriptMatch && scriptMatch[1],
        'HTML resource must have non-empty <script> body',
      );
      await esbuild.transform(scriptMatch[1], { loader: 'js' });
      assert.ok(
        Buffer.byteLength(content.text, 'utf8') < 10 * 1024 * 1024,
        'HTML resource must be under 10 MiB',
      );
      assert.ok(
        !/<script[^>]+src=/i.test(content.text),
        'HTML resource must not reference external script src',
      );
      assert.ok(
        !content.text.includes('auto-toggle'),
        'HTML resource must not contain auto-refresh toggle UI',
      );
      assert.ok(
        /(10000|1e4)/.test(scriptMatch[1]),
        'Bundled script must configure 10s polling interval',
      );

      // 3. Verify tools/call with empty args {}
      const openCall = await client.callTool({
        name: 'open_cache_monitor',
        arguments: {},
      });
      assert.ok(!openCall.isError, 'open_cache_monitor({}) must succeed');
      assert.ok(
        openCall.structuredContent,
        'open_cache_monitor must return structuredContent',
      );

      const statsCall = await client.callTool({
        name: 'get_cache_stats',
        arguments: {},
      });
      assert.ok(!statsCall.isError, 'get_cache_stats({}) must succeed');
      const sc = statsCall.structuredContent;
      assert.ok(sc, 'get_cache_stats must return structuredContent');
      assert.ok(
        Array.isArray(sc.conversations) && sc.conversations.length > 0,
        'must find at least one real conversation transcript',
      );
      assert.ok(sc.selectedId, 'must select an active conversation');
      assert.ok(
        Number.isFinite(sc.summary.overallHitRate) &&
          sc.summary.overallHitRate >= 0 &&
          sc.summary.overallHitRate <= 1,
        'overallHitRate must be within [0, 1]',
      );
      const expectedRate =
        sc.summary.totalInput > 0
          ? sc.summary.totalCacheRead / sc.summary.totalInput
          : 0;
      assert.ok(
        Math.abs(sc.summary.overallHitRate - expectedRate) < 1e-12,
        'overallHitRate must match cacheRead / (uncachedInput + cacheRead)',
      );
      assert.ok(
        Array.isArray(sc.dailyTrends) && sc.dailyTrends.length === 90,
        'dailyTrends must contain 90 days',
      );
      assert.ok(
        sc.todaySummary && typeof sc.todaySummary.date === 'string',
        'todaySummary must include date string',
      );
      assert.ok(
        sc.periodSummary &&
          'last7dHitRate' in sc.periodSummary &&
          'last30dHitRate' in sc.periodSummary &&
          'last90dHitRate' in sc.periodSummary,
        'periodSummary must include 7d/30d/90d hit rates',
      );
      assert.equal(
        sc.globalSummary.totalTokens,
        sc.globalSummary.totalInput + sc.globalSummary.totalOutput,
        'globalSummary.totalTokens must equal totalInput + totalOutput',
      );
      assert.ok(
        Array.isArray(sc.modelUsage) && sc.modelUsage.length > 0,
        'modelUsage must be a non-empty array',
      );
      const modelTokensSum = sc.modelUsage.reduce(
        (acc, m) => acc + m.totalTokens,
        0,
      );
      const modelStepsSum = sc.modelUsage.reduce(
        (acc, m) => acc + m.stepCount,
        0,
      );
      assert.equal(
        modelTokensSum,
        sc.globalSummary.totalTokens,
        'sum of modelUsage[].totalTokens must equal globalSummary.totalTokens',
      );
      assert.equal(
        modelStepsSum,
        sc.globalSummary.totalSteps,
        'sum of modelUsage[].stepCount must equal globalSummary.totalSteps',
      );
      for (const day of sc.dailyTrends) {
        assert.equal(
          day.totalTokens,
          day.totalInput + day.totalOutput,
          `dailyTrends[${day.date}].totalTokens must equal totalInput + totalOutput`,
        );
        assert.ok(
          day.models && typeof day.models === 'object',
          `dailyTrends[${day.date}].models must be an object`,
        );
      }
      for (const conv of sc.conversations) {
        assert.equal(typeof conv.overallHitRate, 'number');
        assert.equal(typeof conv.stepCount, 'number');
        assert.equal(typeof conv.totalTokens, 'number');
        assert.equal(typeof conv.localDate, 'string');
        assert.equal(typeof conv.deleted, 'boolean');
      }

      console.log('MCP Real-Data E2E test PASSED:', {
        todayDate: sc.todaySummary.date,
        todayHitRate:
          sc.todaySummary.hitRate !== null
            ? `${(sc.todaySummary.hitRate * 100).toFixed(1)}%`
            : 'N/A',
        dailyTrendDays: sc.dailyTrends.length,
        selectedId: sc.selectedId,
        stepCount: sc.summary.stepCount,
        overallHitRate: `${(sc.summary.overallHitRate * 100).toFixed(1)}%`,
        globalHitRate: `${(sc.globalSummary.overallHitRate * 100).toFixed(1)}%`,
        conversationsCount: sc.conversations.length,
      });
    });
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
    if (tmpBrain) {
      fs.rmSync(tmpBrain, { recursive: true, force: true });
    }
  }
}

async function testPersistenceAcrossDeletion() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-persist-'));
  const tmpBrain = path.join(tmpRoot, 'brain');
  const tmpData = path.join(tmpRoot, 'data');
  fs.mkdirSync(tmpBrain, { recursive: true });
  fs.mkdirSync(tmpData, { recursive: true });

  try {
    writeFakeTranscript(tmpBrain, 'conv-keep', '保留的测试对话', [
      { uncached: 1000, cacheRead: 0, output: 100, model: 'gemini-4-neon-high' },
      { uncached: 0, cacheRead: 3000, output: 150, model: 'gemini-4-neon-high' },
    ]);
    // Make conv-del slightly newer initially, with two distinct models
    await new Promise((r) => setTimeout(r, 20));
    writeFakeTranscript(tmpBrain, 'conv-del', '即将删除的测试对话', [
      { uncached: 2000, cacheRead: 0, output: 100, model: 'gemini-4-hydrogen-medium' },
      { uncached: 0, cacheRead: 6000, output: 200, model: 'gemini-4-neon-high' },
    ]);

    const env = { AGY_BRAIN_DIR: tmpBrain };
    const args = [`--data-dir=${tmpData}`];

    // Phase 1: Both exist, then delete conv-del while server is running
    await withClient(args, env, async (client) => {
      const res1 = await client.callTool({
        name: 'get_cache_stats',
        arguments: {},
      });
      const sc1 = res1.structuredContent;
      assert.equal(sc1.conversations.length, 2);
      assert.equal(sc1.globalSummary.deletedConversations, 0);
      assert.equal(sc1.todaySummary.totalInput, 12000);
      assert.equal(sc1.todaySummary.totalCacheRead, 9000);
      assert.equal(sc1.todaySummary.totalTokens, 12550);
      assert.equal(sc1.modelUsage.length, 2);
      const neon1 = sc1.modelUsage.find((m) => m.model === 'gemini-4-neon-high');
      const hydro1 = sc1.modelUsage.find(
        (m) => m.model === 'gemini-4-hydrogen-medium',
      );
      assert.ok(neon1 && hydro1, 'both models must be tracked in modelUsage');
      assert.equal(neon1.totalTokens, 10450);
      assert.equal(neon1.stepCount, 3);
      assert.equal(hydro1.totalTokens, 2100);
      assert.equal(hydro1.stepCount, 1);
      assert.equal(
        Object.values(sc1.todaySummary.models).reduce(
          (a, m) => a + m.totalTokens,
          0,
        ),
        sc1.todaySummary.totalTokens,
      );

      const historyPath = path.join(tmpData, 'history.json');
      assert.ok(fs.existsSync(historyPath), 'history.json must be created');

      // Delete conv-del completely from disk
      fs.rmSync(path.join(tmpBrain, 'conv-del'), {
        recursive: true,
        force: true,
      });

      const res2 = await client.callTool({
        name: 'get_cache_stats',
        arguments: {},
      });
      const sc2 = res2.structuredContent;
      assert.equal(sc2.conversations.length, 2);
      assert.equal(sc2.globalSummary.deletedConversations, 1);
      assert.equal(sc2.todaySummary.totalInput, 12000);
      assert.equal(sc2.todaySummary.totalCacheRead, 9000);
      assert.equal(
        sc2.selectedId,
        'conv-keep',
        'autoFollow must prefer non-deleted active conversation',
      );
    });

    // Phase 2: Cold restart a brand-new server process and verify survival
    await withClient(args, env, async (client) => {
      const res3 = await client.callTool({
        name: 'get_cache_stats',
        arguments: {},
      });
      const sc3 = res3.structuredContent;
      assert.equal(sc3.conversations.length, 2);
      const delItem = sc3.conversations.find((c) => c.id === 'conv-del');
      assert.ok(delItem, 'deleted conversation must survive server restart');
      assert.equal(delItem.deleted, true);
      assert.equal(delItem.totalCacheRead, 6000);
      assert.equal(delItem.totalInput, 8000);
      assert.equal(sc3.todaySummary.totalInput, 12000);
      assert.equal(sc3.todaySummary.totalCacheRead, 9000);
      assert.equal(sc3.todaySummary.totalTokens, 12550);
      assert.equal(sc3.globalSummary.deletedConversations, 1);
      assert.equal(sc3.selectedId, 'conv-keep');
      assert.equal(sc3.modelUsage.length, 2);
      const neon3 = sc3.modelUsage.find((m) => m.model === 'gemini-4-neon-high');
      const hydro3 = sc3.modelUsage.find(
        (m) => m.model === 'gemini-4-hydrogen-medium',
      );
      assert.ok(
        neon3 && hydro3,
        'per-model stats from deleted conversations must survive server restart',
      );
      assert.equal(neon3.totalTokens, 10450);
      assert.equal(hydro3.totalTokens, 2100);

      // Verify drilling down into deleted conversation returns persisted steps
      const resDel = await client.callTool({
        name: 'get_cache_stats',
        arguments: { conversation_id: 'conv-del' },
      });
      const scDel = resDel.structuredContent;
      assert.equal(scDel.selectedId, 'conv-del');
      assert.equal(scDel.summary.deleted, true);
      assert.equal(scDel.summary.totalCacheRead, 6000);
      assert.equal(scDel.recentSteps.length, 2);
    });

    console.log('MCP Persistence & Deletion Survival test PASSED');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  await testProtocolAndRealData();
  await testPersistenceAcrossDeletion();
}

main().catch((err) => {
  console.error('MCP E2E test FAILED:', err);
  process.exit(1);
});
