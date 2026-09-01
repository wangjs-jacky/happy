import { describe, expect, it } from 'vitest';
import { getAuthQrCodeKind } from './authQrCodeKind';

describe('getAuthQrCodeKind', () => {
    it.each([
        ['paws://terminal?terminal-public-key', 'terminal'],
        ['paws:///account?account-public-key', 'account'],
        ['https://example.com/not-a-paws-code', null],
    ] as const)('routes %s as %s', (url, expectedKind) => {
        expect(getAuthQrCodeKind(url)).toBe(expectedKind);
    });
});
