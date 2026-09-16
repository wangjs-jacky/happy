import { describe, expect, it, vi } from 'vitest';
import { imageAttachmentsFromFiles, validateConsultationInput } from './input';

const png = { name: 'chart.png', mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3]) };

describe('validateConsultationInput', () => {
  it('rejects empty text and no images', () => {
    expect(() => validateConsultationInput({ question: '  ', images: [] })).toThrow(/question or image/i);
  });

  it('accepts text-only input', () => {
    expect(validateConsultationInput({ question: 'explain', images: [] }).question).toBe('explain');
  });

  it('accepts image-only PNG input', () => {
    expect(validateConsultationInput({ question: '', images: [png] }).images).toHaveLength(1);
  });

  it('rejects more than four images', () => {
    expect(() => validateConsultationInput({ question: '', images: Array.from({ length: 5 }, (_, i) => ({ ...png, name: `${i}.png` })) }))
      .toThrow(/at most 4/i);
  });

  it('rejects an image larger than 10 MiB', () => {
    expect(() => validateConsultationInput({ question: '', images: [{ ...png, bytes: new Uint8Array(10 * 1024 * 1024 + 1) }] }))
      .toThrow(/10 MiB/i);
  });

  it('rejects image types outside PNG, JPEG and WebP', () => {
    expect(() => validateConsultationInput({ question: '', images: [{ ...png, mimeType: 'image/gif' }] })).toThrow(/PNG, JPEG, or WebP/i);
  });
});

describe('imageAttachmentsFromFiles', () => {
  function file(name: string, type: string, size: number) {
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(size));
    return { name, type, size, arrayBuffer } as unknown as File & { arrayBuffer: typeof arrayBuffer };
  }

  it('rejects a combined fifth image before reading any bytes', async () => {
    const candidate = file('fifth.png', 'image/png', 12);
    await expect(imageAttachmentsFromFiles([candidate], 4)).rejects.toThrow(/at most 4/i);
    expect(candidate.arrayBuffer).not.toHaveBeenCalled();
  });

  it('rejects oversize and unsupported files before reading any bytes', async () => {
    const huge = file('huge.png', 'image/png', 10 * 1024 * 1024 + 1);
    const gif = file('chart.gif', 'image/gif', 12);
    await expect(imageAttachmentsFromFiles([huge], 0)).rejects.toThrow(/10 MiB/i);
    await expect(imageAttachmentsFromFiles([gif], 0)).rejects.toThrow(/PNG, JPEG, or WebP/i);
    expect(huge.arrayBuffer).not.toHaveBeenCalled();
    expect(gif.arrayBuffer).not.toHaveBeenCalled();
  });

  it('reads accepted files only after the metadata batch passes', async () => {
    const accepted = file('chart.png', 'image/png', 3);
    await expect(imageAttachmentsFromFiles([accepted], 1)).resolves.toMatchObject([{ name: 'chart.png', mimeType: 'image/png' }]);
    expect(accepted.arrayBuffer).toHaveBeenCalledOnce();
  });
});
