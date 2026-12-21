import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiBridge } from '../src/pi-bridge.js';
import { createPreset } from '../shared/presets.js';
import type { Catalog, Pipeline } from '../shared/types.js';

const catalog: Catalog = { models: [{ id: 'fixture', provider: 'test', name: 'Fixture', api: 'openai-responses', contextWindow: 64000, maxTokens: 8192, thinking: ['off', 'low'], configured: true, price: null }], providers: [] };
const graph = (): Pipeline => { const value = createPreset('moa'); value.nodes.forEach(node => { node.provider = 'test'; node.model = 'fixture'; node.thinking = 'low'; }); return value; };
const grants = (pipeline: Pipeline) => Object.fromEntries(pipeline.nodes.map(node => [node.id, { access: 'none', shell: false }]));

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'moa-pi-'));
  const project = join(root, 'project'); await mkdir(project);
  let now = Date.now();
  const bridge = new PiBridge({ directory: join(root, 'private'), catalog: async () => catalog, now: () => now }); await bridge.initialize();
  const code = bridge.createCode();
  const peer = await bridge.connect({ code: code.code, sessionId: 'pi-fixture-session', cwd: project, label: 'Fixture', pid: process.pid });
  const pipeline = graph();
  const submit = (id = 'intent-1', options: Record<string, unknown> = {}) => bridge.submit({ id, peerId: peer.id, project, pipeline, prompt: 'Review the supplied evidence. No experiment.', permissions: grants(pipeline), confirm: true, ...options });
  return { bridge, root, project, peer, pipeline, submit, advance: (amount: number) => { now += amount; }, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('Pi pairing is one-use, expires, binds workspace and never exports credentials', async () => {
  const value = await fixture();
  try {
    assert.ok(value.peer.token);
    await assert.rejects(value.bridge.connect({ code: 'WRONG', sessionId: 'other', cwd: value.project, label: 'Other', pid: 1 }), /pair/i);
    const code = value.bridge.createCode(); value.advance(301000);
    await assert.rejects(value.bridge.connect({ code: code.code, sessionId: 'other', cwd: value.project, label: 'Other', pid: 1 }), /expired/i);
    const state = JSON.stringify(value.bridge.state()); assert.ok(!state.includes(value.peer.token)); assert.match(state, /offline/);
    await assert.rejects(value.submit(), /offline/i);
  } finally { await value.cleanup(); }
});

test('Pi immutable submission, scoped project, explicit consent, exact models and idempotency', async () => {
  const value = await fixture();
  try {
    await assert.rejects(value.submit('bad-confirm', { confirm: false }), /confirm/i);
    await assert.rejects(value.submit('bad-project', { project: value.root }), /workspace/i);
    const escape = join(value.project, 'escape'); await symlink(value.root, escape);
    await assert.rejects(value.submit('bad-link', { project: escape }), /workspace/i);
    const unknown = graph(); unknown.nodes[0].model = 'not-present';
    await assert.rejects(value.submit('bad-model', { pipeline: unknown }), /route/i);
    const job = await value.submit();
    assert.equal(job.status, 'queued'); assert.equal(job.manifest.pipeline.nodes[0].model, 'fixture');
    value.pipeline.nodes[0].instructions = 'mutated after submit';
    assert.notEqual(value.bridge.get(job.id)!.manifest.pipeline.nodes[0].instructions, value.pipeline.nodes[0].instructions);
    await assert.rejects(value.submit(), /different/i);
    assert.equal((await value.bridge.submit({ ...job.manifest, id: job.id, confirm: true })).id, job.id);
    assert.ok(!JSON.stringify(job).includes(value.peer.token));
  } finally { await value.cleanup(); }
});

test('Pi lease, dependency gates, request cap, stop and restart never replay', async () => {
  const value = await fixture();
  try {
    const job = await value.submit();
    await assert.rejects(value.bridge.control('invalid', { action: 'poll' }), /connection/i);
    assert.equal((await value.bridge.control(value.peer.token, { action: 'poll', idle: false })).job, undefined);
    const claimed = await value.bridge.control(value.peer.token, { action: 'poll', idle: true }); assert.equal(claimed.job?.id, job.id);
    const finalId = value.pipeline.outputNodeId;
    await assert.rejects(value.bridge.control(value.peer.token, { action: 'dispatch', id: job.id, nodeId: finalId }), /dependencies/i);
    const nodeId = value.pipeline.nodes[0].id;
    const dispatch = await value.bridge.control(value.peer.token, { action: 'dispatch', id: job.id, nodeId });
    assert.ok(dispatch.grant?.token);
    await value.bridge.guard(dispatch.grant!.token, { action: 'request' });
    await assert.rejects(value.bridge.guard(dispatch.grant!.token, { action: 'request' }), /budget/i);
    await value.bridge.cancel(job.id);
    await assert.rejects(value.bridge.guard(dispatch.grant!.token, { action: 'tool', tool: 'read', path: 'README.md' }), /stop/i);
    assert.equal(value.bridge.get(job.id)!.status, 'stopping');
    const restarted = new PiBridge({ directory: join(value.root, 'private'), catalog: async () => catalog }); await restarted.initialize();
    assert.equal(restarted.get(job.id)!.status, 'interrupted'); assert.equal(restarted.state().peers.length, 0);
  } finally { await value.cleanup(); }
});

test('Pi shell requires the owning parent, per-command approval, serialized writers and revoked private leases', async () => {
  const value = await fixture();
  try {
    const permissions = grants(value.pipeline); const nodeId = value.pipeline.nodes[0].id;
    value.pipeline.nodes[0].maxTurns = 2; permissions[nodeId] = { access: 'write', shell: true };
    const job = await value.submit('shell-fixture', { permissions });
    await value.bridge.control(value.peer.token, { action: 'poll', idle: true });
    const { grant } = await value.bridge.control(value.peer.token, { action: 'dispatch', id: job.id, nodeId }); assert.ok(grant);
    assert.equal((await stat(grant.entryFile)).mode & 0o777, 0o600);
    await assert.rejects(value.bridge.guard(grant.token, { action: 'tool', tool: 'bash', command: 'pwd' }), /budget/);
    await value.bridge.guard(grant.token, { action: 'request' });
    const approval = await value.bridge.guard(grant.token, { action: 'tool', tool: 'bash', command: 'pwd' }) as { approvalId: string };
    assert.deepEqual(await value.bridge.guard(grant.token, { action: 'approval', approvalId: approval.approvalId }), { approved: null });
    const second = await value.bridge.connect({ code: value.bridge.createCode().code, cwd: value.project, sessionId: 'other-parent', label: 'Other fixture', pid: 1 });
    await assert.rejects(value.bridge.control(second.token, { action: 'approve', id: job.id, approvalId: approval.approvalId, approved: true }), /belong/);
    const pending = await value.bridge.control(value.peer.token, { action: 'poll', idle: false }); assert.equal(pending.approvals?.length, 1);
    await value.bridge.control(value.peer.token, { action: 'approve', id: job.id, approvalId: approval.approvalId, approved: true });
    assert.deepEqual(await value.bridge.guard(grant.token, { action: 'approval', approvalId: approval.approvalId }), { approved: true });
    await assert.rejects(value.bridge.control(value.peer.token, { action: 'dispatch', id: job.id, nodeId: value.pipeline.nodes[1].id }), /concurrency/);
    await value.bridge.control(value.peer.token, { action: 'stop' });
    await assert.rejects(value.bridge.guard(grant.token, { action: 'approval', approvalId: approval.approvalId }), /stopped/);
    await value.bridge.control(value.peer.token, { action: 'result', id: job.id, nodeId, status: 'cancelled' });
    await value.bridge.control(value.peer.token, { action: 'finish', id: job.id, status: 'cancelled' });
    await assert.rejects(stat(grant.entryFile), /ENOENT/); await assert.rejects(value.bridge.guard(grant.token, { action: 'ready' }), /lease/);
  } finally { await value.cleanup(); }
});

test('Pi lost heartbeat cancels undispatched work, marks running work uncertain and requires inspection before a new run', async () => {
  const value = await fixture();
  try {
    const queued = await value.submit(); value.advance(16000); await value.bridge.sweep(); assert.equal(value.bridge.get(queued.id)!.status, 'cancelled');
    await value.bridge.control(value.peer.token, { action: 'poll', idle: false });
    const job = await value.submit('running-fixture'); await value.bridge.control(value.peer.token, { action: 'poll', idle: true });
    const { grant } = await value.bridge.control(value.peer.token, { action: 'dispatch', id: job.id, nodeId: value.pipeline.nodes[0].id });
    value.advance(16000); await value.bridge.sweep(); assert.equal(value.bridge.get(job.id)!.status, 'uncertain');
    await assert.rejects(value.bridge.guard(grant!.token, { action: 'request' }), /lease/);
    await value.bridge.control(value.peer.token, { action: 'poll', idle: true });
    await assert.rejects(value.submit('new-after-gap'), /Inspect/);
    assert.equal((await value.submit('new-after-gap', { inspectConfirmed: true })).status, 'queued');
  } finally { await value.cleanup(); }
});
