import * as React from 'react';
import { sync } from '@/sync/sync';
import { downloadEncryptedAttachment } from '@/sync/apiAttachments';
import { decryptBlob } from '@/encryption/blob';
import {
  attachmentCacheGeneration,
  captureAttachmentContext,
  subscribeAttachmentCache,
  type AttachmentContext,
} from '@/sync/attachmentCacheContext';

const MAX_CACHE_ENTRIES = 30;
const htmlCache = new Map<string, string>();
const inFlight = new Map<string, Promise<string | null>>();

subscribeAttachmentCache(() => {
  htmlCache.clear();
  inFlight.clear();
});

function rememberHtml(cacheKey: string, html: string) {
  if (htmlCache.has(cacheKey)) htmlCache.delete(cacheKey);
  htmlCache.set(cacheKey, html);
  while (htmlCache.size > MAX_CACHE_ENTRIES) {
    const oldest = htmlCache.keys().next().value;
    if (oldest === undefined) break;
    htmlCache.delete(oldest);
  }
}

/** Pre-populate the decrypted HTML cache (used by dev demo routes and tests). */
export function primeHtmlRenderDocumentCache(sessionId: string, ref: string, html: string): void {
  const generation = attachmentCacheGeneration();
  rememberHtml(`${generation}:${sessionId}:${ref}`, html);
}

async function fetchAndDecryptHtml(
  sessionId: string,
  ref: string,
  encrypted: boolean,
  context: AttachmentContext,
): Promise<string | null> {
  const credentials = sync.getCredentials();
  if (!credentials || credentials.token !== context.token || !context.isCurrent()) {
    return null;
  }

  let raw: Uint8Array;
  try {
    raw = await downloadEncryptedAttachment(credentials, sessionId, ref);
  } catch {
    return null;
  }

  let plainBytes = raw;
  if (encrypted) {
    const blobKey = sync.encryption.getSessionBlobKey(sessionId);
    if (!blobKey || blobKey.length !== 32) {
      return null;
    }
    const decrypted = decryptBlob(raw, blobKey);
    if (!decrypted) {
      return null;
    }
    plainBytes = decrypted;
  }

  await context.assertCurrent();
  if (sync.getCredentials()?.token !== context.token) return null;
  return new TextDecoder('utf-8').decode(plainBytes);
}

export type HtmlRenderDocumentState =
  | { status: 'loading' }
  | { status: 'ready'; html: string }
  | { status: 'error' };

export function useHtmlRenderDocument(
  sessionId: string | undefined,
  ref: string | undefined,
  encrypted: boolean = true,
  retryNonce: number = 0,
): HtmlRenderDocumentState {
  const generation = React.useSyncExternalStore(
    subscribeAttachmentCache,
    attachmentCacheGeneration,
    attachmentCacheGeneration,
  );
  const cacheKey = sessionId && ref ? `${generation}:${sessionId}:${ref}` : null;
  const cached = cacheKey ? htmlCache.get(cacheKey) : undefined;

  const [state, setState] = React.useState<{ key: string | null; value: HtmlRenderDocumentState }>(() => ({
    key: cacheKey,
    value: cached !== undefined ? { status: 'ready', html: cached } : { status: 'loading' },
  }));

  React.useEffect(() => {
    if (!sessionId || !ref || !cacheKey) {
      setState({ key: cacheKey, value: { status: 'error' } });
      return;
    }

    const hit = htmlCache.get(cacheKey);
    if (hit !== undefined && retryNonce === 0) {
      setState({ key: cacheKey, value: { status: 'ready', html: hit } });
      return;
    }

    if (retryNonce > 0) {
      htmlCache.delete(cacheKey);
    }

    const credentials = sync.getCredentials();
    if (!credentials) {
      setState({ key: cacheKey, value: { status: 'error' } });
      return;
    }

    let cancelled = false;
    setState({ key: cacheKey, value: { status: 'loading' } });

    const context = captureAttachmentContext(credentials, sessionId);
    let promise = inFlight.get(cacheKey);
    if (!promise) {
      promise = fetchAndDecryptHtml(sessionId, ref, encrypted, context).finally(() => {
        if (inFlight.get(cacheKey) === promise) {
          inFlight.delete(cacheKey);
        }
      });
      inFlight.set(cacheKey, promise);
    }

    void promise.then((html) => {
      if (cancelled) return;
      if (html !== null) {
        rememberHtml(cacheKey, html);
        setState({ key: cacheKey, value: { status: 'ready', html } });
      } else {
        setState({ key: cacheKey, value: { status: 'error' } });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [sessionId, ref, encrypted, cacheKey, retryNonce]);

  if (cached !== undefined && state.key === cacheKey && state.value.status !== 'ready') {
    return { status: 'ready', html: cached };
  }
  return state.key === cacheKey ? state.value : cached !== undefined ? { status: 'ready', html: cached } : { status: 'loading' };
}
