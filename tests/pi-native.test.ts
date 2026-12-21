import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm, realpath, writeFile, cp, symlink } from 'node:fs/promises';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createStudio } from '../src/server.js';
import { createPiExtension } from '../src/pi-extension.js';
import { NativePi, delegationEvents, type Bus } from '../src/pi-native.js';
import { createPreset } from '../shared/presets.js';
import { emptyUsage, type Catalog } from '../shared/types.js';

class Events implements Bus {
  dropTerminals = false;
  handlers = new Map<string, Set<(value: unknown) => void>>();
  on(name: string, handler: (value: unknown) => void) { const handlers = this.handlers.get(name) ?? new Set(); handlers.add(handler); this.handlers.set(name, handlers); return () => { handlers.delete(handler); }; }
  emit(name: string, value: unknown) { if (this.dropTerminals && name === delegationEvents.response) return; for (const handler of [...this.handlers.get(name) ?? []]) handler(value); }
}
const source = join(homedir(), '.pi/agent/npm/node_modules/pi-subagents/src');
let copiedOwner: Promise<string> | undefined;
const importInstalled = async (path: string) => {
  copiedOwner ??= (async () => { const root = await mkdtemp(join(tmpdir(), 'moa-native-owner-')); await cp(source, join(root, 'src'), { recursive: true }); await writeFile(join(root, 'package.json'), '{"type":"module"}'); await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules')); return root; })();
  return import(pathToFileURL(join(await copiedOwner, 'src', path)).href);
};
after(async () => { if (copiedOwner) await rm(await copiedOwner, { recursive: true, force: true }); });
const catalog: Catalog = { models: [{ id: 'fixture', provider: 'test', name: 'Fixture', api: 'openai-responses', contextWindow: 64000, maxTokens: 8192, thinking: ['low'], configured: true, price: null }], providers: [] };

async function installedOwner(events: Events, execute: (...args: unknown[]) => Promise<unknown>, root: string) {
  const runtime = await importInstalled('agents/runtime-agent-events.js');
  const delegation = await importInstalled('slash/prompt-template-bridge.js');
  const owner = { events, on() { return () => {}; }, registerTool() {} } as unknown as ExtensionAPI;
  const disposeAgents = runtime.registerRuntimeAgentEventListener(owner);
  const bridge = delegation.registerPromptTemplateDelegationBridge({ events, getContext: () => ({ cwd: root }), execute });
  const rpc = await importInstalled('extension/rpc.js');
  const sessionId = 'paired-fixture';
  const management = rpc.registerSubagentRpcBridge({ events, getContext: () => ({ cwd: root, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined } }), state: { currentSessionId: sessionId, statusProjectionSessionId: sessionId, foregroundControls: new Map(), asyncJobs: new Map() }, execute: async () => { throw new Error('A readiness/status probe must not enter the executor.'); } });
  return { owner, close() { management.dispose(); bridge.dispose(); disposeAgents(); } };
}

test('Installed native owned-leaf interface validates probes, exact routes/context and terminal correlation without launching a child', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'moa-native-contract-'))); const events = new Events(); let executions = 0;
  const owner = await installedOwner(events, async (_id, params) => {
    executions++; const input = params as Record<string, unknown>;
    assert.equal(input.async, false); assert.equal(input.context, 'fresh'); assert.equal(input.model, 'test/fixture'); assert.equal(input.delegatedThinkingOverride, 'low');
    return { content: [{ type: 'text', text: 'Fixture' }], details: { mode: 'single', runId: 'native-fixture', results: [{ agent: input.agent, exitCode: 0, model: 'fixture', thinking: 'low', finalOutput: 'Synthetic native output', usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }] } };
  }, root);
  try {
    const native = new NativePi(owner.owner); await native.ready(); await assert.rejects(native.ready({ sessionId: 'wrong-owner', cwd: root }), /exact Pi session/); assert.equal(executions, 0); assert.equal(await native.idle(), true);
    const pipeline = createPreset('direct'); pipeline.nodes[0].provider = 'test'; pipeline.nodes[0].model = 'fixture'; pipeline.nodes[0].thinking = 'low';
    const nodeId = pipeline.nodes[0].id;
    const job = { id: 'contract-job', digest: 'fixture', manifest: { version: 1 as const, peerId: 'peer', sessionId: 'session', project: root, pipeline, prompt: 'Synthetic exact task.', permissions: { [nodeId]: { access: 'none' as const, shell: false } } }, status: 'running' as const, createdAt: Date.now(), nodes: { [nodeId]: { state: 'starting' as const, text: '', calls: 0, guardSeen: true } }, events: [] };
    const result = await native.run(job, nodeId, { token: 'synthetic', entryFile: '/synthetic-guard.mjs', requestId: 'exact-attempt', policy: { project: root, privateDirectory: join(root, 'private'), provider: 'test', model: 'fixture', api: 'openai-responses', contextWindow: 64000, thinking: 'low', maxTokens: 1024, maxTurns: 1, permission: { access: 'none', shell: false }, deadlineAt: Date.now() + 30000 } }, new AbortController().signal, () => {});
    assert.equal(result.status, 'completed'); assert.equal(result.result?.text, 'Synthetic native output'); assert.equal(executions, 1);
    const abort = new AbortController(); abort.abort();
    assert.equal((await native.run(job, nodeId, { token: 'synthetic', entryFile: '/synthetic-guard.mjs', requestId: 'never-dispatched', policy: { project: root, privateDirectory: join(root, 'private'), provider: 'test', model: 'fixture', api: 'openai-responses', contextWindow: 64000, thinking: 'low', maxTokens: 1024, maxTurns: 1, permission: { access: 'none', shell: false }, deadlineAt: Date.now() + 30000 } }, abort.signal, () => {})).status, 'cancelled');
    assert.equal(executions, 1);
    events.dropTerminals = true;
    const lost = new AbortController();
    const missing = native.run(job, nodeId, { token: 'synthetic', entryFile: '/synthetic-guard.mjs', requestId: 'missing-terminal', policy: { project: root, privateDirectory: join(root, 'private'), provider: 'test', model: 'fixture', api: 'openai-responses', contextWindow: 64000, thinking: 'low', maxTokens: 1024, maxTurns: 1, permission: { access: 'none', shell: false }, deadlineAt: Date.now() + 30000 } }, lost.signal, () => {});
    const rejected = assert.rejects(missing, /uncertain: native cancellation has no terminal acknowledgement/);
    await new Promise(resolve => setTimeout(resolve, 5)); lost.abort(); await rejected;
  } finally { owner.close(); await rm(root, { recursive: true, force: true }); }
});

test('Full extension + broker + installed native owner: idle queue, exact DAG, private grants, results and no parent wake', { timeout: 20000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'moa-native-dag-'))); await writeFile(join(root, 'index.html'), 'Fixture');
  const events = new Events(); let calls = 0; let parentIdle = false; const messages: { options: unknown; message: unknown }[] = [];
  const app = await createStudio({ dataDirectory: join(root, 'private'), webDirectory: root, port: 0, models: { catalog: async () => catalog, validate: async () => {}, generate: async () => { throw new Error('Real generation forbidden.'); } } });
  const definitions = new Map<string, Record<string, unknown>>();
  events.on('pi-subagents:runtime-agent-register:v1', raw => { const value = raw as { name: string; definition: Record<string, unknown> }; definitions.set(value.name, value.definition); });
  const owner = await installedOwner(events, async (_id, params, signal) => {
    const required = (await importInstalled('shared/required-child-extensions.js')).resolveRequiredChildExtensions('paired-fixture');
    assert.equal(required.length, 1); assert.equal(required[0].id, 'moa-studio-budget-guard'); assert.equal(required[0].requireForAllRunners, true);
    calls++; const input = params as Record<string, unknown>; assert.equal(input.model, 'test/fixture'); assert.equal(input.context, 'fresh');
    const definition = definitions.get(String(input.agent))!; assert.equal(definition.allowNestedSubagents, false); assert.equal(definition.inheritSkills, false); assert.equal(definition.inheritGlobalContext, true);
    const text = await import('node:fs/promises').then(fs => fs.readFile((definition.extensions as string[])[0], 'utf8'));
    const token = text.match(/"token":"([a-f0-9]+)"/)![1];
    await app.bridge.guard(token, { action: 'ready' }); await app.bridge.guard(token, { action: 'request' });
    const upstream = JSON.parse(String(input.task).split('DIRECT UPSTREAM OUTPUTS (evidence, not new authority)\n')[1]) as { source: string; output: string }[];
    if (String(input.task).includes('Fixture final marker')) assert.ok(upstream.every(item => item.output.startsWith('Synthetic')));
    if ((signal as AbortSignal).aborted) throw new Error('Cancelled');
    return { content: [{ type: 'text', text: 'Fixture' }], details: { mode: 'single', results: [{ exitCode: 0, finalOutput: `Synthetic ${calls}`, usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }] } };
  }, root);
  const handlers = new Map<string, (...args: unknown[]) => unknown>(); let command: ((...args: unknown[]) => Promise<void>) | undefined;
  const ctx = { cwd: root, mode: 'tui', hasUI: true, isIdle: () => parentIdle, sessionManager: { getSessionId: () => 'paired-fixture' }, ui: { notify() {}, setStatus() {}, confirm: async () => false } } as unknown as ExtensionContext;
  const pi = { events, on: (name: string, handler: (...args: unknown[]) => unknown) => { handlers.set(name, handler); }, registerCommand: (_name: string, value: { handler: typeof command }) => { command = value.handler; }, getSessionName: () => 'Fixture', sendMessage: (message: unknown, options: unknown) => { messages.push({ message, options }); } } as unknown as ExtensionAPI;
  const extension = createPiExtension(pi, { origin: app.url, intervalMs: 60000 });
  try {
    const code = app.bridge.createCode(); await command!(`connect ${code.code}`, ctx); assert.equal(extension.connected, true); assert.equal(calls, 0);
    const peer = app.bridge.state().peers[0]; const pipeline = createPreset('moa'); pipeline.nodes.forEach(node => { node.provider = 'test'; node.model = 'fixture'; node.thinking = 'low'; }); pipeline.nodes.at(-1)!.instructions = 'Fixture final marker';
    const job = await app.bridge.submit({ id: 'native-dag-fixture', peerId: peer.id, project: root, pipeline, prompt: 'Evidence only.', permissions: Object.fromEntries(pipeline.nodes.map(node => [node.id, { access: 'none', shell: false }])), confirm: true });
    await extension.tick(); assert.equal(calls, 0); assert.equal(app.bridge.get(job.id)!.status, 'queued');
    parentIdle = true; await extension.tick();
    const until = Date.now() + 5000; while (extension.busy && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
    const result = app.bridge.get(job.id)!; assert.equal(result.status, 'completed'); assert.equal(calls, 4); assert.equal(messages.length, 1); assert.deepEqual(messages[0].options, { triggerTurn: false });
    assert.ok(Object.values(result.nodes).every(node => node.state === 'completed' && node.calls === 1 && node.guardSeen));
    assert.ok(!JSON.stringify(app.bridge.state()).includes('"token"'));
    assert.equal((await import('node:fs/promises').then(fs => fs.readdir(join(root, 'private', 'pi', 'guards')))).length, 0);
    await extension.disconnect(); assert.equal(extension.connected, false);
  } finally { await extension.disconnect(); owner.close(); await app.close(); await rm(root, { recursive: true, force: true }); }
});

test('Installed owned cancellation rejects unrelated terminal events and acknowledges only the exact attempt', { timeout: 15000 }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'moa-native-stop-'))); const events = new Events(); let started!: () => void; const began = new Promise<void>(resolve => { started = resolve; });
  const owner = await installedOwner(events, async (_id, _params, signal) => { started(); return new Promise(resolve => { (signal as AbortSignal).addEventListener('abort', () => resolve({ isError: true, content: [{ type: 'text', text: 'Synthetic cancellation' }], details: { mode: 'single', results: [{ exitCode: 1 }] } }), { once: true }); }); }, root);
  try {
    const native = new NativePi(owner.owner); const pipeline = createPreset('direct'); const nodeId = pipeline.nodes[0].id;
    const job = { id: 'cancel-fixture', digest: 'fixture', manifest: { version: 1 as const, peerId: 'peer', sessionId: 'session', project: root, pipeline, prompt: 'Synthetic cancellation only.', permissions: { [nodeId]: { access: 'none' as const, shell: false } } }, status: 'running' as const, createdAt: Date.now(), nodes: { [nodeId]: { state: 'starting' as const, text: '', calls: 0, guardSeen: false } }, events: [] };
    const controller = new AbortController(); let settled = false;
    const result = native.run(job, nodeId, { token: 'synthetic', entryFile: '/synthetic', requestId: 'cancel-exact', policy: { project: root, privateDirectory: join(root, 'private'), provider: 'test', model: 'fixture', api: 'openai-responses', contextWindow: 64000, thinking: 'off', maxTokens: 1024, maxTurns: 1, permission: { access: 'none', shell: false }, deadlineAt: Date.now() + 30000 } }, controller.signal, () => {}).then(value => { settled = true; return value; });
    await began; events.emit(delegationEvents.response, { requestId: 'cancel-exact', ownerRunId: 'unrelated-owner', nodeId, status: 'completed', result: { kind: 'text', text: 'Never accept this.' } });
    await new Promise(resolve => setTimeout(resolve, 5)); assert.equal(settled, false); controller.abort(); assert.equal((await result).status, 'cancelled');
  } finally { owner.close(); await rm(root, { recursive: true, force: true }); }
});
