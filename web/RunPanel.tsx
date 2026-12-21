import { useState } from 'react';
import Markdown from 'react-markdown';
import { Copy, DownloadSimple, Check, FileText, CaretUp, CaretDown, CircleNotch, TerminalWindow } from '@phosphor-icons/react';
import type { RunRecord } from '../shared/types.js';
import { downloadJson } from './api.js';

export function RunPanel({ run, selectedId, streamText, expanded, onExpand }: { run?: RunRecord; selectedId?: string; streamText: Record<string, string>; expanded: boolean; onExpand(): void }) {
  const [tab, setTab] = useState<'output' | 'activity' | 'files'>('output');
  const [copied, setCopied] = useState(false);
  const outputId = selectedId && run?.nodes[selectedId] ? selectedId : run?.pipeline.outputNodeId;
  const result = outputId ? run?.nodes[outputId] : undefined;
  const node = run?.pipeline.nodes.find(node => node.id === outputId);
  const text = (result?.status === 'running' ? streamText[outputId ?? ''] : result?.text) ?? result?.text ?? '';
  const totalTokens = run ? Object.values(run.nodes).reduce((sum, node) => sum + node.usage.totalTokens, 0) : 0;
  const unknown = run && Object.values(run.nodes).some(node => node.calls > 0 && node.usage.estimatedCost === null);
  const totalCost = run ? Object.values(run.nodes).reduce((sum, node) => sum + (node.usage.estimatedCost ?? 0), 0) : 0;
  const status = run?.status === 'running' || run?.status === 'queued';
  return <section className={`run-panel ${expanded ? 'expanded' : ''}`} aria-label="Run output and activity">
    <div className="run-panel-header"><div className="panel-tabs"><button className={tab === 'output' ? 'active' : ''} onClick={() => { setTab('output'); if (!expanded) onExpand(); }}>Output</button><button className={tab === 'activity' ? 'active' : ''} onClick={() => { setTab('activity'); if (!expanded) onExpand(); }}>Activity {run && <span>{run.events.length}</span>}</button><button className={tab === 'files' ? 'active' : ''} onClick={() => { setTab('files'); if (!expanded) onExpand(); }}>Artifacts {run && <span>{run.artifacts.length}</span>}</button></div>
      <div className="run-panel-actions">{run && <><span className={`run-status ${run.status}`}>{status && <CircleNotch className="spin" size={13} />}{run.mode === 'rehearsal' ? 'Rehearsal' : 'Live'} · {run.status}</span><button className="icon-button" title="Download run evidence" aria-label="Download run evidence" onClick={() => downloadJson(`moa-run-${run.id}.json`, run)}><DownloadSimple size={16} /></button></>}<button className="icon-button" onClick={onExpand} aria-label={expanded ? 'Collapse output' : 'Expand output'}>{expanded ? <CaretDown /> : <CaretUp />}</button></div>
    </div>
    {run && expanded ? <><div className="output-toolbar"><span>{tab === 'output' ? node?.label ?? 'Final output' : tab === 'activity' ? 'Controller event log' : 'Downloads are text attachments, never executed.'}</span><span>{run.mode === 'rehearsal' ? 'No model calls · synthetic output' : `${run.calls} calls · ${totalTokens.toLocaleString()} reported tokens · ${unknown ? 'Cost unknown' : `$${totalCost.toFixed(4)} estimated`}`}</span>{tab === 'output' && text && <button className="icon-button" aria-label="Copy node output" onClick={() => { void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1800); }); }}>{copied ? <Check size={14} /> : <Copy size={14} />}</button>}</div>
      <div className="run-panel-content">{run.error && <div className="run-error">{run.error}</div>}
        {tab === 'output' && (text ? <div className="markdown" dir="auto"><Markdown skipHtml components={{ a: ({ children }) => <span className="untrusted-link">{children}</span>, img: () => <span>[External image omitted]</span> }}>{text}</Markdown></div> : <div className="empty-state">{result?.status === 'running' ? <><CircleNotch className="spin" /><strong>Waiting for the provider’s first text…</strong><span>The selected node is running. You can stop the run at any time.</span></> : <><TerminalWindow size={24} /><strong>{result?.status === 'waiting' ? 'Waiting for upstream nodes' : 'Select a completed node to inspect its output.'}</strong></>}</div>)}
        {tab === 'activity' && <ol className="event-log">{run.events.map(event => <li key={event.seq}><time>{new Date(event.at).toLocaleTimeString([], { hour12: false })}</time><span className={`event-type ${event.type}`}>{event.type.replaceAll('-', ' ')}</span><span>{event.message}</span></li>)}</ol>}
        {tab === 'files' && (run.artifacts.length ? <div className="artifact-list">{run.artifacts.map(file => <a key={`${file.nodeId}/${file.path}`} href={`/api/runs/${run.id}/artifact?node=${encodeURIComponent(file.nodeId)}&path=${encodeURIComponent(file.path)}`} download><FileText /><span><strong>{file.path}</strong><small>{run.pipeline.nodes.find(node => node.id === file.nodeId)?.label} · {file.bytes.toLocaleString()} bytes</small></span><DownloadSimple /></a>)}</div> : <div className="empty-state"><FileText size={24} /><strong>No artifacts created</strong><span>Enable artifact tools on a worker node to create bounded files.</span></div>)}
      </div>
    </> : null}
  </section>;
}
