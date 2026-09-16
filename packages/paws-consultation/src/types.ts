import type { ImageAttachmentInput, SupportedAgent } from '@wangjs-jacky/paws-agent';
import type { DurableMessage } from './protocol';

export type RoleId = 'trend' | 'structure' | 'micro' | 'moderator';

export type ConsultationInput = {
  question: string;
  images: ImageAttachmentInput[];
  machineId: string;
  directory: string;
  agent: SupportedAgent;
};

export type ConsultationReport = {
  input: Omit<ConsultationInput, 'images'> & { images: Array<{ name: string; mimeType: string; size: number }> };
  marketData: string;
  initial: Record<'trend' | 'structure' | 'micro', string>;
  review: string;
  revised: Record<'trend' | 'structure' | 'micro', string>;
  final: string;
};

export type RemoteAgentEvent =
  | { type: 'session'; role: RoleId; sessionId: string }
  | { type: 'trace'; role: RoleId; sessionId: string; message: DurableMessage }
  | { type: 'status'; role: RoleId; status: 'spawning' | 'watching' | 'running' | 'completed' | 'failed' | 'stopped'; detail?: string }
  | { type: 'public-statement'; role: RoleId; sessionId: string; text: string };

export type ConsultationEvent =
  | RemoteAgentEvent
  | { type: 'stage'; stage: 'analyses' | 'review' | 'revisions' | 'synthesis' | 'completed'; status: 'running' | 'completed' }
  | { type: 'report'; report: ConsultationReport };

export interface AgentRunner {
  run(role: RoleId, prompt: string, images: ImageAttachmentInput[], signal: AbortSignal): Promise<string>;
}
