// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/sync/storageTypes';

const mocks = vi.hoisted(() => ({
    sessions: [] as Session[],
    machineActive: true,
    codexProfile: 'codex-prof-1' as string | null,
    codexLoading: false,
    magpieCatalog: null as any,
}));

vi.mock('@/text', async () => {
    const { zhHans } = await import('@/text/translations/zh-Hans');
    return {
        t: (key: string) => key.split('.').reduce((acc: any, part) => acc[part], zhHans),
    };
});
vi.mock('@/sync/storage', () => ({
    useAllSessions: () => mocks.sessions,
    useMachine: () => ({
        id: 'm-1',
        active: mocks.machineActive,
        metadata: {
            cliAvailability: { claude: true, codex: true, antigravity: true, opencode: true },
            magpieModelCatalog: Boolean(mocks.magpieCatalog),
        },
    }),
    useSetting: (key: string) => key === 'agentDefaultOverrides' ? {} : ({ 'm-1': ['claude', 'codex', 'antigravity', 'opencode'] }),
}));
vi.mock('@/hooks/useCodexAccounts', () => ({
    useCodexAccounts: () => ({
        loading: mocks.codexLoading,
        error: null,
        bindings: [{ machineId: 'm-1', profileId: mocks.codexProfile }],
        profiles: [],
    }),
}));
vi.mock('@/hooks/useClaudeModelCatalog', () => ({
    useClaudeModelCatalog: () => ({ catalog: null, loading: false, error: false, refresh: vi.fn() }),
}));
vi.mock('@/hooks/useAntigravityModelCatalog', () => ({
    useAntigravityModelCatalog: () => ({ catalog: null, loading: false, error: false, refresh: vi.fn(), ensureFresh: vi.fn() }),
}));
vi.mock('@/hooks/useMagpieModelCatalog', () => ({
    useMagpieModelCatalog: () => ({ catalog: mocks.magpieCatalog, loading: false, refresh: vi.fn() }),
}));

import { useSideChatDraftModeSelector, type SideChatDraftSelectionPatch } from './useSideChatDraftModeSelector';

function makeParentSession(): Session {
    return {
        id: 'parent-1',
        seq: 1,
        createdAt: 1000,
        updatedAt: 1000,
        active: true,
        activeAt: 1000,
        metadata: {
            path: '/repo',
            host: 'mac',
            machineId: 'm-1',
            flavor: 'codex',
            codexAccountProfileId: 'codex-prof-1',
            models: [
                {
                    code: 'gpt-6.3-astra',
                    value: 'GPT-6.3 Astra',
                    supportedEffortLevels: ['low', 'medium', 'high', 'ultra'],
                },
            ],
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
    };
}

let root: Root;
let mount: HTMLDivElement;

beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    mount = document.createElement('div');
    document.body.append(mount);
    root = createRoot(mount);
    mocks.sessions = [makeParentSession()];
    mocks.machineActive = true;
    mocks.codexProfile = 'codex-prof-1';
    mocks.codexLoading = false;
    mocks.magpieCatalog = null;
});

afterEach(() => {
    act(() => root.unmount());
    mount.remove();
});

describe('useSideChatDraftModeSelector', () => {
    it('builds a real SessionComposerModeSelectorConfig with agent switcher, effort levels, Codex profile capture, and launch lock', () => {
        const parent = makeParentSession();
        const onChange = vi.fn<(patch: SideChatDraftSelectionPatch) => void>();
        let latest!: ReturnType<typeof useSideChatDraftModeSelector>;

        function Harness({ launchLocked = false }: { launchLocked?: boolean }) {
            latest = useSideChatDraftModeSelector({
                parentSession: parent,
                draftId: 'draft-1',
                agent: 'codex',
                modelMode: 'gpt-6.3-astra',
                effortLevel: 'ultra',
                fastMode: false,
                expectedCodexAccountProfileId: 'codex-prof-1',
                magpieModel: null,
                launchLocked,
                onChange,
            });
            return null;
        }

        act(() => root.render(<Harness />));
        expect(latest.modeSelector.online).toBe(true);
        expect(latest.modeSelector.unifiedCodex).toBe(true);
        expect(latest.modeSelector.model?.name).toBe('GPT-6.3 Astra');
        expect(latest.modeSelector.effort?.key).toBe('ultra');
        expect(latest.modeSelector.agentSwitcher?.current).toBe('Codex');
        expect(latest.modeSelector.agentSwitcher?.options.map(o => o.key)).toContain('claude');

        act(() => latest.modeSelector.agentSwitcher?.onSelect('claude'));
        expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'claude',
            modelMode: null,
            effortLevel: null,
            magpieModel: null,
            expectedCodexAccountProfileId: undefined,
        }));

        // When launchLocked=true (materializing or partial spawn), modeSelector goes offline and ignores mutations
        onChange.mockReset();
        act(() => root.render(<Harness launchLocked />));
        expect(latest.modeSelector.online).toBe(false);
        expect(latest.modeSelector.agentSwitcher?.options).toEqual([]);
        act(() => latest.modeSelector.onModelChange('gpt-6.3-astra'));
        expect(onChange).not.toHaveBeenCalled();
    });
});
