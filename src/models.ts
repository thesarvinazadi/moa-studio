import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { getSupportedThinkingLevels, type Model, type Api, type Tool } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import type { Catalog, Pipeline, UsageRecord } from '../shared/types.js';
import type { GenerateRequest, ModelAdapter, ModelReply } from './runner.js';

const pathParameter = Type.String({ maxLength: 160, description: 'Relative artifact path, for example answer.md. No absolute paths or parent segments.' });
const tools: Tool[] = [
  { name: 'list_artifacts', description: 'List text artifacts in your own node folder. No external files are available.', parameters: Type.Object({}) },
  { name: 'write_artifact', description: 'Create or replace a text artifact in your node folder. Maximum 128 KiB/file, 1 MiB total. This does not execute the file.', parameters: Type.Object({ path: pathParameter, content: Type.String({ maxLength: 131072 }) }) },
  { name: 'read_artifact', description: 'Read a text artifact in your own node folder.', parameters: Type.Object({ path: pathParameter }) },
  { name: 'check_artifact', description: 'Check JSON syntax or exact text presence. Does NOT run code, tests or a shell.', parameters: Type.Object({ path: pathParameter, mode: Type.Union([Type.Literal('json'), Type.Literal('contains')]), expected: Type.Optional(Type.String({ maxLength: 8000 })) }) },
];
const safeError = (message: string) => message
  .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}/g, '[redacted]')
  .replace(/\bsk-[\w-]{8,}/g, '[redacted]')
  .replace(/(Bearer\s+)[\w.-]+/gi, '$1[redacted]')
  .replace(/([?&](?:key|token|api_key)=)[^\s&]+/gi, '$1[redacted]')
  .slice(0, 700);

export function hasPrice(model: Pick<Model<Api>, 'cost'>): boolean {
  return !!model.cost && [model.cost.input, model.cost.output].every(value => Number.isFinite(value) && value >= 0) && (model.cost.input > 0 || model.cost.output > 0);
}

export class PiModels implements ModelAdapter {
  private runtime!: ModelRuntime;
  private mtime = 0;
  private refresh?: Promise<void>;
  constructor(readonly agentDirectory = process.env.PI_AGENT_DIR ?? join(homedir(), '.pi', 'agent')) {}
  async initialize() {
    this.runtime = await ModelRuntime.create({ authPath: join(this.agentDirectory, 'auth.json'), modelsPath: join(this.agentDirectory, 'models.json'), allowModelNetwork: false, refreshOnCreate: false });
    this.mtime = (await stat(join(this.agentDirectory, 'models.json')).catch(() => ({ mtimeMs: 0 }))).mtimeMs;
  }
  async catalog(): Promise<Catalog> {
    const mtime = (await stat(join(this.agentDirectory, 'models.json')).catch(() => ({ mtimeMs: 0 }))).mtimeMs;
    if (mtime !== this.mtime) {
      if (!this.refresh) this.refresh = this.runtime.refresh({ allowNetwork: false }).then(() => { this.mtime = mtime; }).finally(() => { this.refresh = undefined; });
      await this.refresh;
    }
    const models = this.runtime.getModels().map(model => ({
      id: model.id, provider: model.provider, name: model.name, api: model.api,
      contextWindow: model.contextWindow, maxTokens: model.maxTokens,
      thinking: getSupportedThinkingLevels(model),
      price: hasPrice(model) ? { input: model.cost.input, output: model.cost.output } : null,
      configured: this.runtime.getProviderAuthStatus(model.provider).configured,
    })).sort((left, right) => Number(right.configured) - Number(left.configured) || left.provider.localeCompare(right.provider) || left.name.localeCompare(right.name));
    const providerIds = [...new Set(models.map(model => model.provider))];
    const providers = providerIds.map(id => ({ id, name: this.runtime.getProvider(id)?.name ?? id, configured: models.some(model => model.provider === id && model.configured), count: models.filter(model => model.provider === id).length }));
    return { models, providers, warning: this.runtime.getError() ? safeError(this.runtime.getError()!) : undefined };
  }
  async validate(pipeline: Pipeline) {
    const catalog = await this.catalog();
    for (const node of pipeline.nodes) {
      const model = catalog.models.find(model => model.provider === node.provider && model.id === node.model);
      if (!model) throw new Error(`${node.label}: choose a model from the catalog.`);
      if (!model.configured) throw new Error(`${node.label}: provider credentials are not configured in Pi.`);
      if (!model.thinking.includes(node.thinking)) throw new Error(`${node.label}: unsupported reasoning level for this model.`);
      if (node.maxTokens > model.maxTokens) throw new Error(`${node.label}: output limit exceeds this model's ${model.maxTokens}-token maximum.`);
    }
  }
  async generate(request: GenerateRequest): Promise<ModelReply> {
    const model = this.runtime.getModel(request.node.provider, request.node.model);
    if (!model) throw new Error('Selected model is no longer in the catalog. No fallback was used.');
    request.signal.throwIfAborted();
    const context = { systemPrompt: request.system, messages: request.messages, ...(request.node.tools === 'artifacts' ? { tools } : {}) };
    const serializedLength = JSON.stringify(context).length;
    if (serializedLength > Math.min(200000, Math.max(0, model.contextWindow - request.node.maxTokens - 2048))) throw new Error('Context exceeds the conservative model input allowance. Shorten the task or upstream outputs.');
    try {
      const stream = this.runtime.streamSimple(model, context, {
        signal: request.signal, maxTokens: request.node.maxTokens,
        ...(request.node.thinking === 'off' ? {} : { reasoning: request.node.thinking }),
        maxRetries: 0, timeoutMs: 120000, transport: 'sse',
      });
      for await (const event of stream) if (event.type === 'text_delta') request.onDelta(event.delta);
      const reply = await stream.result();
      const usage: UsageRecord = {
        input: reply.usage.input, output: reply.usage.output, cacheRead: reply.usage.cacheRead,
        cacheWrite: reply.usage.cacheWrite, totalTokens: reply.usage.totalTokens,
        estimatedCost: hasPrice(model) ? reply.usage.cost.total : null,
      };
      return {
        text: reply.content.filter(part => part.type === 'text').map(part => part.text).join('\n'),
        toolCalls: reply.content.filter(part => part.type === 'toolCall').map(part => ({ id: part.id, name: part.name, arguments: part.arguments as Record<string, unknown> })),
        stopReason: reply.stopReason, error: reply.errorMessage ? safeError(reply.errorMessage) : undefined, message: reply, responseModel: reply.responseModel, usage,
      };
    } catch (error) { throw new Error(safeError(error instanceof Error ? error.message : 'Provider request failed.')); }
  }
}
