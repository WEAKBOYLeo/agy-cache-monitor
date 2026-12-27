import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const pluginDir = process.env.AGY_PLUGIN_DIR?.trim()
  ? path.resolve(process.env.AGY_PLUGIN_DIR.trim())
  : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'cache-monitor');
const isWindows = process.platform === 'win32';
const pluginServerBin = path.join(pluginDir, 'bin', 'cache-monitor-server');
const pluginServerDist = path.join(pluginDir, 'dist', 'server.mjs');
const localServerDist = path.join(projectRoot, 'dist', 'server.mjs');

const TEST_TIMEOUT_MS = 30_000;

function resolveServerCommand(args) {
  if (!isWindows && fs.existsSync(pluginServerBin)) {
    return { command: 'bash', args: [pluginServerBin, ...args] };
  }
  if (fs.existsSync(pluginServerDist)) {
    return { command: process.execPath, args: [pluginServerDist, ...args] };
  }
  if (fs.existsSync(localServerDist)) {
    return { command: process.execPath, args: [localServerDist, ...args] };
  }
  throw new Error(
    `Server entry not found at ${pluginServerBin}, ${pluginServerDist}, or ${localServerDist}. Run "npm run build:bundle" first.`,
  );
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timeout after ${ms}ms in ${label}`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

async function withClient(args, extraEnv, fn) {
  const env = { ...process.env, ...extraEnv };
  const launch = resolveServerCommand(args);
  const transport = new StdioClientTransport({
    command: launch.command,
    args: launch.args,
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

  let failed = false;
  await withTimeout(client.connect(transport), TEST_TIMEOUT_MS, 'client.connect');
  try {
    return await withTimeout(fn(client), TEST_TIMEOUT_MS, 'test body');
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    await client.close().catch(() => {});
    if ((failed || process.env.DEBUG_TEST === '1') && stderrChunks.length > 0) {
      console.error('Server stderr:', stderrChunks.join(''));
    }
  }
}

function writeFakeTranscript(brainDir, id, title, steps, opts = {}) {
  const logsDir = path.join(brainDir, id, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const defaultIso = opts.defaultIso || new Date().toISOString();
  const lines = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: defaultIso,
      content: `<USER_REQUEST>\n${title}\n</USER_REQUEST>`,
    }),
  ];
  steps.forEach((s, idx) => {
    if (s.rawLine !== undefined) {
      lines.push(s.rawLine);
      return;
    }
    const entry = {
      step_index: s.stepIndex ?? idx + 1,
      type: s.type || 'PLANNER_RESPONSE',
      model: s.model || 'gemini-4-neon-high',
      created_at: s.createdAt !== undefined ? s.createdAt : defaultIso,
    };
    if (s.uncached !== undefined) entry.input_tokens = s.uncached;
    if (s.cacheRead !== undefined) entry.cache_read_tokens = s.cacheRead;
    if (s.output !== undefined) entry.output_tokens = s.output;
    else if (s.uncached !== undefined || s.cacheRead !== undefined) {
      entry.output_tokens = 100;
    }
    lines.push(JSON.stringify(entry));
  });
  const filePath = path.join(logsDir, 'transcript.jsonl');
  const prefix = opts.bom ? '\uFEFF' : '';
  fs.writeFileSync(filePath, prefix + lines.join('\n') + '\n', 'utf8');
  if (opts.mtimeMs !== undefined) {
    const t = new Date(opts.mtimeMs);
    fs.utimesSync(filePath, t, t);
  }
  return filePath;
}

function hasRealTranscripts() {
  if (process.env.CI === 'true' || process.env.FORCE_SYNTHETIC === '1') {
    return false;
  }
  const rawEnv = process.env.AGY_BRAIN_DIR?.trim();
  const brainDirs = rawEnv
    ? rawEnv
        .split(path.delimiter)
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0)
        .map((segment) => path.resolve(segment))
    : [
        path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
        path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
      ];
  for (const brainDir of brainDirs) {
    if (!fs.existsSync(brainDir)) {
      continue;
    }
    try {
      const entries = fs.readdirSync(brainDir, { withFileTypes: true });
      if (
        entries.some(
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
        )
      ) {
        return true;
      }
    } catch {
      // ignore unreadable brain dir
    }
  }
  return false;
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
      assert.equal(openTool.inputSchema?.properties?.max_steps?.minimum, 1);
      assert.equal(openTool.inputSchema?.properties?.max_steps?.maximum, 200);
      assert.equal(statsTool.inputSchema?.properties?.max_steps?.minimum, 1);
      assert.equal(statsTool.inputSchema?.properties?.max_steps?.maximum, 200);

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
        typeof content.text === 'string' && /<script\b[^>]*>/.test(content.text),
        'HTML resource must contain inline <script>',
      );
      assert.ok(
        !content.text.includes('<!-- APP_SCRIPT -->'),
        'HTML resource must not contain leftover <!-- APP_SCRIPT --> placeholder',
      );
      const scriptMatch = content.text.match(
        /<script(?:\s+[^>]*)?>([\s\S]*)<\/script>/,
      );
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
        'must find at least one conversation transcript',
      );
      assert.ok(sc.selectedId, 'must select an active conversation');
      assert.equal(sc.requestedNotFound, false);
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
      assert.equal(sc.dailyTrends.length, 105);
      assert.equal(sc.last24hTrends.length, 24);
      assert.equal(sc.todayHourlyTrends.length, 24);
      assert.equal(sc.weeklyTrends.length, 15);
      assert.equal(sc.todayHourlyTrends[0].label, '00:00');
      assert.equal(sc.todayHourlyTrends[23].label, '23:00');
      assert.equal(
        sc.globalSummary.totalTokens,
        sc.globalSummary.totalInput + sc.globalSummary.totalOutput,
      );
      const modelTokensSum = sc.modelUsage.reduce(
        (acc, m) => acc + m.totalTokens,
        0,
      );
      assert.equal(modelTokensSum, sc.globalSummary.totalTokens);

      console.log('1. Protocol & Real/Synth Data test PASSED');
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
    const now = Date.now();
    writeFakeTranscript(
      tmpBrain,
      'conv-keep',
      '保留的测试对话',
      [
        { uncached: 1000, cacheRead: 0, output: 100, model: 'gemini-4-neon-high' },
        { uncached: 0, cacheRead: 3000, output: 150, model: 'gemini-4-neon-high' },
      ],
      { mtimeMs: now - 5_000 },
    );
    writeFakeTranscript(
      tmpBrain,
      'conv-del',
      '即将删除的测试对话',
      [
        { uncached: 2000, cacheRead: 0, output: 100, model: 'gemini-4-hydrogen-medium' },
        { uncached: 0, cacheRead: 6000, output: 200, model: 'gemini-4-neon-high' },
      ],
      { mtimeMs: now },
    );

    const env = { AGY_BRAIN_DIR: tmpBrain };
    const args = [`--data-dir=${tmpData}`];

    await withClient(args, env, async (client) => {
      const res1 = await client.callTool({ name: 'get_cache_stats', arguments: {} });
      const sc1 = res1.structuredContent;
      assert.equal(sc1.conversations.length, 2);
      assert.equal(sc1.globalSummary.deletedConversations, 0);
      assert.equal(sc1.todaySummary.totalInput, 12000);
      assert.equal(sc1.todaySummary.totalCacheRead, 9000);
      assert.equal(sc1.todaySummary.totalTokens, 12550);

      fs.rmSync(path.join(tmpBrain, 'conv-del'), { recursive: true, force: true });

      const res2 = await client.callTool({ name: 'get_cache_stats', arguments: {} });
      const sc2 = res2.structuredContent;
      assert.equal(sc2.conversations.length, 2);
      assert.equal(sc2.globalSummary.deletedConversations, 1);
      assert.equal(sc2.selectedId, 'conv-keep');
    });

    // Cold restart verification
    await withClient(args, env, async (client) => {
      const res3 = await client.callTool({ name: 'get_cache_stats', arguments: {} });
      const sc3 = res3.structuredContent;
      const delItem = sc3.conversations.find((c) => c.id === 'conv-del');
      assert.ok(delItem && delItem.deleted === true);
      assert.equal(delItem.totalCacheRead, 6000);

      const resDel = await client.callTool({
        name: 'get_cache_stats',
        arguments: { conversation_id: 'conv-del' },
      });
      const scDel = resDel.structuredContent;
      assert.equal(scDel.selectedId, 'conv-del');
      assert.equal(scDel.summary.deleted, true);
      assert.equal(scDel.recentSteps.length, 2);
    });

    console.log('2. Persistence & Deletion Survival test PASSED');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testV1Migration() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-v1-mig-'));
  const tmpBrain = path.join(tmpRoot, 'brain');
  const tmpData = path.join(tmpRoot, 'data');
  fs.mkdirSync(tmpBrain, { recursive: true });
  fs.mkdirSync(tmpData, { recursive: true });

  try {
    const today = new Date().toISOString().slice(0, 10);
    // Pre-seed a v1 store with partial byModel (missing totalTokens) and missing hourly
    const v1Store = {
      version: 1,
      updatedAt: new Date().toISOString(),
      conversations: {
        'v1-conv-1': {
          id: 'v1-conv-1',
          title: 'Legacy v1 conversation',
          model: 'gemini-3-pro',
          updatedAt: new Date().toISOString(),
          localDate: today,
          mtimeMs: Date.now() - 1000,
          size: 512,
          deleted: true,
          stepCount: 2,
          checkpointCount: 0,
          coldCacheCount: 0,
          totalInput: 5000,
          totalCacheRead: 4000,
          totalUncachedInput: 1000,
          totalOutput: 500,
          overallHitRate: 0.8,
          latestHitRate: 0.8,
          byModel: {
            'gemini-3-pro': {
              totalInput: 5000,
              totalCacheRead: 4000,
              totalUncachedInput: 1000,
              totalOutput: 500,
              stepCount: 2,
              coldCacheCount: 0,
              // intentionally missing totalTokens to test normalization
            },
          },
          daily: {
            [today]: {
              totalInput: 5000,
              totalCacheRead: 4000,
              totalUncachedInput: 1000,
              totalOutput: 500,
              stepCount: 2,
              coldCacheCount: 0,
            },
          },
          recentSteps: [],
        },
      },
    };
    const historyPath = path.join(tmpData, 'history.json');
    fs.writeFileSync(historyPath, JSON.stringify(v1Store), 'utf8');

    await withClient([`--data-dir=${tmpData}`], { AGY_BRAIN_DIR: tmpBrain }, async (client) => {
      const res = await client.callTool({ name: 'get_cache_stats', arguments: {} });
      const sc = res.structuredContent;
      assert.equal(sc.globalSummary.totalTokens, 5500);
      assert.ok(Number.isFinite(sc.globalSummary.totalTokens));
      assert.equal(sc.modelUsage.length, 1);
      assert.equal(sc.modelUsage[0].totalTokens, 5500);
      assert.ok(Number.isFinite(sc.modelUsage[0].totalTokens));
    });

    const rewritten = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
    assert.equal(rewritten.version, 2, 'v1 history.json must be migrated and rewritten as v2');
    assert.equal(
      rewritten.conversations['v1-conv-1'].byModel['gemini-3-pro'].totalTokens,
      5500,
    );
    console.log('3. v1 -> v2 Migration test PASSED');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testLiveAppendAndParserEdgeCases() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-append-'));
  const tmpBrain = path.join(tmpRoot, 'brain');
  const tmpData = path.join(tmpRoot, 'data');
  fs.mkdirSync(tmpBrain, { recursive: true });
  fs.mkdirSync(tmpData, { recursive: true });

  try {
    const pastMtime = Date.now() - 3 * 86_400_000;
    const filePath = writeFakeTranscript(
      tmpBrain,
      'conv-live',
      'BOM 标题测试',
      [
        { uncached: 1000, cacheRead: 0, output: 50 },
        // Token-less CHECKPOINT line must still increment checkpointCount
        { type: 'CHECKPOINT' },
      ],
      { bom: true, mtimeMs: pastMtime },
    );

    await withClient([`--data-dir=${tmpData}`], { AGY_BRAIN_DIR: tmpBrain }, async (client) => {
      const r1 = await client.callTool({ name: 'get_cache_stats', arguments: {} });
      const sc1 = r1.structuredContent;
      assert.equal(sc1.selectedTitle, 'BOM 标题测试', 'BOM must be stripped so USER_INPUT title parses');
      assert.equal(sc1.summary.stepCount, 1);
      assert.equal(sc1.summary.checkpointCount, 1, 'token-less CHECKPOINT must be counted');

      // Append a valid step + a step with Infinity token + invalid created_at
      const appended = [
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          created_at: 'not-a-valid-date',
          input_tokens: 500,
          cache_read_tokens: 2500,
          output_tokens: 100,
        }),
        '{"step_index":4,"type":"PLANNER_RESPONSE","input_tokens":1e999,"cache_read_tokens":100}',
      ].join('\n') + '\n';
      fs.appendFileSync(filePath, appended, 'utf8');
      // Keep mtime in the past so invalid created_at falls back to pastMtime date, not today
      const t = new Date(pastMtime + 1000);
      fs.utimesSync(filePath, t, t);

      const r2 = await client.callTool({ name: 'get_cache_stats', arguments: {} });
      const sc2 = r2.structuredContent;
      assert.equal(sc2.summary.stepCount, 3, 'live append must reload immediately');
      assert.ok(Number.isFinite(sc2.summary.totalTokens), 'Infinity tokens must be guarded');
      assert.equal(sc2.summary.totalCacheRead, 2600);
      const step3 = sc2.recentSteps.find((s) => s.stepIndex === 3);
      assert.ok(step3);
      assert.notEqual(
        step3.localDate,
        sc2.todayDate,
        'invalid created_at must fall back to file mtime date rather than today',
      );
    });

    console.log('4. Live Append & Parser Edge Cases test PASSED');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testTimeBucketsAndWeeklyDedup() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-tz-'));
  const tmpBrain = path.join(tmpRoot, 'brain');
  const tmpData = path.join(tmpRoot, 'data');
  fs.mkdirSync(tmpBrain, { recursive: true });
  fs.mkdirSync(tmpData, { recursive: true });

  const formatDateInTz = (ms, timeZone) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(ms));
  const dateKeyToUtcMs = (dk) =>
    Date.UTC(Number(dk.slice(0, 4)), Number(dk.slice(5, 7)) - 1, Number(dk.slice(8, 10)));
  const utcMsToDateKey = (ms) => new Date(ms).toISOString().slice(0, 10);

  try {
    // Use Asia/Kolkata (UTC+05:30) to verify minute-precision timezone offset handling
    const nowMs = Date.now();
    const twoHoursAgo = new Date(nowMs - 2 * 3_600_000).toISOString();
    const oneDayAgo = new Date(nowMs - 26 * 3_600_000).toISOString();

    const todayIst = formatDateInTz(nowMs, 'Asia/Kolkata');
    const todayIstUtcMs = dateKeyToUtcMs(todayIst);
    const mondayOffset = (new Date(todayIstUtcMs).getUTCDay() + 6) % 7;
    const currentMondayMs = todayIstUtcMs - mondayOffset * 86_400_000;
    const prevPrevMondayKey = utcMsToDateKey(currentMondayMs - 14 * 86_400_000);
    const prevPrevSundayKey = utcMsToDateKey(currentMondayMs - 8 * 86_400_000);
    const prevMondayKey = utcMsToDateKey(currentMondayMs - 7 * 86_400_000);
    const prevWednesdayKey = utcMsToDateKey(currentMondayMs - 5 * 86_400_000);
    const prevSundayKey = utcMsToDateKey(currentMondayMs - 1 * 86_400_000);
    const currentMondayKey = utcMsToDateKey(currentMondayMs);

    // 24h rolling window boundary
    writeFakeTranscript(tmpBrain, 'conv-24h', '24h 窗口边界对话', [
      { uncached: 1000, cacheRead: 2000, output: 100, createdAt: oneDayAgo },
      { uncached: 500, cacheRead: 3500, output: 100, createdAt: twoHoursAgo },
    ]);

    // Same conversation spanning two distinct days in the previous Monday–Sunday week
    writeFakeTranscript(tmpBrain, 'conv-prev-week', '上周跨天同周对话', [
      {
        uncached: 400,
        cacheRead: 600,
        output: 100,
        createdAt: `${prevMondayKey}T12:00:00+05:30`,
      },
      {
        uncached: 200,
        cacheRead: 800,
        output: 100,
        createdAt: `${prevWednesdayKey}T12:00:00+05:30`,
      },
    ]);

    // Boundary check (outside last-24h window): Sunday -> Monday must fall into distinct weeks
    writeFakeTranscript(tmpBrain, 'conv-week-boundary', '周日周一边界对话', [
      {
        uncached: 100,
        cacheRead: 200,
        output: 50,
        createdAt: `${prevPrevSundayKey}T12:00:00+05:30`,
      },
      {
        uncached: 300,
        cacheRead: 400,
        output: 50,
        createdAt: `${prevMondayKey}T12:00:00+05:30`,
      },
    ]);

    const oneDayAgoDate = formatDateInTz(nowMs - 26 * 3_600_000, 'Asia/Kolkata');
    const twoHoursAgoDate = formatDateInTz(nowMs - 2 * 3_600_000, 'Asia/Kolkata');
    const prevWeekExtraFrom24h =
      (oneDayAgoDate >= prevMondayKey && oneDayAgoDate <= prevSundayKey ? 3100 : 0) +
      (twoHoursAgoDate >= prevMondayKey && twoHoursAgoDate <= prevSundayKey ? 4100 : 0);
    const prevWeekExtraConv = prevWeekExtraFrom24h > 0 ? 1 : 0;

    await withClient(
      [`--data-dir=${tmpData}`],
      { AGY_BRAIN_DIR: tmpBrain, AGY_TIMEZONE: 'Asia/Kolkata' },
      async (client) => {
        const res = await client.callTool({ name: 'get_cache_stats', arguments: {} });
        const sc = res.structuredContent;
        assert.equal(sc.timezone, 'Asia/Kolkata');

        assert.equal(sc.weeklyTrends.length, 15, 'weeklyTrends must contain 15 weeks');
        for (let i = 0; i < sc.weeklyTrends.length; i += 1) {
          const w = sc.weeklyTrends[i];
          const startUtc = dateKeyToUtcMs(w.startDate);
          const endUtc = dateKeyToUtcMs(w.endDate);
          assert.equal(
            new Date(startUtc).getUTCDay(),
            1,
            `week ${i} startDate (${w.startDate}) must be Monday`,
          );
          assert.equal(
            new Date(endUtc).getUTCDay(),
            0,
            `week ${i} endDate (${w.endDate}) must be Sunday`,
          );
          assert.equal(
            endUtc - startUtc,
            6 * 86_400_000,
            `week ${i} must span exactly 7 calendar days (Mon-Sun)`,
          );
          if (i > 0) {
            const prevStartUtc = dateKeyToUtcMs(sc.weeklyTrends[i - 1].startDate);
            assert.equal(
              startUtc - prevStartUtc,
              7 * 86_400_000,
              `week ${i} must start exactly 7 days after week ${i - 1}`,
            );
          }
        }

        const latestWeek = sc.weeklyTrends[14];
        const prevWeek = sc.weeklyTrends[13];
        const prevPrevWeek = sc.weeklyTrends[12];
        assert.ok(
          sc.todayDate >= latestWeek.startDate && sc.todayDate <= latestWeek.endDate,
          `todayDate (${sc.todayDate}) must fall inside latest week (${latestWeek.startDate}..${latestWeek.endDate})`,
        );

        assert.equal(prevPrevWeek.startDate, prevPrevMondayKey);
        assert.equal(prevPrevWeek.endDate, prevPrevSundayKey);
        assert.equal(prevWeek.startDate, prevMondayKey);
        assert.equal(prevWeek.endDate, prevSundayKey);
        assert.equal(latestWeek.startDate, currentMondayKey);

        assert.equal(prevPrevWeek.conversationCount, 1);
        assert.equal(prevPrevWeek.totalTokens, 350);
        assert.equal(
          prevWeek.conversationCount,
          2 + prevWeekExtraConv,
          'weekly conversationCount must deduplicate a conversation spanning multiple days',
        );
        assert.equal(prevWeek.totalTokens, 2950 + prevWeekExtraFrom24h);

        const last24hTokens = sc.last24hTrends.reduce((s, p) => s + p.totalTokens, 0);
        assert.equal(
          last24hTokens,
          4100,
          'last24hTrends must include the step from 2h ago and exclude the step from 26h ago',
        );
      },
    );

    console.log('5. Time-Bucket, Half-Hour TZ, Monday Weeks & Weekly Dedup test PASSED');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testModelThinkingIntensityMerging() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-model-merge-'));
  const tmpBrain = path.join(tmpRoot, 'brain');
  const tmpData = path.join(tmpRoot, 'data');
  fs.mkdirSync(tmpBrain, { recursive: true });
  fs.mkdirSync(tmpData, { recursive: true });

  try {
    const nowIso = new Date().toISOString();
    writeFakeTranscript(tmpBrain, 'conv-m1', '多思考强度合并测试 1', [
      { uncached: 100, cacheRead: 200, output: 50, model: 'gemini-4-neon-low', createdAt: nowIso },
      { uncached: 150, cacheRead: 250, output: 50, model: 'gemini-4-neon-medium', createdAt: nowIso },
      { uncached: 200, cacheRead: 300, output: 50, model: 'gemini-4-neon-high', createdAt: nowIso },
      { uncached: 250, cacheRead: 350, output: 50, model: 'gemini-4-neon-xhigh', createdAt: nowIso },
      { uncached: 300, cacheRead: 400, output: 100, model: 'claude-opus-5-5-high', createdAt: nowIso },
    ]);
    writeFakeTranscript(tmpBrain, 'conv-m2', '多思考强度合并测试 2', [
      { uncached: 100, cacheRead: 400, output: 100, model: 'claude-opus-5-5-medium', createdAt: nowIso },
      { uncached: 50, cacheRead: 150, output: 25, model: 'gemini-4-neon-high', createdAt: nowIso },
    ]);

    await withClient([`--data-dir=${tmpData}`], { AGY_BRAIN_DIR: tmpBrain }, async (client) => {
      const res = await client.callTool({
        name: 'get_cache_stats',
        arguments: { conversation_id: 'conv-m1' },
      });
      const sc = res.structuredContent;

      assert.equal(
        sc.modelUsage.length,
        2,
        `expected 2 merged models, got: ${sc.modelUsage.map((m) => m.model).join(', ')}`,
      );
      const neon = sc.modelUsage.find((m) => m.model === 'gemini-4-neon');
      const opus = sc.modelUsage.find((m) => m.model === 'claude-opus-5-5');
      assert.ok(neon, 'gemini-4-neon must exist in modelUsage');
      assert.ok(opus, 'claude-opus-5-5 must exist in modelUsage');

      assert.equal(neon.stepCount, 5);
      assert.equal(neon.conversationCount, 2);
      assert.equal(neon.totalInput, 100 + 200 + 150 + 250 + 200 + 300 + 250 + 350 + 50 + 150);
      assert.equal(neon.totalOutput, 225);
      assert.equal(neon.totalTokens, 2225);

      assert.equal(opus.stepCount, 2);
      assert.equal(opus.conversationCount, 2);
      assert.equal(opus.totalInput, 300 + 400 + 100 + 400);
      assert.equal(opus.totalOutput, 200);
      assert.equal(opus.totalTokens, 1400);

      // Verify daily, hourly, and weekly model maps are also merged
      assert.deepEqual(Object.keys(sc.todaySummary.models).sort(), [
        'claude-opus-5-5',
        'gemini-4-neon',
      ]);
      const latestWeek = sc.weeklyTrends[sc.weeklyTrends.length - 1];
      assert.deepEqual(Object.keys(latestWeek.models).sort(), [
        'claude-opus-5-5',
        'gemini-4-neon',
      ]);
      const activeHour = sc.todayHourlyTrends.find((h) => h.totalTokens > 0);
      assert.ok(activeHour, 'expected an active hour in todayHourlyTrends');
      assert.deepEqual(Object.keys(activeHour.models).sort(), [
        'claude-opus-5-5',
        'gemini-4-neon',
      ]);

      // Raw model strings must be preserved on recentSteps for detail inspection
      const rawStepModels = sc.recentSteps.map((s) => s.model);
      assert.deepEqual(rawStepModels, [
        'gemini-4-neon-low',
        'gemini-4-neon-medium',
        'gemini-4-neon-high',
        'gemini-4-neon-xhigh',
        'claude-opus-5-5-high',
      ]);
    });

    console.log('6. Model Thinking-Intensity Merging test PASSED');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testErrorPathsAndRecovery() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-errors-'));
  const tmpBrain = path.join(tmpRoot, 'brain');
  const tmpData = path.join(tmpRoot, 'data');
  fs.mkdirSync(tmpBrain, { recursive: true });
  fs.mkdirSync(tmpData, { recursive: true });

  try {
    writeFakeTranscript(tmpBrain, 'conv-ok', '正常对话', [
      { uncached: 1000, cacheRead: 3000, output: 100 },
    ]);

    // 1. Corrupt history.json -> must be backed up to .corrupted.* and rebuilt
    const historyPath = path.join(tmpData, 'history.json');
    fs.writeFileSync(historyPath, '{broken json', 'utf8');

    await withClient([`--data-dir=${tmpData}`], { AGY_BRAIN_DIR: tmpBrain }, async (client) => {
      const okRes = await client.callTool({ name: 'get_cache_stats', arguments: {} });
      assert.ok(!okRes.isError);
      assert.equal(okRes.structuredContent.conversations.length, 1);

      const files = fs.readdirSync(tmpData);
      assert.ok(
        files.some((f) => f.startsWith('history.json.corrupted.')),
        'corrupted history.json must be backed up',
      );

      // Unknown tool -> isError: true
      const unknownTool = await client.callTool({ name: 'no_such_tool', arguments: {} });
      assert.equal(unknownTool.isError, true);

      // Invalid max_steps -> isError: true
      const badMax0 = await client.callTool({
        name: 'get_cache_stats',
        arguments: { max_steps: 0 },
      });
      assert.equal(badMax0.isError, true);

      const badMaxHigh = await client.callTool({
        name: 'get_cache_stats',
        arguments: { max_steps: 201 },
      });
      assert.equal(badMaxHigh.isError, true);

      const badMaxStr = await client.callTool({
        name: 'get_cache_stats',
        arguments: { max_steps: '50' },
      });
      assert.equal(badMaxStr.isError, true);

      // Unknown conversation_id -> requestedNotFound: true, autoFollow: true
      const missingConv = await client.callTool({
        name: 'get_cache_stats',
        arguments: { conversation_id: 'does-not-exist' },
      });
      assert.ok(!missingConv.isError);
      assert.equal(missingConv.structuredContent.requestedNotFound, true);
      assert.equal(missingConv.structuredContent.autoFollow, true);

      // Unknown resource URI -> rejected
      await assert.rejects(
        () => client.readResource({ uri: 'ui://cache-monitor/unknown.html' }),
        /Unknown resource URI/,
      );
    });

    // 2. Future version history.json -> must NOT be renamed or overwritten
    const futureContent = JSON.stringify({ version: 99, conversations: {} });
    fs.writeFileSync(historyPath, futureContent, 'utf8');

    await withClient([`--data-dir=${tmpData}`], { AGY_BRAIN_DIR: tmpBrain }, async (client) => {
      const res = await client.callTool({ name: 'get_cache_stats', arguments: {} });
      assert.ok(!res.isError);
      assert.equal(res.structuredContent.conversations.length, 1);
    });
    assert.equal(
      fs.readFileSync(historyPath, 'utf8'),
      futureContent,
      'future-version history.json must be left untouched',
    );

    console.log('6. Error Paths, Validation & Recovery test PASSED');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testConcurrentMultiProcessWrites() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-concurrent-'));
  const tmpBrain = path.join(tmpRoot, 'brain');
  const tmpData = path.join(tmpRoot, 'data');
  fs.mkdirSync(tmpBrain, { recursive: true });
  fs.mkdirSync(tmpData, { recursive: true });

  try {
    for (let i = 0; i < 6; i += 1) {
      writeFakeTranscript(tmpBrain, `conv-${i}`, `并发测试对话 ${i}`, [
        { uncached: 1000 + i * 100, cacheRead: 2000, output: 100 },
      ]);
    }

    const env = { AGY_BRAIN_DIR: tmpBrain };
    const args = [`--data-dir=${tmpData}`];

    await Promise.all([
      withClient(args, env, async (client) => {
        const res = await client.callTool({ name: 'get_cache_stats', arguments: {} });
        assert.equal(res.structuredContent.conversations.length, 6);
      }),
      withClient(args, env, async (client) => {
        const res = await client.callTool({ name: 'get_cache_stats', arguments: {} });
        assert.equal(res.structuredContent.conversations.length, 6);
      }),
    ]);

    const parsed = JSON.parse(
      fs.readFileSync(path.join(tmpData, 'history.json'), 'utf8'),
    );
    assert.equal(parsed.version, 2);
    assert.equal(Object.keys(parsed.conversations).length, 6);

    console.log('7. Concurrent Multi-Process Writes test PASSED');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function testMultiBrainDirsAndCliDataDirUnification() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-multi-brain-'));
  const brainA = path.join(tmpRoot, 'brain-a');
  const brainB = path.join(tmpRoot, 'brain-b');
  const tmpData = path.join(tmpRoot, 'data');
  const tmpHome = path.join(tmpRoot, 'fake-home');
  fs.mkdirSync(brainA, { recursive: true });
  fs.mkdirSync(brainB, { recursive: true });
  fs.mkdirSync(tmpData, { recursive: true });

  try {
    const now = Date.now();
    // 1. Explicit multi-dir AGY_BRAIN_DIR
    writeFakeTranscript(
      brainA,
      'conv-a',
      'Brain A conversation',
      [{ uncached: 100, cacheRead: 300, output: 50 }],
      { mtimeMs: now - 10_000 },
    );
    writeFakeTranscript(
      brainB,
      'conv-b',
      'Brain B conversation',
      [{ uncached: 200, cacheRead: 800, output: 100 }],
      { mtimeMs: now - 5_000 },
    );
    writeFakeTranscript(
      brainA,
      'conv-dup',
      'Duplicate older',
      [{ uncached: 60, cacheRead: 20, output: 20 }],
      { mtimeMs: now - 20_000 },
    );
    writeFakeTranscript(
      brainB,
      'conv-dup',
      'Duplicate newer',
      [{ uncached: 300, cacheRead: 500, output: 100 }],
      { mtimeMs: now },
    );

    const multiEnv = { AGY_BRAIN_DIR: [brainA, brainB].join(path.delimiter) };
    await withClient([`--data-dir=${tmpData}`], multiEnv, async (client) => {
      const r1 = await client.callTool({ name: 'get_cache_stats', arguments: {} });
      const sc1 = r1.structuredContent;
      assert.equal(sc1.conversations.length, 3, 'must discover conversations across both brain dirs');
      assert.deepEqual(
        sc1.brainDirs,
        [path.resolve(brainA), path.resolve(brainB)],
        'brainDirs must list both configured directories',
      );
      const dup = sc1.conversations.find((c) => c.id === 'conv-dup');
      assert.ok(dup, 'conv-dup must be present');
      assert.equal(dup.title, 'Duplicate newer', 'conv-dup must pick the newer transcript');
      assert.equal(dup.totalTokens, 900, 'conv-dup must use newer transcript tokens');
      assert.equal(
        sc1.globalSummary.totalTokens,
        450 + 1100 + 900,
        'globalSummary.totalTokens must equal exact sum across both dirs',
      );

      // Remove conv-b from brainB -> must be marked deleted while others stay active
      fs.rmSync(path.join(brainB, 'conv-b'), { recursive: true, force: true });
      const r2 = await client.callTool({ name: 'get_cache_stats', arguments: {} });
      const sc2 = r2.structuredContent;
      assert.equal(sc2.conversations.length, 3);
      assert.equal(sc2.conversations.find((c) => c.id === 'conv-b')?.deleted, true);
      assert.equal(sc2.conversations.find((c) => c.id === 'conv-a')?.deleted, false);
      assert.equal(sc2.conversations.find((c) => c.id === 'conv-dup')?.deleted, false);
    });

    // 2. Default dual-brain discovery + CLI plugin_data unification (isolated fake HOME)
    const desktopBrain = path.join(tmpHome, '.gemini', 'antigravity', 'brain');
    const cliBrain = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain');
    const desktopData = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'cache-monitor');
    const cliData = path.join(tmpHome, '.gemini', 'antigravity-cli', 'plugin_data', 'cache-monitor');
    fs.mkdirSync(desktopData, { recursive: true });
    fs.mkdirSync(cliData, { recursive: true });
    fs.writeFileSync(
      path.join(desktopData, 'device.json'),
      JSON.stringify({ deviceId: 'unified-dev', deviceName: 'unified-dev' }),
      'utf8',
    );
    writeFakeTranscript(
      desktopBrain,
      'conv-desktop',
      'Desktop conversation',
      [{ uncached: 400, cacheRead: 600, output: 100 }],
      { mtimeMs: now - 2_000 },
    );
    writeFakeTranscript(
      cliBrain,
      'conv-cli',
      'CLI remote-control conversation',
      [{ uncached: 500, cacheRead: 1500, output: 200 }],
      { mtimeMs: now },
    );

    await withClient(
      [`--data-dir=${cliData}`],
      { HOME: tmpHome, USERPROFILE: tmpHome, AGY_BRAIN_DIR: '' },
      async (client) => {
        const res = await client.callTool({ name: 'get_cache_stats', arguments: {} });
        const sc = res.structuredContent;
        assert.equal(sc.conversations.length, 2, 'must discover desktop and CLI conversations');
        assert.ok(sc.conversations.some((c) => c.id === 'conv-desktop'));
        assert.ok(sc.conversations.some((c) => c.id === 'conv-cli'));
        assert.equal(sc.globalSummary.totalTokens, 1100 + 2200);
        assert.equal(
          sc.persistence.filePath,
          path.join(desktopData, 'history.json'),
          'CLI default plugin_data dir must unify to desktop plugin_data dir',
        );
        assert.equal(
          sc.sync.deviceId,
          'unified-dev',
          'unified data dir must inherit desktop device.json identity',
        );
      },
    );

    console.log('8. Multi-Brain Dirs & CLI Data Dir Unification test PASSED');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  await testProtocolAndRealData();
  await testPersistenceAcrossDeletion();
  await testV1Migration();
  await testLiveAppendAndParserEdgeCases();
  await testTimeBucketsAndWeeklyDedup();
  await testModelThinkingIntensityMerging();
  await testErrorPathsAndRecovery();
  await testConcurrentMultiProcessWrites();
  await testMultiBrainDirsAndCliDataDirUnification();
  console.log('\nAll 9 MCP E2E & regression test suites PASSED!');
}

main().catch((err) => {
  console.error('MCP E2E test FAILED:', err);
  process.exit(1);
});
