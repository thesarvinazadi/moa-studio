import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ReactFlow, Background, BackgroundVariant, Controls, MiniMap, addEdge, applyEdgeChanges, applyNodeChanges, useReactFlow, type Connection, type EdgeChange, type NodeChange } from '@xyflow/react';
import { Graph, Plus, Play, FloppyDisk, ArrowSquareOut, GitBranch, Stack, BracketsCurly, ArrowCounterClockwise, SquaresFour, ClockCounterClockwise, Plugs, CaretDown, ArrowRight, WarningCircle, Check, X, DownloadSimple, UploadSimple, List, Stop, ShieldCheck, CircleNotch, ArrowsOut, ArrowsIn, SlidersHorizontal, Chats, Scales, PencilSimple } from '@phosphor-icons/react';
import { AgentNode, roleIcons, type AgentFlowNode } from './AgentNode.js';
import { ModelPicker } from './ModelPicker.js';
import { RunConfirmation } from './RunConfirmation.js';
import { StackAdviser } from './StackAdviser.js';
import { Inspector } from './Inspector.js';
import { PiConnection, PiResults } from './PiConnection.js';
import { piActive, type PiJob, type PiState } from '../shared/pi.js';
import { RunPanel } from './RunPanel.js';
import { useMapFullscreen } from './useMapFullscreen.js';
import { api, downloadJson, initializeSession } from './api.js';
import { createPreset, newNode, presets, presetGroups, presetIds, type PresetKind } from '../shared/presets.js';
import { layoutPipeline, validatePipeline } from '../shared/graph.js';
import { roles, type Catalog, type CatalogModel, type Pipeline, type PipelineNode, type Role, type RunRecord, type RunSummary } from '../shared/types.js';

const nodeTypes = { agent: AgentNode };
const presetIcons = { moa: Stack, brain: GitBranch, chain: BracketsCurly, direct: ArrowRight, layered: Stack, debate: Chats, decision: Scales, parallel: GitBranch, revise: ArrowCounterClockwise, redteam: ShieldCheck, editorial: PencilSimple } satisfies Record<PresetKind, typeof Stack>;
const groupedPresets = presetGroups.map(group => ({ ...group, ids: presetIds.filter(id => presets[id].group === group.id) }));
const emptyCatalog: Catalog = { models: [], providers: [] };
const activeRun = (run?: RunRecord) => run && ['running', 'queued'].includes(run.status);

export function App() {
  const [catalog, setCatalog] = useState<Catalog>(emptyCatalog);
  const [pipeline, setPipeline] = useState<Pipeline>(() => createPreset('moa'));
  const [saved, setSaved] = useState<Pipeline[]>([]);
  const [history, setHistory] = useState<RunSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string>('node-4');
  const [screen, setScreen] = useState<'canvas' | 'runs' | 'providers'>('canvas');
  const [prompt, setPrompt] = useState('');
  const [run, setRun] = useState<RunRecord>();
  const [piState, setPiState] = useState<PiState>({ peers: [], jobs: [] });
  const [piJob, setPiJob] = useState<PiJob>();
  const [piOpen, setPiOpen] = useState(false);
  const piIntent = useRef<string | undefined>(undefined);
  const [streamText, setStreamText] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [picker, setPicker] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [adviser, setAdviser] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [providerQuery, setProviderQuery] = useState('');
  const [taskOpen, setTaskOpen] = useState(true);
  const mapFullscreen = useMapFullscreen();
  const addNodeMenu = useRef<HTMLDetailsElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const runId = run?.id;
  const busy = !!activeRun(run) || piActive(piJob) || piState.jobs.some(job => ['queued', 'running', 'stopping'].includes(job.status)) || starting;
  const flow = useReactFlow();
  const selected = pipeline.nodes.find(node => node.id === selectedId);
  const configuredModels = catalog.models.filter(model => model.configured);
  const configuredProviders = catalog.providers.filter(provider => provider.configured);

  useEffect(() => {
    let mounted = true;
    void (async () => {
      await initializeSession();
      const [models, pipelines, runs, peers] = await Promise.all([api<Catalog>('/catalog'), api<Pipeline[]>('/pipelines'), api<RunSummary[]>('/runs'), api<PiState>('/pi/state')]);
      if (!mounted) return;
      setCatalog(models); setSaved(pipelines); setHistory(runs); setPiState(peers);
      const initial = pipelines[0] ?? createPreset('moa', models.models);
      setPipeline(initial); setSelectedId(initial.outputNodeId);
      const current = runs.find(item => ['running', 'queued'].includes(item.status));
      if (current) { const active = await api<RunRecord>(`/runs/${current.id}`); if (mounted) { setRun(active); setPipeline(active.pipeline); setPrompt(active.prompt); } }
      const native = peers.jobs.find(job => ['queued', 'running', 'stopping'].includes(job.status));
      if (native) { const job = await api<PiJob>(`/pi/jobs/${native.id}`); if (mounted) { setPiJob(job); setRun(undefined); setPipeline(job.manifest.pipeline); setPrompt(job.manifest.prompt); setExpanded(true); } }
    })().catch(error => { if (mounted) setError(error.message); }).finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    if (loading) return;
    let closed = false; let polling = false;
    const refresh = async () => {
      if (polling) return; polling = true;
      try {
        const next = await api<PiState>('/pi/state'); if (closed) return; setPiState(next);
        const id = piIntent.current ?? piJob?.id;
        if (id && next.jobs.some(job => job.id === id)) {
          const job = await api<PiJob>(`/pi/jobs/${id}`); if (closed) return;
          setPiJob(job);
          if (job.id !== piJob?.id) { setRun(undefined); setPipeline(job.manifest.pipeline); setPrompt(job.manifest.prompt); setSelectedId(job.manifest.pipeline.outputNodeId); setExpanded(true); setScreen('canvas'); setPiOpen(false); }
          if (piIntent.current === id) piIntent.current = undefined;
        }
      } catch { if (!closed && piActive(piJob)) setNotice('Pi status unavailable. Inspect the paired CLI; do not replay automatically.'); }
      finally { polling = false; }
    };
    const timer = setInterval(() => { void refresh(); }, 2000); void refresh();
    return () => { closed = true; clearInterval(timer); };
  }, [loading, piJob?.id]);

  useEffect(() => {
    if (!runId) return;
    const events = new EventSource(`/api/runs/${runId}/events`);
    events.onmessage = event => {
      const frame = JSON.parse(event.data) as { type: string; run: RunRecord; nodeId: string; text: string };
      if (frame.type === 'snapshot') {
        setRun(frame.run);
        setStreamText(Object.fromEntries(Object.values(frame.run.nodes).map(node => [node.id, node.text])));
        if (!activeRun(frame.run)) {
          events.close();
          void api<RunSummary[]>('/runs').then(setHistory).catch(() => {});
        }
      } else if (frame.type === 'delta') setStreamText(previous => ({ ...previous, [frame.nodeId]: (previous[frame.nodeId] ?? '') + frame.text }));
    };
    events.onerror = () => { if (events.readyState !== EventSource.CLOSED) setNotice('Event stream reconnecting. The server keeps the run state.'); };
    events.onopen = () => setNotice(previous => previous.startsWith('Event stream') ? '' : previous);
    return () => { events.close(); };
  }, [runId]);

  useEffect(() => {
    const canvas = document.querySelector('.graph-surface');
    if (screen !== 'canvas' || !canvas) return;
    let frame = 0;
    const observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => { void flow.fitView({ padding: 0.08, duration: 0 }); }); });
    observer.observe(canvas);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [screen, flow]);

  useEffect(() => {
    if (!sidebarOpen) return;
    const previous = document.activeElement as HTMLElement | null;
    const drawer = document.querySelector<HTMLElement>('.sidebar')!;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    drawer.querySelector<HTMLButtonElement>('button')?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setSidebarOpen(false); event.preventDefault(); }
      if (event.key !== 'Tab') return;
      const buttons = [...drawer.querySelectorAll<HTMLElement>('button:not(:disabled), summary')].filter(element => element.getClientRects().length);
      const first = buttons[0]; const last = buttons.at(-1);
      if (event.shiftKey && document.activeElement === first) { last?.focus(); event.preventDefault(); }
      else if (!event.shiftKey && document.activeElement === last) { first?.focus(); event.preventDefault(); }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.body.style.overflow = overflow; document.removeEventListener('keydown', onKey); if (previous?.isConnected) previous.focus(); };
  }, [sidebarOpen]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !picker && !confirm && !adviser && !piOpen) { setInspectorOpen(false); if (addNodeMenu.current) addNodeMenu.current.open = false; } };
    document.addEventListener('keydown', onKey); return () => document.removeEventListener('keydown', onKey);
  }, [picker, confirm, adviser, piOpen]);

  const changePipeline = useCallback((next: Pipeline | ((previous: Pipeline) => Pipeline)) => {
    if (busy) return;
    setPipeline(next); setDirty(true); setRun(undefined); setPiJob(undefined); setStreamText({}); setError('');
  }, [busy]);
  const nodeStatus = useCallback((id: string) => { if (!piJob) return run?.nodes[id]?.status; const state = piJob.nodes[id]?.state; return state === 'completed' ? 'succeeded' : state === 'starting' || state === 'running' ? 'running' : state === 'uncertain' ? 'failed' : state; }, [piJob, run]);
  const nodes: AgentFlowNode[] = useMemo(() => pipeline.nodes.map(node => ({ id: node.id, type: 'agent', position: node.position, width: 240, height: 148, selected: node.id === selectedId, data: { label: node.label, role: node.role, provider: node.provider, model: node.model, thinking: node.thinking, tools: node.tools === 'artifacts', toolLabel: piJob ? `Pi · ${piJob.manifest.permissions[node.id]?.access ?? 'none'} access` : undefined, final: node.id === pipeline.outputNodeId, status: nodeStatus(node.id), dim: false } })), [pipeline, selectedId, nodeStatus, piJob]);
  const edges = pipeline.edges.map(edge => ({ ...edge, type: 'smoothstep', animated: nodeStatus(edge.target) === 'running', style: { stroke: nodeStatus(edge.source) === 'succeeded' ? '#9fc3ae' : '#6a6e73', strokeWidth: 1.5 } }));
  const onNodesChange = (changes: NodeChange<AgentFlowNode>[]) => {
    const selection = changes.find(change => change.type === 'select' && change.selected);
    if (selection?.type === 'select') { setSelectedId(selection.id); setInspectorOpen(true); }
    if (busy) return;
    const relevant = changes.filter(change => change.type === 'position' && !!change.position || change.type === 'remove');
    if (!relevant.length) return;
    const next = applyNodeChanges(relevant, nodes);
    const existing = new Set(next.map(node => node.id));
    changePipeline(previous => ({ ...previous, nodes: previous.nodes.filter(node => existing.has(node.id)).map(node => ({ ...node, position: next.find(item => item.id === node.id)!.position })), edges: previous.edges.filter(edge => existing.has(edge.source) && existing.has(edge.target)), outputNodeId: existing.has(previous.outputNodeId) ? previous.outputNodeId : next.at(-1)?.id ?? '' }));
  };
  const onEdgesChange = (changes: EdgeChange[]) => { if (!busy && changes.some(change => change.type === 'remove')) changePipeline(previous => ({ ...previous, edges: applyEdgeChanges(changes, previous.edges) })); };
  const onConnect = (connection: Connection) => {
    if (!connection.source || !connection.target || connection.source === connection.target || connection.source === pipeline.outputNodeId) { setError('Connect a non-final node to a different node.'); return; }
    if (pipeline.edges.some(edge => edge.source === connection.source && edge.target === connection.target)) return;
    const next = { ...pipeline, edges: addEdge({ ...connection, id: `edge-${crypto.randomUUID()}` }, pipeline.edges) };
    try { layoutPipeline(next); changePipeline(next); } catch (error) { setError((error as Error).message); }
  };
  const updateNode = (change: Partial<PipelineNode>) => changePipeline(previous => ({ ...previous, nodes: previous.nodes.map(node => node.id === selectedId ? { ...node, ...change } : node) }));
  const addNode = (role: Role) => {
    if (pipeline.nodes.length >= 12) { setError('This release supports at most 12 nodes.'); return; }
    const node = newNode(role, pipeline.nodes.length + 1, catalog.models);
    node.id = `node-${crypto.randomUUID()}`;
    node.position = { x: selected?.position.x ?? 80, y: Math.max(...pipeline.nodes.map(node => node.position.y)) + 244 };
    changePipeline(previous => ({ ...previous, nodes: [...previous.nodes, node], limits: { ...previous.limits, maxCalls: Math.max(previous.limits.maxCalls, previous.nodes.length + 1) } }));
    setSelectedId(node.id); setScreen('canvas'); setInspectorOpen(true);
  };
  const usePreset = (kind: PresetKind) => {
    if (busy) return;
    const next = createPreset(kind, catalog.models); next.id = `pipeline-${crypto.randomUUID()}`;
    changePipeline(next); setSelectedId(next.outputNodeId); setSidebarOpen(false); setScreen('canvas');
    setTimeout(() => void flow.fitView({ padding: 0.08, duration: 200 }), 60);
  };
  const save = async () => {
    setSaving(true); setError('');
    try { const clean = validatePipeline(pipeline); await api('/pipelines', { pipeline: clean }); setSaved(await api<Pipeline[]>('/pipelines')); setDirty(false); setNotice('Pipeline saved locally.'); }
    catch (error) { setError((error as Error).message); } finally { setSaving(false); }
  };
  const launch = async (mode: 'live' | 'rehearsal') => {
    setError(''); setNotice(''); setStarting(true); setTaskOpen(true);
    try {
      const clean = validatePipeline(pipeline);
      if (!prompt.trim()) throw new Error('Describe a task before running this stack.');
      const next = await api<RunRecord>('/runs', { pipeline: clean, prompt, mode, confirm: mode === 'live' });
      setStreamText({}); setPiJob(undefined); setRun(next); setExpanded(true); setSelectedId(clean.outputNodeId); setScreen('canvas'); setConfirm(false); setInspectorOpen(false);
    } catch (error) { setError((error as Error).message); setConfirm(false); } finally { setStarting(false); }
  };
  const requestLive = () => {
    setTaskOpen(true);
    try {
      validatePipeline(pipeline);
      if (!prompt.trim()) throw new Error('Describe a task before running this stack.');
      for (const node of pipeline.nodes) {
        const model = catalog.models.find(model => model.provider === node.provider && model.id === node.model);
        if (!model?.configured) throw new Error(`${node.label}: select a configured provider and model first.`);
      }
      setError(''); setConfirm(true);
    } catch (error) { setError((error as Error).message); }
  };
  const cancelRun = () => { const native = piActive(piJob) ? piJob?.id : piState.jobs.find(job => ['queued', 'running', 'stopping'].includes(job.status))?.id; if (native) void api(`/pi/jobs/${native}/cancel`, {}).catch(error => setError(error.message)); else if (run) void api(`/runs/${run.id}/cancel`, {}).catch(error => setError(error.message)); };
  const chooseModel = (model: CatalogModel) => { updateNode({ provider: model.provider, model: model.id, thinking: model.thinking.includes(selected?.thinking ?? 'off') ? selected!.thinking : model.thinking[0], maxTokens: Math.min(selected?.maxTokens ?? 2048, model.maxTokens) }); setPicker(false); };
  const openHistory = async (id: string) => {
    try { const record = await api<RunRecord>(`/runs/${id}`); setPipeline(record.pipeline); setPrompt(record.prompt); setRun(record); setPiJob(undefined); setExpanded(true); setSelectedId(record.pipeline.outputNodeId); setStreamText({}); setScreen('canvas'); setSidebarOpen(false); setError(''); setDirty(false); }
    catch (error) { setError((error as Error).message); }
  };

  const openPiJob = async (id: string) => { try { const job = await api<PiJob>(`/pi/jobs/${id}`); setPiJob(job); setRun(undefined); setPipeline(job.manifest.pipeline); setPrompt(job.manifest.prompt); setSelectedId(job.manifest.pipeline.outputNodeId); setExpanded(true); setScreen('canvas'); setSidebarOpen(false); setError(''); setDirty(false); } catch (error) { setError((error as Error).message); } };

  return <div ref={mapFullscreen.root} className={`studio${mapFullscreen.active ? ' map-fullscreen' : ''}${sidebarOpen ? ' sidebar-visible' : ''}${inspectorOpen ? ' inspector-visible' : ''}`}>
    <a className="skip-link" href="#task-input">Skip to task</a>
    <header className="app-header"><div className="brand"><button className="icon-button nav-toggle" aria-label="Open workspace navigation" aria-expanded={sidebarOpen} aria-controls="workspace-navigation" onClick={() => setSidebarOpen(!sidebarOpen)}><List /><span>Workspace</span></button><span className="brand-mark"><Graph size={22} weight="bold" /></span><strong>MOA<span>Studio</span></strong><span className="local-badge">LOCAL WORKSPACE</span></div>
      <div className="header-right"><span className="catalog-status"><span className="state-dot" />{loading ? 'Loading catalog…' : `${configuredProviders.length} configured providers`}</span><button className="button secondary small" disabled={busy} onClick={() => { setScreen('providers'); setSidebarOpen(false); }}><Plugs size={15} />Connections</button><span className="avatar" title="Local user workspace">S</span></div>
    </header>
    {sidebarOpen && <button className="drawer-backdrop" aria-label="Close navigation" onClick={() => setSidebarOpen(false)} />}
    <aside id="workspace-navigation" className="sidebar" role={sidebarOpen ? 'dialog' : undefined} aria-modal={sidebarOpen || undefined} aria-label="Workspace navigation"><div className="workspace-switch"><span className="workspace-symbol">S</span><div><strong>Servin’s workspace</strong><span>Personal · on this Mac</span></div><button className="icon-button" aria-label="Close workspace navigation" onClick={() => setSidebarOpen(false)}><X size={18} /></button></div>
      <nav className="main-nav"><button className={screen === 'canvas' ? 'active' : ''} onClick={() => { setScreen('canvas'); setSidebarOpen(false); }}><SquaresFour />Pipeline builder<span className="nav-shortcut">{pipeline.nodes.length}</span></button><button className={screen === 'runs' ? 'active' : ''} onClick={() => { setScreen('runs'); setSidebarOpen(false); }}><ClockCounterClockwise />Run history<span className="nav-shortcut">{history.length + piState.jobs.length}</span></button><button className={screen === 'providers' ? 'active' : ''} onClick={() => { setScreen('providers'); setSidebarOpen(false); }}><Plugs />Providers & models</button></nav>
      <div className="sidebar-section patterns-section"><div className="sidebar-section-heading"><h2>START WITH A PATTERN</h2><span className="pattern-total">{presetIds.length}</span></div>{groupedPresets.map(group => <details className="pattern-group" key={group.id} open={group.id === 'basics'}><summary><span>{group.label}</span><small>{group.ids.length}</small><CaretDown size={14} /></summary>{group.ids.map(kind => { const preset = presets[kind]; const Icon = presetIcons[kind]; return <button className="pattern-button" key={kind} title={preset.description} disabled={busy} onClick={() => usePreset(kind)}><Icon /><span><strong>{preset.title}</strong><small>{preset.summary} · {preset.nodes.length}{'\u00a0'}{preset.nodes.length === 1 ? 'node' : 'nodes'}</small></span><ArrowRight size={14} /></button>; })}</details>)}</div>
      <div className="sidebar-section saved-section"><div className="sidebar-section-heading"><h2>SAVED PIPELINES</h2><button className="icon-button" onClick={save} aria-label="Save current pipeline" disabled={saving || busy}><Plus size={15} /></button></div>{saved.length ? saved.map(item => <button className={`saved-pipeline ${item.id === pipeline.id ? 'active' : ''}`} key={item.id} disabled={busy} onClick={() => { changePipeline(item); setDirty(false); setSelectedId(item.outputNodeId); setScreen('canvas'); setSidebarOpen(false); }}><Graph size={15} /><span>{item.name}</span><small>{item.nodes.length}</small></button>) : <p className="sidebar-empty">Your saved stacks live here.<br />Build one, then save it.</p>}</div>
      <div className="sidebar-bottom"><ShieldCheck size={18} /><div><strong>Deliberately bounded.</strong><p>Studio: text artifacts only.<br />Pi: explicitly reviewed grants.</p></div></div>
    </aside>
    <main className="workspace">
      {screen === 'canvas' ? <>
        <div className="pipeline-bar"><div className="pipeline-title"><span className="breadcrumb">Workspace <span>/</span></span><input aria-label="Pipeline name" value={pipeline.name} disabled={busy} maxLength={80} onChange={event => changePipeline(previous => ({ ...previous, name: event.target.value }))} /><span className={`save-indicator ${dirty ? 'unsaved' : ''}`} title={dirty ? 'Unsaved changes' : 'Ready'} /></div><div className="pipeline-actions"><button className="icon-button" aria-label="Import pipeline JSON" title="Import JSON" disabled={busy} onClick={() => fileInput.current?.click()}><UploadSimple size={17} /></button><button className="icon-button" aria-label="Export pipeline JSON" title="Export JSON" onClick={() => downloadJson(`${pipeline.name.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase()}.json`, pipeline)}><DownloadSimple size={17} /></button><button className="button secondary small" disabled={busy || saving} onClick={save}>{saving ? <CircleNotch className="spin" size={15} /> : <FloppyDisk size={15} />}{dirty ? 'Save changes' : 'Save pipeline'}</button></div></div>
        <input type="file" ref={fileInput} className="hidden" accept=".json,application/json" onChange={event => { const file = event.target.files?.[0]; if (!file) return; if (file.size > 512 * 1024) { setError('Pipeline import is limited to 512 KiB.'); return; } void file.text().then(text => { const next = validatePipeline(JSON.parse(text)); next.id = `pipeline-${crypto.randomUUID()}`; changePipeline(next); setSelectedId(next.outputNodeId); setNotice('Pipeline imported. Review routes before running.'); }).catch(error => setError(error.message)); event.target.value = ''; }} />
        <div className="canvas-layout"><div className="editor-column"><div className="canvas-toolbar"><div className={`canvas-toolbar-left ${mapFullscreen.active && busy ? 'run-active' : ''}`}><span className="toolbar-label"><Graph size={17} />MOA map{mapFullscreen.active && busy && <button className="button danger small map-stop" aria-label="Stop run" disabled={starting} onClick={cancelRun}><Stop size={13} weight="fill" />Stop</button>}</span><span className="count-label">{pipeline.nodes.length} nodes<span>·</span>{pipeline.edges.length} connections</span></div><div className="canvas-toolbar-actions">
            <details ref={addNodeMenu} className="add-node-menu"><summary><Plus size={16} />Add node<CaretDown size={12} /></summary><div className="agent-palette" aria-label="Add a model node">{roles.map(role => { const Icon = roleIcons[role]; return <button key={role} title={`Add ${role} node`} aria-label={`Add ${role} node`} disabled={busy || pipeline.nodes.length >= 12} onClick={() => { addNode(role); if (addNodeMenu.current) addNodeMenu.current.open = false; }}><Icon size={17} /><span>{role[0].toUpperCase() + role.slice(1)}</span><Plus size={12} /></button>; })}</div></details>
            <button className="button ghost small auto-layout-button" title="Arrange nodes automatically" onClick={() => { try { changePipeline(layoutPipeline(pipeline)); setTimeout(() => void flow.fitView({ padding: 0.15, duration: 200 }), 50); } catch (error) { setError((error as Error).message); } }} disabled={busy}><GitBranch size={16} /><span>Auto-layout</span></button>
            <button className="button ghost small settings-toggle" aria-label={inspectorOpen ? 'Hide node settings' : 'Show node settings'} aria-expanded={inspectorOpen} aria-controls="node-settings" disabled={!selected} onClick={() => setInspectorOpen(!inspectorOpen)}><SlidersHorizontal size={16} /><span>Settings</span></button>
            <button className="button ghost small adviser-toggle" aria-label="Stack adviser" disabled={busy || loading} onClick={() => { if (addNodeMenu.current) addNodeMenu.current.open = false; setAdviser(true); }}><Scales size={16} /><span>Adviser</span></button>
            <button className="button ghost small pi-map-run" aria-label="Run in Pi from map" disabled={busy || loading} onClick={() => { piIntent.current ??= `pi-${crypto.randomUUID()}`; setPiOpen(true); }}><Plugs size={16} /><span>Pi</span></button>
            <button className="button secondary small fullscreen-toggle" data-map-fullscreen aria-label={mapFullscreen.active ? 'Exit full screen map' : 'Full screen map'} aria-pressed={mapFullscreen.active} onClick={() => { if (!mapFullscreen.active) setInspectorOpen(false); if (addNodeMenu.current) addNodeMenu.current.open = false; mapFullscreen.toggle(); }}>{mapFullscreen.active ? <ArrowsIn size={16} /> : <ArrowsOut size={16} />}<span>{mapFullscreen.active ? 'Exit full screen' : 'Full screen'}</span>{mapFullscreen.active && <kbd>Esc</kbd>}</button>
          </div></div>
          <div className="graph-region">
            <div className="graph-surface"><ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect} onNodeClick={(_, node) => { setSelectedId(node.id); setInspectorOpen(true); }} onPaneClick={() => setInspectorOpen(false)} nodesDraggable={!busy} nodesConnectable={!busy} edgesReconnectable={false} deleteKeyCode={busy ? null : ['Backspace', 'Delete']} fitView fitViewOptions={{ padding: 0.08, maxZoom: 1 }} minZoom={0.08} maxZoom={1.6} defaultEdgeOptions={{ type: 'smoothstep' }} colorMode="dark" proOptions={{ hideAttribution: false }} aria-label="Model pipeline visual editor">
              <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#34373b" /><Controls showInteractive={false} /><MiniMap style={{ width: 104, height: 66 }} pannable zoomable nodeColor={node => node.id === pipeline.outputNodeId ? '#d5b176' : '#555c62'} maskColor="rgba(17,18,19,0.65)" /></ReactFlow></div>
          </div>
          <section className={`task-composer ${taskOpen ? '' : 'collapsed'}`} aria-label="Task and run controls"><div className="composer-heading"><button className="task-toggle" aria-label={taskOpen ? 'Collapse task controls' : 'Expand task controls'} aria-expanded={taskOpen} aria-controls="task-controls" onClick={() => setTaskOpen(!taskOpen)}><CaretDown size={15} /><span>Task & run</span></button><span className="task-hint">{taskOpen ? 'Rehearsal is synthetic. Live runs need confirmation.' : prompt ? 'Task kept · expand to edit' : 'Add a task when your map is ready'}</span><div className="run-buttons">{busy ? <button className="button danger" disabled={starting} onClick={cancelRun}><Stop weight="fill" size={15} />Stop run</button> : <><button className="button secondary" disabled={loading} onClick={() => void launch('rehearsal')}><Play size={15} />Rehearse</button><button className="button secondary" disabled={loading} onClick={requestLive}><Play weight="fill" size={15} />Run live</button><button className="button primary" disabled={loading} onClick={() => { piIntent.current ??= `pi-${crypto.randomUUID()}`; setPiOpen(true); }}><ArrowRight size={15} />Run in Pi</button></>}</div></div>
            <div id="task-controls" hidden={!taskOpen}><label className="sr-only" htmlFor="task-input">Give your stack a task</label><textarea id="task-input" dir="auto" rows={2} maxLength={20000} disabled={busy} value={prompt} onChange={event => setPrompt(event.target.value)} placeholder="Describe the goal, constraints and desired output for this stack…" />
              <div className="composer-bottom"><details className="run-options"><summary>Run limits<span>{pipeline.limits.maxCalls} calls · {pipeline.limits.concurrency} parallel · {pipeline.limits.timeoutSeconds / 60} min</span><CaretDown size={12} /></summary><div className="run-limits"><label title="Maximum total provider calls">Calls<input aria-label="Total call limit" type="number" min={pipeline.nodes.length} max={40} disabled={busy} value={pipeline.limits.maxCalls} onChange={event => changePipeline(previous => ({ ...previous, limits: { ...previous.limits, maxCalls: Number(event.target.value) } }))} /></label><label title="Maximum parallel model nodes">Parallel<select aria-label="Parallel node limit" value={pipeline.limits.concurrency} disabled={busy} onChange={event => changePipeline(previous => ({ ...previous, limits: { ...previous.limits, concurrency: Number(event.target.value) } }))}>{[1, 2, 3].map(count => <option key={count}>{count}</option>)}</select></label><label title="Whole-run deadline">Deadline<select aria-label="Run deadline" value={pipeline.limits.timeoutSeconds} disabled={busy} onChange={event => changePipeline(previous => ({ ...previous, limits: { ...previous.limits, timeoutSeconds: Number(event.target.value) } }))}>{[60, 180, 300, 600, 900].map(seconds => <option key={seconds} value={seconds}>{seconds / 60} min</option>)}</select></label></div></details><span className="task-count">{prompt.length.toLocaleString()} / 20,000</span></div>
            </div>
          </section>
          {piJob ? <PiResults job={piJob} selectedId={selectedId} expanded={expanded} onExpand={() => setExpanded(!expanded)} onExport={() => downloadJson(`pi-team-${piJob.id}.json`, piJob)} /> : run && <RunPanel run={run} selectedId={selectedId} streamText={streamText} expanded={expanded} onExpand={() => setExpanded(!expanded)} />}
        </div>{inspectorOpen && <Inspector node={selected} catalog={catalog} output={selectedId === pipeline.outputNodeId} readOnly={busy} candidates={pipeline.nodes} upstream={pipeline.edges.filter(edge => edge.target === selectedId).map(edge => edge.source)} onToggleInput={sourceId => { if (pipeline.edges.some(edge => edge.source === sourceId && edge.target === selectedId)) changePipeline(previous => ({ ...previous, edges: previous.edges.filter(edge => !(edge.source === sourceId && edge.target === selectedId)) })); else onConnect({ source: sourceId, target: selectedId, sourceHandle: null, targetHandle: null }); }} onChange={updateNode} onModelPicker={() => setPicker(true)} onClose={() => setInspectorOpen(false)} onOutput={() => { if (pipeline.edges.some(edge => edge.source === selectedId)) { setError('Remove this node’s outgoing connections before making it the final output.'); return; } changePipeline(previous => ({ ...previous, outputNodeId: selectedId })); }} onDelete={() => { if (pipeline.nodes.length < 2) { setError('Keep at least one node.'); return; } changePipeline(previous => { const remaining = previous.nodes.filter(node => node.id !== selectedId); return { ...previous, nodes: remaining, edges: previous.edges.filter(edge => edge.source !== selectedId && edge.target !== selectedId), outputNodeId: selectedId === previous.outputNodeId ? remaining.at(-1)!.id : previous.outputNodeId }; }); setSelectedId(''); setInspectorOpen(false); }} />}</div>
      </> : screen === 'runs' ? <section className="page-view"><div className="page-heading"><div><h1>Run history</h1><p>Every route, output and reported token. Saved on this Mac.</p></div><button className="button secondary" onClick={() => { void api<RunSummary[]>('/runs').then(setHistory).catch(error => setError(error.message)); void api<PiState>('/pi/state').then(setPiState).catch(error => setError(error.message)); }}><ArrowCounterClockwise size={16} />Refresh</button></div>{piState.jobs.length > 0 && <><h2>Native Pi teams</h2><div className="history-table">{piState.jobs.map(job => <button className="history-row" key={job.id} disabled={busy && job.id !== piJob?.id && !['queued', 'running', 'stopping'].includes(job.status)} onClick={() => void openPiJob(job.id)}><strong>{job.name}</strong><span>Pi CLI</span><span className={`run-status ${job.status}`}>{job.status}</span><span>{new Date(job.createdAt).toLocaleString()}</span><span>Inspect<ArrowRight size={15} /></span></button>)}</div><h2>Studio text-artifact runs</h2></>}{history.length ? <div className="history-table"><div className="history-row table-heading"><span>Pipeline</span><span>Mode</span><span>Status</span><span>Started</span><span>Calls</span></div>{history.map(item => <button className="history-row" key={item.id} disabled={busy && item.id !== run?.id} onClick={() => void openHistory(item.id)}><strong>{item.pipelineName}</strong><span>{item.mode}</span><span className={`run-status ${item.status}`}>{item.status}</span><span>{new Date(item.startedAt).toLocaleString()}</span><span>{item.calls}<ArrowRight size={15} /></span></button>)}</div> : piState.jobs.length ? null : <div className="page-empty"><ClockCounterClockwise size={36} /><h2>A clean slate.</h2><p>Your first run will appear here with its configuration and evidence.</p><button className="button primary" onClick={() => setScreen('canvas')}>Build a pipeline<ArrowRight size={16} /></button></div>}</section> : <section className="page-view"><div className="page-heading"><div><h1>Your model connections</h1><p>Shared with Pi. Choose any configured route in the canvas.</p></div><button className="button secondary" onClick={() => void api<Catalog>('/catalog').then(next => { setCatalog(next); setNotice('Catalog reloaded from local Pi configuration.'); }).catch(error => setError(error.message))}><ArrowCounterClockwise size={16} />Reload catalog</button></div><div className="provider-summary"><Plugs size={24} /><div><strong>{configuredProviders.length} configured providers · {configuredModels.length} model routes</strong><p>Credentials stay on the server. Catalog availability is not a live connection test.</p></div></div><label className="provider-search"><span>Find a model</span><input value={providerQuery} onChange={event => setProviderQuery(event.target.value)} placeholder="Search provider or model name…" /></label><div className="provider-list">{configuredProviders.filter(provider => `${provider.id} ${catalog.models.filter(model => model.provider === provider.id).map(model => model.name).join(' ')}`.toLowerCase().includes(providerQuery.toLowerCase())).map(provider => <details key={provider.id} open={!!providerQuery}><summary><span className="provider-initial">{provider.id.slice(0, 2).toUpperCase()}</span><strong>{provider.id}</strong><span>{provider.count} models</span><span className="configured-label"><Check size={13} />Configured</span><CaretDown size={15} /></summary><div className="provider-models">{catalog.models.filter(model => model.provider === provider.id && `${model.name} ${model.id}`.toLowerCase().includes(providerQuery.toLowerCase())).map(model => <div key={model.id}><span><strong>{model.name}</strong><small>{model.id}</small></span><span>{Math.round(model.contextWindow / 1000)}k context</span><span>{model.price ? `$${model.price.input} / $${model.price.output}` : 'Price unknown'}</span></div>)}</div></details>)}</div><p className="provider-help">To add a provider, configure it in Pi’s local <code>models.json</code> or sign in with <code>pi /login</code>, then reload this catalog. This studio does not rewrite global credentials or defaults.</p></section>}
      {error && <div className="notification error" role="alert"><WarningCircle /><span>{error}</span><button className="icon-button" onClick={() => setError('')} aria-label="Dismiss error"><X size={16} /></button></div>}
      {notice && !error && <div className="notification" role="status"><Check /><span>{notice}</span><button className="icon-button" onClick={() => setNotice('')} aria-label="Dismiss notice"><X size={16} /></button></div>}
      {catalog.warning && <div className="catalog-warning" role="alert">Catalog warning: {catalog.warning}</div>}
    </main>
    <footer className="app-footer"><span><span className="state-dot" />Local session<span className="footer-separator">/</span>Pi model runtime</span><span>{piJob ? `Pi team · ${piJob.status}` : piState.jobs.some(job => ['queued', 'running', 'stopping'].includes(job.status)) ? 'Pi team active · inspect Run history · draft preserved' : run ? `${run.mode} · ${run.status}` : 'No model requests before explicit run approval'}<span className="footer-separator">/</span><span className="footer-shortcuts">Drag to arrange · Scroll to zoom</span></span></footer>
    {picker && selected && <ModelPicker catalog={catalog} provider={selected.provider} current={selected.model} onChoose={chooseModel} onClose={() => setPicker(false)} />}
    {adviser && <StackAdviser pipeline={pipeline} catalog={catalog} prompt={prompt} busy={busy} onClose={() => setAdviser(false)} onApply={(next, replace) => { if (busy) return; if (replace) next.id = `pipeline-${crypto.randomUUID()}`; changePipeline(next); setSelectedId(next.outputNodeId); setAdviser(false); setInspectorOpen(false); setNotice('Suggested stack applied without running it. Review the routes, then save or rehearse.'); setTimeout(() => void flow.fitView({ padding: 0.08, duration: 200 }), 60); }} />}
    {piOpen && <PiConnection pipeline={pipeline} prompt={prompt} catalog={catalog} state={piState} submissionId={piIntent.current!} onClose={() => setPiOpen(false)} onSubmit={async input => { setStarting(true); piIntent.current = input.id; try { const job = await api<PiJob>('/pi/jobs', { ...input, pipeline: validatePipeline(pipeline), prompt }); setPiJob(job); setRun(undefined); setPiOpen(false); setExpanded(true); setTaskOpen(true); setInspectorOpen(false); setSelectedId(job.manifest.pipeline.outputNodeId); setScreen('canvas'); piIntent.current = undefined; } finally { setStarting(false); } }} />}
    {confirm && <RunConfirmation pipeline={pipeline} catalog={catalog} onConfirm={() => launch('live')} onClose={() => setConfirm(false)} />}
    {loading && <div className="loading-overlay" role="status"><span className="brand-mark"><Graph size={24} /></span><strong>Opening your workspace</strong><span>Reading the local Pi model catalog…</span></div>}
  </div>;
}
