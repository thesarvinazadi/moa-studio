import { validatePipeline } from './graph.js';
import { createPreset } from './presets.js';
import { rolePrompts, type CatalogModel, type Pipeline } from './types.js';

export interface QuotaWindow { id: 'primary' | 'secondary'; usedPercent: number; remainingPercent: number; seconds: number; resetAt: number }
export interface QuotaSnapshot { plan: string; checkedAt: string; allowed: boolean; windows: QuotaWindow[]; additionalLimits: boolean }
export interface AdviserPreferences { anchor: string; value: string; outputTokens: number; weights: Record<string, number> }
export interface SubscriptionState { snapshot: QuotaSnapshot | null; preferences: AdviserPreferences; modelIds?: string[]; modelCacheAt?: string; error?: string }
export interface Workload { minCalls: number; maxCalls: number; inputEstimate: number; outputCapacity: number; weightedScore: number | null }
export interface StackAdvice { id: 'current' | 'direct' | 'chain' | 'moa'; title: string; description: string; pipeline: Pipeline; workload: Workload }

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const modelId = (value: unknown): value is string => typeof value === 'string' && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
export function normalizePreferences(input: unknown): AdviserPreferences {
  if (!object(input)) throw new Error('Invalid adviser preferences.');
  const anchor = input.anchor ?? ''; const value = input.value ?? ''; const outputTokens = input.outputTokens ?? 2048; const weights = input.weights ?? {};
  if (!modelId(anchor) || !modelId(value) || !Number.isInteger(outputTokens) || Number(outputTokens) < 256 || Number(outputTokens) > 8192 || !object(weights) || Object.keys(weights).length > 100) throw new Error('Choose model IDs, 256–8192 output tokens and valid relative weights.');
  for (const [id, weight] of Object.entries(weights)) if (!modelId(id) || !id || typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0 || weight > 1000) throw new Error('Relative weights must be greater than zero and at most 1000. Leave unknown weights blank.');
  return { anchor, value, outputTokens: Number(outputTokens), weights: Object.fromEntries(Object.entries(weights)) as Record<string, number> };
}
export function quotaIsFresh(snapshot: QuotaSnapshot | null, now = Date.now()): boolean {
  if (!snapshot) return false;
  const age = now - Date.parse(snapshot.checkedAt);
  return age >= -30000 && age <= 300000 && snapshot.windows.length > 0 && snapshot.windows.every(window => window.resetAt * 1000 > now);
}
export function projectWorkload(pipeline: Pipeline, prompt: string, weights: Record<string, number>): Workload {
  let inputEstimate = 0; let outputCapacity = 0; let weightedScore: number | null = 0;
  for (const node of pipeline.nodes) {
    const upstream = pipeline.edges.filter(edge => edge.target === node.id).map(edge => pipeline.nodes.find(parent => parent.id === edge.source)!.maxTokens);
    const input = Math.ceil((prompt.length + node.instructions.length + rolePrompts[node.role].length + 600) / 3) + upstream.reduce((total, tokens) => total + tokens, 0);
    inputEstimate += input; outputCapacity += node.maxTokens;
    const weight = Object.hasOwn(weights, node.model) ? weights[node.model] : undefined;
    if (node.provider !== 'gapgpt' || typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) weightedScore = null;
    else if (weightedScore !== null) weightedScore += (input + node.maxTokens) * weight;
  }
  return { minCalls: pipeline.nodes.length, maxCalls: Math.min(pipeline.limits.maxCalls, pipeline.nodes.reduce((total, node) => total + node.maxTurns, 0)), inputEstimate, outputCapacity, weightedScore: weightedScore === null ? null : Math.round(weightedScore) };
}

export function adviseStacks(source: Pipeline, catalog: CatalogModel[], preferences: AdviserPreferences, prompt: string, subscriptionModels?: string[]): { plans: StackAdvice[]; anchor: string; value: string; warnings: string[] } {
  const pool = catalog.filter(model => model.configured && model.provider === 'gapgpt' && (!subscriptionModels || subscriptionModels.includes(model.id)) && model.maxTokens >= 256 && model.contextWindow > 4096 && model.thinking.length);
  const warnings: string[] = [];
  if (!pool.length) return { plans: [], anchor: '', value: '', warnings: ['No configured GapGPT route matches the cached subscription catalog and minimum output/context budget. Configure it in Pi, then refresh the catalog. No other provider was substituted.'] };
  const output = source.nodes.find(node => node.id === source.outputNodeId);
  const anchor = pool.find(model => model.id === preferences.anchor) ?? pool.find(model => model.id === output?.model) ?? pool.find(model => /gpt-6\.1-sol|opus/i.test(model.id)) ?? pool[0];
  const weighted = pool.filter(model => Object.hasOwn(preferences.weights, model.id)).sort((left, right) => preferences.weights[left.id] - preferences.weights[right.id]);
  const value = pool.find(model => model.id === preferences.value) ?? weighted[0] ?? pool.find(model => /flash|mini|haiku|deepseek|kimi|glm|qwen/i.test(model.id)) ?? anchor;
  if (preferences.anchor && !pool.some(model => model.id === preferences.anchor) || preferences.value && !pool.some(model => model.id === preferences.value)) warnings.push('A saved model is unavailable. The preview shows new candidates; nothing has been applied.');
  const route = (pipeline: Pipeline, preserveOutput = true): Pipeline => validatePipeline({ ...pipeline, nodes: pipeline.nodes.map(node => {
    const model = node.id === pipeline.outputNodeId || node.role === 'planner' ? anchor : value;
    const lowThinking = node.thinking === 'off' && model.thinking.includes('off') ? 'off' : model.thinking.includes('low') ? 'low' : model.thinking.includes('off') ? 'off' : model.thinking[0];
    const maxTokens = Math.min(preserveOutput ? node.maxTokens : preferences.outputTokens, preferences.outputTokens, model.maxTokens, Math.max(256, model.contextWindow - 4096));
    if (prompt.length + node.instructions.length + rolePrompts[node.role].length + 600 > Math.min(200000, model.contextWindow - maxTokens - 2048)) throw new Error('Selected context is too small.');
    return { ...node, provider: model.provider, model: model.id, thinking: lowThinking, maxTokens };
  }) });
  const plans: StackAdvice[] = [];
  try {
    const pipeline = route(validatePipeline(source));
    plans.push({ id: 'current', title: 'Keep my graph', description: 'Anchor on planning/final output; value candidate elsewhere. Keep all connections, tools, instructions and positions. Output limits can shrink; call ceilings stay unchanged.', pipeline, workload: projectWorkload(pipeline, prompt, preferences.weights) });
  } catch { warnings.push('The current graph is invalid or cannot fit these model/context limits. Other alternatives may still be available; your graph has not changed.'); }
  for (const definition of [
    { id: 'direct', title: 'Minimum calls', description: 'One anchor request. No independent review or artifacts. Lowest call count, not a guarantee of the lowest quota use or adequate quality.' },
    { id: 'chain', title: 'Draft, review, finish', description: 'Value draft → value critique → anchor final answer. One bounded review, not executing workers or independent verification.' },
    { id: 'moa', title: 'Multiple perspectives', description: 'Three value-model perspectives → anchor synthesis. More duplicated task/context; no evidence that consensus improves accuracy.' },
  ] as const) {
    try {
      const pipeline = route(createPreset(definition.id, pool), false);
      plans.push({ ...definition, pipeline, workload: projectWorkload(pipeline, prompt, preferences.weights) });
    } catch { warnings.push(`${definition.title} cannot fit the selected model/context limits. Shorten the task or choose a larger context.`); }
  }
  return { plans, anchor: anchor.id, value: value.id, warnings };
}
