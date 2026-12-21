import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { createStudio } from '../src/server.js';
import { createPreset } from '../shared/presets.js';
import { emptyUsage } from '../shared/types.js';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'moa-api-'));
  await writeFile(join(directory, 'index.html'), '<h1>Studio</h1>');
  let generated = 0;
  const studio = await createStudio({ dataDirectory: join(directory, 'private'), webDirectory: directory, port: 0, models: {
    async catalog() { return { models: [], providers: [] }; },
    async validate() {},
    async generate() { generated++; return { text: 'Verified fixture output', stopReason: 'stop', usage: emptyUsage() }; },
  } });
  const session = await fetch(`${studio.url}/api/session`);
  const cookie = session.headers.get('set-cookie')!.split(';')[0];
  const { csrf } = await session.json() as { csrf: string };
  return { studio, directory, cookie, csrf, generated: () => generated, async close() { await studio.close(); await rm(directory, { recursive: true, force: true }); } };
}

test('HTTP requires same-origin session and CSRF, protects static private paths', async () => {
  const app = await fixture();
  try {
    assert.equal((await fetch(`${app.studio.url}/api/catalog`)).status, 401);
    assert.equal((await fetch(`${app.studio.url}/api/catalog`, { headers: { Cookie: app.cookie } })).status, 200);
    assert.equal((await fetch(`${app.studio.url}/api/session`, { headers: { Origin: 'https://evil.example' } })).status, 403);
    const wrongHost = await new Promise<number | undefined>((resolve, reject) => { const request = httpRequest(`${app.studio.url}/api/session`, { headers: { Host: 'evil.example' } }, response => { response.resume(); resolve(response.statusCode); }); request.on('error', reject); request.end(); });
    assert.equal(wrongHost, 403);
    const invalid = await fetch(`${app.studio.url}/api/pipelines`, { method: 'POST', headers: { Cookie: app.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ pipeline: createPreset('moa') }) });
    assert.equal(invalid.status, 403);
    assert.equal((await fetch(`${app.studio.url}/.env`)).status, 404);
    assert.equal((await fetch(`${app.studio.url}/private/records/foo.json`)).status, 404);
    const root = await fetch(app.studio.url);
    assert.match(root.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  } finally { await app.close(); }
});

test('pipeline persistence, live confirmation gate, SSE snapshot and history', async () => {
  const app = await fixture();
  const post = (route: string, value: unknown) => fetch(`${app.studio.url}${route}`, { method: 'POST', headers: { Cookie: app.cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': app.csrf }, body: JSON.stringify(value) });
  try {
    const pipeline = createPreset('moa');
    assert.equal((await post('/api/pipelines', { pipeline })).status, 200);
    const saved = await fetch(`${app.studio.url}/api/pipelines`, { headers: { Cookie: app.cookie } });
    assert.equal((await saved.json() as unknown[]).length, 1);
    assert.equal((await post('/api/runs', { pipeline, prompt: 'Task', mode: 'live' })).status, 400);
    assert.equal(app.generated(), 0);
    const started = await post('/api/runs', { pipeline, prompt: 'Task', mode: 'rehearsal' });
    assert.equal(started.status, 202);
    const run = await started.json() as { id: string };
    const abort = new AbortController();
    const stream = await fetch(`${app.studio.url}/api/runs/${run.id}/events`, { headers: { Cookie: app.cookie }, signal: abort.signal });
    const reader = stream.body!.getReader();
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /snapshot/);
    abort.abort(); await reader.cancel().catch(() => {});
    await app.studio.runner.wait(run.id);
    const finished = await fetch(`${app.studio.url}/api/runs/${run.id}`, { headers: { Cookie: app.cookie } });
    assert.equal((await finished.json() as { status: string }).status, 'succeeded');
    assert.equal(app.generated(), 0);
  } finally { await app.close(); }
});
