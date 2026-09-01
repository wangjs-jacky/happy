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
      'https://api.example.com/v1/sessions/session%2Fwith%20spaces?onlyIfEmpty=true',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer fake-token' }),
      }),
    );
  });

  it('maps network failures to failed without throwing', async () => {
    mockDelete.mockRejectedValue(new Error('network unavailable'));

    await expect(api.deleteEmptySession('session-1')).resolves.toBe('failed');
  });
});
