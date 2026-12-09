/**
 * Canonical list of coding agent identifiers shared across app, CLI, SDK, and wire schemas.
 * Add new agents here; downstream `Record<AgentId, ...>` maps flag unhandled sites at compile time.
 */
export const AGENT_IDS = ['codex', 'claude', 'opencode', 'antigravity', 'gemini', 'openclaw'] as const;

export type AgentId = (typeof AGENT_IDS)[number];

export function isAgentId(value: unknown): value is AgentId {
    return typeof value === 'string' && (AGENT_IDS as readonly string[]).includes(value);
}
