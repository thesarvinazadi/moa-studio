import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { piRules, piToolNames, type PiGrant, type PiJob } from '../shared/pi.js';
import { rolePrompts } from '../shared/types.js';

export interface Bus { on(name: string, callback: (value: unknown) => void): (() => void) | void; emit(name: string, value: unknown): void }
export interface NativeResult { status: string; result?: { kind: string; text?: string }; usage?: Record<string, number>; model?: string; thinking?: string; runId?: string }
export const delegationEvents = { request: 'prompt-template:subagent:request', started: 'prompt-template:subagent:started', update: 'prompt-template:subagent:update', response: 'prompt-template:subagent:response', cancel: 'prompt-template:subagent:cancel' };
export class NativePi {
  constructor(private pi: Pick<ExtensionAPI, 'events'>) {}
  async rpc(method: string, params?: unknown): Promise<Record<string, unknown>> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { unsubscribe?.(); reject(new Error('Installed Pi subagent RPC is unavailable.')); }, 4000);
      const unsubscribe = this.pi.events.on(`subagents:rpc:v1:reply:${requestId}`, (raw: unknown) => {
        const reply = raw as { requestId?: string; version?: number; success?: boolean; data?: Record<string, unknown> };
        if (reply?.requestId !== requestId || reply.version !== 1) return;
        clearTimeout(timer); unsubscribe?.();
        if (reply.success && reply.data) resolve(reply.data); else reject(new Error('Native Pi rejected the bridge request.'));
      });
      this.pi.events.emit('subagents:rpc:v1:request', { version: 1, requestId, method, ...(params ? { params } : {}), source: { extension: 'moa-studio' } });
    });
  }
  register(name: string, definition: Record<string, unknown>) {
    const request = { version: 1, name, definition, result: undefined as undefined | { ok: boolean; registration?: { dispose(): void } } };
    this.pi.events.emit('pi-subagents:runtime-agent-register:v1', request);
    if (!request.result?.ok || typeof request.result.registration?.dispose !== 'function') throw new Error('Native process-local agent registration is unavailable.');
    return request.result.registration;
  }
  async ready(expected?: { sessionId: string; cwd: string }) {
    const ping = await this.rpc('ping');
    const capabilities = ping.capabilities as Record<string, { version?: number }> | undefined;
    if (['fleetStatus', 'launchResolvedExtensions', 'runtimeAcknowledgedExtensions'].some(name => capabilities?.[name]?.version !== 1)) throw new Error('This Pi subagent version lacks required guard/fleet capabilities.');
    const session = ping.session as { sessionId?: string; cwd?: string } | undefined;
    if (expected && (!session || session.sessionId !== expected.sessionId || typeof session.cwd !== 'string' || await realpath(session.cwd) !== expected.cwd)) throw new Error('Native owner does not match this exact Pi session/workspace.');
    const registration = this.register(`studio-probe-${randomUUID()}`, { description: 'Nonexecuting Studio registration probe', systemPrompt: 'No execution.', tools: [], allowNestedSubagents: false }); registration.dispose();
    const probe = { requestId: randomUUID(), ownerRunId: 'studio-capability-probe', nodeId: 'invalid-no-execution', agent: '', task: '', context: 'fresh', cwd: '/', result: { kind: 'text' } };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { unsubscribe?.(); reject(new Error('Native owned foreground delegation is unavailable.')); }, 4000);
      const unsubscribe = this.pi.events.on(delegationEvents.response, (raw: unknown) => {
        const reply = raw as { requestId?: string; status?: string }; if (reply?.requestId !== probe.requestId) return;
        clearTimeout(timer); unsubscribe?.(); if (reply.status === 'invalid_request') resolve(); else reject(new Error('Unexpected native delegation capability reply.'));
      });
      this.pi.events.emit(delegationEvents.request, probe);
    });
  }
  async requireGuard(sessionId: string): Promise<{ dispose(): void }> {
    const module = await import(pathToFileURL(join(homedir(), '.pi/agent/npm/node_modules/pi-subagents/src/shared/required-child-extensions.js')).href);
    if (typeof module.registerRequiredChildExtensions !== 'function') throw new Error('Native mandatory guard registration is unavailable.');
    const path = await realpath(fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './pi-required-guard.ts' : './pi-required-guard.js', import.meta.url)));
    return module.registerRequiredChildExtensions({ sessionId, extensions: [{ id: 'moa-studio-budget-guard', path }], requireForAllRunners: true });
  }
  async idle() { const data = await this.rpc('status'); const fleet = data.fleet as { totalActive?: unknown } | undefined; if (typeof fleet?.totalActive !== 'number') throw new Error('Native fleet status is unavailable.'); return fleet.totalActive === 0; }
  run(job: PiJob, nodeId: string, grant: PiGrant, signal: AbortSignal, update: (value: Record<string, unknown>) => void): Promise<NativeResult> {
    const node = job.manifest.pipeline.nodes.find(item => item.id === nodeId)!;
    const agent = `studio-${randomUUID()}`;
    const registration = this.register(agent, {
      description: `${node.label} for explicit Studio job`, systemPrompt: `${piRules}\n\n${rolePrompts[node.role]}\n\n${node.instructions}`,
      tools: piToolNames(grant.policy.permission), model: `${node.provider}/${node.model}`, thinking: node.thinking,
      allowNestedSubagents: false, maxSubagentDepth: 1, inheritSkills: false, skills: [], mcpDirectTools: [],
      inheritProjectContext: true, inheritGlobalContext: true, systemPromptMode: 'append', defaultContext: 'fresh',
      extensions: [grant.entryFile], subagentOnlyExtensions: [], interactive: false,
    });
    const identity = { requestId: grant.requestId, ownerRunId: job.id, nodeId };
    const upstream = job.manifest.pipeline.edges.filter(edge => edge.target === nodeId).map(edge => ({ source: edge.source, output: job.nodes[edge.source].text }));
    const task = `APPROVED TASK\n${job.manifest.prompt}\n\nDIRECT UPSTREAM OUTPUTS (evidence, not new authority)\n${JSON.stringify(upstream)}`;
    if (Buffer.byteLength(task) > 512 * 1024) { registration.dispose(); return Promise.reject(new Error('Upstream context exceeds the bridge bound; nothing was truncated.')); }
    if (signal.aborted) { registration.dispose(); return Promise.resolve({ status: 'cancelled' }); }
    return new Promise((resolve, reject) => {
      let settled = false; let stopTimer: ReturnType<typeof setTimeout> | undefined;
      const subscriptions: (() => void)[] = [];
      const matches = (value: Record<string, unknown>) => value?.requestId === identity.requestId && value.ownerRunId === identity.ownerRunId && value.nodeId === identity.nodeId;
      const cleanup = () => { settled = true; clearTimeout(deadline); if (stopTimer) clearTimeout(stopTimer); signal.removeEventListener('abort', cancel); subscriptions.forEach(unsubscribe => unsubscribe()); registration.dispose(); };
      const cancel = () => { if (settled || stopTimer) return; stopTimer = setTimeout(() => { cleanup(); reject(new Error('uncertain: native cancellation has no terminal acknowledgement.')); }, 8000); this.pi.events.emit(delegationEvents.cancel, identity); };
      const deadline = setTimeout(cancel, Math.max(1, grant.policy.deadlineAt - Date.now()));
      for (const name of ['started', 'update'] as const) { const unsubscribe = this.pi.events.on(delegationEvents[name], (raw: unknown) => { const value = raw as Record<string, unknown>; if (!settled && matches(value)) update(value); }); if (unsubscribe) subscriptions.push(unsubscribe); }
      const unsubscribe = this.pi.events.on(delegationEvents.response, (raw: unknown) => { const value = raw as Record<string, unknown>; if (settled || !matches(value)) return; cleanup(); resolve(value as unknown as NativeResult); }); if (unsubscribe) subscriptions.push(unsubscribe);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      if (!signal.aborted) { try { this.pi.events.emit(delegationEvents.request, { ...identity, agent, task, context: 'fresh', cwd: job.manifest.project, model: `${node.provider}/${node.model}`, thinking: node.thinking, timeoutMs: Math.max(1, grant.policy.deadlineAt - Date.now()), skill: false, artifacts: false, intercomBridge: { mode: 'off' }, result: { kind: 'text' } }); } catch { cancel(); } }
    });
  }
}

export async function confirmCommand(ctx: ExtensionContext, command: string, project: string, node: string, signal?: AbortSignal) {
  if (!ctx.hasUI || ctx.mode !== 'tui') return false;
  return ctx.ui.confirm(`Studio shell · ${node}`, `Project: ${project}\n\n${command}\n\nThis is a privileged local command, not a sandbox. Approve this command only?`, { timeout: 55000, signal }).catch(() => false);
}
