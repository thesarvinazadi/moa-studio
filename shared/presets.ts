import { layoutPipeline } from './graph.js';
import { rolePrompts, type CatalogModel, type Pipeline, type PipelineNode, type Role } from './types.js';

export function newNode(role: Role, index: number, models: CatalogModel[] = []): PipelineNode {
  const configured = models.filter(model => model.configured);
  const preferred = role === 'worker'
    ? configured.find(model => /flash|mini|haiku|cheap/i.test(model.id))
    : configured.find(model => model.provider === 'agentrouter-sol') ?? configured.find(model => /opus/i.test(model.id));
  const model = preferred ?? configured[0];
  return {
    id: `node-${index}`, label: `${role[0].toUpperCase()}${role.slice(1)}`, role,
    provider: model?.provider ?? '', model: model?.id ?? '',
    thinking: model?.thinking.includes('low') ? 'low' : model?.thinking[0] ?? 'off',
    instructions: rolePrompts[role], maxTokens: 2048, maxTurns: role === 'worker' ? 3 : 1,
    tools: role === 'worker' ? 'artifacts' : 'none', position: { x: 100 + index * 60, y: 100 + index * 40 },
  };
}

export const presetGroups = [
  { id: 'basics', label: 'Foundations' },
  { id: 'compare', label: 'Compare & decide' },
  { id: 'create', label: 'Create & refine' },
] as const;

interface PresetDefinition {
  title: string;
  name: string;
  summary: string;
  description: string;
  group: typeof presetGroups[number]['id'];
  nodes: { role: Role; label: string; instructions: string }[];
  links: [number, number][];
  maxCalls?: number;
}

export const presets = {
  moa: {
    title: 'Mixture of agents', name: 'Multi-perspective synthesis', group: 'basics',
    summary: 'Parallel perspectives → synthesis',
    description: 'Three independent perspectives, one considered answer.',
    nodes: [
      { role: 'advisor', label: 'First principles', instructions: 'Approach the task from first principles.' },
      { role: 'advisor', label: 'Alternative lens', instructions: 'Find a materially different approach rather than repeating the obvious answer.' },
      { role: 'critic', label: 'Red team', instructions: 'Independently anticipate failure modes and challenge the premise.' },
      { role: 'aggregator', label: 'Final synthesis', instructions: '' },
    ],
    links: [[0, 3], [1, 3], [2, 3]],
  },
  brain: {
    title: 'Brain + hands', name: 'Brain + hands', group: 'basics',
    summary: 'Plan → text worker → review',
    description: 'Plan with a frontier model. Execute with bounded hands. Review the evidence.',
    nodes: [
      { role: 'planner', label: 'Planner', instructions: '' },
      { role: 'worker', label: 'Worker', instructions: '' },
      { role: 'critic', label: 'Critic', instructions: '' },
      { role: 'aggregator', label: 'Final synthesis', instructions: '' },
    ],
    links: [[0, 1], [0, 2], [1, 2], [1, 3], [2, 3]], maxCalls: 8,
  },
  chain: {
    title: 'Refinement chain', name: 'Draft, challenge, refine', group: 'basics',
    summary: 'Draft → challenge → refine',
    description: 'A compact serial chain for iterative refinement.',
    nodes: [
      { role: 'advisor', label: 'Advisor', instructions: '' },
      { role: 'critic', label: 'Critic', instructions: '' },
      { role: 'aggregator', label: 'Final synthesis', instructions: '' },
    ],
    links: [[0, 1], [0, 2], [1, 2]],
  },
  direct: {
    title: 'Direct answer', name: 'Direct answer', group: 'basics',
    summary: 'One model · no orchestration',
    description: 'Answer directly with one configured model node. A simple comparison baseline, not a quality or cost guarantee.',
    nodes: [
      { role: 'advisor', label: 'Direct answer', instructions: 'Answer the original task directly. There are no other agents or upstream drafts. Provide the requested deliverable, state assumptions and limitations, and do not invent a discussion or evidence from other models.' },
    ],
    links: [],
  },
  layered: {
    title: 'Layered MoA', name: 'Layered MoA', group: 'compare',
    summary: 'Three views → two syntheses → final',
    description: 'Two layers of model synthesis preserve competing approaches before a final answer. More nodes do not guarantee better results.',
    nodes: [
      { role: 'advisor', label: 'Analytical view', instructions: 'Break the task into its underlying assumptions and requirements. Develop a reasoned approach with explicit uncertainties.' },
      { role: 'advisor', label: 'Practical view', instructions: 'Develop an implementation-oriented approach, emphasizing feasibility, constraints and concrete deliverables. Do not claim any implementation ran.' },
      { role: 'advisor', label: 'Contrarian view', instructions: 'Develop the strongest useful alternative to the likely default answer. Explain where that alternative would work and where it would fail.' },
      { role: 'aggregator', label: 'Integrating synthesis', instructions: 'Combine the three supplied perspectives into one coherent approach. Carry forward the key arguments, limitations and unresolved disagreements so the final node can assess them.' },
      { role: 'aggregator', label: 'Alternative synthesis', instructions: 'Build a materially different synthesis from the same perspectives. Prefer a justified alternative trade-off rather than paraphrasing the dominant approach. Preserve the supporting arguments and uncertainty.' },
      { role: 'aggregator', label: 'Final synthesis', instructions: 'Compare the two connected syntheses, choose or combine their best-supported parts, and explain the trade-offs. Do not treat model agreement as verification.' },
    ],
    links: [[0, 3], [1, 3], [2, 3], [0, 4], [1, 4], [2, 4], [3, 5], [4, 5]],
  },
  debate: {
    title: 'Structured debate', name: 'Structured debate', group: 'compare',
    summary: 'Two cases → rebuttals → verdict',
    description: 'Two opposing cases and one bounded rebuttal round feed a final verdict. No recursive debate or external fact checking.',
    nodes: [
      { role: 'advisor', label: 'Case for', instructions: 'Present the strongest supportable case for the proposed idea or leading approach. State what evidence would weaken it. Do not invent facts to win the debate.' },
      { role: 'advisor', label: 'Case against', instructions: 'Present the strongest supportable case against the proposed idea or leading approach. Offer a credible alternative and identify what evidence would change your mind.' },
      { role: 'critic', label: 'Rebuttal for', instructions: 'Inspect both cases. Respond to the strongest objections against the proposal, but concede valid weaknesses and revise the favorable case when justified. Unsupported claims remain unsupported.' },
      { role: 'critic', label: 'Rebuttal against', instructions: 'Inspect both cases. Respond to the strongest arguments for the proposal, but concede valid strengths and narrow objections that are not supportable. Unsupported claims remain unsupported.' },
      { role: 'aggregator', label: 'Debate verdict', instructions: 'Assess the original cases and rebuttals against the task. Explain the most defensible conclusion, conditions, unresolved disputes and missing evidence. This is not a majority vote or verified fact check.' },
    ],
    links: [[0, 2], [1, 2], [0, 3], [1, 3], [0, 4], [1, 4], [2, 4], [3, 4]],
  },
  decision: {
    title: 'Decision panel', name: 'Decision panel', group: 'compare',
    summary: 'Criteria → two options → recommendation',
    description: 'Define decision criteria, assess two alternatives independently, then review their trade-offs before recommending a path.',
    nodes: [
      { role: 'planner', label: 'Decision criteria', instructions: 'Define the decision, constraints and useful comparison criteria. Assign two concrete alternatives as Option A and Option B, using the task choices when provided. Mark assumptions and missing evidence; do not invent numerical scores.' },
      { role: 'advisor', label: 'Option A', instructions: 'Assess only Option A from the connected decision plan. Apply its criteria, state strengths, weaknesses, assumptions and evidence gaps, and name the conditions under which this option is suitable.' },
      { role: 'advisor', label: 'Option B', instructions: 'Assess only Option B from the connected decision plan. Apply the same criteria, state strengths, weaknesses, assumptions and evidence gaps, and name the conditions under which this option is suitable.' },
      { role: 'critic', label: 'Trade-off review', instructions: 'Compare both option assessments against the decision criteria. Flag inconsistent assumptions, asymmetric standards and unsupported scoring. Identify the missing information most likely to change the decision.' },
      { role: 'aggregator', label: 'Recommendation', instructions: 'Recommend a path using the criteria, two assessments and review. Explain the trade-offs and uncertainty; give a conditional recommendation or say evidence is insufficient when appropriate.' },
    ],
    links: [[0, 1], [0, 2], [0, 3], [0, 4], [1, 3], [2, 3], [1, 4], [2, 4], [3, 4]],
  },
  parallel: {
    title: 'Parallel workstreams', name: 'Parallel workstreams', group: 'create',
    summary: 'Plan → three text workers → review',
    description: 'Split a text deliverable into three bounded parallel workstreams, review their outputs and integrate them. Artifact files remain node-local.',
    nodes: [
      { role: 'planner', label: 'Work breakdown', instructions: 'Divide the task into three independent bounded text workstreams named A, B and C. Specify each deliverable, shared assumptions and acceptance checks. Do not require one worker to read another worker’s files or wait for an unconnected result.' },
      { role: 'worker', label: 'Workstream A', instructions: 'Complete only workstream A from the connected plan. Artifact tools are node-local text tools, not shell or project access. Include the actual deliverable in your final text so downstream nodes can inspect it; do not return only a file path.' },
      { role: 'worker', label: 'Workstream B', instructions: 'Complete only workstream B from the connected plan. Artifact tools are node-local text tools, not shell or project access. Include the actual deliverable in your final text so downstream nodes can inspect it; do not return only a file path.' },
      { role: 'worker', label: 'Workstream C', instructions: 'Complete only workstream C from the connected plan. Artifact tools are node-local text tools, not shell or project access. Include the actual deliverable in your final text so downstream nodes can inspect it; do not return only a file path.' },
      { role: 'critic', label: 'Integration review', instructions: 'Review all three workstream outputs against the plan. Identify gaps, incompatible assumptions, duplication and integration risks. You receive their final text, not access to their private artifact folders; do not claim tests ran.' },
      { role: 'aggregator', label: 'Integrated deliverable', instructions: 'Integrate the plan, three workstream deliverables and review into one usable result. Resolve conflicts explicitly and preserve unresolved issues and the distinction between literal checks and model judgment.' },
    ],
    links: [[0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [1, 4], [2, 4], [3, 4], [1, 5], [2, 5], [3, 5], [4, 5]],
  },
  revise: {
    title: 'Review & revise', name: 'Review & revise', group: 'create',
    summary: 'Plan → draft → critique → one revision',
    description: 'Use a bounded text worker, a critic and a separate revision worker before synthesis. One revision pass, not an automatic repair loop.',
    nodes: [
      { role: 'planner', label: 'Revision plan', instructions: 'Define a bounded text deliverable, constraints and acceptance checks for the draft and one revision. Do not plan shell execution, project access or recursive repairs.' },
      { role: 'worker', label: 'First draft', instructions: 'Produce the planned text deliverable using only your available bounded tools. Include the complete draft in the final text, not only node-local artifact paths, so the critic and reviser can inspect it.' },
      { role: 'critic', label: 'Draft critique', instructions: 'Review the connected draft against the plan. Prioritize material corrections and distinguish demonstrable issues from preferences. Name missing evidence rather than inventing a test or external verification.' },
      { role: 'worker', label: 'Revised draft', instructions: 'Make one bounded revision using the plan, draft and critique. Address or explicitly decline each material finding. If no changes are justified, retain the draft and explain why. Include the full revised text; you cannot read the first worker’s private files.' },
      { role: 'aggregator', label: 'Final deliverable', instructions: 'Present the revised deliverable, the changes made and unresolved limitations. Do not reintroduce discarded defects or claim that a second review, execution or verification occurred.' },
    ],
    links: [[0, 1], [0, 2], [0, 3], [0, 4], [1, 2], [1, 3], [1, 4], [2, 3], [2, 4], [3, 4]],
  },
  redteam: {
    title: 'Red-team review', name: 'Red-team review', group: 'create',
    summary: 'Proposal → three critiques → revision',
    description: 'Review a proposal from security, correctness and feasibility perspectives, then revise it. These are model critiques, not a security audit.',
    nodes: [
      { role: 'advisor', label: 'Initial proposal', instructions: 'Develop a concrete proposal for the task with explicit assumptions, constraints and likely failure modes. It will be reviewed; do not claim implementation or verification.' },
      { role: 'critic', label: 'Security review', instructions: 'Inspect the proposal for trust-boundary, privacy, permission and abuse risks. Prioritize defensive recommendations. This is a text review, not a vulnerability scan or security certification.' },
      { role: 'critic', label: 'Failure review', instructions: 'Inspect logical correctness, edge cases, failure handling and unsupported claims in the proposal. Separate issues demonstrated by the supplied text from untested hypotheses.' },
      { role: 'critic', label: 'Feasibility review', instructions: 'Inspect scope, complexity, operational assumptions and feasibility. Identify the smallest viable approach and dependencies that need confirmation; do not invent prices or performance measurements.' },
      { role: 'aggregator', label: 'Revised proposal', instructions: 'Revise the original proposal using all three critiques. Address or justify declining material findings and retain open risks. Do not call the result audited, proven safe or implemented.' },
    ],
    links: [[0, 1], [0, 2], [0, 3], [0, 4], [1, 4], [2, 4], [3, 4]],
  },
  editorial: {
    title: 'Editorial room', name: 'Editorial room', group: 'create',
    summary: 'Draft → accuracy + style review → edit',
    description: 'Draft a piece, review claims and style in parallel, then produce an edited final. No external source verification is performed.',
    nodes: [
      { role: 'advisor', label: 'Writer', instructions: 'Write the requested piece for the task’s audience, language and format. Preserve supplied facts and source attributions, mark gaps, and do not invent quotations, citations or statistics.' },
      { role: 'critic', label: 'Claims review', instructions: 'Inspect the connected draft for internal contradictions, unsupported claims, invented citations and missing qualifications. You have no external fact-checking capability; mark claims that need source verification instead of certifying them.' },
      { role: 'critic', label: 'Style review', instructions: 'Inspect clarity, structure, tone, audience fit and repetition. Suggest specific edits without replacing the author’s intended voice or altering factual meaning.' },
      { role: 'aggregator', label: 'Edited final', instructions: 'Edit the draft using both reviews. Preserve meaning, voice, supplied facts and source attributions. Flag unresolved factual questions and do not label the result externally fact-checked.' },
    ],
    links: [[0, 1], [0, 2], [0, 3], [1, 3], [2, 3]],
  },
} satisfies Record<string, PresetDefinition>;

export type PresetKind = keyof typeof presets;
export const presetIds = Object.keys(presets) as PresetKind[];

export function createPreset(kind: PresetKind, models: CatalogModel[] = []): Pipeline {
  if (!Object.hasOwn(presets, kind)) throw new Error('Unknown starter pattern.');
  const config: PresetDefinition = presets[kind];
  const nodes = config.nodes.map((definition, index) => {
    const node = newNode(definition.role, index + 1, models);
    node.label = definition.label;
    if (definition.instructions) node.instructions += `\n${definition.instructions}`;
    return node;
  });
  return layoutPipeline({
    id: `pipeline-${kind}`, name: config.name, description: config.description, nodes,
    edges: config.links.map(([source, target], index) => ({ id: `edge-${index + 1}`, source: nodes[source].id, target: nodes[target].id })),
    outputNodeId: nodes[nodes.length - 1].id,
    limits: { maxCalls: config.maxCalls ?? nodes.reduce((sum, node) => sum + node.maxTurns, 0), concurrency: Math.min(3, nodes.length), timeoutSeconds: 300 },
  });
}
