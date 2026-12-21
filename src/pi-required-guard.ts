import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

function managers(): WeakSet<object> {
  const key = Symbol.for('moa-studio.guarded-session-managers.v1');
  const host = globalThis as unknown as Record<symbol, unknown>;
  if (!host[key]) host[key] = new WeakSet<object>();
  if (!(host[key] instanceof WeakSet)) throw new Error('Invalid Studio guard registry.');
  return host[key] as WeakSet<object>;
}

export function markGuard(ctx: ExtensionContext, ready: boolean) {
  if (ready) managers().add(ctx.sessionManager);
  else managers().delete(ctx.sessionManager);
}

export default function requiredGuard(pi: ExtensionAPI) {
  pi.on('before_provider_request', (_payload, ctx) => { try { if (!managers().has(ctx.sessionManager)) ctx.abort(); } catch { ctx.abort(); } });
  pi.on('session_shutdown', (_event, ctx) => { markGuard(ctx, false); });
}
