import { useEffect, useRef, useState } from 'react';
import { WarningCircle, X, Play } from '@phosphor-icons/react';
import type { Catalog, Pipeline } from '../shared/types.js';

export function RunConfirmation({ pipeline, catalog, onConfirm, onClose }: { pipeline: Pipeline; catalog: Catalog; onConfirm(): Promise<void>; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [agreed, setAgreed] = useState(false);
  const [starting, setStarting] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const unknown = pipeline.nodes.some(node => !catalog.models.find(model => model.provider === node.provider && model.id === node.model)?.price);
  return <dialog className="confirm-dialog" ref={dialog} aria-labelledby="run-confirm-title" onCancel={event => { if (starting) event.preventDefault(); else onClose(); }}>
    <div className="dialog-heading"><div><h2 id="run-confirm-title">Run this stack live?</h2><p>Your task and connected outputs go to these providers.</p></div><button className="icon-button" onClick={onClose} disabled={starting} aria-label="Close live confirmation"><X /></button></div>
    <div className="route-review">{pipeline.nodes.map(node => <div key={node.id}><strong>{node.label}</strong><span>{node.provider} / {node.model}</span></div>)}</div>
    <div className="limit-summary"><span><strong>{pipeline.limits.maxCalls}</strong> call ceiling</span><span><strong>{pipeline.limits.concurrency}</strong> parallel</span><span><strong>{pipeline.limits.timeoutSeconds}s</strong> deadline</span></div>
    <p className="notice"><WarningCircle size={20} />{unknown ? 'Some prices are unknown. This is a call limit, not a dollar spending cap.' : 'Displayed costs are catalog estimates, not actual provider billing.'} Cancellation stops new calls but cannot guarantee reversal of in-flight provider charges.</p>
    <label className="consent checkbox-label"><input type="checkbox" checked={agreed} onChange={event => setAgreed(event.target.checked)} />I approve these provider requests and their possible costs.</label>
    <div className="dialog-actions"><button className="button secondary" onClick={onClose} disabled={starting}>Keep editing</button><button className="button primary" disabled={!agreed || starting} onClick={async () => { setStarting(true); try { await onConfirm(); } finally { setStarting(false); } }}><Play weight="fill" />{starting ? 'Starting…' : 'Confirm live run'}</button></div>
  </dialog>;
}
