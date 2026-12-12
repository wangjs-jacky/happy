import axios from 'axios';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { z } from 'zod';
import {
    buildPortableContextPreview,
    PortableContextArchiveSchema,
    PortableContextDescriptorSchema,
    ToolPayloadBlobRefSchema,
    type DelegatedTaskAttachedHistory,
    type PortableContextArchive,
    type PortableContextAttachment,
    type PortableContextDescriptor,
    type PortableContextHead,
    type PortableContextItem,
} from '@slopus/happy-wire';
import type { ApiMachineClient } from '@/api/apiMachine';
import { decodeBase64, decrypt, encodeBase64 } from '@/api/encryption';
import type { Metadata } from '@/api/types';
import { PORTABLE_CONTEXT_DIRECTORY_NAME, PortableContextStore } from '@/continuation/portableContextStore';

export const DELEGATED_HISTORY_PREVIEW_BYTES = 24_000;
const UPLOAD_CHUNK_CHARS = 48_000;
const MIN_COMPRESSED_UPLOAD_CHARS = 48_000;
const EXPLICIT_RUNTIME_FAILURE = /\b(?:error|failed|failure|aborted|interrupted|cancelled|canceled|could not|unable to|exited unexpectedly|crashed)\b|失败|错误|中断|取消|异常退出/i;
const SAFE_ATTACHMENT_FILENAME = /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/;

const verifyReplySchema = z.object({
    verified: z.literal(true),
    snapshotId: z.string().uuid(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    total: z.number().int().nonnegative(),
}).strict();

const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');
const stringify = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value ?? null);
const cleanUserText = (text: string): string => text
    .replace(/<!-- happy:system-prompt:start -->[\s\S]*?<!-- happy:system-prompt:end -->/g, '')
    .replace(/<!-- happy:paws-origin:[^>]*-->/g, '')
    .trim();

export interface DecryptedSessionRow {
    seq: number;
    content: unknown;
}

export interface PreparedDelegatedHistory {
    archive: PortableContextArchive;
    sha256: string;
    summary: DelegatedTaskAttachedHistory;
    previewText: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function sameHistoryHeads(actual: readonly PortableContextHead[], expected: readonly PortableContextHead[]): boolean {
    return actual.length === expected.length && actual.every((head, index) => {
        const other = expected[index];
        return head.sessionId === other.sessionId && head.afterSeq === other.afterSeq && head.throughSeq === other.throughSeq;
    });
}

function buildToolBlobAttachment(
    value: unknown,
    sourceSessionId: string,
    itemId: string,
    field: 'input' | 'output',
): { attachment: PortableContextAttachment; notice: string } | undefined {
    if (value === undefined) return undefined;
    const parsed = ToolPayloadBlobRefSchema.safeParse(value);
    if (!parsed.success) throw new Error('Invalid tool payload blob reference in parent history');
    const reference = parsed.data;
    const prefix = `sessions/${sourceSessionId}/attachments/`;
    if (!reference.ref.startsWith(prefix) || !SAFE_ATTACHMENT_FILENAME.test(reference.ref.slice(prefix.length))) {
        throw new Error('Tool payload blob reference belongs to another session');
    }
    const attachment: PortableContextAttachment = {
        id: `${itemId}/${field}-json`,
        sourceSessionId,
        ref: reference.ref,
        name: `tool-${field}.json`,
        size: reference.byteLength,
        kind: 'file',
        mimeType: 'application/json',
        encrypted: true,
    };
    const notice = `\n\nFull original ${field} is a JSON encrypted attachment. Use thread_attachment with attachmentId ${attachment.id}.\n`
        + `Expected JSON byteLength: ${reference.byteLength}; expected SHA-256: ${reference.sha256}.`;
    return { attachment, notice };
}

/**
 * Deterministically project decrypted server messages from one session segment
 * into PortableContextItem records, excluding private reasoning and sidechains.
 */
export function buildPortableItemsFromDecryptedRows(sessionId: string, rows: readonly DecryptedSessionRow[]): PortableContextItem[] {
    const privateToolIds = new Set<string>();
    for (const row of rows) {
        const record = asRecord(row.content);
        if (!record) continue;
        const content = asRecord(record.content);
        const protocol = record.role === 'session'
            ? asRecord(content?.data)
            : record.role === 'agent' && content?.type === 'session'
                ? asRecord(content.data)
                : null;
        const ev = asRecord(protocol?.ev);
        if (ev?.t === 'tool-call-start' && typeof ev.call === 'string' && typeof ev.name === 'string'
            && ['CodexReasoning', 'GeminiReasoning'].includes(ev.name)) {
            privateToolIds.add(ev.call);
        }
        if (record.role === 'agent' && (content?.type === 'acp' || content?.type === 'codex')) {
            const data = asRecord(content.data);
            if (data?.type === 'tool-call' && typeof data.callId === 'string' && typeof data.name === 'string'
                && ['CodexReasoning', 'GeminiReasoning'].includes(data.name)) {
                privateToolIds.add(data.callId);
            }
        }
    }

    const out: PortableContextItem[] = [];
    for (const row of rows) {
        if (!Number.isSafeInteger(row.seq) || row.seq <= 0) {
            throw new Error('Parent history contains an invalid sequence number');
        }
        const record = asRecord(row.content);
        if (!record) throw new Error('Parent history contains an unreadable record');

        const makeItem = (
            index: number,
            role: PortableContextItem['role'],
            text: string,
            extra?: Partial<Pick<PortableContextItem, 'attachments' | 'nativeToolCallId' | 'nativeResultMissing'>>,
        ): PortableContextItem => ({
            id: `${sessionId}/${row.seq}/${index}`,
            sourceSessionId: sessionId,
            seq: row.seq,
            role,
            text,
            ...(extra?.attachments?.length ? { attachments: extra.attachments } : {}),
            ...(extra?.nativeToolCallId ? { nativeToolCallId: extra.nativeToolCallId } : {}),
            ...(extra?.nativeResultMissing ? { nativeResultMissing: true } : {}),
        });

        const content = asRecord(record.content);
        const meta = asRecord(record.meta);

        // 1. User message
        if (record.role === 'user') {
            const rawText = typeof meta?.displayText === 'string'
                ? meta.displayText
                : typeof content?.text === 'string' ? content.text : '';
            const cleaned = cleanUserText(rawText);
            if (cleaned) out.push(makeItem(0, 'user', cleaned));
            continue;
        }

        // 2. Unified session protocol envelope (Codex / Antigravity / Claude)
        const protocol = record.role === 'session'
            ? asRecord(content?.data)
            : record.role === 'agent' && content?.type === 'session'
                ? asRecord(content.data)
                : null;
        if (protocol) {
            if (protocol.subagent) continue;
            const ev = asRecord(protocol.ev);
            if (!ev || typeof ev.t !== 'string') continue;

            if (ev.t === 'text') {
                if (ev.thinking === true || typeof ev.text !== 'string') continue;
                const text = protocol.role === 'user' ? cleanUserText(ev.text) : ev.text;
                if (text) out.push(makeItem(0, protocol.role === 'user' ? 'user' : 'assistant', text));
                continue;
            }
            if (ev.t === 'file') {
                const ref = typeof ev.ref === 'string' ? ev.ref : '';
                const name = typeof ev.name === 'string' ? ev.name : 'attachment';
                const size = typeof ev.size === 'number' && Number.isSafeInteger(ev.size) && ev.size >= 0 ? ev.size : 0;
                const kind = ev.kind === 'image' || ev.kind === 'file' || ev.kind === 'audio' || ev.kind === 'video' ? ev.kind : 'image';
                const mimeType = typeof ev.mimeType === 'string' ? ev.mimeType : undefined;
                const encrypted = ev.encrypted !== false;
                const prefix = `sessions/${sessionId}/attachments/`;
                const attachmentId = `${sessionId}/${row.seq}/0/attachment`;
                if (ref.startsWith(prefix) && SAFE_ATTACHMENT_FILENAME.test(ref.slice(prefix.length))) {
                    const attachment: PortableContextAttachment = {
                        id: attachmentId,
                        sourceSessionId: sessionId,
                        ref,
                        name,
                        size,
                        kind,
                        ...(mimeType ? { mimeType } : {}),
                        encrypted,
                    };
                    out.push(makeItem(
                        0,
                        'tool',
                        `Historical attachment: ${name}\nUse thread_attachment with attachmentId ${attachmentId} to read the original.`,
                        { attachments: [attachment] },
                    ));
                } else {
                    out.push(makeItem(
                        0,
                        'tool',
                        `Historical attachment: ${name} (${size}B, kind=${kind}) [original attachment reference unavailable for materialization].`,
                    ));
                }
                continue;
            }
            if (ev.t === 'tool-call-start') {
                const callId = typeof ev.call === 'string' ? ev.call : '';
                const name = typeof ev.name === 'string' ? ev.name : 'tool';
                if (!callId || privateToolIds.has(callId)) continue;
                const itemId = `${sessionId}/${row.seq}/0`;
                const blob = buildToolBlobAttachment(ev.argsBlob, sessionId, itemId, 'input');
                out.push(makeItem(
                    0,
                    'tool',
                    `Historical tool call ${callId}: ${name}\n${blob ? '[Inline input preview only; not the complete original.]\n' : ''}${stringify(ev.args)}${blob?.notice ?? ''}`,
                    { ...(blob ? { attachments: [blob.attachment] } : {}), nativeToolCallId: callId },
                ));
                continue;
            }
            if (ev.t === 'tool-call-end') {
                const callId = typeof ev.call === 'string' ? ev.call : '';
                if (!callId || privateToolIds.has(callId)) continue;
                const itemId = `${sessionId}/${row.seq}/0`;
                const blob = buildToolBlobAttachment(ev.outputBlob, sessionId, itemId, 'output');
                const hasOutput = Object.hasOwn(ev, 'output');
                const status = typeof ev.status === 'string' ? ev.status : 'unknown';
                const missing = !hasOutput && !blob;
                const body = missing
                    ? '[The result body is absent from the persisted source record; the cause is unknown.]'
                    : stringify(ev.output);
                out.push(makeItem(
                    0,
                    'tool',
                    `Historical tool result for ${callId} (${status}):\n${blob ? '[Inline output preview only; not the complete original.]\n' : ''}${body}${blob?.notice ?? ''}`,
                    {
                        ...(blob ? { attachments: [blob.attachment] } : {}),
                        nativeToolCallId: callId,
                        ...(missing ? { nativeResultMissing: true } : {}),
                    },
                ));
                continue;
            }
            if (ev.t === 'turn-end' && (ev.status === 'failed' || ev.status === 'cancelled')) {
                const turnId = typeof protocol.turn === 'string' ? protocol.turn : String(protocol.id ?? row.seq);
                out.push(makeItem(0, 'event', `Historical turn ${turnId} ended with status ${ev.status}.`));
            }
            continue;
        }

        // 3. Legacy agent envelopes (acp / codex / output / event)
        if (record.role === 'agent' && content) {
            if (content.type === 'event') {
                const data = asRecord(content.data);
                if (data?.type === 'message' && typeof data.message === 'string' && EXPLICIT_RUNTIME_FAILURE.test(data.message)) {
                    out.push(makeItem(0, 'event', `Historical runtime notice:\n${data.message}`));
                }
                continue;
            }
            if (content.type === 'acp' || content.type === 'codex') {
                const data = asRecord(content.data);
                if (!data || typeof data.type !== 'string') continue;
                if (['reasoning', 'thinking', 'permission-request', 'token_count'].includes(data.type)) continue;
                if (data.type === 'message' && typeof data.message === 'string' && data.message) {
                    out.push(makeItem(0, 'assistant', data.message));
                } else if (data.type === 'turn_aborted') {
                    out.push(makeItem(0, 'event', 'Historical turn was interrupted (legacy provider turn_aborted).'));
                } else if (data.type === 'file-edit' && typeof data.filePath === 'string') {
                    out.push(makeItem(
                        0,
                        'tool',
                        `Historical tool call ${String(data.id ?? row.seq)}: file-edit\n${JSON.stringify({ filePath: data.filePath, description: data.description, diff: data.diff })}`,
                    ));
                } else if (data.type === 'tool-call') {
                    const callId = typeof data.callId === 'string' ? data.callId : typeof data.id === 'string' ? data.id : '';
                    const name = typeof data.name === 'string' ? data.name : 'tool';
                    if (!callId || privateToolIds.has(callId)) continue;
                    const itemId = `${sessionId}/${row.seq}/0`;
                    const blob = buildToolBlobAttachment(data.inputBlob, sessionId, itemId, 'input');
                    out.push(makeItem(
                        0,
                        'tool',
                        `Historical tool call ${callId}: ${name}\n${blob ? '[Inline input preview only; not the complete original.]\n' : ''}${stringify(data.input)}${blob?.notice ?? ''}`,
                        { ...(blob ? { attachments: [blob.attachment] } : {}), nativeToolCallId: callId },
                    ));
                } else if (data.type === 'tool-result' || data.type === 'tool-call-result') {
                    const callId = typeof data.callId === 'string' ? data.callId : '';
                    if (!callId || privateToolIds.has(callId)) continue;
                    const itemId = `${sessionId}/${row.seq}/0`;
                    const blob = buildToolBlobAttachment(data.outputBlob, sessionId, itemId, 'output');
                    const status = data.isError === true ? 'failed' : 'completed';
                    out.push(makeItem(
                        0,
                        'tool',
                        `Historical tool result for ${callId} (${status}):\n${blob ? '[Inline output preview only; not the complete original.]\n' : ''}${stringify(data.output)}${blob?.notice ?? ''}`,
                        { ...(blob ? { attachments: [blob.attachment] } : {}), nativeToolCallId: callId },
                    ));
                }
                continue;
            }
            if (content.type === 'output') {
                const data = asRecord(content.data);
                if (!data || data.isSidechain === true) continue;
                if (data.type === 'summary' && typeof data.summary === 'string') {
                    out.push(makeItem(0, 'event', `Historical compaction summary:\n${data.summary}`));
                    continue;
                }
                const message = asRecord(data.message);
                const blocks = message?.content;
                if (typeof blocks === 'string') {
                    const role = data.type === 'user' ? 'user' : 'assistant';
                    const text = role === 'user' ? cleanUserText(blocks) : blocks;
                    if (text) out.push(makeItem(0, role, text));
                    continue;
                }
                if (Array.isArray(blocks)) {
                    blocks.forEach((rawBlock, index) => {
                        const block = asRecord(rawBlock);
                        if (!block) return;
                        if (block.type === 'text' && typeof block.text === 'string' && block.text) {
                            const role = data.type === 'user' ? 'user' : 'assistant';
                            const text = role === 'user' ? cleanUserText(block.text) : block.text;
                            if (text) out.push(makeItem(index, role, text));
                        } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
                            if (privateToolIds.has(block.id)) return;
                            const itemId = `${sessionId}/${row.seq}/${index}`;
                            const blob = buildToolBlobAttachment(block.inputBlob, sessionId, itemId, 'input');
                            out.push(makeItem(
                                index,
                                'tool',
                                `Historical tool call ${block.id}: ${block.name}\n${blob ? '[Inline input preview only; not the complete original.]\n' : ''}${stringify(block.input)}${blob?.notice ?? ''}`,
                                { ...(blob ? { attachments: [blob.attachment] } : {}), nativeToolCallId: block.id },
                            ));
                        } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
                            if (privateToolIds.has(block.tool_use_id)) return;
                            const itemId = `${sessionId}/${row.seq}/${index}`;
                            const blob = buildToolBlobAttachment(block.outputBlob, sessionId, itemId, 'output');
                            const status = block.is_error === true ? 'failed' : 'completed';
                            out.push(makeItem(
                                index,
                                'tool',
                                `Historical tool result for ${block.tool_use_id} (${status}):\n${blob ? '[Inline output preview only; not the complete original.]\n' : ''}${stringify(block.content)}${blob?.notice ?? ''}`,
                                { ...(blob ? { attachments: [blob.attachment] } : {}), nativeToolCallId: block.tool_use_id },
                            ));
                        }
                    });
                }
            }
        }
    }
    return out;
}

async function readInheritedParentArchive(options: {
    happyHomeDir: string;
    parentId: string;
    serverUrl: string;
    token: string;
    encryptionKey: Uint8Array;
    metadata: Metadata;
}): Promise<PortableContextArchive | undefined> {
    if (!options.metadata.portableContext || options.metadata.portableContextBoundary) {
        return undefined;
    }
    const expected = PortableContextDescriptorSchema.parse(options.metadata.portableContext);
    let savedBoundary: Metadata['portableContextBoundary'];
    const store = new PortableContextStore({
        directory: join(options.happyHomeDir, PORTABLE_CONTEXT_DIRECTORY_NAME),
        sessionId: options.parentId,
        serverUrl: options.serverUrl,
        token: options.token,
        encryptionKey: options.encryptionKey,
        descriptor: () => expected,
        boundary: () => options.metadata.portableContextBoundary ?? savedBoundary,
    });
    try {
        await store.initialize();
        savedBoundary = store.getSavedBoundary();
        const chunks: string[] = [];
        let offset = 0;
        let encoding: 'gzip-base64' | undefined;
        for (;;) {
            const page = await store.exportPage({ textOffset: offset, acceptEncoding: 'gzip-base64' });
            if (page.descriptor.id !== expected.id || page.descriptor.sha256 !== expected.sha256) {
                throw new Error('Parent inherited portable history descriptor changed while freezing');
            }
            if (offset === 0) encoding = page.encoding;
            else if (page.encoding !== encoding) throw new Error('Parent inherited portable history encoding changed mid-export');
            chunks.push(page.chunk);
            if (page.nextTextOffset === null) break;
            offset = page.nextTextOffset;
        }
        const joined = chunks.join('');
        const raw = encoding === 'gzip-base64'
            ? gunzipSync(Buffer.from(joined, 'base64')).toString('utf8')
            : joined;
        if (sha256Hex(raw) !== expected.sha256) {
            throw new Error('Parent inherited portable history digest mismatch');
        }
        return PortableContextArchiveSchema.parse(JSON.parse(raw));
    } finally {
        await store.dispose();
    }
}

async function fetchDecryptedParentRows(options: {
    serverUrl: string;
    token: string;
    parentId: string;
    encryptionKey: Uint8Array;
    encryptionVariant: 'legacy' | 'dataKey';
    afterSeq: number;
}): Promise<{ rows: DecryptedSessionRow[]; throughSeq: number }> {
    const rows: DecryptedSessionRow[] = [];
    let cursor = options.afterSeq;
    let maxSeq = options.afterSeq;
    for (let page = 0; page < 200; page += 1) {
        const response = await axios.get<{
            messages?: Array<{ seq: number; content?: { t?: string; c?: string } }>;
            hasMore?: boolean;
        }>(`${options.serverUrl}/v3/sessions/${encodeURIComponent(options.parentId)}/messages`, {
            params: { after_seq: cursor, limit: 100 },
            headers: { Authorization: `Bearer ${options.token}` },
            timeout: 30_000,
            maxRedirects: 0,
        });
        const messages = Array.isArray(response.data?.messages) ? response.data.messages : [];
        if (messages.length === 0) break;
        for (const message of messages) {
            if (!Number.isSafeInteger(message.seq) || message.seq <= cursor) continue;
            if (message.seq > maxSeq) maxSeq = message.seq;
            if (message.content?.t !== 'encrypted' || typeof message.content.c !== 'string') {
                throw new Error(`Parent session message seq=${message.seq} is not encrypted`);
            }
            const decrypted = decrypt(options.encryptionKey, options.encryptionVariant, decodeBase64(message.content.c));
            if (decrypted === null || decrypted === undefined) {
                throw new Error(`Failed to decrypt parent session message seq=${message.seq}`);
            }
            rows.push({ seq: message.seq, content: decrypted });
        }
        if (maxSeq === cursor || (!response.data?.hasMore && messages.length < 100)) break;
        cursor = maxSeq;
    }
    return { rows, throughSeq: maxSeq };
}

/**
 * Freeze a complete, immutable PortableContextArchive from a live parent session
 * (merging any already-committed inherited prefix + live encrypted messages)
 * and generate the zero-LLM deterministic context map preview.
 */
export async function buildFrozenParentArchive(options: {
    happyHomeDir?: string;
    serverUrl: string;
    token: string;
    parentId: string;
    parentMetadata: Metadata;
    encryptionKey: Uint8Array;
    encryptionVariant: 'legacy' | 'dataKey';
    pinnedItemIds?: readonly string[];
    previewByteCap?: number;
}): Promise<PreparedDelegatedHistory> {
    const inherited = options.happyHomeDir
        ? await readInheritedParentArchive({
            happyHomeDir: options.happyHomeDir,
            parentId: options.parentId,
            serverUrl: options.serverUrl,
            token: options.token,
            encryptionKey: options.encryptionKey,
            metadata: options.parentMetadata,
        })
        : undefined;

    if (!options.happyHomeDir && options.parentMetadata.portableContext && !options.parentMetadata.portableContextBoundary) {
        throw new Error('Cannot freeze parent history: inherited portable history directory is unavailable');
    }

    const afterSeq = options.parentMetadata.portableContextBoundary?.afterSeq ?? 0;
    const { rows, throughSeq } = await fetchDecryptedParentRows({
        serverUrl: options.serverUrl,
        token: options.token,
        parentId: options.parentId,
        encryptionKey: options.encryptionKey,
        encryptionVariant: options.encryptionVariant,
        afterSeq,
    });
    const liveItems = buildPortableItemsFromDecryptedRows(options.parentId, rows);

    const inheritedHeads = (inherited?.snapshot.heads ?? []).filter(head => head.sessionId !== options.parentId);
    const heads: PortableContextHead[] = [
        ...inheritedHeads,
        { sessionId: options.parentId, afterSeq, throughSeq },
    ];
    const inheritedItems = (inherited?.snapshot.items ?? []).filter(item => item.sourceSessionId !== options.parentId);
    const items: PortableContextItem[] = [...inheritedItems, ...liveItems];

    const blobKeys: Record<string, string> = { ...(inherited?.blobKeys ?? {}) };
    delete blobKeys[options.parentId];
    if (liveItems.some(item => item.attachments?.some(file => file.encrypted))) {
        blobKeys[options.parentId] = encodeBase64(options.encryptionKey);
    }

    const rootSessionId = inherited?.snapshot.rootSessionId
        ?? options.parentMetadata.conversationRootSessionId
        ?? options.parentId;
    const archive = PortableContextArchiveSchema.parse({
        snapshot: {
            version: 1,
            id: randomUUID(),
            rootSessionId,
            sourceSessionId: options.parentId,
            heads,
            items,
        },
        blobKeys,
    });
    const raw = JSON.stringify(archive);
    const sha256 = sha256Hex(raw);
    const attachmentCount = archive.snapshot.items.reduce((sum, item) => sum + (item.attachments?.length ?? 0), 0);
    const previewText = buildPortableContextPreview(
        archive.snapshot,
        [],
        options.previewByteCap ?? DELEGATED_HISTORY_PREVIEW_BYTES,
        { ...(options.pinnedItemIds?.length ? { pinnedItemIds: options.pinnedItemIds } : {}) },
    );

    return {
        archive,
        sha256,
        summary: {
            snapshotId: archive.snapshot.id,
            sha256,
            sourceSessionId: options.parentId,
            itemCount: archive.snapshot.items.length,
            attachmentCount,
        },
        previewText,
    };
}

/**
 * Upload, commit, and explicitly verify via live thread_read probe that a delegated
 * child worker can read the frozen parent snapshot before turn 1 is dispatched.
 * Fails loudly on any mismatch or capability gap; never silently degrades.
 */
export async function mountFrozenArchiveToChild(options: {
    childId: string;
    childPid: number;
    childMetadata: Metadata;
    childEncryption: { encryptionKey: Uint8Array; encryptionVariant: 'legacy' | 'dataKey' };
    archive: PortableContextArchive;
    sha256: string;
    callSessionRpc: ApiMachineClient['callSessionRpc'];
}): Promise<PortableContextDescriptor> {
    if (options.childMetadata.portableContextProtocol !== 1) {
        throw new Error('Delegated worker does not advertise portableContextProtocol=1; cannot mount frozen history');
    }
    const raw = JSON.stringify(options.archive);
    if (sha256Hex(raw) !== options.sha256) {
        throw new Error('Frozen parent archive digest mismatch before upload');
    }

    let payload = raw;
    let encoding: 'gzip-base64' | undefined;
    const supportsGzip = options.childMetadata.portableContextCompression?.gzip === true
        && options.childMetadata.portableContextCompression.hostPid === options.childPid;
    if (supportsGzip && raw.length >= MIN_COMPRESSED_UPLOAD_CHARS) {
        const compressed = gzipSync(raw).toString('base64');
        if (compressed.length < raw.length) {
            payload = compressed;
            encoding = 'gzip-base64';
        }
    }

    const snapshotId = options.archive.snapshot.id;
    const chunkCount = Math.max(1, Math.ceil(payload.length / UPLOAD_CHUNK_CHARS));
    for (let index = 0; index < chunkCount; index += 1) {
        const chunk = payload.slice(index * UPLOAD_CHUNK_CHARS, (index + 1) * UPLOAD_CHUNK_CHARS);
        const reply = await options.callSessionRpc<{ success?: boolean }>(
            options.childId,
            options.childEncryption,
            'portable-context-upload',
            { action: 'append', snapshotId, index, chunk },
            30_000,
        );
        if (!reply?.success) {
            throw new Error(`Failed to upload portable history chunk ${index + 1}/${chunkCount} to delegated worker`);
        }
    }

    const committed = await options.callSessionRpc<{ success?: boolean; descriptor?: unknown }>(
        options.childId,
        options.childEncryption,
        'portable-context-upload',
        {
            action: 'commit',
            snapshotId,
            chunks: chunkCount,
            sha256: options.sha256,
            ...(encoding ? { encoding } : {}),
        },
        30_000,
    );
    const parsedDescriptor = PortableContextDescriptorSchema.safeParse(committed?.descriptor);
    if (
        !committed?.success
        || !parsedDescriptor.success
        || parsedDescriptor.data.id !== snapshotId
        || parsedDescriptor.data.sha256 !== options.sha256
        || parsedDescriptor.data.rootSessionId !== options.archive.snapshot.rootSessionId
        || parsedDescriptor.data.sourceSessionId !== options.archive.snapshot.sourceSessionId
        || !sameHistoryHeads(parsedDescriptor.data.heads, options.archive.snapshot.heads)
    ) {
        throw new Error('Delegated worker did not confirm committed portable history descriptor');
    }

    const verifiedRaw = await options.callSessionRpc(
        options.childId,
        options.childEncryption,
        'portable-context-verify',
        { snapshotId, sha256: options.sha256 },
        30_000,
    );
    const verified = verifyReplySchema.safeParse(verifiedRaw);
    if (
        !verified.success
        || verified.data.snapshotId !== snapshotId
        || verified.data.sha256 !== options.sha256
        || verified.data.total !== options.archive.snapshot.items.length
    ) {
        throw new Error('Delegated worker failed live thread_read verification for mounted history');
    }

    return parsedDescriptor.data;
}
