import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { PipelineRunner, type GenerateRequest, type ModelReply } from '../src/runner.js';
import { createPreset } from '../shared/presets.js';
import { emptyUsage, type RunRecord, type Pipeline } from '../shared/types.js';
import { JsonStore } from '../src/store.js';
import { ArtifactWorkspace } from '../src/artifacts.js';
import { hasPrice } from '../src/models.js';

function worker(): Pipeline {
  const preset = createPreset('brain');
  const node = preset.nodes[1];
  return { ...preset, nodes: [node], edges: [], outputNodeId: node.id, limits: { maxCalls: 3, concurrency: 1, timeoutSeconds: 30 } };
}
function toolReply(name: string, argumentsValue: Record<string, string>): ModelReply {
  const call = { id: 'fixture-call', name, arguments: argumentsValue };
  const usage = { ...emptyUsage(), input: 10, output: 1, totalTokens: 11 };
  const message: AssistantMessage = { role: 'assistant', content: [{ type: 'toolCall', ...call }], api: 'openai-responses', provider: 'fixture', model: 'fixture', stopReason: 'toolUse', usage: { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: Date.now() };
  return { text: '', usage, toolCalls: [call], message, stopReason: 'toolUse' };
}

test('worker loop writes/checks bounded text and preserves unknown cost', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-tools-'));
  try {
    let calls = 0;
    const runner = new PipelineRunner(directory, { async generate(request) {
      calls++;
      if (calls === 1) return toolReply('write_artifact', { path: 'answer.json', content: '{"value":42}' });
      assert.equal(request.messages.at(-1)?.role, 'toolResult');
      if (calls === 2) { assert.match(JSON.stringify(request.messages.at(-1)), /not executed/); return toolReply('check_artifact', { path: 'answer.json', mode: 'json' }); }
      assert.match(JSON.stringify(request.messages.at(-1)), /PASS: valid JSON/);
      return { text: '42; JSON syntax checked, no code executed.', stopReason: 'stop', usage: { ...emptyUsage(), input: 10, output: 1, totalTokens: 11, estimatedCost: 0.01 } };
    } });
    const run = await runner.start(worker(), 'Prepare a JSON answer.', 'live');
    await runner.wait(run.id);
    const completed = runner.get(run.id)!;
    assert.equal(completed.status, 'succeeded');
    assert.equal(completed.calls, 3);
    assert.equal(completed.artifacts.length, 1);
    assert.equal(completed.nodes['node-2'].usage.totalTokens, 33);
    assert.equal(completed.nodes['node-2'].usage.estimatedCost, null);
    assert.equal(completed.nodes['node-2'].activities.length, 2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('global call ceiling stops tool loops without a hidden next request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-budget-'));
  try {
    const pipeline = worker(); pipeline.nodes[0].maxTurns = 4; pipeline.limits.maxCalls = 2;
    let calls = 0;
    const runner = new PipelineRunner(directory, { async generate() { calls++; return toolReply('list_artifacts', {}); } });
    const run = await runner.start(pipeline, 'Task.', 'live'); await runner.wait(run.id);
    assert.equal(calls, 2);
    assert.equal(runner.get(run.id)?.status, 'failed');
    assert.match(runner.get(run.id)?.error ?? '', /total model-call limit/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('node ceiling rejects incomplete tool answers and no-tools policy cannot call tools', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-policy-'));
  try {
    const pipeline = worker(); pipeline.nodes[0].maxTurns = 1;
    const runner = new PipelineRunner(directory, { async generate() { return toolReply('list_artifacts', {}); } });
    const first = await runner.start(pipeline, 'Task.', 'live'); await runner.wait(first.id);
    assert.match(runner.get(first.id)?.error ?? '', /Node call limit/);
    pipeline.nodes[0].tools = 'none';
    const second = await runner.start(pipeline, 'Task.', 'live'); await runner.wait(second.id);
    assert.match(runner.get(second.id)?.error ?? '', /tool policy is disabled/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('deadline cancels an adapter that ignores abort and prevents late deltas', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-deadline-'));
  context.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let captured: GenerateRequest | undefined;
    let ready: () => void = () => {};
    const entered = new Promise<void>(resolve => { ready = resolve; });
    const runner = new PipelineRunner(directory, { async generate(request) { captured = request; ready(); return new Promise<ModelReply>(() => {}); } });
    const run = await runner.start(worker(), 'Task.', 'live');
    await entered;
    context.mock.timers.tick(30001);
    await runner.wait(run.id);
    assert.equal(runner.get(run.id)?.status, 'failed');
    assert.match(runner.get(run.id)?.error ?? '', /deadline reached/);
    const before = runner.get(run.id)?.nodes['node-2'].text;
    captured!.onDelta('Should never appear.');
    assert.equal(runner.get(run.id)?.nodes['node-2'].text, before);
    await runner.shutdown();
  } finally { context.mock.timers.reset(); await rm(directory, { recursive: true, force: true }); }
});

test('streamed text is present in reconnect snapshots, final usage is measured', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-stream-'));
  try {
    let finish: (reply: ModelReply) => void = () => {};
    let ready: () => void = () => {};
    const entered = new Promise<void>(resolve => { ready = resolve; });
    const runner = new PipelineRunner(directory, { async generate(request) { request.onDelta('Partial text'); ready(); return new Promise<ModelReply>(resolve => { finish = resolve; }); } });
    const run = await runner.start(worker(), 'Task.', 'live');
    await entered;
    assert.equal(runner.get(run.id)?.nodes['node-2'].text, 'Partial text');
    finish({ text: 'Final text', stopReason: 'stop', usage: { ...emptyUsage(), input: 100, output: 20, totalTokens: 120, estimatedCost: 0.001 } });
    await runner.wait(run.id);
    assert.equal(runner.get(run.id)?.nodes['node-2'].text, 'Final text');
    assert.equal(runner.get(run.id)?.nodes['node-2'].usage.estimatedCost, 0.001);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('restart marks queued work interrupted, never replays provider requests', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-restart-'));
  try {
    const first = new PipelineRunner(directory, { async generate() { throw new Error('Not expected.'); } });
    const run = await first.start(worker(), 'Task.', 'rehearsal'); await first.wait(run.id);
    const persisted = first.get(run.id)!; persisted.status = 'running'; persisted.nodes['node-2'].status = 'running';
    await new JsonStore<RunRecord>(join(directory, 'records')).save(persisted);
    let calls = 0;
    const second = new PipelineRunner(directory, { async generate() { calls++; throw new Error('Must not replay.'); } });
    await second.initialize();
    assert.equal(second.get(run.id)?.status, 'interrupted');
    assert.equal(second.get(run.id)?.nodes['node-2'].status, 'skipped');
    assert.equal(calls, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('atomic stores clone inputs, serialize writes, keep restrictive file modes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-store-'));
  try {
    const store = new JsonStore<{ id: string; value: number }>(directory);
    const original = { id: 'record', value: 1 };
    const first = store.save(original); original.value = 2;
    await first;
    assert.equal((await store.get('record'))?.value, 1);
    await Promise.all([store.save({ id: 'record', value: 3 }), store.save({ id: 'record', value: 4 })]);
    assert.equal((await store.get('record'))?.value, 4);
    assert.equal((await stat(join(directory, 'record.json'))).mode & 0o777, 0o600);
    await assert.rejects(() => store.get('../outside'), /Invalid record ID/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('artifact size, file count, depth and aggregate quota are enforced', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-quota-'));
  try {
    const workspace = new ArtifactWorkspace(directory);
    await assert.rejects(() => workspace.write('big.md', 'x'.repeat(128 * 1024 + 1)), /128 KiB/);
    await assert.rejects(() => workspace.write('a/b/c/d/e/f/g/h/i.txt', 'x'), /path/);
    const chunk = 'x'.repeat(128 * 1024);
    for (let index = 0; index < 8; index++) await workspace.write(`file-${index}.md`, chunk);
    await assert.rejects(() => workspace.write('over.md', 'x'), /1 MiB/);
    await workspace.write('file-0.md', 'small');
    for (let index = 8; index < 30; index++) await workspace.write(`file-${index}.md`, 'small');
    await assert.rejects(() => workspace.write('file-30.md', 'small'), /30 artifacts/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('zero metadata prices are unknown, nonzero catalog estimates are identified', () => {
  assert.equal(hasPrice({ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }), false);
  assert.equal(hasPrice({ cost: { input: 1, output: 3, cacheRead: 0, cacheWrite: 0 } }), true);
  assert.equal(hasPrice({ cost: { input: NaN, output: 3, cacheRead: 0, cacheWrite: 0 } }), false);
});
