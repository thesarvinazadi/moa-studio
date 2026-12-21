import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicJson } from './store.js';
import { normalizePreferences, type AdviserPreferences, type QuotaSnapshot, type QuotaWindow, type SubscriptionState } from '../shared/adviser.js';

export const GAPCODE_USAGE_URL = 'https://gapgpt.app/api/v1/api/codex/usage';
const MAX_BYTES = 65536;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const percent = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;

export function parseQuota(input: unknown, checkedAt = new Date()): QuotaSnapshot {
  if (!object(input) || typeof input.plan_type !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(input.plan_type) || !object(input.rate_limit) || typeof input.rate_limit.allowed !== 'boolean' || typeof input.rate_limit.limit_reached !== 'boolean' || !Number.isFinite(checkedAt.getTime())) throw new Error('Unsupported quota response. No allowance was inferred.');
  const windows: QuotaWindow[] = (['primary', 'secondary'] as const).map(id => {
    const window = input.rate_limit && (input.rate_limit as Record<string, unknown>)[`${id}_window`];
    if (!object(window) || !percent(window.used_percent) || !percent(window.remaining_percent ?? 100 - window.used_percent) || !Number.isInteger(window.limit_window_seconds) || Number(window.limit_window_seconds) <= 0 || Number(window.limit_window_seconds) > 366 * 86400 || !Number.isSafeInteger(window.reset_at) || Number(window.reset_at) <= 0 || !Number.isFinite(new Date(Number(window.reset_at) * 1000).getTime())) throw new Error('Unsupported quota window. No allowance was inferred.');
    return { id, usedPercent: window.used_percent, remainingPercent: Number(window.remaining_percent ?? 100 - window.used_percent), seconds: Number(window.limit_window_seconds), resetAt: Number(window.reset_at) };
  });
  return { plan: input.plan_type, checkedAt: checkedAt.toISOString(), allowed: input.rate_limit.allowed && !input.rate_limit.limit_reached, windows, additionalLimits: Array.isArray(input.additional_rate_limits) ? input.additional_rate_limits.length > 0 : object(input.additional_rate_limits) && Object.keys(input.additional_rate_limits).length > 0 };
}
function publicQuota(snapshot: QuotaSnapshot) {
  return { plan_type: snapshot.plan, rate_limit: { allowed: snapshot.allowed, limit_reached: !snapshot.allowed, ...Object.fromEntries(snapshot.windows.map(window => [`${window.id}_window`, { used_percent: window.usedPercent, remaining_percent: window.remainingPercent, limit_window_seconds: window.seconds, reset_at: window.resetAt }])) }, additional_rate_limits: snapshot.additionalLimits ? [{}] : null };
}
async function limitedJson(path: string, limit = MAX_BYTES): Promise<unknown> {
  if ((await stat(path)).size > limit) throw new Error('Local data exceeds the size limit.');
  const data = await readFile(path); if (data.length > limit) throw new Error('Local data exceeds the size limit.');
  return JSON.parse(data.toString('utf8'));
}
async function responseJson(response: Response): Promise<unknown> {
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json') || Number(response.headers.get('content-length')) > MAX_BYTES || !response.body) { await response.body?.cancel(); throw new Error('Unsupported response.'); }
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) { const next = await reader.read(); if (next.done) break; size += next.value.byteLength; if (size > MAX_BYTES) throw new Error('Response exceeds the size limit.'); chunks.push(next.value); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
export interface SubscriptionAccess { state(): Promise<SubscriptionState>; refresh(): Promise<SubscriptionState>; savePreferences(input: unknown): Promise<SubscriptionState> }
export interface GapcodeOptions { directory: string; authPath?: string; modelsPath?: string; fetch?: typeof fetch; now?: () => Date }
export class GapcodeSubscription implements SubscriptionAccess {
  private current: SubscriptionState = { snapshot: null, preferences: normalizePreferences({}) };
  private loaded?: Promise<void>;
  private pending?: Promise<SubscriptionState>;
  private writes: Promise<unknown> = Promise.resolve();
  private readonly path: string;
  constructor(private readonly options: GapcodeOptions) { this.path = join(options.directory, 'adviser.json'); }
  private load(): Promise<void> {
    return this.loaded ??= (async () => {
      try {
        const saved = await limitedJson(this.path);
        if (!object(saved)) throw new Error('Invalid saved state.');
        this.current = { preferences: normalizePreferences(saved.preferences), snapshot: saved.quota === null ? null : parseQuota(saved.quota, new Date(String(saved.checkedAt))) };
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.current.error = 'Saved adviser data could not be read. Refresh quota or save preferences to replace it; no credentials were changed.'; }
      await this.readModelCache();
    })();
  }
  private async readModelCache(): Promise<void> {
    try {
      const cache = await limitedJson(this.options.modelsPath ?? join(homedir(), '.gapcode', 'models_cache.json'), 2 * 1024 * 1024);
      if (!object(cache) || !Array.isArray(cache.models) || cache.models.length > 200) return;
      const ids = cache.models.map(model => object(model) ? model.slug : undefined);
      if (!ids.every(id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(id))) return;
      this.current.modelIds = [...new Set(ids)] as string[];
      this.current.modelCacheAt = typeof cache.fetched_at === 'string' && Number.isFinite(Date.parse(cache.fetched_at)) ? new Date(cache.fetched_at).toISOString() : undefined;
    } catch {}
  }
  async state(): Promise<SubscriptionState> { await this.load(); return structuredClone(this.current); }
  private update(change: (current: SubscriptionState) => SubscriptionState): Promise<SubscriptionState> {
    const operation = this.writes.then(async () => {
      const next = change(this.current);
      await atomicJson(this.path, { preferences: next.preferences, quota: next.snapshot ? publicQuota(next.snapshot) : null, checkedAt: next.snapshot?.checkedAt ?? null });
      this.current = next; return structuredClone(next);
    });
    this.writes = operation.catch(() => {}); return operation;
  }
  async savePreferences(input: unknown): Promise<SubscriptionState> {
    const preferences: AdviserPreferences = normalizePreferences(input); await this.load();
    try { return await this.update(current => ({ ...current, preferences })); }
    catch { throw new Error('Could not save local adviser preferences.'); }
  }
  async refresh(): Promise<SubscriptionState> {
    await this.load();
    return this.pending ??= this.readQuota().finally(() => { this.pending = undefined; });
  }
  private async readQuota(): Promise<SubscriptionState> {
    await this.readModelCache();
    try {
      let auth: unknown;
      try { auth = await limitedJson(this.options.authPath ?? join(homedir(), '.gapcode', 'auth.json')); }
      catch { throw new Error('GapCode subscription login is unavailable. Sign in with GapCode; Studio never creates or refreshes credentials.'); }
      if (!object(auth) || auth.oauth_origin !== true || auth.auth_mode !== 'apikey' || typeof auth.OPENAI_API_KEY !== 'string' || auth.OPENAI_API_KEY.length < 8 || auth.OPENAI_API_KEY.length > 4096 || /[\r\n]/.test(auth.OPENAI_API_KEY)) throw new Error('A GapCode subscription login is required. An ordinary API-wallet key was not queried.');
      let response: Response;
      try { response = await (this.options.fetch ?? fetch)(GAPCODE_USAGE_URL, { method: 'GET', headers: { Authorization: `Bearer ${auth.OPENAI_API_KEY}`, Accept: 'application/json', 'User-Agent': 'moa-studio-quota/1' }, redirect: 'error', signal: AbortSignal.timeout(10000) }); }
      catch { throw new Error('Quota refresh failed or timed out. The last snapshot is retained; no model request or credential change was made.'); }
      if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error(response.status === 401 || response.status === 403 ? 'GapCode status access was denied. Sign in with GapCode; Studio did not refresh credentials.' : `GapCode status returned HTTP ${response.status}. No model request was made.`); }
      let snapshot: QuotaSnapshot;
      try { snapshot = parseQuota(await responseJson(response), (this.options.now ?? (() => new Date()))()); }
      catch { throw new Error('GapCode returned an unsupported or oversized quota response. The last snapshot is retained.'); }
      try { return await this.update(current => ({ ...current, snapshot, error: undefined })); }
      catch { throw new Error('Quota was read but could not be saved locally. The last saved snapshot is retained.'); }
    } catch (error) {
      this.current = { ...this.current, error: (error as Error).message };
      return structuredClone(this.current);
    }
  }
}
