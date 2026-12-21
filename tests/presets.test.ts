import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPreset, presets, presetIds, presetGroups, type PresetKind } from '../shared/presets.js';
import { validatePipeline } from '../shared/graph.js';
import { rolePrompts } from '../shared/types.js';
import { PipelineRunner, type ModelAdapter } from '../src/runner.js';

test('preset registry covers every menu group and preserves the original patterns', () => {
  assert.equal(presetIds.length, 11);
  assert.equal(new Set(presetIds.map(id => presets[id].title)).size, 11);
  assert.deepEqual(presetGroups.map(group => presetIds.filter(id => presets[id].group === group.id).length), [4, 3, 4]);
  for (const [kind, count, connections, calls] of [['moa', 4, 3, 4], ['brain', 4, 5, 8], ['chain', 3, 3, 3]] as const) {
    const pipeline = createPreset(kind);
    assert.equal(pipeline.id, `pipeline-${kind}`);
    assert.equal(pipeline.nodes.length, count);
    assert.equal(pipeline.edges.length, connections);
    assert.equal(pipeline.limits.maxCalls, calls);
    assert.equal(pipeline.nodes.at(-1)!.label, 'Final synthesis');
  }
  assert.throws(() => createPreset('missing' as PresetKind), /Unknown starter pattern/);
  assert.throws(() => createPreset('constructor' as PresetKind), /Unknown starter pattern/);
});

test('every preset is editable, independently constructed and bounded by existing policies', () => {
  const registryBefore = structuredClone(presets);
  for (const id of presetIds) {
    const first = validatePipeline(createPreset(id));
    const second = createPreset(id);
    const before = structuredClone(second);
    assert.ok(first.nodes.length <= 12);
    assert.ok(first.limits.maxCalls >= first.nodes.reduce((sum, node) => sum + node.maxTurns, 0));
    assert.ok(first.limits.maxCalls <= 40);
    assert.ok(first.limits.concurrency >= 1 && first.limits.concurrency <= 3);
    assert.equal(first.outputNodeId, first.nodes.at(-1)!.id);
    for (const node of first.nodes) {
      assert.ok(node.instructions.startsWith(rolePrompts[node.role]));
      assert.equal(node.tools, node.role === 'worker' ? 'artifacts' : 'none');
      assert.equal(node.maxTurns, node.role === 'worker' ? 3 : 1);
    }
    first.nodes[0].label = 'Edited by the user';
    first.nodes[0].position.x += 500;
    first.nodes[0].instructions = 'Edited assignment';
    first.edges.pop();
    first.limits.maxCalls = 40;
    assert.deepEqual(second, before);
  }
  assert.deepEqual(presets, registryBefore);
});

test('every starter pattern completes a synthetic rehearsal without reaching any model adapter', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moa-presets-'));
  let requests = 0;
  const adapter: ModelAdapter = { async generate() { requests++; throw new Error('No live request is allowed in preset rehearsal.'); } };
  const runner = new PipelineRunner(directory, adapter);
  try {
    for (const id of presetIds) {
      const run = await runner.start(createPreset(id), 'Synthetic starter-pattern controller check.', 'rehearsal');
      await runner.wait(run.id);
      const completed = runner.get(run.id)!;
      assert.equal(completed.status, 'succeeded', id);
      assert.equal(completed.calls, 0);
      assert.ok(Object.values(completed.nodes).every(node => node.status === 'succeeded' && node.usage.totalTokens === 0), id);
      assert.equal(completed.artifacts.length, 0);
    }
    assert.equal(requests, 0);
  } finally { await runner.shutdown(); await rm(directory, { recursive: true, force: true }); }
});
