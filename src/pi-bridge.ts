import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { validatePipeline, validId } from '../shared/graph.js';
import type { Catalog } from '../shared/types.js';
import { piActive, piApis, piToolNames, type PiApproval, type PiControl, type PiGrant, type PiJob, type PiManifest, type PiPeer, type PiPermission, type PiPolicy, type PiState } from '../shared/pi.js';
import { fileURLToPath } from 'node:url';
import { JsonStore } from './store.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const bounded = (value: unknown, length: number) => typeof value === 'string' && value.length > 0 && value.length <= length && !/[\x00-\x1f\x7f]/.test(value);
export const inside = (root: string, path: string) => { const part = relative(root, path); return part === '' || (!part.startsWith(`..${sep}`) && part !== '..' && !isAbsolute(part)); };
async function directory(input: unknown) {
  if (typeof input !== 'string' || !isAbsolute(input) || input.length > 4096 || /[\x00-\x1f\x7f]/.test(input)) throw new Error('Select an absolute project directory.');
  try { const path = await realpath(input); if (!(await stat(path)).isDirectory()) throw new Error(); return path; }
  catch { throw new Error('Project directory is unavailable.'); }
}

export class PiBridge {
  private codeDirectory = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../' : '../../../', import.meta.url));
  private peers = new Map<string, PiPeer & { secret: string }>();
  private jobs = new Map<string, PiJob>();
  private grants = new Map<string, { jobId: string; nodeId: string; policy: PiPolicy }>();
  private approvals = new Map<string, PiApproval & { approved?: boolean }>();
  private pairing?: { code: string; expiresAt: number; failures: number };
  private pending: Promise<unknown> = Promise.resolve();
  private store: JsonStore<PiJob>;
  constructor(private options: { directory: string; catalog: () => Promise<Catalog>; now?: () => number; origin?: () => string; protectedDirectory?: string }) { this.store = new JsonStore(options.directory); }
  private now() { return this.options.now?.() ?? Date.now(); }
  private exclusive<T>(operation: () => Promise<T>): Promise<T> { const next = this.pending.then(operation); this.pending = next.catch(() => {}); return next; }
  private async save(job: PiJob, message?: string) { if (message) { job.events.push({ at: this.now(), message }); job.events = job.events.slice(-400); } await this.store.save(job); }
  private async revoke(jobId: string, nodeId?: string) { for (const [token, grant] of this.grants) if (grant.jobId === jobId && (!nodeId || grant.nodeId === nodeId)) this.grants.delete(token); for (const [id, approval] of this.approvals) if (approval.jobId === jobId && (!nodeId || approval.nodeId === nodeId)) this.approvals.delete(id); await rm(join(this.options.directory, 'guards', jobId, ...(nodeId ? [`${nodeId}.mjs`] : [])), { recursive: !nodeId, force: true }); }
  private async expire() { for (const job of this.jobs.values()) if (piActive(job)) { const peer = this.peers.get(job.manifest.peerId); if (!peer || this.now() - peer.seenAt >= 15000) { job.status = job.status === 'queued' ? 'cancelled' : 'uncertain'; job.endedAt = this.now(); job.error = 'Pi heartbeat was lost. Inspect the original CLI and its child work before any new run; no automatic replay.'; await this.save(job, job.error); await this.revoke(job.id); } else if (job.status === 'running' && job.deadlineAt && this.now() >= job.deadlineAt) { job.status = 'stopping'; await this.save(job, 'Deadline reached; waiting for native cancellation evidence.'); } } }
  sweep() { return this.exclusive(() => this.expire()); }
  async initialize() { this.codeDirectory = await realpath(this.codeDirectory); for (const job of await this.store.list()) { if (piActive(job)) { job.status = 'interrupted'; job.error = 'Studio restarted. No work was replayed; inspect the original CLI before a new run.'; job.endedAt = this.now(); await this.store.save(job); } this.jobs.set(job.id, job); } await rm(join(this.options.directory, 'guards'), { recursive: true, force: true }); }
  createCode() { this.pairing = { code: randomBytes(8).toString('hex').toUpperCase(), expiresAt: this.now() + 300000, failures: 0 }; return { code: this.pairing.code, expiresAt: this.pairing.expiresAt }; }
  async connect(input: Record<string, unknown>) {
    return this.exclusive(async () => {
      const code = this.pairing;
      if (!code || this.now() >= code.expiresAt) throw new Error('Pairing code expired. Create a new code in Studio.');
      if (++code.failures > 8 || input.code !== code.code) throw new Error('Invalid pairing code.');
      if (!bounded(input.sessionId, 128) || !bounded(input.label, 80) || !Number.isSafeInteger(input.pid) || Number(input.pid) < 1) throw new Error('Invalid Pi connection.');
      const cwd = await directory(input.cwd);
      if ([...this.peers.values()].some(peer => peer.sessionId === input.sessionId && this.now() - peer.seenAt < 15000)) throw new Error('This Pi session is already connected. Disconnect it first.');
      this.pairing = undefined;
      const token = randomBytes(32).toString('hex'); const id = `peer-${randomUUID()}`;
      this.peers.set(id, { id, sessionId: input.sessionId as string, cwd, label: input.label as string, pid: Number(input.pid), seenAt: this.now(), status: 'online', secret: hash(token) });
      return { id, token };
    });
  }
  private peer(token: string) { const peer = [...this.peers.values()].find(item => item.secret === hash(token)); if (!peer) throw new Error('Invalid Pi connection. Pair again in Studio.'); return peer; }
  state(): PiState { return { peers: [...this.peers.values()].map(({ secret: _secret, ...peer }) => ({ ...peer, status: this.now() - peer.seenAt < 15000 ? 'online' : 'offline' })), jobs: [...this.jobs.values()].sort((left, right) => right.createdAt - left.createdAt).map(job => ({ id: job.id, name: job.manifest.pipeline.name, status: job.status, createdAt: job.createdAt, project: job.manifest.project })) }; }
  get(id: string) { const job = this.jobs.get(id); return job ? structuredClone(job) : undefined; }
  active() { return [...this.jobs.values()].some(piActive); }
  async submit(input: Record<string, unknown>) {
    return this.exclusive(async () => {
      await this.expire();
      if (input.confirm !== true) throw new Error('Confirm the exact Pi team, project, provider requests and tool permissions.');
      if (!validId(input.id)) throw new Error('Invalid submission ID.');
      const peer = this.peers.get(String(input.peerId));
      if (!peer || this.now() - peer.seenAt >= 15000) throw new Error('The selected Pi session is offline. Pair or reconnect it.');
      const pipeline = validatePipeline(input.pipeline);
      const project = await directory(input.project);
      if (!inside(peer.cwd, project)) throw new Error('Project must remain inside the paired Pi workspace.');
      if (inside(await realpath(this.options.protectedDirectory ?? this.options.directory), project) || inside(this.codeDirectory, project)) throw new Error('Private Studio storage and control-plane code are not project targets.');
      if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 32000) throw new Error('Task must contain 1–32000 characters.');
      if (!record(input.permissions) || Object.keys(input.permissions).length !== pipeline.nodes.length) throw new Error('Review permissions for every node.');
      const permissions: Record<string, PiPermission> = {};
      const catalog = await this.options.catalog();
      for (const node of pipeline.nodes) {
        if (!bounded(node.label, 80)) throw new Error('Invalid native Pi node label.');
        const permission = input.permissions[node.id];
        if (!record(permission) || !['none', 'read', 'write'].includes(String(permission.access)) || typeof permission.shell !== 'boolean' || (permission.shell && permission.access !== 'write')) throw new Error('Shell requires explicit project-edit authority.');
        permissions[node.id] = { access: permission.access as PiPermission['access'], shell: permission.shell };
        const route = catalog.models.find(model => model.provider === node.provider && model.id === node.model && model.configured);
        if (!route || !piApis.includes(route.api) || !route.thinking.includes(node.thinking) || route.maxTokens < node.maxTokens) throw new Error(`Unsupported exact Pi route or limits for ${node.label}. No fallback is permitted.`);
      }
      if (Object.values(permissions).filter(permission => permission.access === 'write').length > 1) throw new Error('This first bridge supports one project-edit node per team.');
      const manifest: PiManifest = { version: 1, peerId: peer.id, sessionId: peer.sessionId, project, pipeline, prompt: input.prompt.trim(), permissions };
      const digest = hash(JSON.stringify(manifest)); const previous = this.jobs.get(input.id);
      if (previous) { if (previous.digest !== digest) throw new Error('This submission ID already has a different immutable manifest.'); return structuredClone(previous); }
      if (this.active()) throw new Error('A Pi team is already running or queued. Stop or finish it first.');
      if ([...this.jobs.values()].some(job => ['uncertain', 'interrupted'].includes(job.status)) && input.inspectConfirmed !== true) throw new Error('Inspect the original CLI and stop any remaining child work before explicitly acknowledging another run.');
      if (this.jobs.size >= 200) throw new Error('Pi history is full. Archive it manually before starting another team.');
      const job: PiJob = { id: input.id, digest, manifest, createdAt: this.now(), status: 'queued', nodes: Object.fromEntries(pipeline.nodes.map(node => [node.id, { state: 'waiting' as const, text: '', calls: 0, guardSeen: false }])), events: [] };
      await this.save(job, 'Submitted once; waiting for the selected Pi CLI to be idle.'); this.jobs.set(job.id, job); return structuredClone(job);
    });
  }
  async cancel(id: string) { return this.exclusive(async () => { const job = this.jobs.get(id); if (!job) throw new Error('Pi job not found.'); if (!piActive(job)) return; job.status = job.status === 'queued' ? 'cancelled' : 'stopping'; if (job.status === 'cancelled') job.endedAt = this.now(); await this.save(job, 'Stop requested; already accepted model requests and shell commands cannot be recalled.'); }); }
  async control(token: string, input: Record<string, unknown>): Promise<PiControl> {
    return this.exclusive(async () => {
      await this.expire();
      const peer = this.peer(token); peer.seenAt = this.now();
      if (input.action === 'disconnect') { for (const job of this.jobs.values()) if (job.manifest.peerId === peer.id && piActive(job)) { job.status = job.status === 'queued' ? 'cancelled' : 'uncertain'; job.endedAt = this.now(); await this.save(job, 'Pi disconnected; no automatic replay. Inspect any in-flight native work.'); await this.revoke(job.id); } this.peers.delete(peer.id); return {}; }
      if (input.action === 'poll') {
        let job = [...this.jobs.values()].find(item => item.manifest.peerId === peer.id && ['running', 'stopping'].includes(item.status));
        if (!job && input.idle === true) { job = [...this.jobs.values()].find(item => item.manifest.peerId === peer.id && item.status === 'queued'); if (job) { job.status = 'running'; job.startedAt = this.now(); job.deadlineAt = this.now() + job.manifest.pipeline.limits.timeoutSeconds * 1000; await this.save(job, 'Claimed by the selected idle Pi session.'); } }
        if (job?.deadlineAt && this.now() >= job.deadlineAt && job.status === 'running') { job.status = 'stopping'; await this.save(job, 'Deadline reached; native cancellation requested.'); }
        return { ...(job ? { job: structuredClone(job) } : {}), approvals: [...this.approvals.values()].filter(approval => approval.approved === undefined && this.jobs.get(approval.jobId)?.manifest.peerId === peer.id && this.now() - approval.createdAt < 60000) };
      }
      if (input.action === 'stop') { const job = [...this.jobs.values()].find(item => item.manifest.peerId === peer.id && piActive(item)); if (job) { job.status = job.status === 'queued' ? 'cancelled' : 'stopping'; if (job.status === 'cancelled') job.endedAt = this.now(); await this.save(job, 'Stop requested in the owning parent Pi CLI.'); } return {}; }
      const job = this.jobs.get(String(input.id)); if (!job || job.manifest.peerId !== peer.id) throw new Error('Pi job does not belong to this connection.');
      if (input.action === 'finish') {
        if (!piActive(job)) return { status: job.status };
        if (!['completed', 'failed', 'cancelled', 'uncertain'].includes(String(input.status))) throw new Error('Invalid terminal status.');
        if (input.status === 'completed' && Object.values(job.nodes).some(node => node.state !== 'completed')) throw new Error('Not all nodes completed.');
        job.status = input.status as PiJob['status']; job.endedAt = this.now();
        if (job.status !== 'completed') job.error = job.status === 'uncertain' ? 'Native terminal acknowledgement is missing. Inspect Pi; do not replay automatically.' : 'The team stopped before every node completed.';
        await this.save(job, `Pi team ${job.status}.`); await this.revoke(job.id); return { status: job.status };
      }
      if (input.action === 'approve') { const approval = this.approvals.get(String(input.approvalId)); if (!approval || approval.jobId !== job.id || job.status !== 'running' || this.now() - approval.createdAt >= 60000) throw new Error('Approval is no longer valid.'); approval.approved = input.approved === true; await this.save(job, `Shell command ${approval.approved ? 'approved' : 'denied'} in the parent Pi CLI.`); return {}; }
      const nodeId = String(input.nodeId); const node = job.nodes[nodeId]; const definition = job.manifest.pipeline.nodes.find(item => item.id === nodeId); if (!node || !definition) throw new Error('Unknown Pi node.');
      if (input.action === 'dispatch') {
        if (job.status !== 'running' || this.now() >= job.deadlineAt!) throw new Error('Pi job stopped or expired.');
        if (node.state !== 'waiting') throw new Error('Node already dispatched; never retry an ambiguous launch.');
        if (job.manifest.pipeline.edges.filter(edge => edge.target === nodeId).some(edge => job.nodes[edge.source].state !== 'completed')) throw new Error('Node dependencies are not complete.');
        const active = Object.values(job.nodes).filter(item => ['starting', 'running'].includes(item.state)).length;
        const limit = Object.values(job.manifest.permissions).some(permission => permission.access === 'write') ? 1 : job.manifest.pipeline.limits.concurrency;
        if (active >= limit) throw new Error('Pi concurrency ceiling reached.');
        const route = (await this.options.catalog()).models.find(model => model.provider === definition.provider && model.id === definition.model && model.configured); if (!route || !piApis.includes(route.api)) throw new Error('Exact Pi route disappeared.');
        const policy: PiPolicy = { project: job.manifest.project, privateDirectory: await realpath(this.options.protectedDirectory ?? this.options.directory), codeDirectory: this.codeDirectory, provider: route.provider, model: route.id, api: route.api, contextWindow: route.contextWindow, thinking: definition.thinking, maxTokens: definition.maxTokens, maxTurns: definition.maxTurns, permission: job.manifest.permissions[nodeId], deadlineAt: job.deadlineAt! };
        const secret = randomBytes(32).toString('hex'); const requestId = randomUUID();
        const guardDirectory = join(this.options.directory, 'guards', job.id); await mkdir(guardDirectory, { recursive: true, mode: 0o700 });
        const entryFile = join(guardDirectory, `${nodeId}.mjs`);
        await writeFile(entryFile, `import guard from ${JSON.stringify(new URL('./pi-child-guard.js', import.meta.url).href)};\nexport default pi => guard(pi, ${JSON.stringify({ origin: this.options.origin?.() ?? 'http://127.0.0.1:4317', token: secret })});\n`, { mode: 0o600, flag: 'wx' });
        node.state = 'starting'; node.requestId = requestId;
        await this.save(job, `${definition.label}: dispatch intent recorded.`);
        this.grants.set(hash(secret), { jobId: job.id, nodeId, policy });
        return { grant: { token: secret, entryFile, policy, requestId } };
      }
      if (input.action === 'update') { if (!['starting', 'running'].includes(node.state)) return {}; node.state = 'running'; if (bounded(input.nativeRunId, 128)) node.nativeRunId = input.nativeRunId as string; if (bounded(input.activity, 200)) node.activity = input.activity as string; await this.save(job); return {}; }
      if (input.action === 'result') {
        if (!['starting', 'running'].includes(node.state)) throw new Error('Unexpected or duplicate native result.');
        const success = input.status === 'completed';
        if (success && (!node.guardSeen || node.error || typeof input.text !== 'string' || input.text.length > 128000)) throw new Error('Missing native guard or invalid result.');
        node.state = success ? 'completed' : input.status === 'cancelled' ? 'cancelled' : 'failed';
        node.text = typeof input.text === 'string' ? input.text.slice(0, 128000) : '';
        if (!success) node.error ??= 'Native node did not complete. Inspect its Pi transcript for details.';
        if (record(input.usage)) { const usage = input.usage; const counters = ['input', 'output', 'cacheRead', 'cacheWrite']; if (counters.every(key => typeof usage[key] === 'number' && Number.isFinite(usage[key]) && Number(usage[key]) >= 0)) node.usage = { input: Number(usage.input), output: Number(usage.output), cacheRead: Number(usage.cacheRead), cacheWrite: Number(usage.cacheWrite), totalTokens: Number(usage.input) + Number(usage.output) + Number(usage.cacheRead) + Number(usage.cacheWrite), estimatedCost: typeof usage.cost === 'number' && usage.cost > 0 ? usage.cost : null }; }
        await this.save(job, `${definition.label}: ${node.state}.`); await this.revoke(job.id, nodeId); return {};
      }
      throw new Error('Unknown Pi control operation.');
    });
  }
  async guard(token: string, input: Record<string, unknown>) {
    return this.exclusive(async () => {
      const grant = this.grants.get(hash(token)); if (!grant) throw new Error('Invalid child lease.');
      const job = this.jobs.get(grant.jobId)!; const node = job.nodes[grant.nodeId]; const peer = this.peers.get(job.manifest.peerId);
      if (job.status !== 'running' || this.now() >= grant.policy.deadlineAt || !peer || this.now() - peer.seenAt >= 15000 || !['starting', 'running'].includes(node.state)) throw new Error('Team stopped, disconnected or expired.');
      if (input.action === 'fault') { node.error = 'The provider truncated its response or the native guard denied its request.'; await this.save(job); return {}; }
      if (input.action === 'ready') { node.guardSeen = true; await this.save(job); return { policy: structuredClone(grant.policy) }; }
      if (input.action === 'request') { if (node.calls >= grant.policy.maxTurns || Object.values(job.nodes).reduce((sum, item) => sum + item.calls, 0) >= job.manifest.pipeline.limits.maxCalls) throw new Error('Model request budget exhausted.'); node.guardSeen = true; node.calls++; await this.save(job); return { call: node.calls, policy: structuredClone(grant.policy) }; }
      if (input.action === 'tool') {
        const tool = String(input.tool); if (node.calls < 1 || node.calls >= grant.policy.maxTurns || !piToolNames(grant.policy.permission).includes(tool)) throw new Error('Tool not granted or final request budget reached.');
        if (tool !== 'bash') return { allowed: true };
        if (typeof input.command !== 'string' || !input.command.trim() || input.command.length > 16000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(input.command)) throw new Error('Invalid shell command.');
        if ([...this.approvals.values()].filter(approval => approval.approved === undefined && this.now() - approval.createdAt < 60000).length >= 8) throw new Error('Too many pending shell approvals.');
        const approval: PiApproval = { id: randomUUID(), jobId: job.id, nodeId: grant.nodeId, command: input.command, createdAt: this.now() }; this.approvals.set(approval.id, approval); return { approvalId: approval.id };
      }
      if (input.action === 'approval') { const approval = this.approvals.get(String(input.approvalId)); if (!approval || approval.jobId !== job.id || approval.nodeId !== grant.nodeId || this.now() - approval.createdAt >= 60000) return { approved: false }; return { approved: approval.approved ?? null }; }
      throw new Error('Unknown child operation.');
    });
  }
}
