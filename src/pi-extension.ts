import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import { topologicalLayers } from '../shared/graph.js';
import { piActive, type PiApproval, type PiControl, type PiJob } from '../shared/pi.js';
import { inside } from './pi-bridge.js';
import { localOrigin, nativePost } from './pi-child-guard.js';
import { NativePi, confirmCommand } from './pi-native.js';

export function createPiExtension(pi: ExtensionAPI, options: { origin?: string; intervalMs?: number } = {}) {
  const origin = localOrigin(options.origin ?? 'http://127.0.0.1:4317');
  const native = new NativePi(pi);
  let context: ExtensionContext | undefined;
  let connection: { id: string; token: string; sessionId: string; cwd: string } | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let running: { job: PiJob; controller: AbortController; promise?: Promise<void> } | undefined;
  let disposed = false;
  const approvals = new Set<string>();
  let approvalBusy = false;
  const control = <T = PiControl>(data: unknown) => {
    if (!connection) return Promise.reject(new Error('Studio is not paired.'));
    return nativePost<T>(origin, '/pi-bridge/native/control', connection.token, data);
  };
  const status = (message?: string) => context?.ui.setStatus('moa-studio', message);
  const approval = async (item: PiApproval) => {
    if (approvalBusy || approvals.has(item.id) || !running || !context || !connection || running.controller.signal.aborted) return;
    approvals.add(item.id); approvalBusy = true;
    try {
      const ctx = context; const job = running.job;
      const approved = await confirmCommand(ctx, item.command, job.manifest.project, job.manifest.pipeline.nodes.find(node => node.id === item.nodeId)?.label ?? item.nodeId, running.controller.signal);
      if (ctx !== context || !connection || job.id !== running?.job.id) return;
      await control({ action: 'approve', id: item.jobId, approvalId: item.id, approved }).catch(() => {});
    } finally { approvalBusy = false; }
  };
  async function execute(job: PiJob, controller: AbortController) {
    let uncertain = false; let failed = false;
    let required: { dispose(): void } | undefined;
    const deadline = setTimeout(() => controller.abort(), Math.max(1, job.deadlineAt! - Date.now()));
    try {
      if (!connection || !context || context.sessionManager.getSessionId() !== job.manifest.sessionId || !inside(await realpath(connection.cwd), await realpath(job.manifest.project))) throw new Error('Paired session or project no longer matches.');
      required = await native.requireGuard(job.manifest.sessionId);
      const concurrency = Object.values(job.manifest.permissions).some(permission => permission.access === 'write') ? 1 : job.manifest.pipeline.limits.concurrency;
      for (const layer of topologicalLayers(job.manifest.pipeline)) {
        for (let offset = 0; offset < layer.length; offset += concurrency) {
          if (controller.signal.aborted) break;
          await Promise.all(layer.slice(offset, offset + concurrency).map(async nodeId => {
            try {
              const dispatch = await control({ action: 'dispatch', id: job.id, nodeId });
              if (!dispatch.grant || controller.signal.aborted) { if (dispatch.grant) await control({ action: 'result', id: job.id, nodeId, status: 'cancelled' }); return; }
              const result = await native.run(job, nodeId, dispatch.grant, controller.signal, update => {
                void control({ action: 'update', id: job.id, nodeId, nativeRunId: update.runId, activity: typeof update.currentTool === 'string' ? `Tool: ${update.currentTool}` : update.providerDiagnostics ? 'Provider activity; inspect Pi diagnostics' : 'Native Pi agent running' }).catch(() => controller.abort());
              });
              if (result.status === 'completed' && (result.result?.kind !== 'text' || typeof result.result.text !== 'string')) throw new Error('Native result format is unsupported.');
              const text = result.result?.text ?? '';
              await control({ action: 'result', id: job.id, nodeId, status: result.status, text, usage: result.usage });
              job.nodes[nodeId].state = result.status === 'completed' ? 'completed' : result.status === 'cancelled' ? 'cancelled' : 'failed';
              job.nodes[nodeId].text = text;
              if (result.status !== 'completed') { failed = !controller.signal.aborted; controller.abort(); }
            } catch (error) {
              failed = true; uncertain ||= String(error).includes('uncertain'); controller.abort();
              await control({ action: 'result', id: job.id, nodeId, status: 'failed' }).catch(() => { uncertain = true; });
            }
          }));
        }
        if (controller.signal.aborted) break;
      }
    } catch { failed = true; controller.abort(); }
    finally {
      clearTimeout(deadline);
      const terminal = uncertain ? 'uncertain' : failed ? 'failed' : controller.signal.aborted ? 'cancelled' : 'completed';
      try { const finished = await control({ action: 'finish', id: job.id, status: terminal }); uncertain ||= finished.status !== terminal; } catch { uncertain = true; }
      if (!uncertain) required?.dispose();
      else context?.ui.notify('Studio cannot prove all child work stopped. Its mandatory guard remains fail-closed. Inspect/stop native work and restart this CLI before another team.', 'warning');
      const output = job.nodes[job.manifest.pipeline.outputNodeId]?.text;
      if (!disposed) pi.sendMessage({ customType: 'moa-studio', content: `Studio team ${uncertain ? 'needs attention' : terminal}: ${job.manifest.pipeline.name}\nJob ${job.id} · manifest ${job.digest.slice(0, 12)}\nProject: ${job.manifest.project}\n\n${terminal === 'completed' && output ? output.slice(0, 12000) + (output.length > 12000 ? '\n\nFull output is saved in Studio Pi history.' : '') : 'Open Studio Pi history and the native child transcripts for evidence. No automatic retry or new work is authorized.'}`, display: true, details: { jobId: job.id, digest: job.digest } }, { triggerTurn: false });
      status(connection ? 'Studio connected · idle' : undefined);
      if (running?.job.id === job.id) running = undefined;
    }
  }
  async function tick() {
    if (polling || !connection || !context || disposed) return;
    polling = true;
    try {
      if (context.sessionManager.getSessionId() !== connection.sessionId || await realpath(context.cwd) !== connection.cwd) { await disconnect(); return; }
      const idle = !running && context.isIdle() && await native.idle();
      const response = await control({ action: 'poll', idle });
      if (running) { if (!response.job || response.job.id !== running.job.id || response.job.status !== 'running') running.controller.abort(); }
      else if (response.job && response.job.status === 'running') {
        const controller = new AbortController(); running = { job: response.job, controller };
        if (!context.isIdle()) controller.abort();
        status(`Studio team · ${response.job.manifest.pipeline.name}`);
        running.promise = execute(response.job, controller);
      }
      for (const item of response.approvals ?? []) void approval(item);
    } catch { running?.controller.abort(); status('Studio connection lost · no new dispatch'); }
    finally { polling = false; }
  }
  async function disconnect() {
    if (interval) clearInterval(interval); interval = undefined;
    const current = running; current?.controller.abort();
    await current?.promise;
    await control({ action: 'disconnect' }).catch(() => {});
    connection = undefined; approvals.clear(); status();
  }
  pi.registerCommand('studio', { description: 'Pair Studio with this Pi CLI: /studio connect CODE | status | stop | disconnect', handler: async (args, ctx) => {
    context = ctx;
    const parts = args.trim().split(/\s+/);
    if (parts[0] === 'connect') {
      if (!ctx.hasUI || ctx.mode !== 'tui') { ctx.ui.notify('Pair from the intended interactive Pi CLI, not a gateway/RPC session.', 'error'); return; }
      if (!/^[A-F0-9]{16}$/.test(parts[1] ?? '') || parts.length !== 2) { ctx.ui.notify('Create a pairing code in Studio, then use /studio connect CODE.', 'info'); return; }
      if (running) { ctx.ui.notify('Stop the existing Studio team before reconnecting.', 'error'); return; }
      try {
        const cwd = await realpath(ctx.cwd); const sessionId = ctx.sessionManager.getSessionId();
        await native.ready({ cwd, sessionId }); await disconnect(); context = ctx; disposed = false;
        const paired = await nativePost<{ id: string; token: string }>(origin, '/pi-bridge/native/connect', '', { code: parts[1], cwd, sessionId, pid: process.pid, label: `${pi.getSessionName() ?? basename(cwd)} · ${sessionId.slice(0, 8)}`.slice(0, 80) });
        connection = { ...paired, cwd, sessionId }; interval = setInterval(() => { void tick(); }, options.intervalMs ?? 2000); interval.unref?.();
        status('Studio connected · idle'); ctx.ui.notify(`Studio paired to THIS session and workspace ${cwd}. Nothing runs until explicit browser approval.`, 'info');
      } catch { ctx.ui.notify('Pairing failed. Check Studio is running, the code is fresh, and native pi-subagents is installed and ready.', 'error'); }
    } else if (parts[0] === 'disconnect') { await disconnect(); ctx.ui.notify('Studio disconnected. No new team will run.', 'info'); }
    else if (parts[0] === 'stop') { await control({ action: 'stop' }).catch(() => {}); running?.controller.abort(); ctx.ui.notify('Stop requested for this session’s Studio team, if any; awaiting exact native terminal replies.', 'info'); }
    else ctx.ui.notify(connection ? `Studio connected to this Pi session. ${running ? `Team ${running.job.id} active.` : 'Idle.'} /studio stop or /studio disconnect` : 'Not paired. Open Studio → Run in Pi → Create pairing code.', 'info');
  } });
  pi.on('session_start', (_event, ctx) => { context = ctx; disposed = false; });
  pi.on('input', (_event, ctx) => { if (running) { ctx.ui.notify('A Studio team owns this workspace. Wait or use /studio stop before another model task.', 'warning'); return { action: 'handled' as const }; } return undefined; });
  pi.on('session_before_switch', async () => { await disconnect(); });
  pi.on('session_before_fork', async () => { await disconnect(); });
  pi.on('session_before_tree', async () => { await disconnect(); });
  pi.on('session_shutdown', async () => { disposed = true; await disconnect(); context = undefined; });
  return { tick, disconnect, get connected() { return !!connection; }, get busy() { return !!running; } };
}
export default function studioExtension(pi: ExtensionAPI) { createPiExtension(pi); }
