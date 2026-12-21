import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPreset } from '../shared/presets.js';
import { emptyUsage } from '../shared/types.js';
import { PipelineRunner } from '../src/runner.js';

const temporary = () => mkdtemp(join(tmpdir(), 'moa-schedule-'));

test('configured concurrency is enforced across independent nodes', async () => {
  const directory = await temporary();
  try {
    const pipeline = createPreset('moa'); pipeline.limits.concurrency = 2;
    let running = 0; let maximum = 0;
    const runner = new PipelineRunner(directory, { async generate() {
      running++; maximum = Math.max(maximum, running);
      await new Promise(resolve => setImmediate(resolve));
      running--;
      return { text: 'Bounded response.', stopReason: 'stop', usage: emptyUsage() };
    } });
    const run = await runner.start(pipeline, 'Task.', 'live'); await runner.wait(run.id);
    assert.equal(runner.get(run.id)?.status, 'succeeded');
    assert.ok(maximum <= 2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('truncated responses retain reported usage but fail the dependent synthesis', async () => {
  const directory = await temporary();
  try {
    const runner = new PipelineRunner(directory, { async generate() { return { text: 'Incomplete.', stopReason: 'length', usage: { ...emptyUsage(), output: 20, totalTokens: 20, estimatedCost: 0.0003 } }; } });
    const run = await runner.start(createPreset('moa'), 'Task.', 'live'); await runner.wait(run.id);
    const completed = runner.get(run.id)!;
    assert.equal(completed.status, 'failed');
    assert.equal(completed.nodes['node-4'].status, 'skipped');
    const failed = Object.values(completed.nodes).find(node => node.status === 'failed')!;
    assert.equal(failed.usage.output, 20);
    assert.equal(failed.usage.estimatedCost, 0.0003);
    assert.match(failed.error!, /Output is incomplete/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('empty and overlong tasks fail before any adapter call', async () => {
  const directory = await temporary();
  try {
    let calls = 0;
    const runner = new PipelineRunner(directory, { async generate() { calls++; throw new Error('Must not start.'); } });
    for (const prompt of ['', ' ', 'x'.repeat(20001)]) await assert.rejects(() => runner.start(createPreset('moa'), prompt, 'live'), /task must contain/);
    assert.equal(calls, 0);
    assert.equal(runner.list().length, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('oversized streamed text cancels the run and prevents successful output', async () => {
  const directory = await temporary();
  try {
    const runner = new PipelineRunner(directory, { async generate(request) {
      request.onDelta('x'.repeat(128001));
      return { text: 'Cannot succeed after overflow.', stopReason: 'stop', usage: emptyUsage() };
    } });
    const run = await runner.start(createPreset('moa'), 'Task.', 'live'); await runner.wait(run.id);
    assert.equal(runner.get(run.id)?.status, 'failed');
    assert.match(runner.get(run.id)?.error ?? '', /128,000 characters/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
