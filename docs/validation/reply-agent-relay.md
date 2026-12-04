# 回复旁的一键跨 Agent 接力

## 约定与实现

用户已确认：仅最新已完成回复显示入口，隐藏当前 Agent，单击直接切换并发送，PC Web 与移动端一起支持；不可用的 Claude Code 保留灰色入口。显示短句“接着上面的回复，你怎么看？”，底层要求结合上下文补充视角、盲点或深入展开。

按钮位于回复动作条中，沿用 CodingAgentIcon、DesktopShortcutTooltip 和当前主题语义色。桌面常显最新回复入口并支持键盘提示；原生按钮为独立 44×44 点击区域。输入区域没有新增常驻内容。

显式目标提交复用现有 in-chat 交接、独立恢复副本、durable submission 与 ACK 去重。执行中的回复、权限请求、已排队消息、旧历史窗口、失败、离线、手动暂存切换和只读来源均不提供接力。保存恢复副本期间再次核对回复、目标启用状态及 Codex 账号绑定；旧回调与连点不能重复提交。

接力使用独立的系统生成消息，不读取或清空用户草稿。逻辑会话的 mounted owner 保留临时草稿作用域，接力后执行会话重建时恢复正在输入的文字与附件；文字同步写入快照，附件变更同步回 Web 会话草稿，避免重开丢失或复活。此临时作用域不新增全局缓存或持久附件服务，退出整个逻辑会话后仍沿现有持久化边界。

## 验收记录

2026-12-04，基线 992b1ff7c，独立 sibling worktree。

| 项目 | 结果 | 证据范围 |
| --- | --- | --- |
| 接力、去重、失败恢复、短文案、目标配置变更 | 通过 | 共享 hook、真实 App submission adapter/spawner 与持久恢复回归 |
| 最新回复、忙碌、历史窗口、权限/队列、只读 | 通过 | SessionView、MessageView、Transcript 组件回归 |
| 草稿/附件跨重建与 Web 重开 | 通过 | 同步 store、真实 Web 附件 hook 回归；未代表原生实际命中 |
| 相关测试 | 通过 | 12 文件、502 项 |
| TypeScript | 通过 | happy-app typecheck |
| Web / Android bundle | 通过 | development Expo 双端 export；未构建 APK |
| 独立代码审查 | 通过 | 发现的附件草稿分歧已修复；补充目标配置变化再核验 |
| 浏览器 / 手机 / 真实模型接力 | 未执行 | 自动回归及打包不能替代真实操作 |
| 前后截图 | 已询问待回复 | 未采集，不把沉默当作不需要 |
| 正式 Web / OTA | 未发布 | 本次范围为实现与草稿 PR，不含合并或生产发布 |

回归命令：

```bash
pnpm --filter happy-app exec vitest run \
  sources/hooks/replyRelayDraft.test.tsx \
  sources/hooks/useSessionAgentComposer.web.test.tsx \
  sources/hooks/useSessionAgentComposer.native.test.tsx \
  sources/hooks/useSpawnSession.test.tsx \
  sources/hooks/useSpawnSession.conversation.test.tsx \
  sources/sync/conversationSubmissionRuntime.test.ts \
  sources/components/MessageView.forkActions.test.tsx \
  sources/components/ChatList.streaming.test.tsx \
  sources/components/ConversationTranscript.pagination.test.tsx \
  sources/-session/SessionView.agentSpace.test.tsx \
  sources/-session/SessionView.hydration.test.tsx \
  sources/utils/otaRuntimeConfig.test.ts
pnpm --filter happy-app typecheck
APP_ENV=development pnpm --filter happy-app exec expo export --platform web --platform android --output-dir /tmp/paws-reply-relay-export
```

本次仅修改共享 JS，无 native、图标、权限或 package/channel/runtime 变化。后续发布可沿既有兼容 OTA，无需因本次改动重建 APK；实际发布和当前设备验收另行记录。
