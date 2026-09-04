# Paws Web 首屏与新会话性能改造设计

**状态：** 待评审

**日期：** 2026-09-04

**范围：** Paws Web、Happy App 同步层、Happy Server 会话接口、Happy CLI/daemon 启动链路观测

**不包含：** 更换端到端加密协议、删除历史会话、修改模型服务、直接扩大生产带宽

## 1. 结论摘要

当前用户感知到的“新会话很慢”不是单一网络问题，而是三条不同链路被串成了一个等待过程：

1. **页面首屏水合链路**：HTML 很快，但 UI Ready 被全账户 `/v1/sessions` 阻塞；首次 Socket 连接又被误判为重连，导致相同全量请求执行两轮。
2. **新会话创建链路**：执行机约 4 秒已创建 session，但前端在发送首条消息和跳转前，再次等待两份全量 session 列表，造成约 145 秒无效等待。
3. **真实模型处理链路**：首条消息到达 worker 后，Codex turn 自身仍可能耗时；它必须独立计时，不能继续归入“连接慢”。

改造目标不是移除加密或简单增加带宽，而是让每条用户路径只等待它真正需要的数据：

- 深链只等待目标 session 和最近一页消息。
- 新会话只等待新 session 的增量 snapshot 和首条消息入队。
- 全账户目录、历史分页、Artifacts、Feed、Plugins 等全部退出关键路径。
- 首次连接和真实重连使用不同语义。

## 2. 用户路径与性能目标

### 2.1 路径 A：打开会话深链

用户动作：打开 `/session/:sessionId`。

目标行为：

1. 应用壳立即显示。
2. 并行下载目标 session snapshot 和最近 100 条加密消息；消息解密只等待该 session 的 key 初始化，不等待账户目录。
3. 目标会话可读、输入框可用。
4. 左侧完整历史目录在后台逐页补齐。

验收指标：

| 指标 | 目标 |
|---|---:|
| HTML/navigation | P95 ≤ 1 秒 |
| 目标 session snapshot | P95 ≤ 1 秒 |
| 最近 100 条消息可见 | P95 ≤ 2 秒 |
| 首屏请求中的 `/v1/sessions` 次数 | 0 |
| 首次 Socket connect 触发 reconnect 补偿次数 | 0 |

### 2.2 路径 B：创建并进入新会话

用户动作：在 `/new` 输入首条消息并发送。

目标行为：

1. 中继将 spawn RPC 路由到目标 machine daemon。
2. daemon 启动 worker，worker 在 server 创建 session row。
3. 浏览器增量接收或单条补取该 session snapshot。
4. 浏览器初始化该 session 的 encryption，立即把首条消息写入本地 outbox。
5. 页面进入 `/session/:sessionId`，显示“处理器启动中/消息已发送”等真实状态。
6. 模型首事件和最终完成继续异步到达。

验收指标：

| 指标 | 目标 |
|---|---:|
| 点击发送 → session 注册 | P95 ≤ 6 秒 |
| session 注册 → 首条消息本地入队 | P95 ≤ 500 ms |
| 点击发送 → 跳转会话页 | P95 ≤ 7 秒 |
| 新建链路中的 `/v1/sessions` 次数 | 0 |
| `new-session` 事件触发全量 sessions invalidate 次数 | 0 |

### 2.3 路径 C：模型实际处理

该路径不作为 Web 会话创建性能的通过条件，但必须独立观测：

| 指标 | 起点 | 终点 |
|---|---|---|
| `worker_ready_latency` | worker 子进程启动 | session socket/handler 可消费消息 |
| `first_message_accept_latency` | session 注册 | 首条消息被 server 持久化 |
| `first_agent_event_latency` | worker 收到首条消息 | 第一个 agent 可见事件 |
| `turn_complete_latency` | worker 收到首条消息 | turn 完成事件 |

## 3. 已验证基线

### 3.1 深链冷启动

| 阶段 | 实测 |
|---|---:|
| HTML navigation | 约 339 ms |
| 第一轮 `/v1/sessions` | 18,424 ms，约 1.46 MB |
| 第二轮 `/v1/sessions` | 31,594 ms，约 1.46 MB |
| 目标消息最近页 | 7,830 ms，约 154 KB |
| 目标会话真正可见 | 约 59 秒 |

第一轮 session 请求尚未结束时，Socket 首次连接触发了第二次 invalidate。`InvalidateSync` 把它记为 `_invalidatedDouble`，第一轮结束后完整执行第二轮，`awaitQueue()` 到第二轮结束才释放 UI Ready。

### 3.2 新会话创建

| 事件 | 实测 |
|---|---:|
| 点击发送 → `new-session` 广播 | 约 4 秒 |
| 同时启动的两份 `/v1/sessions` | 起点相差约 226 ms |
| 第一份全量 sessions | 130,530 ms |
| 第二份全量 sessions | 144,027 ms |
| 点击发送 → 页面跳转 | 148,964 ms |

执行机日志进一步证明：

- worker 进程启动后约 1 秒创建 session row；
- daemon 随即确认 session fully spawned；
- Codex app-server 随后完成初始化并连接 session socket；
- 首条用户消息却在 session 创建约 145 秒后才到达 worker。

因此新会话的主要阻塞位于浏览器端 session 水合，而不是 daemon 或 processor spawn。

### 3.3 返回主界面

从会话页通过应用主导航进入 `/new`：约 49 ms，且没有新网络请求。返回动作不是本次性能瓶颈。

## 4. 当前架构与数据依赖

### 4.1 初始化时启动的同步域

`Sync.#init()` 当前同时 invalidate：

- sessions
- settings
- profile
- purchases
- machines
- push token
- native update
- friends / friend requests
- artifacts
- feed
- plugin catalog

只有 sessions 被 `applyReady()` 显式等待，但其他域会并发占用网络和主线程。不同页面真正需要的数据如下：

| 页面 | 关键数据 | 非关键数据 |
|---|---|---|
| `/session/:id` | 目标 session snapshot、最近一页 messages | 完整会话目录、machines、feed、friends、artifacts、plugins |
| `/new` | 至少一台可用 machine、账号设置、必要 agent 配置 | 完整历史会话 metadata、旧消息历史、feed、artifacts |
| 左侧历史目录 | 最近/活跃 session 摘要；展开时再补历史 | 每个 session 的完整 capability metadata |

### 4.2 `/v1/sessions` 的真实成本

服务端固定返回最近 150 个 session。每条包含：

- id、seq、时间戳和活跃状态；
- encrypted metadata；
- encrypted agentState；
- encrypted dataEncryptionKey。

当前生产样本约 1.46 MB，其中约 94% 是 encrypted metadata。metadata 内包含 cwd、flavor、summary、models、skills、commands、MCP 和能力目录等。

端到端加密本身是正确约束，但当前数据组织存在三个问题：

1. 高熵密文几乎不可压缩。
2. 多个 session 携带大量逻辑重复但密文不同的能力目录。
3. 全量包在首屏、新建、Socket 首连等场景被重复传输。

浏览器端大量解密并非主因：已测 1513 次解密约 0.67 秒。优化重点应放在传输次数、关键路径和 payload 结构，而不是取消加密。

## 5. 根因分析

### 5.1 首次连接被误判为真实重连

当前条件：

```ts
if (!socket.recovered) {
    notifyReconnected();
}
```

`socket.recovered` 表示 Socket.IO 是否恢复了旧连接状态，不表示当前是不是第一次 connect。首次连接通常也是 `false`。

正确语义：

```ts
if (!hasConnectedOnce) {
    hasConnectedOnce = true;
} else if (!socket.recovered) {
    notifyReconnected();
}
```

只有“曾连接成功 → 发生 disconnect → 再次 connect 且恢复失败”才执行现有全量补偿。`disconnect()` 必须重置 `hasConnectedOnce`，保证账号切换或显式重建 socket 后的新连接仍被视为首次连接。

### 5.2 `refreshSession(id)` 名称与行为不一致

当前方法请求 `/v1/sessions`，然后从最多 150 条中 `.find(id)`。这使单 session 的关键路径承担全账户成本。

目标：`ensureSessionHydrated(id)` 只做以下工作：

1. store 已存在且 encryption 已初始化时直接返回。
2. 等待已收到的 `new-session` 增量处理完成。
3. 仍不存在时请求 `GET /v2/sessions/:sessionId`。
4. 只初始化、解密、应用这一条 snapshot。

### 5.3 `new-session` payload 被前端 schema 丢弃

服务端的 `buildNewSessionUpdate()` 已发送完整 snapshot，包括 metadata、agentState 和 dataEncryptionKey；但 App 的 `ApiUpdateNewSessionSchema` 当前只声明：

```ts
{
    t: 'new-session',
    id: string,
    createdAt: number,
    updatedAt: number,
}
```

Zod 解析会剥离未声明字段，因此客户端 handler 最终只剩 id 和时间，无法增量水合，只能 invalidate 全量列表。

目标 schema 必须与服务端事件契约一致：

```ts
type ApiSessionSnapshot = {
    id: string;
    seq: number;
    metadata: string;
    metadataVersion: number;
    agentState: string | null;
    agentStateVersion: number;
    dataEncryptionKey: string | null;
    active: boolean;
    activeAt: number;
    createdAt: number;
    updatedAt: number;
};

type ApiUpdateNewSession = ApiSessionSnapshot & {
    t: 'new-session';
};
```

### 5.4 后台 session 被当作可见 session

当前 `new-message` 最后无条件调用 `onSessionVisible(sid)`。该方法刷新消息和 Git 状态，于是后台活跃 session 也不断分页和刷新。

目标行为：

- 当前可见 session：连续 seq 直接 append；出现 seq gap 才发 bounded forward sync。
- 后台 session：只更新 activity、thinking、摘要和未读标记；不启动历史同步和 Git 请求。
- 再次打开后台 session：只取最近页或从已知 lastSeq 向前补齐。
- 更早历史：仅在用户滚动到顶部时分页加载。

## 6. 目标架构

### 6.1 统一 Session Snapshot 契约

App 内新增唯一的 `ApiSessionSnapshotSchema`，下列入口全部复用：

- `GET /v2/sessions/active`
- `GET /v2/sessions`
- `GET /v2/sessions/:sessionId`
- Socket `new-session`

禁止每个入口复制一套略有差异的字段定义。

### 6.2 新增单 session API

```http
GET /v2/sessions/:sessionId
Authorization: Bearer <token>
```

成功响应：

```json
{
  "session": {
    "id": "session-id",
    "seq": 0,
    "metadata": "encrypted",
    "metadataVersion": 1,
    "agentState": null,
    "agentStateVersion": 0,
    "dataEncryptionKey": "base64-or-null",
    "active": true,
    "activeAt": 1700000000000,
    "createdAt": 1700000000000,
    "updatedAt": 1700000000000
  }
}
```

错误语义：

- 不存在或不属于当前账号：统一 `404 { "error": "Session not found" }`，不泄露资源存在性。
- 未认证：保持现有认证中间件行为。

不在这个接口中返回 messages。session snapshot 和 messages 应并行获取，避免再次形成串行门槛。

### 6.3 单条水合函数

新增统一入口：

```ts
private hydrateSessionSnapshots(
    snapshots: ApiSessionSnapshot[],
    options: { replace: boolean },
): Promise<void>;

public ensureSessionHydrated(sessionId: string): Promise<boolean>;
```

`hydrateSessionSnapshots()` 负责：

1. 解密每个 `dataEncryptionKey`。
2. 初始化对应 session encryption。
3. 并行解密 metadata 和 agentState。
4. 调用 `applySessions()`。

全量、active、分页、单条和 Socket 增量都必须经过同一函数，避免字段和解密逻辑继续漂移。

### 6.4 新会话增量状态流

```text
idle
  → spawning
  → registered(sessionId)
  → hydrated
  → messageQueued
  → navigated

任一步失败 → failed(stage, retryable, message)
```

具体顺序：

1. `machineRPC` 返回 success。
2. 如果 `new-session` 已先到，store 中应已有该 session。
3. 如果 store 中仍没有，调用 `ensureSessionHydrated(sessionId)` 单条补取。
4. 应用 permission/model/effort/fast 和 sidebar list 归属。
5. `sendMessage()` 加入本地消息与 outbox。
6. `navigateToSession(sessionId)`。

`sendMessage()` 当前在完成本地加密和 outbox 入队后即可返回，实际 HTTP flush 已由 send sync 异步处理，因此它不需要等待模型或远端 worker 输出。

失败处理：

| 阶段 | 行为 |
|---|---|
| spawn RPC 失败 | 停留 `/new`，保留输入，显示原错误 |
| `new-session` 未到 | 单条 GET 补取 |
| 单条 GET 404 | 100/250/500 ms 有界重试三次；仍失败则显示“会话已创建但同步未完成”，允许重试进入 |
| 首条消息 outbox 入队失败 | 保留草稿和 sessionId，进入会话页显示可重试状态 |
| worker 暂未消费 | 页面显示已发送/等待处理器，不回退全量 session 列表 |

### 6.5 首屏 Active-first

初始化分为两个队列：

```text
critical bootstrap
  ├─ account settings
  ├─ profile
  ├─ machines（仅 /new 必需）
  ├─ active sessions
  └─ deep-link target session + latest messages

background hydration
  ├─ historical session pages
  ├─ artifacts
  ├─ friends/feed
  ├─ purchases/push/version
  └─ plugin catalog
```

`applyReady()` 不再等待 `/v1/sessions`。建议行为：

- 通用应用壳：缓存恢复完成即可渲染。
- `/new`：machine picker 完成即可发送。
- `/session/:id`：目标 session snapshot 成功后渲染 header，最近消息页完成后渲染对话。
- sidebar：先应用 active sessions；当前路由可交互后空闲加载一页历史，后续页只在列表接近底部时加载。

现有 `/v2/sessions/active` 和 `/v2/sessions?limit=50` 可以直接复用。生产样本中 active 响应约 217 KB/353 ms，历史第一页约 409 KB/882 ms。

### 6.6 真实重连策略

第一阶段保留现有“恢复失败后全量补偿”的正确性，只修正首次 connect 误触发。

```text
first connect
  → 不触发 reconnect listeners

real reconnect + recovered=true
  → Socket.IO 已恢复缺失事件，不全量同步

real reconnect + recovered=false
  → sessions/machines/artifacts 等执行补偿同步
```

后续若要把真实重连也改成 delta sync，必须先设计 deletion tombstone/cursor；仅使用 `changedSince` 无法发现断线期间删除的 session，因此不在本阶段贸然替换。

### 6.7 历史消息与附件

消息策略：

- 初次打开只请求 `before_seq=2147483647&limit=100`。
- 禁止自动循环预取全部旧页。
- 用户滚动到顶部时才调用 `loadOlderMessages()`。
- 离开 session 后取消或废弃仍在途的旧页响应，防止污染当前 store。
- 内存中只保留最近访问的有限 session 消息缓存，具体数量沿用现有性能工作树验证后的值。

附件策略：

- `request-download` 使用 `sessionId + attachmentRef` 作为 single-flight key。
- 成功签名在其有效期前缓存；缓存 TTL 必须短于服务端签名有效期。
- 相同组件并发 mount 不重复请求签名。
- 失败不缓存，下一次显式重试仍可重新请求。

## 7. Metadata 结构优化

该项在关键路径修复后实施，避免扩大第一阶段风险。

建议将 metadata 拆成：

```ts
type SessionMetadataCore = {
    path: string;
    host?: string;
    flavor?: string;
    summary?: { text: string };
    capabilityCatalogRef?: {
        hash: string;
        version: number;
    };
};

type EncryptedCapabilityCatalog = {
    models: unknown[];
    skills: unknown[];
    commands: unknown[];
    mcpServers: unknown[];
};
```

原则：

- session 列表只携带列表和路由所需字段。
- 能力 catalog 按 hash/version 去重，仍保持端到端加密。
- 打开能力面板或 catalog 版本变化时再获取完整内容。
- 老 metadata 无 `capabilityCatalogRef` 时继续兼容内嵌字段。

## 8. 可观测性设计

所有阶段使用同一个 `traceId`，从浏览器 spawn 请求贯穿 server、daemon 和 worker。

建议事件：

```text
web.spawn.clicked
server.rpc.received
server.rpc.daemon_found
daemon.spawn.child_started
worker.session.created
daemon.spawn.webhook_received
worker.socket.ready
web.session.snapshot_received
web.session.hydrated
web.first_message.queued
server.first_message.persisted
worker.first_message.received
worker.first_agent_event
worker.turn.completed
web.session.navigated
```

字段必须至少包含：

```ts
type SessionStartupMetric = {
    traceId: string;
    stage: string;
    timestamp: number;
    sessionId?: string;
    machineId?: string;
    durationMs?: number;
    outcome: 'success' | 'error' | 'timeout';
    errorCode?: string;
};
```

安全约束：不记录 token、密钥、encrypted payload、用户 prompt、绝对工作目录或附件 URL。

浏览器额外采集：

- 各 session API 的 `transferSize`、`duration`、`responseStart/End`；
- 首屏 `/v1/sessions` 调用次数；
- active/history/single-session 请求数量；
- 后台 session 消息请求数量；
- 从 click 到 navigate、message queued 的时间。

## 9. 兼容与迁移

### 9.1 客户端与旧服务端

- 先发布只新增 `/v2/sessions/:id` 的服务端版本；它不影响旧客户端。
- 服务端验收通过后，再发布使用单条接口的新客户端/Web。
- 新客户端收到 404 时只表示 session 不存在或无权访问，不回退全量。
- 网络错误或 5xx 使用有界重试并显示可恢复错误，不回退 `/v1/sessions`。
- 不通过“404 是旧服务端还是资源不存在”的猜测做兼容，因为两者在路由层不可可靠区分。

### 9.2 服务端与旧客户端

- 保留 `/v1/sessions`，旧客户端继续可用。
- `new-session` 事件继续包含旧字段，新增/保留完整字段是向后兼容的。
- 新增单条 GET 不改变现有 POST `/v1/sessions` 和 Socket room 语义。

### 9.3 Store 合并语义

- active/bootstrap 使用 merge，不删除已缓存历史。
- 完整账户刷新才允许 `replace: true`。
- 单条、新建事件和分页只能 `replace: false`。
- 同一 session 以 `seq`、metadataVersion、agentStateVersion 防止旧响应覆盖新事件。

## 10. 发布顺序与回滚

该改造必须拆成两个 PR 发布，避免 Web 客户端先引用生产环境尚不存在的单条接口：

- **PR A（Server foundation）**：单 session API、共享序列化、服务端测试；合并后按自托管 server 发布流程上线并验证。
- **PR B（Client critical path）**：完整 new-session schema、增量水合、首次连接修复、active-first、消息/附件治理和观测；只在 PR A 的生产接口已验证后合并。

### 阶段 1：去掉确定性重复工作

1. 首次 connect 不触发 reconnect。
2. App 接受完整 `new-session` schema 并增量水合。
3. 服务端新增单 session API。
4. `refreshSession()` 替换为 `ensureSessionHydrated()`。

回滚：客户端 feature flag 切回旧 hydrate；服务端新增 GET 可保留，无破坏性。

### 阶段 2：首屏 Active-first

1. 启动先拉 active sessions。
2. 深链并行下载目标 session 和最近消息，并在 key 初始化后解密消息。
3. 当前路由可交互后，后台只补一页历史；更多历史由列表滚动触发。

回滚：恢复原 sessions bootstrap；不回滚服务端单条接口。

### 阶段 3：后台同步治理

1. background new-message 不触发 history/Git。
2. 旧消息只按滚动加载。
3. 限制消息缓存并取消过期加载。
4. 附件签名 single-flight。

### 阶段 4：Metadata catalog 去重

独立 PR 实施，带双读兼容和 payload 观测，不与关键路径修复同时发布。

## 11. 验收矩阵

| Case | 操作 | 必须满足 |
|---|---|---|
| PERF-01 | 清缓存后打开深链 | 目标会话 ≤ 2 秒可见；无 `/v1/sessions` |
| PERF-02 | 首次 Socket connect | reconnect listener 调用 0 次 |
| PERF-03 | 真实断线且 recovered=false | reconnect 补偿恰好 1 次 |
| PERF-04 | 真实断线且 recovered=true | 不做全量补偿 |
| PERF-05 | `/new` 创建文本会话 | ≤ 7 秒跳转；无 `/v1/sessions` |
| PERF-06 | `new-session` 先于 RPC ACK | 只应用一次；不重复 GET |
| PERF-07 | RPC ACK 先于 `new-session` | 单条 GET 成功水合 |
| PERF-08 | 新 session 单条 GET 短暂 404 | 有界重试后成功，不全量回退 |
| PERF-09 | 后台 session 高频消息 | 不请求该 session 历史或 Git |
| PERF-10 | 打开长会话 | 只取最近 100 条；向上滚动才继续分页 |
| PERF-11 | 同一附件多组件 mount | 同时只有一个 request-download |
| PERF-12 | 返回 `/new` | 路由即时完成，不触发 sessions 全量刷新 |

## 12. 明确不采用的方案

- **不把“直连”作为产品修复。** 基础 HTML 和小接口已证明连接本身可快速建立。
- **不删除历史会话。** 这会破坏数据且只能暂时缩小 payload。
- **不取消 E2E 加密。** 加密是产品边界，问题是数据粒度和重复传输。
- **不只提高服务器带宽。** 带宽只能缓解请求风暴，无法消除错误依赖。
- **不把 140 秒 RPC timeout 调得更大。** 实际 daemon 已在约 4 秒完成，新增长超时会掩盖前端阻塞。
- **不在第一阶段重写整个同步引擎。** 先移除确定性重复工作，再分阶段演进。

## 13. 评审决策点

评审只需要确认三项产品/架构决策：

1. session 注册成功后是否允许立即进入会话页，并展示 processor 状态，而不是等待模型首事件。
2. 左侧历史目录是否接受 active-first、后台分页的渐进呈现。
3. 是否接受“服务端单条接口先发布、客户端随后发布”的顺序，从而不保留会重新引入全量阻塞的旧服务端回退。
