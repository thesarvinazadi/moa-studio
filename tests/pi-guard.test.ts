import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, symlink, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import requiredGuard from '../src/pi-required-guard.js';
import childGuard, { cappedPayload, scopedPath, localOrigin } from '../src/pi-child-guard.js';
import type { PiPolicy } from '../shared/pi.js';

const policy = (project: string): PiPolicy => ({ project, privateDirectory: join(project, 'private'), provider: 'fixture-guard', model: 'fixture', api: 'openai-completions', contextWindow: 64000, thinking: 'off', maxTokens: 1024, maxTurns: 2, permission: { access: 'read', shell: false }, deadlineAt: Date.now() + 30000 });

test('Native guard scopes canonical files, sensitive paths and provider output without mutating payloads', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'moa-guard-path-')));
  try {
    await writeFile(join(root, 'README.md'), 'Fixture'); await mkdir(join(root, 'private')); await writeFile(join(root, 'private', 'lease.mjs'), 'Private'); await mkdir(join(root, '.hidden')); await writeFile(join(root, '.hidden', 'plain.md'), 'Hidden');
    const approved = policy(root);
    await mkdir(join(root, 'controlplane')); await writeFile(join(root, 'controlplane', 'runtime.js'), 'synthetic');
    assert.ok(await scopedPath(approved, 'controlplane/runtime.js', false));
    await assert.rejects(scopedPath({ ...approved, codeDirectory: join(root, 'controlplane') }, 'controlplane/runtime.js', false));
    assert.equal(await scopedPath(approved, 'README.md'), join(root, 'README.md'));
    await assert.rejects(scopedPath(approved, '../outside'), /scope/i);
    await assert.rejects(scopedPath(approved, 'private/lease.mjs'), /scope/i);
    await assert.rejects(scopedPath(approved, '.hidden/plain.md'), /Hidden/i);
    await symlink(join(root, '.hidden'), join(root, 'alias'));
    await assert.rejects(scopedPath(approved, 'alias/plain.md'), /symlink|Hidden/i);
    await assert.rejects(scopedPath(approved, 'data.db', true), /database/i);
    assert.equal(await scopedPath(approved, 'new/answer.txt', true), join(root, 'new', 'answer.txt'));
    const input = { max_tokens: 9999, tools: [{ name: 'read' }], tool_choice: 'auto', messages: [] };
    const output = cappedPayload(input, approved, true); assert.equal(output.max_tokens, 1024); assert.equal(output.tools, undefined); assert.equal(input.max_tokens, 9999); assert.ok(input.tools);
    assert.throws(() => cappedPayload({ messages: ['x'.repeat(64000)] }, approved, false), /context/i);
    assert.equal(cappedPayload({}, { ...approved, api: 'openai-responses' }, false).max_output_tokens, 1024);
    assert.equal(cappedPayload({ max_completion_tokens: 9999 }, approved, false).max_completion_tokens, 1024);
    assert.throws(() => cappedPayload(input, { ...approved, api: 'unknown' }, false), /Unsupported/);
    assert.throws(() => cappedPayload({ thinking: { budget_tokens: 2048 } }, { ...approved, api: 'anthropic-messages' }, false), /Reasoning/);
    assert.throws(() => localOrigin('https://foreign.example'), /loopback/);
    assert.throws(() => localOrigin('http://localhost:4317'), /loopback/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Real Pi SDK: denied request aborts despite fail-open provider hooks; zero provider HTTP requests', { timeout: 20000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'moa-guard-sdk-'))); let providerRequests = 0; let guardRequests = 0; let allowRequests = false;
  const server = createServer(async (request, response) => {
    if (request.url === '/pi-bridge/native/guard') {
      const chunks = []; for await (const chunk of request) chunks.push(chunk); const input = JSON.parse(Buffer.concat(chunks).toString());
      if (input.action === 'ready') { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ policy: policy(root) })); }
      else if (input.action === 'request' && allowRequests) { guardRequests++; response.writeHead(200, { 'Content-Type': 'application/json' }); response.end('{"call":1}'); }
      else { if (input.action === 'request') guardRequests++; response.writeHead(403, { 'Content-Type': 'application/json' }); response.end('{}'); }
    } else { providerRequests++; response.writeHead(500, { 'Content-Type': 'application/json' }); response.end('{"error":{"message":"A synthetic provider must never be called."}}'); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await writeFile(join(root, 'auth.json'), '{}');
  await writeFile(join(root, 'models.json'), JSON.stringify({ providers: { 'fixture-guard': { baseUrl: `${origin}/v1`, apiKey: 'synthetic-only-not-a-real-key', api: 'openai-completions', models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
  const runtime = await ModelRuntime.create({ authPath: join(root, 'auth.json'), modelsPath: join(root, 'models.json'), allowModelNetwork: false, refreshOnCreate: false });
  const model = runtime.getModel('fixture-guard', 'fixture'); assert.ok(model);
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [requiredGuard, pi => childGuard(pi, { origin, token: 'synthetic-private-lease' })] }); await loader.reload();
  const sessionManager = SessionManager.inMemory(root);
  const { session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime, resourceLoader: loader, settingsManager, tools: ['read'], sessionManager });
  try {
    await session.bindExtensions({});
    await session.prompt('A synthetic denial test. No external model or account.').catch(() => {});
    assert.equal(guardRequests, 1, 'The installed guard must actually run.');
    assert.equal(providerRequests, 0, 'Aborting must happen before the SDK HTTP call, not just throw inside a swallowed hook.');
    for (let index = 0; index < 12; index++) {
      sessionManager.appendMessage({ role: 'user', content: [{ type: 'text', text: `Synthetic compaction fixture ${index} ` + 'x'.repeat(16000) }], timestamp: Date.now() });
      sessionManager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'Synthetic stored reply. No model ran.' }], api: 'openai-completions', provider: 'fixture-guard', model: 'fixture', usage: { input: 8000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 8010, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() });
    }
    await assert.rejects(session.compact(), /cancel/i);
    assert.equal(providerRequests, 0, 'Compaction is not an implicit extra model request or fallback.');
    allowRequests = true;
    const capped = await session.extensionRunner.emitBeforeProviderRequest({ messages: [] });
    assert.equal((capped as { max_tokens: number }).max_tokens, 1024, 'Mandatory and per-node guards share this exact SDK session manager.');
    const missingLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [requiredGuard] }); await missingLoader.reload();
    const { session: missing } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime, resourceLoader: missingLoader, settingsManager, tools: [], sessionManager: SessionManager.inMemory(root) });
    try { await missing.bindExtensions({}); await missing.prompt('Synthetic missing-node-guard case. Must abort before HTTP.').catch(() => {}); }
    finally { missing.dispose(); }
    assert.equal(providerRequests, 0, 'A different child without its node guard must not borrow another session’s readiness.');
  } finally { session.dispose(); await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); await rm(root, { recursive: true, force: true }); }
});
