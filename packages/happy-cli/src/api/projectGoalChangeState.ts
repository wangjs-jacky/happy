import type { DaemonState } from './types';

export function projectGoalChangeState(state: DaemonState | null, token = `${Date.now()}:${Math.random()}`): DaemonState {
    return {
        ...state,
        status: state?.status ?? 'running',
        goalProjectRevision: token,
    };
}
