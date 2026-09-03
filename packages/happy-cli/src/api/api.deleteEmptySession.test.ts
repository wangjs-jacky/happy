import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiClient } from './api';

const { mockDelete } = vi.hoisted(() => ({
  mockDelete: vi.fn(),
}));

vi.mock('axios', () => ({
  default: {
    delete: mockDelete,
  },
}));

vi.mock('@/configuration', () => ({
  configuration: {
    serverUrl: 'https://api.example.com',
    currentCliVersion: 'test',
  },
}));

vi.mock('@/ui/logger', () => ({
  logger: {
    debug: vi.fn(),
  },
}));

describe('ApiClient.deleteEmptySession', () => {
  let api: ApiClient;

  beforeEach(async () => {
    vi.clearAllMocks();
    api = await ApiClient.create({
      token: 'fake-token',
      encryption: {
        type: 'legacy',
        secret: new Uint8Array(32),
      },
    });
  });

  it.each([
    [200, 'deleted'],
    [204, 'deleted'],
    [409, 'not-empty'],
    [404, 'not-found'],
    [500, 'failed'],
  ] as const)('maps HTTP %s to %s', async (status, expected) => {
    mockDelete.mockResolvedValue({ status });

    await expect(api.deleteEmptySession('session/with spaces')).resolves.toBe(expected);

    expect(mockDelete).toHaveBeenCalledWith(
      'https://api.example.com/v1/sessions/session%2Fwith%20spaces/empty',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer fake-token' }),
      }),
    );
  });

  it('does not fall back to legacy deletion when the guarded route is unsupported', async () => {
    mockDelete.mockResolvedValue({ status: 404 });

    await expect(api.deleteEmptySession('session-1')).resolves.toBe('not-found');

    expect(mockDelete).toHaveBeenCalledTimes(1);
    expect(mockDelete).toHaveBeenCalledWith(
      'https://api.example.com/v1/sessions/session-1/empty',
      expect.any(Object),
    );
  });

  it('maps network failures to failed without throwing', async () => {
    mockDelete.mockRejectedValue(new Error('network unavailable'));

    await expect(api.deleteEmptySession('session-1')).resolves.toBe('failed');
  });
});
