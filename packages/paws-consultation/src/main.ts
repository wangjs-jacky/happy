import QRCode from 'qrcode';
import {
  BrowserCredentialProvider,
  PawsAgentClient,
  startBrowserAccountLink,
  type ImageAttachmentInput,
  type Machine,
  type PawsAgentEvent,
  type SupportedAgent,
} from '@wangjs-jacky/paws-agent/browser';
import { runConsultation } from './consultation';
import { ConnectionBinding, ConnectionOperationGate, MemoryKeyValueStorage, credentialKeyForServer } from './connection';
import { imageAttachmentsFromFiles, validateConsultationInput } from './input';
import { RemoteAgent } from './remoteAgent';
import { ConsultationRunRegistry, type RunOutcome, type RunRecord } from './runRegistry';
import type { ConsultationEvent, ConsultationReport, RemoteAgentEvent, RoleId } from './types';
import './styles.css';

const STAGES = ['analyses', 'review', 'revisions', 'synthesis', 'completed'] as const;
const ROLES: RoleId[] = ['trend', 'structure', 'micro', 'moderator'];
const storage = new MemoryKeyValueStorage();
const registry = new ConsultationRunRegistry();
const connectionOps = new ConnectionOperationGate();
const serverInput = element<HTMLInputElement>('server-url');
const binding = new ConnectionBinding(storage, serverInput.value);
const machineSelect = element<HTMLSelectElement>('machine');
const directoryInput = element<HTMLInputElement>('directory');
const agentSelect = element<HTMLSelectElement>('agent');
const questionInput = element<HTMLTextAreaElement>('question');
const imageInput = element<HTMLInputElement>('images');
const timeline = element<HTMLDivElement>('timeline');
const progress = element<HTMLOListElement>('progress');
const status = element<HTMLParagraphElement>('status');
const startButton = element<HTMLButtonElement>('start');
const stopButton = element<HTMLButtonElement>('stop');
const linkButton = element<HTMLButtonElement>('link-account');
const disconnectButton = element<HTMLButtonElement>('disconnect');
const browseButton = element<HTMLButtonElement>('browse-directory');
const roleRuns = element<HTMLDivElement>('role-runs');

let provider: BrowserCredentialProvider | null = null;
let client: PawsAgentClient | null = null;
let unsubscribeClient: (() => void) | null = null;
let linkController: AbortController | null = null;
let currentRun: { id: string; controller: AbortController } | null = null;
let selectedImages: Array<{ file: File; input: ImageAttachmentInput; url: string }> = [];
let report: ConsultationReport | null = null;
let activeServer = binding.serverUrl;

function boot(): void {
  linkButton.addEventListener('click', () => void linkAccount());
  element<HTMLButtonElement>('cancel-link').addEventListener('click', cancelLink);
  disconnectButton.addEventListener('click', () => void disconnect());
  browseButton.addEventListener('click', () => void browseDirectory(directoryInput.value));
  machineSelect.addEventListener('change', () => {
    if (currentRun || connectionOps.busy) return setStatus('连接切换或会诊运行期间不能更改执行目标。', true);
    reconcileControls();
  });
  imageInput.addEventListener('change', () => void addImages(imageInput.files));
  startButton.addEventListener('click', () => void startConsultation());
  stopButton.addEventListener('click', stopConsultation);
  element<HTMLButtonElement>('close-dialog').addEventListener('click', () => element<HTMLDialogElement>('role-dialog').close());
  element<HTMLButtonElement>('export-json').addEventListener('click', () => report && download(
    'paws-consultation.json',
    JSON.stringify({ report, runs: registry.list() }, null, 2),
    'application/json',
  ));
  element<HTMLButtonElement>('export-text').addEventListener('click', () => report && download('paws-consultation.txt', textReport(report), 'text/plain'));
  renderProgress();
  reconcileControls();
}

async function linkAccount(): Promise<void> {
  if (currentRun) return setStatus('请先停止当前会诊，再更改账户或服务器。', true);
  if (connectionOps.busy) return setStatus('已有账户连接操作正在进行。', true);
  const token = connectionOps.begin();
  const controller = new AbortController();
  linkController = controller;
  reconcileControls();
  try {
    const nextServer = await binding.changeServer(serverInput.value, location.protocol);
    requireCurrentConnectionOp(token);
    serverInput.value = nextServer;
    const nextProvider = new BrowserCredentialProvider(storage, credentialKeyForServer(nextServer));
    setStatus('正在启动安全账户连接…');

    if (!(await nextProvider.getCredentials())) {
      requireCurrentConnectionOp(token);
      const link = await startBrowserAccountLink({ serverUrl: nextServer, credentials: nextProvider, signal: controller.signal });
      requireCurrentConnectionOp(token);
      element<HTMLImageElement>('link-qr').src = await QRCode.toDataURL(link.qrUrl, { width: 220, margin: 1 });
      requireCurrentConnectionOp(token);
      element<HTMLDivElement>('link-panel').hidden = false;
      setStatus('请使用 Paws 扫描二维码并批准这个浏览器客户端。');
      await link.waitForAuthorization({ signal: controller.signal });
      requireCurrentConnectionOp(token);
    }
    await connectClient(token, nextProvider, nextServer);
  } catch (error) {
    if (connectionOps.isCurrent(token)) {
      if (!isAbort(error)) setError(error);
      else setStatus('已取消账户连接。');
    }
  } finally {
    if (connectionOps.isCurrent(token)) {
      connectionOps.end(token);
    }
    if (linkController === controller) {
      linkController = null;
      element<HTMLDivElement>('link-panel').hidden = true;
    }
    reconcileControls();
  }
}

async function connectClient(token: number, nextProvider: BrowserCredentialProvider, nextServer: string): Promise<void> {
  const candidate = new PawsAgentClient({ serverUrl: nextServer, credentials: nextProvider });
  try {
    await candidate.connect();
    requireCurrentConnectionOp(token);
    const machines = await candidate.machines.list({ active: true });
    requireCurrentConnectionOp(token);

    const previous = client;
    unsubscribeClient?.();
    client = candidate;
    provider = nextProvider;
    activeServer = nextServer;
    unsubscribeClient = candidate.subscribe(handleClientEvent);
    await previous?.dispose().catch(() => {});
    requireCurrentConnectionOp(token);
    renderMachines(machines);
    element('connection-state').textContent = '已连接';
    element('connection-state').classList.add('ready');
    setStatus(machines.length ? '连接成功。请选择机器和已有远端目录。' : '连接成功，但当前没有在线机器。');
  } catch (error) {
    if (candidate !== client) await candidate.dispose().catch(() => {});
    throw error;
  }
}

async function disconnect(): Promise<void> {
  if (currentRun) return setStatus('请先停止当前会诊，再断开连接。', true);
  if (connectionOps.busy) return setStatus('请等待当前账户连接操作结束。', true);
  const token = connectionOps.begin();
  reconcileControls();
  try {
    const previousClient = client;
    const previousProvider = provider;
    unsubscribeClient?.();
    unsubscribeClient = null;
    await previousClient?.dispose();
    requireCurrentConnectionOp(token);
    client = null;
    await previousProvider?.clearCredentials();
    requireCurrentConnectionOp(token);
    provider = null;
    machineSelect.replaceChildren(option('', '请先连接账户'));
    element('connection-state').textContent = '未连接';
    element('connection-state').classList.remove('ready');
    setStatus('已断开连接，并清除内存凭证。');
  } catch (error) {
    if (connectionOps.isCurrent(token)) setError(error);
  } finally {
    connectionOps.end(token);
    reconcileControls();
  }
}

function cancelLink(): void {
  const controller = linkController;
  if (!controller) return;
  controller.abort(new DOMException('已取消账户连接', 'AbortError'));
  connectionOps.invalidate();
  linkController = null;
  element<HTMLDivElement>('link-panel').hidden = true;
  setStatus('已取消账户连接。');
  reconcileControls();
}

async function browseDirectory(path: string): Promise<void> {
  if (currentRun || connectionOps.busy) return setStatus('连接切换或会诊运行期间不能更改远端目录。', true);
  if (!client || !machineSelect.value) return;
  try {
    const result = await client.machines.browseDirectory({ machineId: machineSelect.value, path });
    if (!result.success) throw new Error(result.error);
    directoryInput.value = result.path;
    const list = element<HTMLDivElement>('directory-list');
    list.replaceChildren();
    if (result.parent) list.append(directoryButton('↑ 上一级', result.parent));
    for (const entry of result.directories) list.append(directoryButton(entry.isProjectRoot ? `◆ ${entry.name}` : entry.name, entry.path));
    if (!result.directories.length && !result.parent) list.append(textNode('没有可浏览的子目录。'));
  } catch (error) {
    setError(error);
  }
}

function directoryButton(label: string, path: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'directory-choice';
  button.textContent = label;
  button.title = path;
  button.addEventListener('click', () => void browseDirectory(path));
  return button;
}

async function addImages(files: FileList | null): Promise<void> {
  if (currentRun || connectionOps.busy) return setStatus('连接切换或会诊运行期间不能更改输入图片。', true);
  if (!files) return;
  try {
    const fileArray = [...files];
    const convertedInputs = await imageAttachmentsFromFiles(fileArray, selectedImages.length);
    const converted = fileArray.map((file, index) => ({ file, input: convertedInputs[index] }));
    validateConsultationInput({
      question: questionInput.value || '图片校验',
      images: [...selectedImages.map(item => item.input), ...converted.map(item => item.input)],
    });
    selectedImages.push(...converted.map(item => ({ ...item, url: URL.createObjectURL(item.file) })));
    renderImages();
  } catch (error) {
    setError(error);
  } finally {
    imageInput.value = '';
  }
}

function renderImages(): void {
  const list = element<HTMLDivElement>('image-list');
  list.replaceChildren();
  selectedImages.forEach((item, index) => {
    const card = document.createElement('figure');
    const image = document.createElement('img');
    image.src = item.url;
    image.alt = item.file.name;
    const caption = document.createElement('figcaption');
    caption.textContent = `${item.file.name} · ${formatBytes(item.file.size)}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'icon-button';
    remove.setAttribute('aria-label', `移除 ${item.file.name}`);
    remove.textContent = '×';
    remove.disabled = Boolean(currentRun) || connectionOps.busy;
    remove.addEventListener('click', () => {
      if (currentRun) return setStatus('会诊运行期间不能更改输入图片。', true);
      URL.revokeObjectURL(item.url);
      selectedImages.splice(index, 1);
      renderImages();
    });
    card.append(image, caption, remove);
    list.append(card);
  });
}

async function startConsultation(): Promise<void> {
  if (!client) return setStatus('请先连接账户。', true);
  if (connectionOps.busy) return setStatus('请等待账户连接操作结束。', true);
  if (currentRun) return setStatus('当前已有一场会诊在运行。', true);

  let runId: string | null = null;
  let outcome: Exclude<RunOutcome, 'running'> = 'failed';
  try {
    const validated = validateConsultationInput({ question: questionInput.value, images: selectedImages.map(item => item.input) });
    if (!machineSelect.value) throw new Error('请选择一台在线机器。');
    if (!directoryInput.value.trim()) throw new Error('请选择或输入已有远端目录。');
    resetRunView();
    const controller = new AbortController();
    runId = registry.begin(activeServer);
    currentRun = { id: runId, controller };
    renderRunRecord(registry.get(runId)!);
    setRunLocked(true);
    const capturedRunId = runId;
    const onEvent = (event: ConsultationEvent) => handleConsultationEvent(capturedRunId, event);
    const runClient = client;
    const runner = new RemoteAgent({
      sdk: runClient,
      machineId: machineSelect.value,
      directory: directoryInput.value.trim(),
      agent: agentSelect.value as SupportedAgent,
      onEvent,
    });
    setStatus('正在启动三个相互独立的真实 Agent 分析会话…');
    report = await runConsultation({
      ...validated,
      machineId: machineSelect.value,
      directory: directoryInput.value.trim(),
      agent: agentSelect.value as SupportedAgent,
    }, runner, onEvent, controller.signal);
    outcome = 'completed';
    renderReport(report);
    setStatus('会诊已根据远端持久化 Agent 回合完成。');
  } catch (error) {
    const stoppedByUser = isAbort(error) && currentRun?.controller.signal.aborted;
    outcome = stoppedByUser ? 'stopped' : 'failed';
    // Abort all sibling watches after any branch failure. This only stops browser
    // observation/downstream coordination; it does not claim remote cancellation.
    if (currentRun && !currentRun.controller.signal.aborted) {
      currentRun.controller.abort(new DOMException('同级分支失败，停止浏览器协调', 'AbortError'));
    }
    if (stoppedByUser) setStatus('浏览器协调已停止。远端已接收的工作可能继续，请通过角色会话卡查看。', true);
    else setError(error);
  } finally {
    if (runId) {
      registry.finish(runId, outcome);
      const record = registry.get(runId);
      if (record) renderRunRecord(record);
    }
    if (!runId || currentRun?.id === runId) currentRun = null;
    setRunLocked(false);
  }
}

function stopConsultation(): void {
  if (!currentRun) return;
  currentRun.controller.abort(new DOMException('用户停止浏览器协调', 'AbortError'));
  setStatus('正在停止观察并阻止后续步骤。远端执行不保证会停止。');
}

function setRunLocked(locked: boolean): void {
  void locked;
  reconcileControls();
  renderImages();
}

function reconcileControls(): void {
  const transitioning = connectionOps.busy;
  const running = currentRun !== null;
  const connected = client !== null;
  serverInput.disabled = transitioning || running;
  linkButton.disabled = transitioning || running;
  disconnectButton.disabled = transitioning || running || !connected;
  machineSelect.disabled = transitioning || running || !connected;
  directoryInput.disabled = transitioning || running || !connected;
  agentSelect.disabled = transitioning || running || !connected;
  questionInput.disabled = transitioning || running;
  imageInput.disabled = transitioning || running;
  browseButton.disabled = transitioning || running || !connected || !machineSelect.value;
  startButton.disabled = transitioning || running || !connected;
  stopButton.disabled = !running;
}

function requireCurrentConnectionOp(token: number): void {
  if (!connectionOps.isCurrent(token)) throw new DOMException('连接操作已失效', 'AbortError');
}

function handleClientEvent(event: PawsAgentEvent): void {
  if (event.type === 'connection') element('connection-state').textContent = connectionLabel(event.state);
  if (event.type === 'request') {
    const owner = registry.findSession(event.sessionId);
    if (!owner) return;
    renderPermissionRequest(owner.runId, owner.role, event.sessionId);
    if (currentRun?.id === owner.runId) setStatus('远端 Agent 正在 Paws 中等待你的操作。', true);
  }
  if (event.type === 'error') setError(event.error);
}

function handleConsultationEvent(runId: string, event: ConsultationEvent): void {
  if (event.type === 'stage') {
    if (currentRun?.id === runId) updateProgress(event.stage, event.status);
    return;
  }
  if (event.type === 'report') return;
  const remote = event as RemoteAgentEvent;
  const record = registry.handle(runId, remote);
  if (!record) return;
  renderRunRecord(record);
  refreshOpenTrace(runId, remote.role);
  if (remote.type === 'status' && currentRun?.id === runId) {
    setStatus(`${roleLabel(remote.role)} · ${statusLabel(remote.status)}${remote.detail ? ` · ${remote.detail}` : ''}`, remote.status === 'failed');
  }
  if (remote.type === 'public-statement' && currentRun?.id === runId) appendStatement(runId, remote.role, remote.text);
}

function appendStatement(runId: string, role: RoleId, text: string): void {
  removeEmptyTimeline();
  const card = document.createElement('article');
  card.className = 'statement';
  const header = document.createElement('div');
  header.className = 'statement-heading';
  const label = document.createElement('strong');
  label.textContent = roleLabel(role);
  const detail = document.createElement('button');
  detail.type = 'button';
  detail.className = 'text-button';
  detail.textContent = '查看轨迹';
  detail.addEventListener('click', () => openTrace(runId, role));
  header.append(label, detail);
  const body = document.createElement('p');
  body.textContent = text;
  card.append(header, body);
  timeline.append(card);
}

function renderRunRecord(record: RunRecord): void {
  roleRuns.querySelector('.empty')?.remove();
  let group = roleRuns.querySelector<HTMLElement>(`[data-run-id="${record.id}"]`);
  if (!group) {
    group = document.createElement('section');
    group.className = 'role-run';
    group.dataset.runId = record.id;
    const heading = document.createElement('strong');
    heading.className = 'run-title';
    heading.dataset.part = 'title';
    const grid = document.createElement('div');
    grid.className = 'role-grid';
    for (const role of ROLES) grid.append(createRoleCard(record.id, role));
    group.append(heading, grid);
    roleRuns.prepend(group);
  }
  const title = group.querySelector<HTMLElement>('[data-part="title"]')!;
  title.textContent = `第 ${record.ordinal} 次会诊 · ${outcomeLabel(record.outcome)}`;
  for (const role of ROLES) {
    const card = group.querySelector<HTMLElement>(`[data-role="${role}"]`)!;
    const roleRecord = record.roles[role];
    card.dataset.status = roleRecord.status;
    card.querySelector<HTMLElement>('[data-part="status"]')!.textContent = `${statusLabel(roleRecord.status)}${roleRecord.detail ? ` · ${roleRecord.detail}` : ''}`;
    const action = card.querySelector<HTMLButtonElement>('button')!;
    action.disabled = !roleRecord.sessionId;
    action.textContent = roleRecord.sessionId ? '查看会话与轨迹' : '等待会话创建';
  }
}

function createRoleCard(runId: string, role: RoleId): HTMLElement {
  const card = document.createElement('article');
  card.className = 'role-card';
  card.dataset.role = role;
  const title = document.createElement('strong');
  title.textContent = roleLabel(role);
  const roleStatus = document.createElement('span');
  roleStatus.dataset.part = 'status';
  roleStatus.textContent = '等待启动';
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'secondary';
  action.disabled = true;
  action.textContent = '等待会话创建';
  action.addEventListener('click', () => openTrace(runId, role));
  card.append(title, roleStatus, action);
  return card;
}

function renderPermissionRequest(runId: string, role: RoleId, sessionId: string): void {
  const group = roleRuns.querySelector<HTMLElement>(`[data-run-id="${runId}"]`);
  const card = group?.querySelector<HTMLElement>(`[data-role="${role}"]`);
  if (!card) return;
  card.querySelector('.permission-note')?.remove();
  const warning = document.createElement('div');
  warning.className = 'permission-note';
  const record = registry.get(runId);
  warning.append(textNode('此会话正在等待权限或输入。请在 Paws 中处理；本页面不会自动批准。'), sessionAnchor(sessionId, record?.serverUrl ?? activeServer));
  card.append(warning);
}

function openTrace(runId: string, role: RoleId): void {
  const record = registry.get(runId);
  const roleRecord = record?.roles[role];
  if (!record || !roleRecord?.sessionId) return;
  const dialog = element<HTMLDialogElement>('role-dialog');
  dialog.dataset.runId = runId;
  dialog.dataset.role = role;
  element('dialog-role').textContent = `第 ${record.ordinal} 次 · ${roleLabel(role)}`;
  element('session-note').textContent = '这里显示该角色的持久化原始轨迹。直接会话链接需要使用同一个 Paws 账户。';
  const link = element<HTMLAnchorElement>('session-link');
  link.href = sessionUrl(roleRecord.sessionId, record.serverUrl);
  element('trace').textContent = JSON.stringify(roleRecord.trace, null, 2);
  if (!dialog.open) dialog.showModal();
}

function refreshOpenTrace(runId: string, role: RoleId): void {
  const dialog = element<HTMLDialogElement>('role-dialog');
  if (dialog.open && dialog.dataset.runId === runId && dialog.dataset.role === role) openTrace(runId, role);
}

function renderReport(value: ConsultationReport): void {
  element('report-panel').hidden = false;
  element('final-report').textContent = value.final;
}

function resetRunView(): void {
  report = null;
  timeline.replaceChildren(emptyTimeline());
  element('report-panel').hidden = true;
  element('final-report').textContent = '';
  renderProgress();
}

function renderProgress(): void {
  const labels: Record<(typeof STAGES)[number], string> = {
    analyses: '并行独立分析', review: '主持人交叉审阅', revisions: '并行修订', synthesis: '最终综合', completed: '完成',
  };
  progress.replaceChildren(...STAGES.map(stage => {
    const item = document.createElement('li');
    item.dataset.stage = stage;
    item.textContent = labels[stage];
    return item;
  }));
}

function updateProgress(stage: string, state: string): void {
  const item = progress.querySelector<HTMLElement>(`[data-stage="${stage}"]`);
  if (!item) return;
  item.dataset.status = state;
  item.setAttribute('aria-current', state === 'running' ? 'step' : 'false');
}

function renderMachines(machines: Machine[]): void {
  machineSelect.replaceChildren(option('', machines.length ? '请选择机器' : '没有在线机器'));
  for (const machine of machines) {
    const metadata = machine.metadata as { displayName?: string; host?: string } | null;
    machineSelect.append(option(machine.id, metadata?.displayName || metadata?.host || machine.id));
  }
}

function sessionAnchor(sessionId: string, serverUrl: string): HTMLAnchorElement {
  const anchor = document.createElement('a');
  anchor.href = sessionUrl(sessionId, serverUrl);
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  anchor.textContent = '在 Paws 中打开会话';
  return anchor;
}

function sessionUrl(sessionId: string, serverUrl: string): string {
  return `${serverUrl}/session/${encodeURIComponent(sessionId)}`;
}

function setStatus(message: string, error = false): void {
  status.textContent = message;
  status.dataset.error = error ? 'true' : 'false';
}

function setError(error: unknown): void {
  setStatus(`错误：${error instanceof Error ? error.message : String(error)}`, true);
}

function option(value: string, label: string): HTMLOptionElement {
  const item = document.createElement('option');
  item.value = value;
  item.textContent = label;
  return item;
}

function emptyTimeline(): HTMLParagraphElement {
  const empty = document.createElement('p');
  empty.className = 'empty';
  empty.textContent = '暂无已完成的 Agent 陈述。';
  return empty;
}

function removeEmptyTimeline(): void {
  timeline.querySelector('.empty')?.remove();
}

function textNode(text: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.textContent = text;
  return span;
}

function roleLabel(role: RoleId): string {
  return ({ trend: '30 分钟趋势研究员', structure: '10 分钟结构研究员', micro: '1 分钟信号研究员', moderator: '会诊主持人' })[role];
}

function statusLabel(value: string): string {
  return ({ idle: '等待启动', spawning: '正在创建会话', watching: '正在监听', running: '执行中', completed: '已完成', failed: '失败', stopped: '已停止' } as Record<string, string>)[value] ?? value;
}

function outcomeLabel(value: RunOutcome): string {
  return ({ running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止' })[value];
}

function connectionLabel(value: string): string {
  return ({ disconnected: '已断开', connecting: '连接中', syncing: '同步中', ready: '已连接', reconnecting: '重新连接中' } as Record<string, string>)[value] ?? value;
}

function textReport(value: ConsultationReport): string {
  return `PAWS 多 AGENT 会诊\n合成市场数据 / 真实远端 Agent\n\n问题\n${value.input.question || '（仅图片）'}\n\n初始报告\n${Object.entries(value.initial).map(([role, text]) => `${role.toUpperCase()}\n${text}`).join('\n\n')}\n\n交叉审阅\n${value.review}\n\n修订报告\n${Object.entries(value.revised).map(([role, text]) => `${role.toUpperCase()}\n${text}`).join('\n\n')}\n\n最终报告\n${value.final}\n`;
}

function download(name: string, body: string, type: string): void {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function formatBytes(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`缺少界面元素 #${id}`);
  return value as T;
}

boot();
