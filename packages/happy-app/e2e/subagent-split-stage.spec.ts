import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { io } from 'socket.io-client';
import { encodeBase64, encryptLegacy } from '../../happy-cli/src/api/encryption';

const authenticatedWebUrl = process.env.HAPPY_E2E_WEB_URL!;
const e2eServerUrl = process.env.HAPPY_E2E_SERVER_URL!;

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

async function createSession(
    request: APIRequestContext,
    metadataObj: Record<string, unknown>,
): Promise<{ id: string; metadataVersion: number }> {
    const { token, encryptionKey } = auth();
    const metadata = encodeBase64(encryptLegacy(metadataObj, encryptionKey));
    const response = await request.post(new URL('/v1/sessions', e2eServerUrl).toString(), {
        data: {
            tag: `subagent-split-${Date.now()}-${Math.random()}`,
            metadata,
            agentState: null,
            dataEncryptionKey: null,
        },
        headers: {
            Authorization: `Bearer ${token}`,
            'X-Happy-Client': 'playwright-subagent-split',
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
        auth: { token, clientType: 'session-scoped', sessionId, happyClient: 'playwright-subagent-split' },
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
                    localId: `subagent-split-msg-${Date.now()}-${index}-${Math.random()}`,
                })),
            },
            headers: {
                Authorization: `Bearer ${token}`,
                'X-Happy-Client': 'playwright-subagent-split',
            },
        },
    );
    expect(response.ok()).toBe(true);
}

async function prepareBrowser(page: Page): Promise<void> {
    await page.addInitScript(() => {
        window.localStorage.setItem(
            'mmkv.default\\local-settings',
            JSON.stringify({
                themePreference: 'dark',
                themePack: 'gingham',
                desktopRightPanelCollapsed: true,
            }),
        );
    });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 1560, height: 900 });
}

test('delegated tasks open in Orca split stage, auto-split on 2nd click, tile 2x2 on one click, embed live child session, and persist across reload', async ({ page, request }) => {
    test.setTimeout(120_000);
    const baseTime = Date.now() - 10_000;

    // Create a live child session owned by the same account so Task 1 exposes the [实时会话] tab.
    const childSession = await createSession(request, {
        path: '/workspace/subagent-split-demo',
        host: 'paws-e2e.local',
        machineId: 'machine-subagent-split',
        name: 'Codex 只读复审子会话',
        summary: { text: 'Codex 只读复审子会话', updatedAt: baseTime },
        flavor: 'codex',
        lifecycleState: 'running',
        startedBy: 'terminal',
    });
    await appendMessages(request, childSession.id, [
        {
            id: 'child-msg-1',
            time: baseTime + 50,
            role: 'agent',
            turn: 'child-turn-1',
            ev: { t: 'text', text: 'LIVE_CHILD_STREAM_MARKER: 正在核对第 2 轮复审改动。' },
        },
    ]);

    const parentMetaBase = {
        path: '/workspace/subagent-split-demo',
        host: 'paws-e2e.local',
        machineId: 'machine-subagent-split',
        name: '多代理分屏 E2E 主会话',
        summary: { text: '多代理分屏 E2E 主会话', updatedAt: baseTime },
        flavor: 'codex',
        currentOperatingModeCode: 'default',
        models: [{ code: 'gpt-6.3-astra', value: 'gpt-6.3-astra' }],
        currentModelCode: 'gpt-6.3-astra',
        lifecycleState: 'running',
        startedBy: 'terminal',
        capabilities: { delegation: 1 },
    };
    const parent = await createSession(request, parentMetaBase);

    await appendMessages(request, parent.id, [
        {
            id: 'parent-msg-1',
            time: baseTime,
            role: 'user',
            turn: 'turn-1',
            ev: { t: 'text', text: '派发 4 个并行评审子代理检查代码。' },
        },
        {
            id: 'parent-msg-2',
            time: baseTime + 100,
            role: 'agent',
            turn: 'turn-1',
            ev: { t: 'text', text: '已派发 4 个委派子代理，点击卡片或在右上角一键平铺查看。' },
        },
    ]);

    const tasks = [
        {
            id: 'task-rev-1',
            parentSessionId: parent.id,
            childSessionId: childSession.id,
            title: '复审 1 · 架构审查',
            roleName: 'Codex 复审',
            agent: 'codex',
            model: 'gpt-6.3-astra',
            effort: 'high',
            version: 1,
            status: 'running',
            startedAt: baseTime + 200,
            updatedAt: baseTime + 400,
            resultAvailable: false,
        },
        {
            id: 'task-rev-2',
            parentSessionId: parent.id,
            title: '复审 2 · 安全核查',
            roleName: 'AGY 复审',
            agent: 'antigravity',
            model: 'gemini-4-neon',
            version: 1,
            status: 'running',
            startedAt: baseTime + 210,
            updatedAt: baseTime + 410,
            resultAvailable: false,
        },
        {
            id: 'task-rev-3',
            parentSessionId: parent.id,
            title: '复审 3 · 单测核验',
            roleName: 'Codex 单测',
            agent: 'codex',
            model: 'gpt-6.3-astra',
            version: 2,
            status: 'completed',
            startedAt: baseTime + 220,
            updatedAt: baseTime + 420,
            finishedAt: baseTime + 420,
            resultAvailable: true,
        },
        {
            id: 'task-rev-4',
            parentSessionId: parent.id,
            title: '复审 4 · 综合裁决',
            roleName: '裁判',
            agent: 'antigravity',
            model: 'gemini-4-neon',
            version: 3,
            status: 'running',
            startedAt: baseTime + 230,
            updatedAt: baseTime + 430,
            resultAvailable: false,
        },
    ];

    await updateSessionMetadata(parent.id, parent.metadataVersion, {
        ...parentMetaBase,
        delegationV2: {
            version: 2,
            roles: [],
            tasks,
        },
        delegationGovernanceV1: {
            version: 1,
            tasks: [{
                taskId: 'task-rev-4',
                parentSessionId: parent.id,
                version: 3,
                maxVersions: 3,
                maxRevisions: 2,
                approvedExtraRevisions: 0,
                severityGate: 'p0-p1-block',
                awaitingDecision: true,
                gateId: 'gate-rev-4',
                gateReason: 'revision-limit-reached',
                gateHeadline: '需要人工拍板',
                recommendedAction: 'accept',
                verdictCounts: { p0: 0, p1: 1, p2: 0 },
                updatedAt: baseTime + 430,
            }],
        },
    });

    await prepareBrowser(page);
    await page.goto(authenticatedRoute(`/session/${parent.id}`));

    // Wait for delegated task group to render in Main Chat
    await expect(page.getByTestId('delegated-task-group')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('activity-subagent-task-rev-1')).toBeVisible();
    await expect(page.getByTestId('subagent-activity-group-tile')).toBeVisible();

    // Case 1: Click 1st delegated task -> opens in Orca split stage (NOT old drawer) and shows live child session
    await page.getByTestId('activity-subagent-task-rev-1').click();
    await expect(page.getByTestId('sidechat-split-stage')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('sidechat-tab-sc-delegated-task-rev-1')).toBeVisible();
    await expect(page.getByTestId('sidechat-tab-status-sc-delegated-task-rev-1')).toHaveAttribute('data-status', 'running');
    await expect(page.getByTestId('delegation-panel-back')).toHaveCount(0);
    await expect(page.getByTestId('delegation-live-session')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('LIVE_CHILD_STREAM_MARKER')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('activity-subagent-open-task-rev-1')).toBeVisible();

    // Case 2: Click 2nd delegated task -> auto-splits a 2nd right pane (both visible simultaneously!)
    await page.getByTestId('activity-subagent-task-rev-2').click();
    await expect(page.getByTestId('sidechat-tab-sc-delegated-task-rev-2')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-testid="sidechat-workspace"]:visible')).toHaveCount(2);
    await expect(page.getByTestId('activity-subagent-open-task-rev-2')).toBeVisible();

    // Case 3: One-click "Tile right" -> symmetric 2x2 right-side grid beside Main (4 visible right panes)
    await page.getByTestId('subagent-activity-group-tile').click();
    await expect(page.locator('[data-testid="sidechat-workspace"]:visible')).toHaveCount(4, { timeout: 10_000 });
    await expect(page.getByTestId('sidechat-tab-status-sc-delegated-task-rev-3')).toHaveAttribute('data-status', 'completed');
    await expect(page.getByTestId('sidechat-tab-status-sc-delegated-task-rev-4')).toHaveAttribute('data-status', 'attention');
    await expect(page.getByTestId('sidechat-tab-badge-sc-delegated-task-rev-4')).toContainText('v3/3');

    const rects = await page.locator('[data-testid="sidechat-workspace"]:visible').evaluateAll((els) =>
        els.map((el) => {
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.x / 10) * 10, y: Math.round(r.y / 10) * 10, width: Math.round(r.width), height: Math.round(r.height) };
        }),
    );
    expect(new Set(rects.map(r => r.x)).size).toBe(2);
    expect(new Set(rects.map(r => r.y)).size).toBe(2);
    for (const r of rects) {
        expect(r.width).toBeGreaterThanOrEqual(220);
        expect(r.height).toBeGreaterThanOrEqual(160);
    }

    // Case 4: Reload page -> 2x2 subagent split layout restores cleanly from persistence
    await page.reload();
    await expect(page.getByTestId('sidechat-split-stage')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="sidechat-workspace"]:visible')).toHaveCount(4, { timeout: 15_000 });
    await expect(page.getByTestId('sidechat-tab-sc-delegated-task-rev-1')).toBeVisible();
    await expect(page.getByTestId('sidechat-tab-sc-delegated-task-rev-4')).toBeVisible();

    // Case 5: Closing one tab removes its pane while leaving the remaining 3 panes visible
    await page.getByTestId('sidechat-tab-close-sc-delegated-task-rev-4').click();
    await expect(page.locator('[data-testid="sidechat-workspace"]:visible')).toHaveCount(3, { timeout: 10_000 });
    await expect(page.getByTestId('sidechat-tab-sc-delegated-task-rev-4')).toHaveCount(0);

    // Case 6: Collapsing split clears "Open" pills on Main Chat rows (P1-2)
    await page.getByTestId('sidechat-collapse-split').click();
    await expect(page.getByTestId('sidechat-split-stage')).toBeHidden({ timeout: 10_000 });
    await expect(page.getByTestId('activity-subagent-open-task-rev-1')).toHaveCount(0);
});
