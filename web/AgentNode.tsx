import { memo } from 'react';
import { Handle, Position, type NodeProps, type Node } from '@xyflow/react';
import { Brain, ChatCircleText, Code, ShieldCheck, Stack, CheckCircle, CircleNotch, WarningCircle, ArrowDown } from '@phosphor-icons/react';
import type { Role, NodeStatus } from '../shared/types.js';

export const roleIcons = { planner: Brain, advisor: ChatCircleText, worker: Code, critic: ShieldCheck, aggregator: Stack };
export interface AgentData extends Record<string, unknown> {
  label: string; role: Role; provider: string; model: string; final: boolean;
  status?: NodeStatus; thinking: string; tools: boolean; toolLabel?: string; dim: boolean;
}
export type AgentFlowNode = Node<AgentData, 'agent'>;

export const AgentNode = memo(function AgentNode({ data, selected }: NodeProps<AgentFlowNode>) {
  const Icon = roleIcons[data.role];
  return <div className={`agent-node ${selected ? 'selected' : ''} ${data.status ?? ''} ${data.dim ? 'dim' : ''}`}>
    <Handle type="target" position={Position.Top} aria-label="Input connection" />
    <div className="agent-node-top"><span className={`role-icon ${data.role}`}><Icon size={18} /></span><span className="role-label">{data.role}</span>{data.final && <span className="final-badge">OUTPUT</span>}
      <span className="node-state">{data.status === 'running' ? <CircleNotch className="spin" size={16} /> : data.status === 'succeeded' ? <CheckCircle size={16} /> : data.status === 'failed' ? <WarningCircle size={16} /> : <span className="state-dot" />}</span>
    </div>
    <strong className="agent-label">{data.label}</strong>
    <div className="agent-model">{data.model || 'Select a model'}</div>
    <div className="agent-meta"><span>{data.provider || 'No provider'}</span><span>{data.status && data.status !== 'waiting' ? data.status : data.toolLabel ?? (data.tools ? 'Artifact tools' : `${data.thinking} reasoning`)}</span></div>
    {data.final ? <span className="output-port"><ArrowDown size={11} /></span> : <Handle type="source" position={Position.Bottom} aria-label="Output connection" />}
  </div>;
});
