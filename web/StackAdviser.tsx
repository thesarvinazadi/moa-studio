import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowClockwise, Check, X } from '@phosphor-icons/react';
import { adviseStacks, normalizePreferences, projectWorkload, quotaIsFresh, type AdviserPreferences, type SubscriptionState } from '../shared/adviser.js';
import type { Catalog, Pipeline } from '../shared/types.js';
import { api } from './api.js';

const number = (value: number) => new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value);
const windowName = (seconds: number) => seconds === 18000 ? '5-hour window' : seconds === 604800 ? 'Weekly window' : `${number(seconds / 3600)}-hour window`;

export function StackAdviser({ pipeline, catalog, prompt, busy, onApply, onClose }: { pipeline: Pipeline; catalog: Catalog; prompt: string; busy: boolean; onApply(pipeline: Pipeline, replace: boolean): void; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const mounted = useRef(true);
  const [state, setState] = useState<SubscriptionState>({ snapshot: null, preferences: normalizePreferences({}) });
  const [preferences, setPreferences] = useState<AdviserPreferences>(() => normalizePreferences({}));
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const [choice, setChoice] = useState('current');
  const [replace, setReplace] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = dialog.current;
    element?.showModal(); mounted.current = true;
    void api<SubscriptionState>('/subscription').then(next => { if (mounted.current) { setState(next); setPreferences(next.preferences); } }).catch(error => { if (mounted.current) setError(error.message); }).finally(() => { if (mounted.current) setLoading(false); });
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => { mounted.current = false; clearInterval(timer); element?.close(); if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  const models = catalog.models.filter(model => model.provider === 'gapgpt' && model.configured && (!state.modelIds || state.modelIds.includes(model.id)) && model.maxTokens >= 256 && model.contextWindow > 4096 && model.thinking.length);
  const advice = useMemo(() => adviseStacks(pipeline, catalog.models, preferences, prompt, state.modelIds), [pipeline, catalog.models, preferences, prompt, state.modelIds]);
  const plan = advice.plans.find(plan => plan.id === choice) ?? advice.plans[0];
  const baseline = useMemo(() => projectWorkload(pipeline, prompt, preferences.weights), [pipeline, prompt, preferences.weights]);
  const snapshot = state.snapshot;
  const fresh = quotaIsFresh(snapshot, now) && !state.error;
  const pending = busy || loading || applying;
  const updateWeight = (id: string, text: string) => setPreferences(previous => { const weights = { ...previous.weights }; if (!text) delete weights[id]; else weights[id] = Number(text); return { ...previous, weights }; });
  const invalidWeights = Object.values(preferences.weights).some(weight => !Number.isFinite(weight) || weight <= 0 || weight > 1000);
  const refresh = async () => {
    setRefreshing(true); setError('');
    try { const next = await api<SubscriptionState>('/subscription/refresh', {}); if (mounted.current) { setState(next); setNow(Date.now()); } }
    catch (error) { if (mounted.current) setState(previous => ({ ...previous, error: (error as Error).message })); }
    finally { if (mounted.current) setRefreshing(false); }
  };
  const apply = async () => {
    if (!plan || pending || invalidWeights || plan.id !== 'current' && !replace) return;
    setApplying(true); setError('');
    try {
      const saved = normalizePreferences({ ...preferences, anchor: advice.anchor, value: advice.value });
      await api('/subscription/preferences', { preferences: saved });
      if (mounted.current) onApply(structuredClone(plan.pipeline), plan.id !== 'current');
    } catch (error) { if (mounted.current) setError((error as Error).message); }
    finally { if (mounted.current) setApplying(false); }
  };
  return <dialog ref={dialog} className="adviser-dialog" aria-labelledby="adviser-title" onKeyDown={event => {
    if (event.key !== 'Tab' || event.ctrlKey || event.metaKey) return;
    const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), summary')].filter(element => element.getClientRects().length);
    const first = controls[0]; const last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }} onCancel={event => { event.preventDefault(); if (!applying) onClose(); }}>
    <div className="dialog-heading"><div><h2 id="adviser-title">Stack adviser</h2><p>Use your subscription deliberately. Preview first; no model calls.</p></div><button className="icon-button" aria-label="Close stack adviser" disabled={applying} onClick={onClose}><X /></button></div>
    <div className="adviser-body" aria-busy={loading || refreshing}>
      <section className="quota-section" aria-labelledby="quota-title">
        <div className="adviser-section-heading"><h3 id="quota-title">GapCode {snapshot ? snapshot.plan === 'promax' ? 'ProMax' : snapshot.plan : 'subscription'}</h3><button className="button secondary small" disabled={loading || refreshing || applying} onClick={() => void refresh()}><ArrowClockwise className={refreshing ? 'spin' : ''} />{refreshing ? 'Reading status…' : 'Refresh quota'}</button></div>
        {snapshot ? <><div className="quota-windows">{snapshot.windows.map(window => <div className="quota-window" key={window.id}><div><strong>{windowName(window.seconds)}</strong><span>{number(window.remainingPercent)}% remaining</span></div><meter aria-label={`${windowName(window.seconds)} remaining`} min={0} max={100} value={window.remainingPercent} /><small>Reset {new Date(window.resetAt * 1000).toLocaleString()}</small></div>)}</div><p className={`adviser-caption${fresh ? '' : ' adviser-warning'}`}>{fresh ? 'Account snapshot' : 'Stale / unverified snapshot — refresh before relying on it'} · {new Date(snapshot.checkedAt).toLocaleString()}. {snapshot.allowed ? '' : 'The last status denied new usage; do not assume requests will succeed.'}</p>{snapshot.additionalLimits && <p className="adviser-warning">Additional quota buckets exist. They are not modeled here.</p>}</> : <p className="adviser-caption">{loading ? 'Reading local adviser data…' : 'No quota snapshot yet. Refresh makes one read-only GapCode status request, not an inference request.'}</p>}
        <p className="adviser-caption">Account-wide limits, not Studio usage. Route billing is not verified; use the same GapCode login and refresh before live requests.</p>
        {state.error && <p className="adviser-error" role="alert">{state.error}</p>}
      </section>
      <section className="adviser-configuration" aria-labelledby="adviser-models-title"><h3 id="adviser-models-title">Choose your two model tiers</h3><p className="adviser-caption">No base subscription rates were found. Tiers are name-based suggestions, not measured quality or savings.</p><div className="adviser-fields">
        <label>Frontier anchor<select aria-label="Frontier anchor" value={preferences.anchor} disabled={pending} onChange={event => setPreferences(previous => ({ ...previous, anchor: event.target.value }))}><option value="">Suggested: {advice.anchor || 'unavailable'}</option>{models.map(model => <option key={model.id} value={model.id}>{model.id}</option>)}</select></label>
        <label>Value candidate<select aria-label="Value candidate" value={preferences.value} disabled={pending} onChange={event => setPreferences(previous => ({ ...previous, value: event.target.value }))}><option value="">Suggested: {advice.value || 'unavailable'}</option>{models.map(model => <option key={model.id} value={model.id}>{model.id}</option>)}</select></label>
        <label>Output ceiling per call<select aria-label="Adviser output per call" value={preferences.outputTokens} disabled={pending} onChange={event => setPreferences(previous => ({ ...previous, outputTokens: Number(event.target.value) }))}>{[256, 512, 1024, 2048, 4096, 8192].map(tokens => <option key={tokens} value={tokens}>{number(tokens)} tokens</option>)}</select></label>
      </div><details className="adviser-method"><summary>Account and model coverage</summary><p className="adviser-caption">{state.modelIds ? `Suggestions use exact matches between ${state.modelIds.length} cached GapCode model IDs and configured Pi routes${state.modelCacheAt ? ` (cache: ${new Date(state.modelCacheAt).toLocaleString()})` : ''}. No aliases are guessed; cached listing is not a live access test.` : 'GapCode model cache is unavailable. Suggestions use configured GapGPT routes only; subscription model coverage is unknown.'} Your configured route must use this same subscription login; Studio does not verify that billing link or assume extra requests are free. Stale caches may omit supported models. Refresh quota rereads the local cache, but never asks GapCode to update it.</p></details><details className="adviser-weights"><summary>Optional relative quota weights</summary><p className="adviser-caption">GapCode does not publish base model multipliers here. Enter only ratios you choose to assume, in the same units for all models. Blank means unknown—not zero. These are your assumptions, not verified provider rates.</p><div className="adviser-fields">{[...new Set([advice.anchor, advice.value])].filter(Boolean).map(id => <label key={id}>{id}<input aria-label={`Relative weight for ${id}`} type="number" min="0.001" max="1000" step="any" placeholder="Unknown" value={preferences.weights[id] ?? ''} disabled={pending} onChange={event => updateWeight(id, event.target.value)} /></label>)}</div>{invalidWeights && <p className="adviser-error" role="alert">Use weights greater than zero and at most 1000, or leave them blank.</p>}</details></section>
      <section aria-labelledby="adviser-options-title"><h3 id="adviser-options-title">Compare stack shapes</h3><p className="adviser-caption">Current all-node pass: {baseline.minCalls === baseline.maxCalls ? baseline.maxCalls : `${baseline.minCalls}–${baseline.maxCalls}`} calls. More agents repeat the task and pass more output downstream. Fewer calls can sacrifice useful checks.</p>
        {advice.warnings.map(warning => <p className="adviser-warning" key={warning}>{warning}</p>)}
        <div className="adviser-comparison"><div className="adviser-options" role="radiogroup" aria-label="Recommended stack">{advice.plans.map(option => <label className={plan?.id === option.id ? 'selected' : ''} key={option.id}><input type="radio" name="adviser-stack" value={option.id} checked={plan?.id === option.id} disabled={pending} onChange={() => { setChoice(option.id); setReplace(false); }} /><span><strong>{option.title}</strong><small>{option.pipeline.nodes.length} {option.pipeline.nodes.length === 1 ? 'node' : 'nodes'} · {option.workload.minCalls === option.workload.maxCalls ? option.workload.maxCalls : `${option.workload.minCalls}–${option.workload.maxCalls}`} calls</small></span></label>)}</div>
          {plan && <div className="adviser-preview" aria-live="polite"><h4>{plan.title}</h4><p className="adviser-caption">{plan.description}</p><ul className="adviser-routes">{plan.pipeline.nodes.map(node => <li key={node.id}><strong>{node.label}</strong><span>gapgpt / {node.model}</span><small>{node.thinking} reasoning · {number(node.maxTokens)} output · {node.maxTurns} call limit</small></li>)}</ul><dl className="adviser-estimates"><div><dt>First-pass input estimate</dt><dd>~{number(plan.workload.inputEstimate)} tokens</dd></div><div><dt>Requested text capacity</dt><dd>{number(plan.workload.outputCapacity)} tokens</dd></div><div><dt>Custom-weight work score</dt><dd>{plan.workload.weightedScore === null ? 'Unknown weights' : number(plan.workload.weightedScore)}</dd></div><div><dt>Subscription depletion</dt><dd>Not predictable</dd></div></dl></div>}
        </div>
        <details className="adviser-method"><summary>What these estimates do—and do not—mean</summary><p className="adviser-caption">First-pass estimates assume roughly three input characters per token, plus directly connected upstream text up to its requested output budget. The work score multiplies estimated input + requested text by your relative model weights. It is not quota %, a bill or a guaranteed token ceiling. Tool-loop growth, hidden reasoning, caching, service-tier factors and provider accounting are excluded. Output limits can cause truncation; a stronger single model can still consume more allowance than several other models. Requested low/off reasoning may be subject to provider minimums. API $/M prices cannot rank subscription models. No quality or quota savings have been measured.</p></details>
        {plan && plan.id !== 'current' && <label className="checkbox-label adviser-replace"><input type="checkbox" aria-label="Approve replacing current graph" checked={replace} disabled={pending} onChange={event => setReplace(event.target.checked)} />Replace my current graph with this new unsaved stack. Save/export important edits first. My task stays unchanged.</label>}
      </section>
      {error && <p className="adviser-error" role="alert">{error}</p>}
    </div>
    <div className="dialog-actions"><span className="adviser-caption">Applying saves adviser preferences, not a pipeline or a run.</span><button className="button secondary" disabled={applying} onClick={onClose}>Keep editing</button><button className="button primary" disabled={pending || !plan || invalidWeights || plan.id !== 'current' && !replace} onClick={() => void apply()}><Check />{applying ? 'Applying…' : plan?.id === 'current' ? 'Apply model choices' : 'Use this stack'}</button></div>
  </dialog>;
}
