import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPreset } from '../shared/presets.js';
import { validatePipeline } from '../shared/graph.js';
import type { CatalogModel } from '../shared/types.js';
import { adviseStacks, normalizePreferences, projectWorkload, quotaIsFresh } from '../shared/adviser.js';
import { GapcodeSubscription, parseQuota, GAPCODE_USAGE_URL } from '../src/subscription.js';
import { createStudio } from '../src/server.js';

const now = new Date('2026-10-23T11:00:00Z');
const rawQuota = () => ({ plan_type: 'promax', account: { email: 'must-not-leak@example.test' }, rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 32, remaining_percent: 68, limit_window_seconds: 18000, reset_at: now.getTime() / 1000 + 3600 }, secondary_window: { used_percent: 12, remaining_percent: 88, limit_window_seconds: 604800, reset_at: now.getTime() / 1000 + 500000 } }, credits: { balance: 'private balance' }, additional_rate_limits: null });
const model = (id: string, extra: Partial<CatalogModel> = {}): CatalogModel => ({ provider: 'gapgpt', id, name: id, api: 'openai-responses', contextWindow: 128000, maxTokens: 8192, thinking: ['off', 'low', 'high'], price: null, configured: true, ...extra });
const models = [model('gpt-6.1-sol'), model('deepseek-flash'), model('gemini-flash'), model('private-wallet-mini', { provider: 'other-provider', price: { input: 0.01, output: 0.01 } }), model('unconfigured-mini', { configured: false })];

test('quota preserves real zero, normalizes only allowed data and expires without inventing a reset balance', () => {
  const raw = rawQuota(); raw.rate_limit.primary_window.used_percent = 0; raw.rate_limit.primary_window.remaining_percent = 100;
  const quota = parseQuota(raw, now);
  assert.equal(quota.plan, 'promax'); assert.equal(quota.windows[0].usedPercent, 0); assert.equal(quota.windows[0].remainingPercent, 100);
  assert.equal(quota.windows[1].seconds, 604800); assert.equal(quotaIsFresh(quota, now.getTime()), true);
  assert.equal(quotaIsFresh(quota, now.getTime() + 301000), false);
  assert.equal(quotaIsFresh(quota, now.getTime() - 60000), false);
  assert.doesNotMatch(JSON.stringify(quota), /email|private balance|must-not-leak/);
  for (const invalid of [null, {}, { ...raw, plan_type: '<script>' }, { ...raw, rate_limit: { ...raw.rate_limit, primary_window: { ...raw.rate_limit.primary_window, used_percent: -1 } } }, { ...raw, rate_limit: { ...raw.rate_limit, primary_window: null } }]) assert.throws(() => parseQuota(invalid, now));
  raw.rate_limit.primary_window.remaining_percent = 0; raw.rate_limit.primary_window.used_percent = 100; raw.rate_limit.allowed = false; raw.rate_limit.limit_reached = true;
  assert.equal(parseQuota(raw, now).allowed, false);
  const reset = parseQuota(raw, now); reset.windows[0].resetAt = now.getTime() / 1000; assert.equal(quotaIsFresh(reset, now.getTime()), false);
});

test('adviser uses exact configured GapGPT routes and keeps source graph untouched', () => {
  const original = createPreset('brain', models); original.nodes[0].position = { x: 1234, y: 567 }; original.nodes[0].instructions = 'My exact custom instructions';
  const before = structuredClone(original); const prefs = normalizePreferences({ outputTokens: 1024 });
  const advice = adviseStacks(original, models, prefs, 'A private task');
  assert.equal(advice.anchor, 'gpt-6.1-sol'); assert.equal(advice.value, 'deepseek-flash');
  assert.deepEqual(advice.plans.map(plan => plan.id), ['current', 'direct', 'chain', 'moa']);
  for (const plan of advice.plans) {
    validatePipeline(plan.pipeline);
    for (const node of plan.pipeline.nodes) { assert.equal(node.provider, 'gapgpt'); assert(node.maxTokens <= 1024); assert(node.thinking === 'low' || node.thinking === 'off'); assert(models.some(item => item.id === node.model && item.configured && item.provider === node.provider)); }
    assert.equal(plan.workload.weightedScore, null);
  }
  assert.deepEqual(advice.plans[0].pipeline.edges, original.edges);
  assert.deepEqual(advice.plans[0].pipeline.limits, original.limits);
  assert.deepEqual(advice.plans[0].pipeline.nodes.map(node => [node.id, node.position, node.instructions, node.tools, node.maxTurns]), original.nodes.map(node => [node.id, node.position, node.instructions, node.tools, node.maxTurns]));
  assert.equal(advice.plans[1].workload.maxCalls, 1); assert.equal(advice.plans[2].workload.maxCalls, 3);
  advice.plans[0].pipeline.nodes[0].position.x = 1; assert.deepEqual(original, before);
  assert(adviseStacks(original, [], prefs, '').plans.length === 0);
});

test('custom weights never turn unknown pricing into free usage, and known weights guide only value suggestions', () => {
  const prefs = normalizePreferences({ anchor: 'gpt-6.1-sol', weights: { 'gpt-6.1-sol': 4, 'deepseek-flash': 2, 'gemini-flash': 1 } });
  const pipeline = createPreset('moa', models);
  const advice = adviseStacks(pipeline, models, prefs, 'Task');
  assert.equal(advice.value, 'gemini-flash'); assert(advice.plans.every(plan => plan.workload.weightedScore !== null));
  const withoutWeight = normalizePreferences({ anchor: 'gpt-6.1-sol', value: 'deepseek-flash', weights: { 'gpt-6.1-sol': 1 } });
  assert.equal(adviseStacks(pipeline, models, withoutWeight, '').plans.find(plan => plan.id === 'chain')!.workload.weightedScore, null);
  const foreign = structuredClone(pipeline); foreign.nodes[0].provider = 'other-provider'; assert.equal(projectWorkload(foreign, 'Task', prefs.weights).weightedScore, null);
  const longer = projectWorkload(pipeline, 'Longer task '.repeat(1000), {}); assert(longer.inputEstimate > projectWorkload(pipeline, '', {}).inputEstimate);
  for (const invalid of [{ outputTokens: 0 }, { weights: { model: 0 } }, { weights: { model: -1 } }, { weights: { model: Infinity } }, { anchor: 3 }, { weights: [] }]) assert.throws(() => normalizePreferences(invalid));
  const constrained = adviseStacks(pipeline, [model('tiny', { maxTokens: 512 })], normalizePreferences({}), 'Task'); assert(constrained.plans.every(plan => plan.pipeline.nodes.every(node => node.maxTokens === 512)));
  assert.equal(adviseStacks(pipeline, [model('too-small', { maxTokens: 128 })], normalizePreferences({}), '').plans.length, 0);
  assert.equal(adviseStacks(pipeline, [model('short-context', { contextWindow: 5000 })], normalizePreferences({}), 'x'.repeat(10000)).plans.length, 0);
  const incomplete = { ...pipeline, edges: [] }; const compact = adviseStacks(incomplete, models, normalizePreferences({}), ''); assert.equal(compact.plans.length, 3); assert(compact.warnings.length);
  const shortlisted = adviseStacks(pipeline, models, normalizePreferences({}), '', ['gpt-6.1-sol', 'gemini-flash']); assert.equal(shortlisted.value, 'gemini-flash'); assert(shortlisted.plans.every(plan => plan.pipeline.nodes.every(node => ['gpt-6.1-sol', 'gemini-flash'].includes(node.model))));
  assert.equal(adviseStacks(pipeline, models, normalizePreferences({}), '', []).plans.length, 0);
  const larger = adviseStacks(pipeline, models, normalizePreferences({ outputTokens: 4096 }), '').plans; assert.equal(larger.find(plan => plan.id === 'direct')!.pipeline.nodes[0].maxTokens, 4096); assert(larger.find(plan => plan.id === 'current')!.pipeline.nodes.every(node => node.maxTokens <= 2048));
});

test('status integration is explicit, single-flight, credential read-only, bounded and private', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-subscription-')); const authPath = join(directory, 'auth.json');
  const auth = JSON.stringify({ auth_mode: 'apikey', oauth_origin: true, OPENAI_API_KEY: 'private-test-key-never-return' }); await writeFile(authPath, auth);
  const modelsPath = join(directory, 'models.json'); await writeFile(modelsPath, JSON.stringify({ fetched_at: now.toISOString(), secret_identity: 'do-not-export', models: [{ slug: 'gpt-6.1-sol', base_instructions: 'private cached instructions' }] }));
  let requests = 0; let mode: 'ok' | 'fail' | 'large' = 'ok';
  const subscription = new GapcodeSubscription({ directory, authPath, modelsPath, now: () => now, fetch: async (url, init) => {
    requests++; assert.equal(url, GAPCODE_USAGE_URL); assert.equal(init?.method, 'GET'); assert.equal(init?.redirect, 'error'); assert.equal(init?.body, undefined); assert(init?.signal); assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer private-test-key-never-return');
    if (mode === 'fail') throw new Error('private-test-key-never-return auth transport failure');
    if (mode === 'large') return new Response(' '.repeat(70000), { headers: { 'Content-Type': 'application/json' } });
    return Response.json(rawQuota());
  } });
  try {
    assert.equal((await subscription.state()).snapshot, null); assert.equal(requests, 0); assert.deepEqual((await subscription.state()).modelIds, ['gpt-6.1-sol']); assert.doesNotMatch(JSON.stringify(await subscription.state()), /do-not-export|private cached instructions/);
    const [first, second] = await Promise.all([subscription.refresh(), subscription.refresh()]); assert.equal(requests, 1); assert.deepEqual(first, second);
    assert.equal(first.snapshot?.plan, 'promax'); assert.doesNotMatch(JSON.stringify(first), /private-test-key|must-not-leak|private balance/);
    await subscription.savePreferences({ anchor: 'gpt-6.1-sol', weights: { 'gpt-6.1-sol': 2 } });
    const reloaded = new GapcodeSubscription({ directory, authPath, modelsPath, now: () => now }); assert.equal((await reloaded.state()).preferences.weights['gpt-6.1-sol'], 2);
    mode = 'fail'; const failed = await subscription.refresh(); assert(failed.error); assert.deepEqual(failed.snapshot, first.snapshot); assert.doesNotMatch(JSON.stringify(failed), /private-test-key|transport failure/);
    mode = 'large'; assert((await subscription.refresh()).error);
    assert.equal(await readFile(authPath, 'utf8'), auth);
    const disk = await readFile(join(directory, 'adviser.json'), 'utf8'); assert.doesNotMatch(disk, /private-test-key|must-not-leak|private balance/); assert.equal((await stat(join(directory, 'adviser.json'))).mode & 0o777, 0o600);
    await writeFile(authPath, JSON.stringify({ auth_mode: 'apikey', oauth_origin: false, OPENAI_API_KEY: 'ordinary-api-wallet-key' })); const before = requests; assert((await subscription.refresh()).error); assert.equal(requests, before);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('status failures are sanitized and concurrent preference saves survive quota refresh', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-status-failures-')); const authPath = join(directory, 'auth.json');
  await writeFile(authPath, JSON.stringify({ auth_mode: 'apikey', oauth_origin: true, OPENAI_API_KEY: 'private-never-return' }));
  let complete: ((response: Response) => void) | undefined; let entered: (() => void) | undefined;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let nextResponse = () => new Promise<Response>(resolve => { complete = resolve; entered!(); });
  const client = new GapcodeSubscription({ directory, authPath, modelsPath: join(directory, 'absent.json'), now: () => now, fetch: async () => nextResponse() });
  try {
    const refresh = client.refresh(); await started;
    await client.savePreferences({ anchor: 'gpt-6.1-sol', outputTokens: 1024 });
    complete!(Response.json(rawQuota())); const good = await refresh;
    assert.equal(good.preferences.outputTokens, 1024); assert.equal(good.preferences.anchor, 'gpt-6.1-sol');
    for (const response of [new Response('private-never-return', { status: 401 }), new Response('', { status: 403 }), new Response('', { status: 429 }), Response.redirect('https://foreign.example', 302), new Response('private-never-return', { headers: { 'Content-Type': 'text/html' } }), new Response('{private-never-return', { headers: { 'Content-Type': 'application/json' } }), Response.json({ plan_type: 'promax' })]) {
      nextResponse = async () => response;
      const failed = await client.refresh(); assert(failed.error); assert.deepEqual(failed.snapshot, good.snapshot); assert.doesNotMatch(JSON.stringify(failed), /private-never-return|foreign.example/);
    }
    await writeFile(authPath, 'not valid JSON'); assert((await client.refresh()).error);
    await rm(authPath); assert((await client.refresh()).error);
  } finally { complete?.(Response.json(rawQuota())); await rm(directory, { recursive: true, force: true }); }
});

test('subscription APIs require local session and CSRF; quota refresh cannot launch models or choose a remote URL', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-subscription-api-')); const authPath = join(directory, 'auth.json');
  await writeFile(authPath, JSON.stringify({ auth_mode: 'apikey', oauth_origin: true, OPENAI_API_KEY: 'synthetic-subscription-key' }));
  let requests = 0; let generated = 0;
  const subscription = new GapcodeSubscription({ directory, authPath, modelsPath: join(directory, 'missing-model-cache.json'), fetch: async url => { assert.equal(url, GAPCODE_USAGE_URL); requests++; return Response.json(rawQuota()); }, now: () => now });
  const studio = await createStudio({ dataDirectory: directory, webDirectory: directory, port: 0, subscription, models: { async catalog() { return { models: [], providers: [] }; }, async validate() {}, async generate() { generated++; throw new Error('No model calls permitted.'); } } });
  try {
    assert.equal((await fetch(`${studio.url}/api/subscription`)).status, 401);
    const session = await fetch(`${studio.url}/api/session`); const cookie = session.headers.get('set-cookie')!.split(';')[0]; const { csrf } = await session.json() as { csrf: string };
    const headers = { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf };
    assert.equal((await fetch(`${studio.url}/api/subscription`, { headers })).status, 200); assert.equal(requests, 0);
    assert.equal((await fetch(`${studio.url}/api/subscription/refresh`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await fetch(`${studio.url}/api/subscription/refresh`, { method: 'POST', headers: { ...headers, Origin: 'https://foreign.example' }, body: '{}' })).status, 403); assert.equal(requests, 0);
    const response = await fetch(`${studio.url}/api/subscription/refresh`, { method: 'POST', headers, body: JSON.stringify({ url: 'https://foreign.example/steal', prompt: 'not sent' }) });
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store'); assert.doesNotMatch(await response.text(), /synthetic-subscription-key|must-not-leak|private balance/); assert.equal(requests, 1);
    assert.equal((await fetch(`${studio.url}/api/subscription/preferences`, { method: 'POST', headers, body: JSON.stringify({ preferences: { weights: { invalid: 0 } } }) })).status, 400);
    assert.equal((await fetch(`${studio.url}/api/subscription/preferences`, { method: 'POST', headers, body: JSON.stringify({ preferences: { anchor: 'gpt-6.1-sol' } }) })).status, 200);
    assert.equal(studio.runner.list().length, 0); assert.equal(generated, 0); assert.equal(requests, 1);
  } finally { await studio.close(); await rm(directory, { recursive: true, force: true }); }
});
