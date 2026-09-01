export type AuthQrCodeKind = 'terminal' | 'account';

export function getAuthQrCodeKind(url: string): AuthQrCodeKind | null {
    if (url.startsWith('paws://terminal?')) {
        return 'terminal';
    }

    if (url.startsWith('paws:///account?')) {
        return 'account';
    }

    return null;
}
