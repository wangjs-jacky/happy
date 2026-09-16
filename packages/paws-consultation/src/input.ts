import type { ImageAttachmentInput } from '@wangjs-jacky/paws-agent';

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export function validateConsultationInput(input: {
  question: string;
  images: ImageAttachmentInput[];
}): { question: string; images: ImageAttachmentInput[] } {
  const question = input.question.trim();
  if (!question && input.images.length === 0) {
    throw new Error('Provide a question or image.');
  }
  if (input.images.length > MAX_IMAGES) {
    throw new Error('Attach at most 4 images.');
  }
  for (const image of input.images) {
    if (!IMAGE_TYPES.has(image.mimeType)) {
      throw new Error(`${image.name || 'Image'} must be PNG, JPEG, or WebP.`);
    }
    if (image.bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new Error(`${image.name || 'Image'} exceeds 10 MiB.`);
    }
  }
  return { question, images: input.images };
}

export async function imageAttachmentFromFile(file: File): Promise<ImageAttachmentInput> {
  return {
    name: file.name,
    mimeType: file.type,
    bytes: new Uint8Array(await file.arrayBuffer()),
  };
}

export async function imageAttachmentsFromFiles(
  files: readonly File[],
  existingCount: number,
): Promise<ImageAttachmentInput[]> {
  validateFileBatchMetadata(files, existingCount);
  return Promise.all(files.map(imageAttachmentFromFile));
}

export function validateFileBatchMetadata(
  files: readonly Pick<File, 'name' | 'size' | 'type'>[],
  existingCount: number,
): void {
  if (existingCount + files.length > MAX_IMAGES) {
    throw new Error('Attach at most 4 images.');
  }
  for (const file of files) {
    if (!IMAGE_TYPES.has(file.type)) {
      throw new Error(`${file.name || 'Image'} must be PNG, JPEG, or WebP.`);
    }
    if (file.size > MAX_IMAGE_BYTES) {
      throw new Error(`${file.name || 'Image'} exceeds 10 MiB.`);
    }
  }
}
