import * as React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import TestRenderer from 'react-test-renderer';

const mocks = vi.hoisted(() => ({
    accountAuth: vi.fn(async () => true),
    alert: vi.fn(),
    dismissScanner: vi.fn(async () => {}),
    isFocused: true,
    launchScanner: vi.fn(),
    onScanned: undefined as undefined | ((event: { data: string }) => Promise<void>),
    removeSubscription: vi.fn(),
    terminalAuth: vi.fn(async () => true),
}));

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('@react-navigation/native', () => ({ useIsFocused: () => mocks.isFocused }));
vi.mock('expo-camera', () => ({
    CameraView: {
        dismissScanner: mocks.dismissScanner,
        isModernBarcodeScannerAvailable: true,
        launchScanner: mocks.launchScanner,
        onModernBarcodeScanned: (listener: (event: { data: string }) => Promise<void>) => {
            mocks.onScanned = listener;
            return { remove: mocks.removeSubscription };
        },
    },
}));
vi.mock('@/hooks/useCheckCameraPermissions', () => ({
    useCheckScannerPermissions: () => async () => true,
}));
vi.mock('@/modal', () => ({ Modal: { alert: mocks.alert } }));
vi.mock('@/text', () => ({ t: (key: string) => key }));
vi.mock('@/hooks/useConnectAccount', () => ({
    useConnectAccount: () => ({ isLoading: false, processAuthUrl: mocks.accountAuth }),
}));
vi.mock('@/hooks/useConnectTerminal', () => ({
    useConnectTerminal: () => ({ isLoading: false, processAuthUrl: mocks.terminalAuth }),
}));

import { useUnifiedAuthQrCode } from './useUnifiedAuthQrCode';

function Probe({ onReady }: { onReady: (value: ReturnType<typeof useUnifiedAuthQrCode>) => void }) {
    onReady(useUnifiedAuthQrCode());
    return null;
}

describe('useUnifiedAuthQrCode', () => {
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
    let consoleWarnSpy: ReturnType<typeof vi.spyOn>;
    let current: ReturnType<typeof useUnifiedAuthQrCode>;
    let renderer: TestRenderer.ReactTestRenderer;

    beforeEach(() => {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mocks.accountAuth.mockClear();
        mocks.alert.mockClear();
        mocks.dismissScanner.mockClear();
        mocks.isFocused = true;
        mocks.launchScanner.mockClear();
        mocks.onScanned = undefined;
        mocks.removeSubscription.mockClear();
        mocks.terminalAuth.mockClear();
        act(() => {
            renderer = TestRenderer.create(<Probe onReady={(value) => { current = value; }} />);
        });
    });

    afterEach(() => {
        act(() => renderer.unmount());
        consoleErrorSpy.mockRestore();
        consoleWarnSpy.mockRestore();
    });

    it('opens one scanner and routes both supported account and terminal QR codes', async () => {
        await act(async () => {
            await current.connectAuthQrCode();
        });
        expect(mocks.launchScanner).toHaveBeenCalledWith({ barcodeTypes: ['qr'] });
        expect(mocks.onScanned).toBeDefined();

        await act(async () => {
            await mocks.onScanned?.({ data: 'paws:///account?account-public-key' });
        });
        expect(mocks.accountAuth).toHaveBeenCalledWith('paws:///account?account-public-key');
        expect(mocks.terminalAuth).not.toHaveBeenCalled();

        await act(async () => {
            await mocks.onScanned?.({ data: 'paws://terminal?terminal-public-key' });
        });
        expect(mocks.terminalAuth).toHaveBeenCalledWith('paws://terminal?terminal-public-key');
        expect(mocks.dismissScanner).toHaveBeenCalledTimes(2);
    });

    it('routes a pasted account URL through the same unified handler', async () => {
        await act(async () => {
            await current.connectWithUrl('paws:///account?account-public-key');
        });

        expect(mocks.accountAuth).toHaveBeenCalledWith('paws:///account?account-public-key');
        expect(mocks.terminalAuth).not.toHaveBeenCalled();
    });

    it('continues authentication when dismissing the iOS scanner fails', async () => {
        mocks.dismissScanner.mockRejectedValueOnce(new Error('dismiss failed'));

        await act(async () => {
            await mocks.onScanned?.({ data: 'paws:///account?account-public-key' });
        });

        expect(mocks.accountAuth).toHaveBeenCalledWith('paws:///account?account-public-key');
    });

    it('does not register a competing listener while its screen is unfocused', () => {
        act(() => renderer.unmount());
        mocks.onScanned = undefined;
        mocks.isFocused = false;

        act(() => {
            renderer = TestRenderer.create(<Probe onReady={(value) => { current = value; }} />);
        });

        expect(mocks.onScanned).toBeUndefined();
    });

    it('explains unsupported pasted URLs instead of failing silently', async () => {
        await act(async () => {
            await current.connectWithUrl('https://example.com/not-a-paws-code');
        });

        expect(mocks.alert).toHaveBeenCalledWith('common.error', 'modals.invalidAuthUrl', [
            { text: 'common.ok' },
        ]);
    });
});
