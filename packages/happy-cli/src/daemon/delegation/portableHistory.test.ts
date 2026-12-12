import axios from 'axios';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiMachineClient } from '@/api/apiMachine';
import { encodeBase64, encrypt } from '@/api/encryption';
import type { Metadata } from '@/api/types';
import { PORTABLE_CONTEXT_DIRECTORY_NAME, PortableContextStore } from '@/continuation/portableContextStore';
import {
    buildFrozenParentArchive,
    buildPortableItemsFromDecryptedRows,
    mountFrozenArchiveToChild,
} from './portableHistory';

vi.mock('axios', () => ({ default: { get: vi.fn() } }));

const tempDirs: string[] = [];
const stores: PortableContextStore[] = [];

afterEach(async () => {
    for (const store of stores.splice(0)) await store.dispose();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
});

const enc = (key: Uint8Array, value: unknown) => ({
    t: 'encrypted',
    c: encodeBase64(encrypt(key, 'legacy', value)),
});

describe('delegated frozen parent history & deterministic map mounting', () => {
    it('projects user messages, screenshots, structured tool calls, missing results, and excludes private reasoning/sidechains', () => {
        const items = buildPortableItemsFromDecryptedRows('parent-1', [
            { seq: 1, content: { role: 'user', content: { type: 'text', text: 'Build phase 1' } } },
            {
                seq: 2,
                content: {
                    role: 'session',
                    content: {
                        type: 'session',
                        data: {
                            id: 'f1',
                            time: 2,
                            role: 'user',
                            ev: {
                                t: 'file',
                                ref: 'sessions/parent-1/attachments/screen-1.png',
                                name: 'screen-1.png',
                                size: 4200,
                                kind: 'image',
                                mimeType: 'image/png',
                                encrypted: true,
                            },
                        },
                    },
                },
            },
            {
                seq: 3,
                content: {
                    role: 'session',
                    content: {
                        type: 'session',
                        data: {
                            id: 'r1',
                            time: 3,
                            role: 'agent',
                            ev: { t: 'tool-call-start', call: 'priv-1', name: 'GeminiReasoning', args: { secret: true } },
                        },
                    },
                },
            },
            {
                seq: 4,
                content: {
                    role: 'session',
                    content: {
                        type: 'session',
                        data: {
                            id: 'r2',
                            time: 4,
                            role: 'agent',
                            ev: { t: 'tool-call-end', call: 'priv-1', output: 'private thought' },
                        },
                    },
                },
            },
            {
                seq: 5,
                content: {
                    role: 'session',
                    content: {
                        type: 'session',
                        data: {
                            id: 't1',
                            time: 5,
                            role: 'agent',
                            ev: { t: 'tool-call-start', call: 'call-1', name: 'edit_file', args: { Path: '/repo/src/a.ts' } },
                        },
                    },
                },
            },
            {
                seq: 6,
                content: {
                    role: 'session',
                    content: {
                        type: 'session',
                        data: {
                            id: 't2',
                            time: 6,
                            role: 'agent',
                            ev: { t: 'tool-call-end', call: 'call-1', status: 'completed' },
                        },
                    },
                },
            },
            {
                seq: 7,
                content: {
                    role: 'session',
                    content: {
                        type: 'session',
                        data: {
                            id: 's1',
                            time: 7,
                            role: 'agent',
                            subagent: 'sub-1',
                            ev: { t: 'text', text: 'sidechain noise' },
                        },
                    },
                },
            },
        ]);

        expect(items.map(i => i.id)).toEqual(['parent-1/1/0', 'parent-1/2/0', 'parent-1/5/0', 'parent-1/6/0']);
        expect(items[1].attachments?.[0]).toMatchObject({
            id: 'parent-1/2/0/attachment',
            name: 'screen-1.png',
            kind: 'image',
        });
        expect(items[3].nativeResultMissing).toBe(true);
        expect(JSON.stringify(items)).not.toContain('private thought');
        expect(JSON.stringify(items)).not.toContain('sidechain noise');
    });

    it('merges committed inherited prefix from parent PortableContextStore with live encrypted server messages and mounts into real child store with live thread_read verification', async () => {
        const happyHome = mkdtempSync(join(tmpdir(), 'paws-home-'));
        tempDirs.push(happyHome);
        const parentKey = new Uint8Array(32).fill(7);
        const childKey = new Uint8Array(32).fill(9);
        const serverUrl = 'https://relay.test';

        // Seed parent's inherited prefix archive (as if parent was handed off from an earlier session with seq=2 screenshot).
        const ancestorArchive = {
            snapshot: {
                version: 1 as const,
                id: '11111111-1111-4111-8111-111111111111',
                rootSessionId: 'ancestor',
                sourceSessionId: 'ancestor',
                heads: [{ sessionId: 'ancestor', afterSeq: 0, throughSeq: 5 }],
                items: [
                    {
                        id: 'ancestor/2/0',
                        sourceSessionId: 'ancestor',
                        seq: 2,
                        role: 'tool' as const,
                        text: 'Historical attachment: mockup.png\nUse thread_attachment with attachmentId ancestor/2/0/attachment to read the original.',
                        attachments: [{
                            id: 'ancestor/2/0/attachment',
                            sourceSessionId: 'ancestor',
                            ref: 'sessions/ancestor/attachments/mockup.png',
                            name: 'mockup.png',
                            size: 1024,
                            kind: 'image' as const,
                            mimeType: 'image/png',
                            encrypted: true,
                        }],
                    },
                    {
                        id: 'ancestor/3/0',
                        sourceSessionId: 'ancestor',
                        seq: 3,
                        role: 'user' as const,
                        text: 'Original discussion goal from ancestor session',
                    },
                ],
            },
            blobKeys: { ancestor: encodeBase64(new Uint8Array(32).fill(3)) },
        };
        const rawAncestor = JSON.stringify(ancestorArchive);
        const ancestorSha = createHash('sha256').update(rawAncestor).digest('hex');

        const parentStore = new PortableContextStore({
            directory: join(happyHome, PORTABLE_CONTEXT_DIRECTORY_NAME),
            sessionId: 'parent-session',
            serverUrl,
            token: 'token',
            encryptionKey: parentKey,
            descriptor: () => undefined,
        });
        stores.push(parentStore);
        await parentStore.initialize();
        await parentStore.upload({ action: 'append', snapshotId: ancestorArchive.snapshot.id, index: 0, chunk: rawAncestor });
        const committedParent = await parentStore.upload({
            action: 'commit',
            snapshotId: ancestorArchive.snapshot.id,
            chunks: 1,
            sha256: ancestorSha,
        });

        vi.mocked(axios.get).mockResolvedValueOnce({
            data: {
                messages: [
                    { seq: 1, content: enc(parentKey, { role: 'user', content: { type: 'text', text: 'Keep existing Tab shortcut untouched.' } }) },
                    { seq: 2, content: enc(parentKey, { role: 'session', content: { type: 'session', data: { id: 'm2', time: 2, role: 'agent', ev: { t: 'text', text: '## Final Plan\nImplement Phase 1 cleanly.' } } } }) },
                ],
                hasMore: false,
            },
        });

        const prepared = await buildFrozenParentArchive({
            happyHomeDir: happyHome,
            serverUrl,
            token: 'token',
            parentId: 'parent-session',
            parentMetadata: {
                path: '/repo',
                flavor: 'antigravity',
                machineId: 'machine-1',
                portableContext: committedParent.descriptor,
            } as Metadata,
            encryptionKey: parentKey,
            encryptionVariant: 'legacy',
            pinnedItemIds: ['parent-session/1/0'],
        });

        expect(prepared.summary.itemCount).toBe(4);
        expect(prepared.summary.attachmentCount).toBe(1);
        expect(prepared.archive.snapshot.heads).toEqual([
            { sessionId: 'ancestor', afterSeq: 0, throughSeq: 5 },
            { sessionId: 'parent-session', afterSeq: 0, throughSeq: 2 },
        ]);
        expect(prepared.previewText).toContain('mockup.png');
        expect(prepared.previewText).toContain('attachmentId=ancestor/2/0/attachment');
        expect(prepared.previewText).toContain('Keep existing Tab shortcut untouched.');

        // Now mount into a REAL child PortableContextStore via simulated session RPC and verify live thread_read!
        const childStore = new PortableContextStore({
            directory: join(happyHome, PORTABLE_CONTEXT_DIRECTORY_NAME),
            sessionId: 'child-session',
            serverUrl,
            token: 'token',
            encryptionKey: childKey,
            descriptor: () => undefined,
        });
        stores.push(childStore);
        await childStore.initialize();

        const callSessionRpc = vi.fn(async (_id: string, _enc: unknown, method: string, body: unknown) => {
            if (method === 'portable-context-upload') return childStore.upload(body);
            if (method === 'portable-context-verify') {
                const req = body as { snapshotId: string; sha256: string };
                const probe = await childStore.read({ limit: 1 });
                const parsed = JSON.parse(probe.content[0].type === 'text' ? probe.content[0].text : '{}') as { snapshotId: string; total: number };
                return { verified: true as const, snapshotId: parsed.snapshotId, sha256: req.sha256, total: parsed.total };
            }
            throw new Error(`Unexpected RPC ${method}`);
        }) as unknown as ApiMachineClient['callSessionRpc'];

        const mounted = await mountFrozenArchiveToChild({
            childId: 'child-session',
            childPid: 555,
            childMetadata: {
                path: '/repo--paws-1234',
                flavor: 'codex',
                machineId: 'machine-1',
                hostPid: 555,
                portableContextProtocol: 1,
                portableContextCompression: { gzip: true, hostPid: 555 },
            } as Metadata,
            childEncryption: { encryptionKey: childKey, encryptionVariant: 'legacy' },
            archive: prepared.archive,
            sha256: prepared.sha256,
            callSessionRpc,
        });

        expect(mounted.id).toBe(prepared.summary.snapshotId);
        expect(mounted.sha256).toBe(prepared.sha256);

        // Live child thread_read can now read both ancestor screenshot item and parent live items.
        const listResult = await childStore.read({ limit: 10 });
        const listPayload = JSON.parse(listResult.content[0].type === 'text' ? listResult.content[0].text : '{}') as {
            snapshotId: string;
            total: number;
            items: Array<{ id: string }>;
        };
        expect(listPayload.snapshotId).toBe(prepared.summary.snapshotId);
        expect(listPayload.total).toBe(4);
        expect(listPayload.items.map(item => item.id)).toContain('ancestor/2/0');
    });

    it('fails explicitly without silent downgrade when child lacks portableContextProtocol or fails thread_read verification', async () => {
        const archive = {
            snapshot: {
                version: 1 as const,
                id: '22222222-2222-4222-8222-222222222222',
                rootSessionId: 'p',
                sourceSessionId: 'p',
                heads: [{ sessionId: 'p', afterSeq: 0, throughSeq: 1 }],
                items: [{ id: 'p/1/0', sourceSessionId: 'p', seq: 1, role: 'user' as const, text: 'hello' }],
            },
            blobKeys: {},
        };
        const sha = createHash('sha256').update(JSON.stringify(archive)).digest('hex');
        const rpc = vi.fn();

        await expect(mountFrozenArchiveToChild({
            childId: 'child',
            childPid: 1,
            childMetadata: { path: '/repo', flavor: 'codex', machineId: 'm', hostPid: 1 } as Metadata,
            childEncryption: { encryptionKey: new Uint8Array(32).fill(1), encryptionVariant: 'legacy' },
            archive,
            sha256: sha,
            callSessionRpc: rpc as unknown as ApiMachineClient['callSessionRpc'],
        })).rejects.toThrow(/portableContextProtocol=1/);
        expect(rpc).not.toHaveBeenCalled();

        rpc.mockImplementation(async (_id, _enc, method) => {
            if (method === 'portable-context-upload') {
                return {
                    success: true,
                    descriptor: {
                        version: 1,
                        id: archive.snapshot.id,
                        sha256: sha,
                        rootSessionId: 'p',
                        sourceSessionId: 'p',
                        heads: archive.snapshot.heads,
                    },
                };
            }
            if (method === 'portable-context-verify') {
                return { verified: true, snapshotId: archive.snapshot.id, sha256: sha, total: 999 };
            }
            return {};
        });

        await expect(mountFrozenArchiveToChild({
            childId: 'child',
            childPid: 1,
            childMetadata: { path: '/repo', flavor: 'codex', machineId: 'm', hostPid: 1, portableContextProtocol: 1 } as Metadata,
            childEncryption: { encryptionKey: new Uint8Array(32).fill(1), encryptionVariant: 'legacy' },
            archive,
            sha256: sha,
            callSessionRpc: rpc as unknown as ApiMachineClient['callSessionRpc'],
        })).rejects.toThrow(/failed live thread_read verification/);
    });
});
