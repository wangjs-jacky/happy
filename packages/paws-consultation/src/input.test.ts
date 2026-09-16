import { describe, expect, it } from 'vitest';
import { validateConsultationInput } from './input';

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
