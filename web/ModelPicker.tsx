import { useEffect, useRef, useState } from 'react';
import { MagnifyingGlass, X, Check, CaretRight } from '@phosphor-icons/react';
import type { Catalog, CatalogModel } from '../shared/types.js';

export function ModelPicker({ catalog, provider, current, onChoose, onClose }: { catalog: Catalog; provider: string; current: string; onChoose(model: CatalogModel): void; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [selectedProvider, setSelectedProvider] = useState(provider);
  const [configured, setConfigured] = useState(true);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const results = catalog.models.filter(model => (!configured || model.configured) && (!selectedProvider || model.provider === selectedProvider) && `${model.name} ${model.id} ${model.provider}`.toLowerCase().includes(query.toLowerCase())).slice(0, 120);
  return <dialog className="model-dialog" ref={dialog} aria-labelledby="model-picker-title" onCancel={onClose} onClick={event => { if (event.target === dialog.current) onClose(); }}>
    <div className="dialog-heading"><div><h2 id="model-picker-title">Choose a model</h2><p>Exact provider route. No silent fallback.</p></div><button className="icon-button" onClick={onClose} aria-label="Close model picker"><X /></button></div>
    <label className="search-field"><MagnifyingGlass /><input autoFocus placeholder="Search models or providers…" aria-label="Search models" value={query} onChange={event => setQuery(event.target.value)} /></label>
    <div className="model-filters"><select aria-label="Filter provider" value={selectedProvider} onChange={event => setSelectedProvider(event.target.value)}><option value="">All providers</option>{catalog.providers.filter(item => !configured || item.configured).map(item => <option key={item.id} value={item.id}>{item.id}</option>)}</select><label className="checkbox-label"><input type="checkbox" checked={configured} onChange={event => { setConfigured(event.target.checked); setSelectedProvider(''); }} />Configured only</label></div>
    <div className="model-results">{results.length ? results.map(model => <button key={`${model.provider}/${model.id}`} className="model-result" disabled={!model.configured} onClick={() => onChoose(model)}>
      <span><strong>{model.name}</strong><span className="model-route">{model.provider} / {model.id}</span></span><span className="model-price">{model.price ? `$${model.price.input} / $${model.price.output}` : 'Price unknown'}<small>{model.configured ? `${Math.round(model.contextWindow / 1000)}k context` : 'Set up in Pi'}</small></span>{model.id === current && model.provider === provider ? <Check size={16} /> : <CaretRight size={16} />}
    </button>) : <div className="empty-state">No matching models. Try another provider or search.</div>}</div>
    <div className="dialog-footnote">Catalog prices are per million input / output tokens. Availability is not a successful live-provider test.</div>
  </dialog>;
}
