import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStudio } from '../src/server.js';
import { createPreset } from '../shared/presets.js';
import { emptyUsage, type Catalog } from '../shared/types.js';

const catalog: Catalog = { models: [{ id: 'fixture', provider: 'test', name: 'Fixture', api: 'openai-responses', contextWindow: 64000, maxTokens: 8192, thinking: ['low'], configured: true, price: null }], providers: [] };

test('Pi browser/native APIs enforce separate authorities, exact consent and mutual exclusion without generation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-pi-api-')); let calls = 0;
  await writeFile(join(directory, 'index.html'), 'Fixture');
  const app = await createStudio({ dataDirectory: join(directory, 'private'), webDirectory: directory, port: 0, models: { catalog: async () => catalog, validate: async () => {}, generate: async () => { calls++; return { text: 'Not expected', stopReason: 'stop', usage: emptyUsage() }; } } });
  const session = await fetch(`${app.url}/api/session`); const cookie = session.headers.get('set-cookie')!.split(';')[0]; const { csrf } = await session.json() as { csrf: string };
  const browser = (path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`${app.url}/api/pi${path}`, { method: body ? 'POST' : 'GET', headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const native = (path: string, body: unknown, token = '') => fetch(`${app.url}/pi-bridge/native/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  try {
    assert.equal((await fetch(`${app.url}/api/pi/state`)).status, 401);
    assert.equal((await browser('/pair', {}, { 'X-CSRF-Token': 'wrong' })).status, 403);
    assert.equal((await native('control', { action: 'poll' })).status, 400);
    assert.equal((await native('connect', { code: 'not-real' })).status, 400);
    const code = await (await browser('/pair', {})).json() as { code: string };
    assert.equal((await native('connect', { code: code.code }, '')).status, 400);
    const pairedResponse = await native('connect', { code: code.code, cwd: directory, sessionId: 'exact-session', label: 'Local fixture', pid: process.pid }); assert.equal(pairedResponse.status, 200);
    const paired = await pairedResponse.json() as { id: string; token: string };
    const again = await native('connect', { code: code.code, cwd: directory, sessionId: 'other', label: 'Other', pid: process.pid }); assert.equal(again.status, 400);
    const state = await (await browser('/state')).text(); assert.ok(!state.includes(paired.token));
    const graph = createPreset('direct'); graph.nodes.forEach(node => { node.provider = 'test'; node.model = 'fixture'; node.thinking = 'low'; });
    const input = { id: 'browser-intent-1', peerId: paired.id, project: directory, pipeline: graph, prompt: 'A synthetic nonexecuting task.', permissions: { [graph.nodes[0].id]: { access: 'none', shell: false } } };
    assert.equal((await browser('/jobs', input)).status, 400);
    assert.equal((await browser('/jobs', { ...input, confirm: true })).status, 202);
    assert.equal((await browser('/jobs', { ...input, confirm: true })).status, 202);
    const live = await fetch(`${app.url}/api/runs`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ pipeline: graph, prompt: 'Not executed', mode: 'live', confirm: true }) }); assert.equal(live.status, 409);
    assert.equal((await browser('/jobs/browser-intent-1/cancel', {})).status, 202);
    const cancelled = await (await browser('/jobs/browser-intent-1')).json() as { status: string }; assert.equal(cancelled.status, 'cancelled');
    assert.equal((await native('control', { action: 'poll', idle: true }, paired.token)).status, 200);
    assert.equal((await native('guard', { action: 'ready' }, paired.token)).status, 400);
    assert.equal(calls, 0);
    assert.match((await fetch(app.url)).headers.get('content-security-policy')!, /default-src 'self'/);
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});
