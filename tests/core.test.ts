import test from 'node:test';
import assert from 'node:assert/strict';
import { createPreset, presetIds } from '../shared/presets.js';
import { validatePipeline, topologicalLayers, layoutPipeline } from '../shared/graph.js';
import { emptyUsage } from '../shared/types.js';
import { PipelineRunner, type ModelAdapter } from '../src/runner.js';
import { ArtifactWorkspace } from '../src/artifacts.js';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixture = () => validatePipeline(createPreset('moa'));

test('valid presets, normalization and topological layers', () => {
  for (const preset of presetIds) assert.doesNotThrow(() => validatePipeline(createPreset(preset)));
  assert.deepEqual(topologicalLayers(fixture()), [['node-1', 'node-2', 'node-3'], ['node-4']]);
  const pipeline = { ...fixture(), apiKey: 'not-persisted' };
  assert.equal('apiKey' in validatePipeline(pipeline), false);
});

test('top-down layout centers ranks, separates cards and preserves graph semantics', () => {
  for (const kind of presetIds) {
    const pipeline = createPreset(kind);
    const input = { ...pipeline, nodes: pipeline.nodes.map((node, index) => ({ ...node, position: { x: 1000 + index * 400, y: 20 } })) };
    const before = structuredClone(input);
    const arranged = layoutPipeline(input);
    const positions = new Map(arranged.nodes.map(node => [node.id, node.position]));
    const centers = topologicalLayers(arranged).map(layer => {
      const row = layer.map(id => positions.get(id)!);
      assert.equal(new Set(row.map(position => position.y)).size, 1);
      for (let index = 1; index < row.length; index++) assert.ok(row[index].x - row[index - 1].x >= 280);
      return (row[0].x + row.at(-1)!.x) / 2;
    });
    assert.ok(centers.every(center => center === centers[0]));
    for (const edge of arranged.edges) assert.ok(positions.get(edge.target)!.y - positions.get(edge.source)!.y >= 220);
    assert.deepEqual(input, before);
    assert.deepEqual({ ...arranged, nodes: arranged.nodes.map(({ position, ...node }) => node) }, { ...input, nodes: input.nodes.map(({ position, ...node }) => node) });
    assert.deepEqual(layoutPipeline(arranged), arranged);
    assert.deepEqual(createPreset(kind).nodes.map(node => node.position), arranged.nodes.map(node => node.position));
  }
});

test('expanded starter templates have distinct bounded structures', () => {
  const expected = { direct: 1, layered: 6, debate: 5, decision: 5, parallel: 6, revise: 5, redteam: 5, editorial: 4 };
  const structures = new Set<string>();
  for (const [kind, count] of Object.entries(expected)) {
    const pipeline = validatePipeline(createPreset(kind as Parameters<typeof createPreset>[0]));
    assert.equal(pipeline.nodes.length, count, kind);
    assert.ok(pipeline.limits.maxCalls >= pipeline.nodes.reduce((sum, node) => sum + node.maxTurns, 0), kind);
    assert.ok(pipeline.nodes.every(node => node.instructions.length > 100), kind);
    structures.add(JSON.stringify({ roles: pipeline.nodes.map(node => node.role), edges: pipeline.edges.map(edge => [edge.source, edge.target]) }));
  }
  assert.equal(structures.size, Object.keys(expected).length);
});

test('cycles, disconnected nodes, invalid policies and oversized limits fail', () => {
  const pipeline = fixture();
  assert.throws(() => validatePipeline({ ...pipeline, edges: [...pipeline.edges, { id: 'back', source: 'node-4', target: 'node-1' }] }), /final output|Cycle/);
  assert.throws(() => validatePipeline({ ...pipeline, edges: pipeline.edges.slice(1) }), /Every node/);
  assert.throws(() => validatePipeline({ ...pipeline, limits: { ...pipeline.limits, maxCalls: 41 } }), /Limits/);
  assert.throws(() => validatePipeline({ ...pipeline, nodes: pipeline.nodes.map(node => ({ ...node, tools: 'artifacts' })) }), /Only worker/);
});

test('runner respects dependencies, exact context and rehearsal avoids adapter', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-runner-'));
  let calls = 0;
  const prompts: string[] = [];
  const adapter: ModelAdapter = { async generate(request) { calls++; prompts.push(request.prompt); return { text: `Output from ${request.node.id}`, stopReason: 'stop', usage: emptyUsage() }; } };
  try {
    const runner = new PipelineRunner(directory, adapter);
    const run = await runner.start(fixture(), 'Find a robust approach.', 'live');
    await runner.wait(run.id);
    const completed = runner.get(run.id)!;
    assert.equal(completed.status, 'succeeded');
    assert.equal(calls, 4);
    assert.match(prompts[3], /Output from node-1/);
    assert.match(prompts[3], /Output from node-2/);
    assert.doesNotMatch(prompts[0], /Output from node-2/);
    const rehearsal = await runner.start(fixture(), 'Test graph.', 'rehearsal');
    await runner.wait(rehearsal.id);
    assert.equal(runner.get(rehearsal.id)?.status, 'succeeded');
    assert.equal(calls, 4);
    assert.equal(runner.get(rehearsal.id)?.calls, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('failed node skips downstream, cancellation is terminal, one active run', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-stop-'));
  try {
    const bad: ModelAdapter = { async generate() { throw new Error('Upstream unavailable'); } };
    const runner = new PipelineRunner(directory, bad);
    const run = await runner.start(fixture(), 'Task.', 'live');
    await runner.wait(run.id);
    assert.equal(runner.get(run.id)?.status, 'failed');
    assert.equal(runner.get(run.id)?.nodes['node-4'].status, 'skipped');
    const slow: ModelAdapter = { async generate(request) {
      await new Promise<void>((resolve, reject) => { request.signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true }); setTimeout(resolve, 1000).unref(); });
      return { text: 'Late output', usage: emptyUsage(), stopReason: 'stop' };
    } };
    const cancellable = new PipelineRunner(directory, slow);
    const active = await cancellable.start(fixture(), 'Task.', 'live');
    await assert.rejects(() => cancellable.start(fixture(), 'Second.', 'live'), /already running/);
    await cancellable.cancel(active.id);
    await cancellable.wait(active.id);
    assert.equal(cancellable.get(active.id)?.status, 'cancelled');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('artifact boundary rejects traversal, symlinks and executables; checks are literal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-files-'));
  try {
    const workspace = new ArtifactWorkspace(directory);
    await workspace.write('answer.json', '{"valid":true}');
    assert.equal(await workspace.read('answer.json'), '{"valid":true}');
    assert.equal(await workspace.check('answer.json', 'json'), 'PASS: valid JSON.');
    await assert.rejects(() => workspace.write('../escape.txt', 'bad'), /path/);
    await assert.rejects(() => workspace.write('/tmp/escape.txt', 'bad'), /path/);
    await assert.rejects(() => workspace.write('.env', 'bad'), /extension|path/);
    await symlink('/etc/hosts', join(directory, 'link.txt'));
    await assert.rejects(() => workspace.read('link.txt'), /symlink|symbolic/);
    assert.equal(await workspace.check('answer.json', 'contains', 'valid'), 'PASS: exact text found.');
    await assert.rejects(() => workspace.check('answer.json', 'contains', 'missing'), /not found/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
