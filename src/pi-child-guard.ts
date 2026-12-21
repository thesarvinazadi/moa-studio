import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { realpath, lstat } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { markGuard } from './pi-required-guard.js';
import { inside } from './pi-bridge.js';
import { piToolNames, type PiPolicy } from '../shared/pi.js';

export function localOrigin(value: string) { const url = new URL(value); if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Only an exact loopback Studio origin is allowed.'); return url.origin; }
export async function nativePost<T>(origin: string, path: string, token: string, data: unknown, timeout = 5000): Promise<T> {
  const response = await fetch(`${localOrigin(origin)}${path}`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout), headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error('Studio denied the request or its lease is unavailable.'); }
  const chunks: Uint8Array[] = []; let length = 0;
  if (!response.body) throw new Error('Missing Studio response.');
  const reader = response.body.getReader();
  try { while (true) { const next = await reader.read(); if (next.done) break; length += next.value.byteLength; if (length > 2 * 1024 * 1024) { await reader.cancel(); throw new Error('Studio response exceeds the bridge bound.'); } chunks.push(next.value); } } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
}

export async function scopedPath(policy: PiPolicy, input: unknown, write = false) {
  if (typeof input !== 'string' || !input || input.length > 4096 || /[\x00-\x1f]/.test(input)) throw new Error('Invalid project path.');
  const path = resolve(policy.project, input);
  if (!inside(policy.project, path) || inside(policy.privateDirectory, path) || (policy.codeDirectory && inside(policy.codeDirectory, path))) throw new Error('Path is outside the approved source scope.');
  const parts = relative(policy.project, path).split(sep);
  if (parts.some(part => part.startsWith('.') || /^(node_modules|auth\.json|models\.json|secrets?|credentials?)(\.|$)/i.test(part)) || /\.(pem|key|agekey|sqlite3?|db|p12|pfx)$/i.test(path)) throw new Error('Hidden, credential and database paths are not granted.');
  let cursor = path;
  while (true) {
    const info = await lstat(cursor).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; });
    if (info) {
      if (info.isSymbolicLink()) throw new Error('Symlink paths are not granted.');
      const canonical = await realpath(cursor);
      if (!inside(policy.project, canonical) || inside(policy.privateDirectory, canonical) || (policy.codeDirectory && inside(policy.codeDirectory, canonical))) throw new Error('Canonical path escapes its source scope.');
      let ancestor = cursor;
      while (ancestor !== policy.project) { if ((await lstat(ancestor)).isSymbolicLink()) throw new Error('Symlink paths are not granted.'); ancestor = dirname(ancestor); }
      break;
    }
    if (!write || cursor === policy.project) throw new Error('Project path is unavailable.');
    cursor = dirname(cursor);
  }
  return path;
}

export function cappedPayload(payload: unknown, policy: PiPolicy, last: boolean): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Unsupported provider payload.');
  const output = { ...payload } as Record<string, unknown>;
  if (Buffer.byteLength(JSON.stringify(output), 'utf8') + policy.maxTokens + 2048 > Math.min(200000, policy.contextWindow)) throw new Error('Native context exceeds its conservative bound.');
  if (policy.api === 'openai-responses') output.max_output_tokens = policy.maxTokens;
  else if (policy.api === 'openai-completions') { if ('max_completion_tokens' in output) { output.max_completion_tokens = policy.maxTokens; delete output.max_tokens; } else output.max_tokens = policy.maxTokens; }
  else if (policy.api === 'anthropic-messages') {
    const thinking = output.thinking as { budget_tokens?: number } | undefined;
    if (thinking?.budget_tokens && thinking.budget_tokens >= policy.maxTokens) throw new Error('Reasoning budget does not fit the approved output ceiling.');
    output.max_tokens = policy.maxTokens;
  } else throw new Error('Unsupported provider API; no unbounded fallback.');
  if (last || policy.permission.access === 'none') { delete output.tools; delete output.tool_choice; }
  return output;
}

export default function childGuard(pi: ExtensionAPI, connection: { origin: string; token: string }) {
  const origin = localOrigin(connection.origin);
  const request = <T>(data: unknown) => nativePost<T>(origin, '/pi-bridge/native/guard', connection.token, data);
  let policy: PiPolicy | undefined;
  let calls = 0;
  const load = async () => policy ??= (await request<{ policy: PiPolicy }>({ action: 'ready' })).policy;
  const deny = async (ctx: ExtensionContext) => { ctx.abort(); await request({ action: 'fault' }).catch(() => {}); return {}; };
  pi.on('session_start', async (_event, ctx) => { try { await load(); markGuard(ctx, true); } catch { policy = undefined; markGuard(ctx, false); } });
  pi.on('session_shutdown', (_event, ctx) => { markGuard(ctx, false); });
  pi.on('before_provider_request', async (event, ctx) => {
    try {
      const approved = await load();
      if (!ctx.model || ctx.model.provider !== approved.provider || ctx.model.id !== approved.model || ctx.model.api !== approved.api || pi.getThinkingLevel() !== approved.thinking || await realpath(ctx.cwd) !== approved.project) return deny(ctx);
      const turn = await request<{ call: number }>({ action: 'request' }); calls = turn.call;
      return cappedPayload(event.payload, approved, calls >= approved.maxTurns);
    } catch { return deny(ctx); }
  });
  pi.on('session_before_compact', async (_event, ctx) => { await deny(ctx); return { cancel: true }; });
  pi.on('message_end', async (event, ctx) => {
    if (event.message.role === 'assistant' && event.message.stopReason === 'length') { await request({ action: 'fault' }).catch(() => {}); ctx.abort(); }
  });
  pi.on('tool_call', async (event) => {
    try {
      const approved = await load(); const input = event.input as Record<string, unknown>;
      if (calls >= approved.maxTurns || !piToolNames(approved.permission).includes(event.toolName)) return { block: true, reason: 'This tool is outside the approved Pi team authority or final request budget.' };
      if (event.toolName !== 'bash') {
        await scopedPath(approved, input.path ?? input.file_path ?? '.', ['edit', 'write'].includes(event.toolName));
        if (['content', 'oldText', 'newText'].some(field => typeof input[field] === 'string' && String(input[field]).length > 128000)) return { block: true, reason: 'File operation exceeds the bridge text bound.' };
      }
      const check = await request<{ allowed?: boolean; approvalId?: string }>({ action: 'tool', tool: event.toolName, command: input.command });
      if (event.toolName === 'bash') {
        input.timeout = Math.max(1, Math.min(60, Math.floor((approved.deadlineAt - Date.now()) / 1000), typeof input.timeout === 'number' ? input.timeout : 60));
        if (!check.approvalId) return { block: true, reason: 'No parent CLI approval was issued.' };
        const until = Math.min(approved.deadlineAt, Date.now() + 60000);
        while (Date.now() < until) {
          const result = await request<{ approved: boolean | null }>({ action: 'approval', approvalId: check.approvalId });
          if (result.approved !== null) return result.approved ? undefined : { block: true, reason: 'Command denied in the selected parent CLI.' };
          await new Promise(resolve => setTimeout(resolve, 750));
        }
        return { block: true, reason: 'Parent CLI approval timed out.' };
      }
      return check.allowed ? undefined : { block: true, reason: 'Studio did not confirm this tool.' };
    } catch { return { block: true, reason: 'Studio refused this operation or its connection expired.' }; }
  });
}
