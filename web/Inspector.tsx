import { CaretDown, Trash, Flag, X } from '@phosphor-icons/react';
import type { Catalog, PipelineNode, Role } from '../shared/types.js';
import { roles } from '../shared/types.js';
import { roleIcons } from './AgentNode.js';

export function Inspector({ node, catalog, output, readOnly, upstream, candidates, onToggleInput, onChange, onModelPicker, onOutput, onDelete, onClose }: { node?: PipelineNode; catalog: Catalog; output: boolean; readOnly: boolean; upstream: string[]; candidates: PipelineNode[]; onToggleInput(source: string): void; onChange(change: Partial<PipelineNode>): void; onModelPicker(): void; onOutput(): void; onDelete(): void; onClose(): void }) {
  const model = node && catalog.models.find(model => model.provider === node.provider && model.id === node.model);
  const Icon = node ? roleIcons[node.role] : Flag;
  return <aside id="node-settings" className="inspector" aria-label="Node settings">
    <div className="inspector-heading"><h2>Node configuration</h2><div className="inspector-heading-actions">{node && <button className="delete-node" onClick={onDelete} disabled={readOnly} aria-label="Remove node"><Trash size={15} />Remove</button>}<button className="icon-button inspector-close" onClick={onClose} aria-label="Close node settings"><X /></button></div></div>
    {node ? <><div className="inspector-identity"><span className={`large-role-icon ${node.role}`}><Icon size={24} /></span><div><strong>{node.label}</strong><span>{output ? 'Final output' : 'Model node'}</span></div></div>
      <fieldset disabled={readOnly}>
        <label>Node name<input value={node.label} maxLength={60} onChange={event => onChange({ label: event.target.value })} /></label>
        <label>Role<select aria-label="Role" value={node.role} onChange={event => onChange({ role: event.target.value as Role, ...(event.target.value !== 'worker' ? { tools: 'none' } : {}) })}>{roles.map(role => <option key={role} value={role}>{role[0].toUpperCase() + role.slice(1)}</option>)}</select></label>
        <div className="field-section"><h3>Model route</h3><p>Each node has its own provider and model.</p></div>
        <label>Provider<select aria-label="Provider" value={node.provider} onChange={event => {
          const next = catalog.models.find(model => model.provider === event.target.value && model.configured);
          onChange({ provider: event.target.value, model: next?.id ?? '', thinking: next?.thinking.includes(node.thinking) ? node.thinking : next?.thinking[0] ?? 'off' });
        }}><option value="">Select a provider</option>{catalog.providers.filter(provider => provider.configured || provider.id === node.provider).map(provider => <option key={provider.id} value={provider.id}>{provider.id}</option>)}</select></label>
        <label>Model<button className="model-trigger" onClick={onModelPicker}><span>{model?.name ?? node.model ?? 'Choose a model'}</span><CaretDown size={14} /></button></label>
        <div className="model-caption">{model ? <><span>{Math.round(model.contextWindow / 1000)}k context</span><span>{model.price ? `$${model.price.input} / $${model.price.output} per 1M` : 'Pricing unknown'}</span></> : 'Choose a model before a live run.'}</div>
        <label>Reasoning<select aria-label="Reasoning" value={node.thinking} onChange={event => onChange({ thinking: event.target.value as PipelineNode['thinking'] })}>{(model?.thinking ?? ['off', 'low', 'medium', 'high']).map(level => <option key={level} value={level}>{level[0].toUpperCase() + level.slice(1)}</option>)}</select></label>
        <div className="field-section"><h3>Receives outputs from</h3><p>Connect with these controls or drag between node handles.</p></div>
        <div className="input-connections">{candidates.filter(candidate => candidate.id !== node.id).map(candidate => <label key={candidate.id} className="checkbox-label"><input type="checkbox" checked={upstream.includes(candidate.id)} onChange={() => onToggleInput(candidate.id)} /><span>{candidate.label}</span></label>)}{!upstream.length && <p>Original task only. This node runs independently.</p>}</div>
        <div className="field-section"><h3>Assignment</h3><p>Be specific about the output and boundaries.</p></div>
        <label>Instructions<textarea value={node.instructions} maxLength={8000} rows={6} onChange={event => onChange({ instructions: event.target.value })} /></label>
        <div className="form-pair"><label>Output tokens<input type="number" min={256} max={Math.min(8192, model?.maxTokens ?? 8192)} step={256} value={node.maxTokens} onChange={event => onChange({ maxTokens: Number(event.target.value) })} /></label><label>Max calls<input type="number" min={1} max={4} value={node.maxTurns} onChange={event => onChange({ maxTurns: Number(event.target.value) })} /></label></div>
        {node.role === 'worker' && <><label>Worker tools<select aria-label="Worker tools" value={node.tools} onChange={event => onChange({ tools: event.target.value as PipelineNode['tools'] })}><option value="none">No tools — text only</option><option value="artifacts">Bounded artifact tools</option></select></label><p className="field-help">Artifact tools create/read text and check JSON or literal text. They never run code or access your projects.</p></>}
        <button className={`button full ${output ? 'selected-button' : 'secondary'}`} onClick={onOutput} disabled={output}><Flag size={16} />{output ? 'Final output node' : 'Set as final output'}</button>
      </fieldset>
    </> : <div className="inspector-empty"><Flag size={28} /><h3>A seat for every model.</h3><p>Select a node to choose its provider, model, reasoning and assignment.</p><p>Connect the bottom handle of one node to the top handle of another to pass its output.</p></div>}
  </aside>;
}
