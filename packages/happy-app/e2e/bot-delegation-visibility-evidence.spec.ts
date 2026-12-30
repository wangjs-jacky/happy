import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { io, type Socket } from 'socket.io-client';
import { decodeBase64, decryptLegacy, encodeBase64, encryptLegacy } from '../../happy-cli/src/api/encryption';

const authenticatedWebUrl = process.env.HAPPY_E2E_WEB_URL!;
const e2eServerUrl = process.env.HAPPY_E2E_SERVER_URL!;
const evidenceDirectory = process.env.HAPPY_BOT_DELEGATION_EVIDENCE_DIR;
const evidencePhase = process.env.HAPPY_BOT_DELEGATION_EVIDENCE_PHASE ?? 'after';

test.use({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });

function auth(): { encryptionKey: Uint8Array; token: string } {
    const url = new URL(authenticatedWebUrl);
    const token = url.searchParams.get('dev_token');
    const secret = url.searchParams.get('dev_secret');
    if (!token || !secret || !e2eServerUrl) {
        throw new Error('Missing local E2E authentication.');
    }
    return {
        token,
        encryptionKey: new Uint8Array(Buffer.from(secret, 'base64url')),
    };
}

function authenticatedRoute(pathname: string): string {
    const url = new URL(authenticatedWebUrl);
    url.pathname = pathname;
    return url.toString();
}

function screenshotPath(caseName: string): string | null {
    if (!evidenceDirectory) return null;
    fs.mkdirSync(evidenceDirectory, { recursive: true });
    return path.join(evidenceDirectory, `${caseName}-${evidencePhase}.png`);
}

async function setAccountLanguage(request: APIRequestContext, preferredLanguage: string): Promise<void> {
    const { token, encryptionKey } = auth();
    const headers = {
        Authorization: `Bearer ${token}`,
        'X-Happy-Client': 'playwright-bot-delegation',
    };
    const getRes = await request.get(new URL('/v1/account/settings', e2eServerUrl).toString(), { headers });
    expect(getRes.ok()).toBe(true);
    const current = await getRes.json() as { settingsVersion: number };
    const postRes = await request.post(new URL('/v1/account/settings', e2eServerUrl).toString(), {
        headers,
        data: {
            expectedVersion: current.settingsVersion,
            settings: encodeBase64(encryptLegacy({ preferredLanguage }, encryptionKey)),
        },
    });
    expect(postRes.ok()).toBe(true);
}

async function createOnlineMachineWithBotsRpc(
    request: APIRequestContext,
    machineId: string,
    bots: Array<Record<string, unknown>>,
): Promise<{ dispose: () => void; pulseAlive: () => void }> {
    const { token, encryptionKey } = auth();
    const machineMetadata = {
        stewardBots: 1,
        delegation: 1,
        delegationRoles: 1,
        delegationGovernance: 1,
        host: 'paws-e2e.local',
        displayName: 'paws-e2e.local',
        platform: 'darwin',
        happyCliVersion: 'e2e-fixture',
        homeDir: '/Users/e2e',
        happyHomeDir: '/Users/e2e/.happy',
    };
    const createRes = await request.post(new URL('/v1/machines', e2eServerUrl).toString(), {
        data: {
            id: machineId,
            metadata: encodeBase64(encryptLegacy(machineMetadata, encryptionKey)),
            dataEncryptionKey: null,
        },
        headers: {
            Authorization: `Bearer ${token}`,
            'X-Happy-Client': 'playwright-bot-delegation',
        },
    });
    expect(createRes.ok()).toBe(true);

    const socket: Socket = io(e2eServerUrl, {
        auth: { token, clientType: 'machine-scoped', machineId, happyClient: 'playwright-bot-delegation' },
        autoConnect: false,
        path: '/v1/updates',
        reconnection: false,
        transports: ['websocket'],
    });
    await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Machine socket connect timeout')), 10_000);
        socket.once('connect_error', (err: Error) => { clearTimeout(timeout); reject(err); });
        socket.once('connect', () => { clearTimeout(timeout); resolve(); });
        socket.connect();
    });

    const botListMethod = `${machineId}:stewardBotList`;
    const pulseAlive = () => {
        socket.emit('machine-alive', { machineId, time: Date.now() });
    };
    pulseAlive();
    socket.emit('rpc-register', { method: botListMethod });
    const keepAlive = setInterval(pulseAlive, 500);

    socket.on('rpc-request', (data: { method: string; params: string }, callback: (response: string) => void) => {
        if (data.method === botListMethod) {
            try {
                // Validate params decrypt cleanly.
                decryptLegacy(decodeBase64(data.params), encryptionKey);
            } catch {
                // ignore empty params
            }
            callback(encodeBase64(encryptLegacy({
                success: true,
                botsRoot: '/Users/e2e/.happy/bots',
                bots,
            }, encryptionKey)));
            return;
        }
        callback(encodeBase64(encryptLegacy({ success: false, error: 'Method not found' }, encryptionKey)));
    });

    return {
        pulseAlive,
        dispose: () => {
            clearInterval(keepAlive);
            socket.close();
        },
    };
}

async function createSession(
    request: APIRequestContext,
    metadataObj: Record<string, unknown>,
): Promise<{ id: string; metadataVersion: number }> {
    const { token, encryptionKey } = auth();
    const metadata = encodeBase64(encryptLegacy(metadataObj, encryptionKey));
    const response = await request.post(new URL('/v1/sessions', e2eServerUrl).toString(), {
        data: {
            tag: `bot-delegation-${Date.now()}-${Math.random()}`,
            metadata,
            agentState: null,
            dataEncryptionKey: null,
        },
        headers: {
            Authorization: `Bearer ${token}`,
            'X-Happy-Client': 'playwright-bot-delegation',
        },
    });
    expect(response.ok()).toBe(true);
    const body = await response.json() as { session: { id: string; metadataVersion?: number } };
    return { id: body.session.id, metadataVersion: body.session.metadataVersion ?? 1 };
}

async function updateSessionMetadata(
    sessionId: string,
    expectedVersion: number,
    metadataObj: Record<string, unknown>,
): Promise<void> {
    const { token, encryptionKey } = auth();
    const socket = io(e2eServerUrl, {
        auth: { token, clientType: 'session-scoped', sessionId, happyClient: 'playwright-bot-delegation' },
        autoConnect: false,
        path: '/v1/updates',
        reconnection: false,
        transports: ['websocket'],
    });
    await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Socket connect timeout')), 10_000);
        socket.once('connect_error', (err: Error) => { clearTimeout(timeout); reject(err); });
        socket.once('connect', () => { clearTimeout(timeout); resolve(); });
        socket.connect();
    });
    try {
        const ack = await socket.timeout(10_000).emitWithAck('update-metadata', {
            sid: sessionId,
            expectedVersion,
            metadata: encodeBase64(encryptLegacy(metadataObj, encryptionKey)),
        }) as { result?: string };
        expect(ack?.result).toBe('success');
    } finally {
        socket.close();
    }
}

async function keepSessionAlive(sessionId: string, thinking = false): Promise<{ dispose: () => void; pulse: () => void }> {
    const { token } = auth();
    const socket: Socket = io(e2eServerUrl, {
        auth: { token, clientType: 'session-scoped', sessionId, happyClient: 'playwright-bot-delegation' },
        autoConnect: false,
        path: '/v1/updates',
        reconnection: false,
        transports: ['websocket'],
    });
    await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Session keep-alive connect timeout')), 10_000);
        socket.once('connect_error', (err: Error) => { clearTimeout(timeout); reject(err); });
        socket.once('connect', () => { clearTimeout(timeout); resolve(); });
        socket.connect();
    });
    const pulse = () => {
        socket.emit('session-alive', { sid: sessionId, time: Date.now(), thinking });
    };
    pulse();
    const timer = setInterval(pulse, 500);
    return {
        pulse,
        dispose: () => {
            clearInterval(timer);
            socket.close();
        },
    };
}

async function appendMessages(
    request: APIRequestContext,
    sessionId: string,
    envelopes: Array<Record<string, unknown>>,
): Promise<void> {
    const { token, encryptionKey } = auth();
    const response = await request.post(
        new URL(`/v3/sessions/${encodeURIComponent(sessionId)}/messages`, e2eServerUrl).toString(),
        {
            data: {
                messages: envelopes.map((envelope, index) => ({
                    content: encodeBase64(encryptLegacy({ role: 'session', content: envelope }, encryptionKey)),
                    localId: `bot-delegation-msg-${Date.now()}-${index}-${Math.random()}`,
                })),
            },
            headers: {
                Authorization: `Bearer ${token}`,
                'X-Happy-Client': 'playwright-bot-delegation',
            },
        },
    );
    expect(response.ok()).toBe(true);
}

async function switchToGinghamDark(page: Page): Promise<void> {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(authenticatedRoute('/settings/appearance'));
    await page.getByText('Gingham', { exact: true }).click();
    await expect.poll(() => page.locator('body').evaluate((element) => (
        window.getComputedStyle(element).backgroundColor
    ))).toBe('rgb(18, 24, 33)');
}

test('[BOT-DELEGATION-VISIBILITY] 子代理卡片显示 Bot 头像且左侧 Bots 栏实时展开运行中委派任务', async ({ page, request }) => {
    const disposers: Array<() => void> = [];
    const machineId = `e2e-bot-delegation-${Date.now()}`;
    const baseTime = Date.now() - 42_000;

    try {
        await setAccountLanguage(request, 'zh-Hans');

        const bots = [
            {
                botId: 'global-steward',
                scope: 'global',
                name: '大总管',
                avatar: 'steward',
                templateId: 'multi-model-dev',
                defaultAgent: 'antigravity',
                scopePath: '/Users/e2e/.happy/bots/global-steward',
                proactivePush: true,
                initialized: true,
                updatedAt: baseTime,
            },
            {
                botId: 'visual-creator',
                scope: 'global',
                name: '视频工作室 Bot',
                avatar: 'steward',
                mascot: 'creator',
                templateId: 'staged-creation',
                defaultAgent: 'antigravity',
                scopePath: '/Users/e2e/.happy/bots/visual-creator',
                proactivePush: true,
                initialized: true,
                updatedAt: baseTime + 100,
            },
        ];

        const machine = await createOnlineMachineWithBotsRpc(request, machineId, bots);
        disposers.push(machine.dispose);

        const parentMetaBase: Record<string, unknown> = {
            path: '/workspace/demo-studio',
            host: 'paws-e2e.local',
            machineId,
            name: '主会话 · 短视频脚本策划',
            summary: { text: '主会话 · 短视频脚本策划', updatedAt: baseTime },
            flavor: 'antigravity',
            currentOperatingModeCode: 'default',
            models: [{ code: 'gemini-4-neon', value: 'gemini-4-neon' }],
            currentModelCode: 'gemini-4-neon',
            lifecycleState: 'running',
            startedBy: 'terminal',
            capabilities: { delegation: 1, delegationRoutes: 1, delegationGovernance: 1 },
        };
        const parent = await createSession(request, parentMetaBase);
        const parentAlive = await keepSessionAlive(parent.id, false);
        disposers.push(parentAlive.dispose);

        const child = await createSession(request, {
            path: '/Users/e2e/.happy/bots/visual-creator',
            host: 'paws-e2e.local',
            machineId,
            name: '制作产品演示短视频',
            summary: { text: '制作产品演示短视频', updatedAt: baseTime + 200 },
            flavor: 'antigravity',
            lifecycleState: 'running',
            startedBy: 'daemon',
            parentSessionId: parent.id,
            delegatedTask: { parentSessionId: parent.id, taskId: 'task-bot-video-1' },
            stewardBot: {
                botId: 'visual-creator',
                scope: 'global',
                name: '视频工作室 Bot',
                avatar: 'steward',
                mascot: 'creator',
                scopePath: '/Users/e2e/.happy/bots/visual-creator',
                delegatedBot: true,
            },
        });
        const childAlive = await keepSessionAlive(child.id, true);
        disposers.push(childAlive.dispose);

        await appendMessages(request, child.id, [
            {
                id: 'child-msg-1',
                time: baseTime + 250,
                role: 'agent',
                turn: 'turn-1',
                ev: { t: 'text', text: '正在按分镜脚本生成动画镜头并合成音轨，完成后将自动回传成品。' },
            },
        ]);

        await appendMessages(request, parent.id, [
            {
                id: 'parent-msg-1',
                time: baseTime,
                role: 'user',
                turn: 'turn-1',
                ev: { t: 'text', text: '把这个分镜脚本交给视频工作室 Bot 按流水线出片。' },
            },
            {
                id: 'parent-msg-2',
                time: baseTime + 100,
                role: 'agent',
                turn: 'turn-1',
                ev: { t: 'text', text: '已正式派发给视频工作室 Bot 按全套流水线出片，任务在后台运行中，完成后会自动唤醒并把成品回传给你。' },
            },
        ]);

        await updateSessionMetadata(parent.id, parent.metadataVersion, {
            ...parentMetaBase,
            delegationV2: {
                version: 2,
                roles: [],
                tasks: [
                    {
                        id: 'task-bot-video-1',
                        parentSessionId: parent.id,
                        childSessionId: child.id,
                        title: '制作产品演示短视频',
                        roleName: '视频工作室 Bot',
                        agent: 'antigravity',
                        model: 'gemini-4-neon',
                        effort: 'high',
                        version: 1,
                        status: 'running',
                        startedAt: baseTime + 200,
                        updatedAt: baseTime + 400,
                        resultAvailable: false,
                    },
                ],
            },
            delegationGovernanceV1: {
                version: 1,
                tasks: [
                    {
                        taskId: 'task-bot-video-1',
                        parentSessionId: parent.id,
                        version: 1,
                        maxVersions: 3,
                        maxRevisions: 2,
                        approvedExtraRevisions: 0,
                        severityGate: 'p0-p1-block',
                        awaitingDecision: false,
                        updatedAt: baseTime + 400,
                    },
                ],
            },
        });

        await switchToGinghamDark(page);
        await page.goto(authenticatedRoute(`/session/${parent.id}`));

        const botRow = page.getByTestId('sidebar-bot-row-visual-creator');
        const delegatedGroup = page.getByTestId('delegated-task-group');
        await expect(botRow).toBeVisible({ timeout: 20_000 });
        await expect(delegatedGroup).toBeVisible({ timeout: 20_000 });

        if (evidencePhase === 'after') {
            await expect(page.getByTestId('activity-subagent-bot-avatar-task-bot-video-1')).toBeVisible({ timeout: 15_000 });
            await expect(page.getByTestId(`sidebar-bot-delegated-${child.id}`)).toBeVisible({ timeout: 15_000 });
        }

        // Wait briefly for mascot images to finish decoding cleanly.
        await page.mouse.move(10, 10);
        await page.waitForTimeout(500);

        const case2Path = screenshotPath('case-2-sidebar-live-delegated');
        if (case2Path) {
            await page.screenshot({ path: case2Path });
        }

        const case1Path = screenshotPath('case-1-subagent-bot-avatar');
        if (case1Path) {
            const box = await delegatedGroup.boundingBox();
            expect(box).not.toBeNull();
            if (box) {
                await page.screenshot({
                    path: case1Path,
                    clip: {
                        x: Math.max(0, Math.floor(box.x - 12)),
                        y: Math.max(0, Math.floor(box.y - 12)),
                        width: Math.min(1440, Math.ceil(box.width + 24)),
                        height: Math.min(900, Math.ceil(box.height + 24)),
                    },
                });
            }
        }

        if (evidencePhase === 'after') {
            // Verify clicking the delegated row in sidebar jumps directly to the live child session.
            await page.getByTestId(`sidebar-bot-delegated-${child.id}`).click();
            await expect(page).toHaveURL(new RegExp(`/session/${child.id}`));
        }
    } finally {
        for (const dispose of disposers) {
            try { dispose(); } catch { /* ignore */ }
        }
    }
});
