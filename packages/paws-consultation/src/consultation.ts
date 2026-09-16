import { Annotation, END, START, StateGraph } from '@langchain/langgraph/web';
import { SYNTHETIC_MARKET_SNAPSHOT } from './fixture';
import { validateConsultationInput } from './input';
import type { AgentRunner, ConsultationEvent, ConsultationInput, ConsultationReport, RoleId } from './types';

type ResearchRole = Exclude<RoleId, 'moderator'>;
type ResearchOutputs = Record<ResearchRole, string>;

const RESEARCH_ROLES: ResearchRole[] = ['trend', 'structure', 'micro'];

const GraphState = Annotation.Root({
  input: Annotation<ConsultationInput>(),
  initial: Annotation<Partial<ResearchOutputs>>({
    reducer: (left, right) => ({ ...left, ...right }),
    default: () => ({}),
  }),
  review: Annotation<string>(),
  revised: Annotation<Partial<ResearchOutputs>>({
    reducer: (left, right) => ({ ...left, ...right }),
    default: () => ({}),
  }),
  final: Annotation<string>(),
});
type ConsultationState = typeof GraphState.State;

export async function runConsultation(
  rawInput: ConsultationInput,
  runner: AgentRunner,
  onEvent: (event: ConsultationEvent) => void,
  signal: AbortSignal,
): Promise<ConsultationReport> {
  const validated = validateConsultationInput(rawInput);
  const input = { ...rawInput, ...validated };
  requireTarget(input);
  if (signal.aborted) throw abortReason(signal);

  const stage = stageEmitter(onEvent);
  // Node names are assembled from a closed role tuple; LangGraph's fluent type
  // widens names only when calls are statically chained, so this dynamic builder
  // keeps one narrow compile-time escape hatch while retaining typed node state.
  const graph: any = new StateGraph(GraphState);

  for (const role of RESEARCH_ROLES) {
    graph.addNode(role, async (state: ConsultationState) => ({
      initial: { [role]: await runner.run(role, initialPrompt(role, state.input), state.input.images, signal) },
    }));
    graph.addEdge(START, role);
  }

  graph.addNode('moderate', async (state: ConsultationState) => {
    stage('analyses', 'completed');
    stage('review', 'running');
    return {
      review: await runner.run(
        'moderator',
        reviewPrompt(state.input, completeOutputs(state.initial, 'initial')),
        state.input.images,
        signal,
      ),
    };
  });
  graph.addEdge(RESEARCH_ROLES, 'moderate');

  for (const role of RESEARCH_ROLES) {
    const node = `revise-${role}` as const;
    graph.addNode(node, async (state: ConsultationState) => {
      stage('review', 'completed');
      stage('revisions', 'running');
      return {
        revised: {
          [role]: await runner.run(
            role,
            revisionPrompt(role, state.input, completeOutputs(state.initial, 'initial'), state.review),
            state.input.images,
            signal,
          ),
        },
      };
    });
    graph.addEdge('moderate', node);
  }

  graph.addNode('finalize', async (state: ConsultationState) => {
    stage('revisions', 'completed');
    stage('synthesis', 'running');
    return {
      final: await runner.run(
        'moderator',
        synthesisPrompt(
          state.input,
          completeOutputs(state.initial, 'initial'),
          state.review,
          completeOutputs(state.revised, 'revised'),
        ),
        state.input.images,
        signal,
      ),
    };
  });
  graph.addEdge(RESEARCH_ROLES.map(role => `revise-${role}` as const), 'finalize');
  graph.addEdge('finalize', END);

  stage('analyses', 'running');
  const result = await graph.compile().invoke({ input }, { signal });
  const report: ConsultationReport = {
    input: {
      question: input.question,
      machineId: input.machineId,
      directory: input.directory,
      agent: input.agent,
      images: input.images.map(image => ({ name: image.name, mimeType: image.mimeType, size: image.bytes.byteLength })),
    },
    marketData: SYNTHETIC_MARKET_SNAPSHOT,
    initial: completeOutputs(result.initial, 'initial'),
    review: requiredText(result.review, 'review'),
    revised: completeOutputs(result.revised, 'revised'),
    final: requiredText(result.final, 'final'),
  };
  stage('synthesis', 'completed');
  stage('completed', 'completed');
  onEvent({ type: 'report', report });
  return report;
}

function initialPrompt(role: ResearchRole, input: ConsultationInput): string {
  const scopes: Record<ResearchRole, string> = {
    trend: 'Analyze only the 30-minute background and its uncertainty.',
    structure: 'Analyze only the 10-minute structure, range, and invalidation levels.',
    micro: 'Analyze only the 1-minute candidate signal. State that 30-second evidence is unavailable.',
  };
  return commonPrompt(input, `${scopes[role]} Give a concise, evidence-linked finding. Do not write files, place trades, schedule work, or perform transactions.`);
}

function reviewPrompt(input: ConsultationInput, initial: ResearchOutputs): string {
  return commonPrompt(input, `Cross-review the three independent reports below. Identify conflicts, unsupported claims, missing evidence, and explicit questions each researcher must answer. Preserve uncertainty; do not force consensus or issue executable trading orders.\n\n${formatOutputs(initial)}`);
}

function revisionPrompt(role: ResearchRole, input: ConsultationInput, initial: ResearchOutputs, review: string): string {
  return commonPrompt(input, `Revise your ${role} analysis once. Answer the moderator's questions using the synthetic snapshot and peer reports. Be concise, name uncertainty and invalidation conditions, and do not write files or perform transactions.\n\nMODERATOR REVIEW\n${review}\n\nPEER REPORTS\n${formatOutputs(initial)}`);
}

function synthesisPrompt(input: ConsultationInput, initial: ResearchOutputs, review: string, revised: ResearchOutputs): string {
  return commonPrompt(input, `Produce the final consultation report from the original evidence, independent findings, cross-review, and revised findings below. Preserve disagreements, missing data, uncertainty, and invalidation conditions. Do not fabricate 30-second evidence, require consensus, or give executable trading orders.\n\nINITIAL\n${formatOutputs(initial)}\n\nCROSS-REVIEW\n${review}\n\nREVISED\n${formatOutputs(revised)}`);
}

function commonPrompt(input: ConsultationInput, task: string): string {
  const question = input.question || '(Image-only consultation; inspect the attached image evidence.)';
  const imageList = input.images.length
    ? input.images.map(image => `${image.name} (${image.mimeType}, ${image.bytes.byteLength} bytes)`).join(', ')
    : 'none';
  return `You are one role in a bounded Paws consultation using real remote Agent execution and fixed synthetic market data. Reply in concise Simplified Chinese while preserving exact evidence labels and numbers.\n\nUSER QUESTION\n${question}\n\nATTACHED IMAGES\n${imageList}\n\nMARKET SNAPSHOT\n${SYNTHETIC_MARKET_SNAPSHOT}\n\nTASK\n${task}`;
}

function formatOutputs(outputs: ResearchOutputs): string {
  return RESEARCH_ROLES.map(role => `${role.toUpperCase()}\n${outputs[role]}`).join('\n\n');
}

function completeOutputs(value: Partial<ResearchOutputs>, label: string): ResearchOutputs {
  return {
    trend: requiredText(value.trend, `${label} trend`),
    structure: requiredText(value.structure, `${label} structure`),
    micro: requiredText(value.micro, `${label} micro`),
  };
}

function requiredText(value: string | undefined, label: string): string {
  if (!value?.trim()) throw new Error(`Missing ${label} output`);
  return value;
}

function requireTarget(input: ConsultationInput): void {
  if (!input.machineId.trim()) throw new Error('Select a connected machine.');
  if (!input.directory.trim()) throw new Error('Choose an existing remote directory.');
  if (!input.agent) throw new Error('Select an Agent engine.');
}

function stageEmitter(onEvent: (event: ConsultationEvent) => void) {
  const sent = new Set<string>();
  return (stage: Extract<ConsultationEvent, { type: 'stage' }>['stage'], status: 'running' | 'completed') => {
    const key = `${stage}:${status}`;
    if (sent.has(key)) return;
    sent.add(key);
    onEvent({ type: 'stage', stage, status });
  };
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}
