import {
    StewardRpcRequestSchema,
    StewardRpcResponseSchema,
    type StewardAdviseRequest,
    type StewardConfigPatch,
    type StewardFeedback,
    type StewardMemoryPolarity,
    type StewardMemoryRule,
    type StewardMemoryScope,
    type StewardMemoryState,
    type StewardRpcRequest,
    type StewardRpcResponse,
    type StewardStateSnapshot,
    type StewardJudgmentRecord,
    type StewardUsageStats,
} from '@slopus/happy-wire';
import { assertAccountRuntime, getRuntimeAccountSelection } from '@/auth/accountRuntime';
import { apiSocket } from './apiSocket';
import { storage } from './storage';

function owner(): string {
    assertAccountRuntime();
    const account = getRuntimeAccountSelection();
    return JSON.stringify([account?.key, account?.generation, account?.serverUrl]);
}

export function isMachineStewardSupported(machineId?: string | null): boolean {
    if (!machineId) return false;
    const machine = storage.getState().machines[machineId];
    return Boolean(machine?.active && machine.metadata?.steward === 1);
}

export function findActiveStewardMachineId(preferredMachineId?: string | null): string | null {
    const machines = storage.getState().machines;
    if (preferredMachineId && machines[preferredMachineId]?.active && machines[preferredMachineId]?.metadata?.steward === 1) {
        return preferredMachineId;
    }
    for (const machine of Object.values(machines)) {
        if (machine.active && machine.metadata?.steward === 1) {
            return machine.id;
        }
    }
    return null;
}

export async function stewardRpc(machineId: string, request: StewardRpcRequest): Promise<Extract<StewardRpcResponse, { success: true }>> {
    const account = owner();
    const machine = storage.getState().machines[machineId];
    if (!machine?.active) throw new Error('Machine is offline');
    if (machine.metadata?.steward !== 1) throw new Error('Steward is not supported by this daemon');
    const validated = StewardRpcRequestSchema.parse(request);
    if (owner() !== account) throw new Error('Account changed');
    const raw = await apiSocket.machineRPC<unknown, StewardRpcRequest>(machineId, 'steward', validated);
    if (owner() !== account) throw new Error('Account changed');
    const parsed = StewardRpcResponseSchema.safeParse(raw);
    if (!parsed.success) throw new Error('Invalid steward response');
    if (!parsed.data.success) throw new Error(parsed.data.error || 'Steward request failed');
    return parsed.data;
}

export async function fetchStewardState(machineId: string, sessionId?: string): Promise<StewardStateSnapshot> {
    const res = await stewardRpc(machineId, { action: 'get_state', ...(sessionId ? { sessionId } : {}) });
    if (!res.state) throw new Error('Missing steward state');
    return res.state;
}

export async function updateStewardConfig(machineId: string, patch: StewardConfigPatch): Promise<StewardStateSnapshot> {
    const res = await stewardRpc(machineId, { action: 'update_config', patch });
    if (!res.state) throw new Error('Missing steward state');
    return res.state;
}

export async function setStewardSessionMute(machineId: string, sessionId: string, muted: boolean): Promise<StewardStateSnapshot> {
    const res = await stewardRpc(machineId, { action: 'set_session_mute', sessionId, muted });
    if (!res.state) throw new Error('Missing steward state');
    return res.state;
}

export async function adviseSteward(
    machineId: string,
    payload: Omit<StewardAdviseRequest, 'action'>,
): Promise<{ record: StewardJudgmentRecord | null; stats?: StewardUsageStats; cancelled?: boolean }> {
    const res = await stewardRpc(machineId, { action: 'advise', ...payload });
    return { record: res.record ?? null, stats: res.stats, cancelled: res.cancelled };
}

export async function cancelStewardAdvise(
    machineId: string,
    filter: { requestId?: string; sessionId?: string },
): Promise<boolean> {
    const res = await stewardRpc(machineId, { action: 'cancel', ...filter });
    return Boolean(res.cancelled);
}

export async function recordStewardOutcome(
    machineId: string,
    logId: string,
    outcome: 'accepted' | 'dismissed',
): Promise<{ record: StewardJudgmentRecord | null; stats?: StewardUsageStats; memory?: StewardMemoryRule }> {
    const res = await stewardRpc(machineId, { action: 'record_outcome', logId, outcome });
    return { record: res.record ?? null, stats: res.stats, memory: res.memory };
}

export async function recordStewardFeedback(
    machineId: string,
    logId: string,
    feedback: StewardFeedback,
    note?: string | null,
): Promise<{ record: StewardJudgmentRecord | null; memory?: StewardMemoryRule; state?: StewardStateSnapshot }> {
    const res = await stewardRpc(machineId, { action: 'record_feedback', logId, feedback, ...(note !== undefined ? { note } : {}) });
    return { record: res.record ?? null, memory: res.memory, state: res.state };
}

export async function upsertStewardMemory(
    machineId: string,
    input: {
        id?: string;
        key?: string;
        polarity: StewardMemoryPolarity;
        scope: StewardMemoryScope;
        scopeTarget?: string | null;
        trigger: string;
        choice: string;
        note?: string | null;
    },
): Promise<{ memory?: StewardMemoryRule; state?: StewardStateSnapshot }> {
    const res = await stewardRpc(machineId, { action: 'upsert_memory', ...input });
    return { memory: res.memory, state: res.state };
}

export async function toggleStewardMemoryState(
    machineId: string,
    id: string,
    state: StewardMemoryState,
): Promise<{ memory?: StewardMemoryRule; state?: StewardStateSnapshot }> {
    const res = await stewardRpc(machineId, { action: 'toggle_memory_state', id, state });
    return { memory: res.memory, state: res.state };
}

export async function deleteStewardMemory(
    machineId: string,
    id: string,
): Promise<StewardStateSnapshot | undefined> {
    const res = await stewardRpc(machineId, { action: 'delete_memory', id });
    return res.state;
}
