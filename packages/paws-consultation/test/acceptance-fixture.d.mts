export function startConsultationFixture(distPath: string, options?: { turnDelayMs?: number; failTurn?: number }): Promise<{
  origin: string;
  state: { fixture: boolean; spawned: string[]; prompts: Array<{ sid: string; text: string; localId: string }>; uploads: number; encryptedBytes: number; completedTurns: number };
  close(): Promise<void>;
}>;
