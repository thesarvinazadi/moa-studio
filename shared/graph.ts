import { roles, type Pipeline, type PipelineNode } from './types.js';

export const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value);
const thinking = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max: number, min = 0): value is string => typeof value === 'string' && value.trim().length >= min && value.length <= max;
const integer = (value: unknown, min: number, max: number): value is number => Number.isInteger(value) && Number(value) >= min && Number(value) <= max;

export function validatePipeline(input: unknown): Pipeline {
  if (!object(input) || !validId(input.id)) throw new Error('A valid pipeline ID is required.');
  if (!text(input.name, 80, 1) || !text(input.description, 400)) throw new Error('Name must be 1–80 characters and description at most 400.');
  if (!Array.isArray(input.nodes) || input.nodes.length < 1 || input.nodes.length > 12) throw new Error('Use between 1 and 12 model nodes.');
  if (!Array.isArray(input.edges) || input.edges.length > 40) throw new Error('Use at most 40 connections.');
  const ids = new Set<string>();
  const nodes: PipelineNode[] = input.nodes.map((node: unknown) => {
    if (!object(node) || !validId(node.id) || ids.has(node.id)) throw new Error('Node IDs must be valid and unique.');
    ids.add(node.id);
    if (!text(node.label, 60, 1) || !roles.includes(node.role as PipelineNode['role'])) throw new Error('Each node needs a label and a supported role.');
    if (!text(node.provider, 120) || !text(node.model, 256) || !text(node.instructions, 8000)) throw new Error('Provider, model or instruction length is invalid.');
    if (!thinking.includes(String(node.thinking))) throw new Error('Unsupported reasoning level.');
    if (!integer(node.maxTokens, 256, 8192) || !integer(node.maxTurns, 1, 4)) throw new Error('Use 256–8192 output tokens and 1–4 calls per node.');
    if (node.tools !== 'none' && node.tools !== 'artifacts') throw new Error('Unsupported tool policy.');
    if (node.tools === 'artifacts' && node.role !== 'worker') throw new Error('Only worker nodes can use artifact tools.');
    if (!object(node.position) || !Number.isFinite(node.position.x) || !Number.isFinite(node.position.y) || Math.abs(Number(node.position.x)) > 20000 || Math.abs(Number(node.position.y)) > 20000) throw new Error('Node position is invalid.');
    return {
      id: node.id, label: node.label, role: node.role as PipelineNode['role'], provider: node.provider,
      model: node.model, thinking: node.thinking as PipelineNode['thinking'], instructions: node.instructions,
      maxTokens: node.maxTokens, maxTurns: node.maxTurns, tools: node.tools,
      position: { x: Number(node.position.x), y: Number(node.position.y) },
    };
  });
  const edgeIds = new Set<string>();
  const pairs = new Set<string>();
  const edges = input.edges.map((edge: unknown) => {
    if (!object(edge) || !validId(edge.id) || edgeIds.has(edge.id)) throw new Error('Connection IDs must be valid and unique.');
    if (typeof edge.source !== 'string' || typeof edge.target !== 'string' || !ids.has(edge.source) || !ids.has(edge.target) || edge.source === edge.target) throw new Error('Connections must join two different existing nodes.');
    const pair = `${edge.source}:${edge.target}`;
    if (pairs.has(pair)) throw new Error('Duplicate connection.');
    edgeIds.add(edge.id); pairs.add(pair);
    return { id: edge.id, source: edge.source, target: edge.target };
  });
  if (typeof input.outputNodeId !== 'string' || !ids.has(input.outputNodeId)) throw new Error('Choose a final output node.');
  if (edges.some(edge => edge.source === input.outputNodeId)) throw new Error('The final output node cannot have outgoing connections.');
  if (!object(input.limits) || !integer(input.limits.maxCalls, nodes.length, 40) || !integer(input.limits.concurrency, 1, 3) || !integer(input.limits.timeoutSeconds, 30, 900)) throw new Error('Limits: at least one call per node, at most 40 calls, 1–3 parallel nodes, 30–900 seconds.');
  const pipeline: Pipeline = {
    id: input.id, name: input.name.trim(), description: input.description, nodes, edges, outputNodeId: input.outputNodeId,
    limits: { maxCalls: input.limits.maxCalls, concurrency: input.limits.concurrency, timeoutSeconds: input.limits.timeoutSeconds },
  };
  topologicalLayers(pipeline);
  const ancestors = new Set<string>([pipeline.outputNodeId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of edges) if (ancestors.has(edge.target) && !ancestors.has(edge.source)) { ancestors.add(edge.source); changed = true; }
  }
  if (ancestors.size !== nodes.length) throw new Error('Every node must feed the final output. Connect or remove unused nodes.');
  return pipeline;
}

export function topologicalLayers(pipeline: Pick<Pipeline, 'nodes' | 'edges'>): string[][] {
  const remaining = new Set(pipeline.nodes.map(node => node.id));
  const done = new Set<string>();
  const layers: string[][] = [];
  while (remaining.size) {
    const layer = [...remaining].filter(id => pipeline.edges.filter(edge => edge.target === id).every(edge => done.has(edge.source)));
    if (!layer.length) throw new Error('Cycle detected. Pipelines must flow in one direction.');
    layers.push(layer);
    for (const id of layer) { remaining.delete(id); done.add(id); }
  }
  return layers;
}

export function layoutPipeline(pipeline: Pipeline): Pipeline {
  const layers = topologicalLayers(pipeline);
  const columns = Math.max(1, ...layers.map(layer => layer.length));
  const positions = new Map(layers.flatMap((layer, row) => layer.map((id, column) => [id, { x: 80 + column * 300 + (columns - layer.length) * 150, y: 64 + row * 244 }] as const)));
  return { ...pipeline, nodes: pipeline.nodes.map(node => ({ ...node, position: positions.get(node.id)! })) };
}
