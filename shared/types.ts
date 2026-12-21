export type Role = 'planner' | 'advisor' | 'worker' | 'critic' | 'aggregator';
export type Thinking = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export type NodeStatus = 'waiting' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped';
export interface PipelineNode {
  id: string;
  label: string;
  role: Role;
  provider: string;
  model: string;
  thinking: Thinking;
  instructions: string;
  maxTokens: number;
  maxTurns: number;
  tools: 'none' | 'artifacts';
  position: { x: number; y: number };
}
export interface PipelineEdge { id: string; source: string; target: string }
export interface Pipeline {
  id: string;
  name: string;
  description: string;
  nodes: PipelineNode[];
  edges: PipelineEdge[];
  outputNodeId: string;
  limits: { maxCalls: number; concurrency: number; timeoutSeconds: number };
}
export interface CatalogModel {
  id: string;
  provider: string;
  name: string;
  api: string;
  contextWindow: number;
  maxTokens: number;
  thinking: Thinking[];
  price: { input: number; output: number } | null;
  configured: boolean;
}
export interface Catalog {
  models: CatalogModel[];
  providers: { id: string; name: string; configured: boolean; count: number }[];
  warning?: string;
}
export interface UsageRecord {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  estimatedCost: number | null;
}
export interface Artifact { nodeId: string; path: string; bytes: number }
export interface NodeResult {
  id: string;
  status: NodeStatus;
  text: string;
  calls: number;
  usage: UsageRecord;
  startedAt?: string;
  endedAt?: string;
  error?: string;
  responseModel?: string;
  activities: string[];
}
export interface RunEvent { seq: number; at: string; type: string; nodeId?: string; message: string }
export interface RunRecord {
  id: string;
  pipeline: Pipeline;
  prompt: string;
  mode: 'live' | 'rehearsal';
  status: RunStatus;
  startedAt: string;
  endedAt?: string;
  error?: string;
  calls: number;
  nodes: Record<string, NodeResult>;
  events: RunEvent[];
  artifacts: Artifact[];
}
export interface RunSummary {
  id: string;
  pipelineName: string;
  status: RunStatus;
  mode: 'live' | 'rehearsal';
  startedAt: string;
  calls: number;
}
export const roles: Role[] = ['planner', 'advisor', 'worker', 'critic', 'aggregator'];
export const rolePrompts: Record<Role, string> = {
  planner: 'Define the objective, approach, bounded work, constraints, acceptance checks and when to escalate. Do not claim implementation.',
  advisor: 'Propose an independent approach. Name assumptions, risks and evidence. Do not invent facts or claim that you executed tools.',
  worker: 'Execute the bounded plan using the provided context and available artifact tools. Return deliverables, checks actually performed and unresolved issues. Do not claim code ran when it did not.',
  critic: 'Inspect upstream outputs against the original objective. Separate verified checks from model opinion. Identify material errors, missing evidence and unresolved decisions.',
  aggregator: 'Synthesize the supplied outputs into a clear final deliverable. Resolve disagreements explicitly and preserve uncertainties. Agreement is not verification. Do not claim tests passed without evidence.',
};
export function emptyUsage(): UsageRecord {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, estimatedCost: null };
}
export function summarizeRun(run: RunRecord): RunSummary {
  return { id: run.id, pipelineName: run.pipeline.name, status: run.status, mode: run.mode, startedAt: run.startedAt, calls: run.calls };
}
