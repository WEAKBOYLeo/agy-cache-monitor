import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const hubEntry = path.join(projectRoot, 'dist', 'hub.mjs');
const serverEntry = path.join(projectRoot, 'dist', 'server.mjs');

function writeSyntheticTranscript(brainDir, convId, uncachedInput, cacheReadTokens, outputTokens) {
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const now = new Date().toISOString();
  const lines = [
    JSON.stringify({
      step_index: 1,
      type: 'USER_INPUT',
      created_at: now,
    }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: now,
      model: 'gemini-4-neon-high',
      input_tokens: uncachedInput,
      cache_read_tokens: cacheReadTokens,
      output_tokens: outputTokens,
    }),
  ];
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), `${lines.join('\n')}\n`, 'utf8');
}

async function waitForHealth(baseUrl, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Hub did not become healthy at ${baseUrl}`);
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-hub-test-'));
  const hubDataDir = path.join(tmpRoot, 'hub-data');
  const brainA = path.join(tmpRoot, 'brain-a');
  const dataA = path.join(tmpRoot, 'data-a');
  const brainB = path.join(tmpRoot, 'brain-b');
  const dataB = path.join(tmpRoot, 'data-b');
  fs.mkdirSync(brainA, { recursive: true });
  fs.mkdirSync(dataA, { recursive: true });
  fs.mkdirSync(brainB, { recursive: true });
  fs.mkdirSync(dataB, { recursive: true });

  writeSyntheticTranscript(brainA, 'conv-device-a-1', 200, 800, 200);
  writeSyntheticTranscript(brainB, 'conv-device-b-1', 1000, 1000, 300);

  const token = 'test-secret-token-123';
  const port = 18787 + Math.floor(Math.random() * 1000);
  const hubUrl = `http://127.0.0.1:${port}`;

  const hubProc = spawn('node', [
    hubEntry,
    '--host=127.0.0.1',
    `--port=${port}`,
    `--data-dir=${hubDataDir}`,
    `--token=${token}`,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let hubStderr = '';
  hubProc.stderr.on('data', (d) => { hubStderr += d.toString(); });

  let clientA;
  let clientB;
  try {
    const health = await waitForHealth(hubUrl);
    assert.equal(health.ok, true);

    // Verify 401 without token
    const unauth = await fetch(`${hubUrl}/api/v1/snapshot`);
    assert.equal(unauth.status, 401);

    // Start MCP Client A (lrt-pc)
    const transportA = new StdioClientTransport({
      command: 'node',
      args: [
        serverEntry,
        `--data-dir=${dataA}`,
        `--hub-url=${hubUrl}`,
        `--hub-token=${token}`,
        '--device-id=lrt-pc',
        '--device-name=lrt-pc',
      ],
      env: { ...process.env, AGY_BRAIN_DIR: brainA },
    });
    clientA = new Client({ name: 'test-client-a', version: '1.0.0' });
    await clientA.connect(transportA);

    // Start MCP Client B (sat-lrt)
    const transportB = new StdioClientTransport({
      command: 'node',
      args: [
        serverEntry,
        `--data-dir=${dataB}`,
        `--hub-url=${hubUrl}`,
        `--hub-token=${token}`,
        '--device-id=sat-lrt',
        '--device-name=sat-lrt',
      ],
      env: { ...process.env, AGY_BRAIN_DIR: brainB },
    });
    clientB = new Client({ name: 'test-client-b', version: '1.0.0' });
    await clientB.connect(transportB);

    // Wait briefly for initial async background push+pull, then trigger one more poll
    let unified = null;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      await sleep(350);
      const res = await clientA.callTool({ name: 'get_cache_stats', arguments: {} });
      const stats = res.structuredContent;
      if (stats && stats.conversations && stats.conversations.length >= 2) {
        unified = stats;
        break;
      }
    }

    assert.ok(unified, `Expected unified stats with 2 conversations from Hub. hubStderr=${hubStderr}`);
    assert.equal(unified.globalSummary.totalConversations, 2);
    assert.equal(unified.globalSummary.totalInput, 3000);
    assert.equal(unified.globalSummary.totalCacheRead, 1800);
    assert.equal(unified.globalSummary.totalOutput, 500);
    assert.equal(unified.devices.length, 2);
    assert.equal(unified.selectedDeviceId, 'all');

    // Filter by single device (sat-lrt)
    const filteredRes = await clientA.callTool({
      name: 'get_cache_stats',
      arguments: { device_id: 'sat-lrt' },
    });
    const filtered = filteredRes.structuredContent;
    assert.equal(filtered.selectedDeviceId, 'sat-lrt');
    assert.equal(filtered.globalSummary.totalConversations, 1);
    assert.equal(filtered.globalSummary.totalInput, 2000);
    assert.equal(filtered.globalSummary.totalCacheRead, 1000);

    console.log('Hub & Cross-Device Unified Sync E2E test PASSED');
  } finally {
    await Promise.allSettled([
      clientA?.close(),
      clientB?.close(),
    ]);
    hubProc.kill('SIGTERM');
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
