# Ego 浏览器经验库治理重构实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在公开仓库中建立可渐进读取、可验证沉淀、受安全边界约束的 `harness/ego-ops` 经验库与治理层。

**Architecture:** `SKILL.md` 定义浏览器操作与经验沉淀的行为边界；`references/` 保存中文 schema、路由索引和可复用站点 operation；两个 Node 标准库脚本分别负责幂等脚手架和全量知识校验。脚本只接受 Skill 根目录内的路径，测试使用临时目录隔离真实文件系统行为。

**Tech Stack:** Node.js 24、Node `node:test`、Node 标准库 `fs/promises`、`path`、`url`、Markdown、YAML frontmatter 的受限解析。

**Spec:** 用户在当前对话中提供的“重构当前公开仓库中的 `harness/ego-ops`”完整规格。

## Global Constraints

- 面向用户的进度、问题、确认、结论、文档、表格和脚本输出均使用中文。
- 浏览器操作知识的唯一写入位置为 `harness/ego-ops/references/sites/`。
- 自动沉淀只修改知识文件，不执行 git add、commit、push。
- 当前指令和实时页面证据优先于历史知识；不得保存认证材料、个人数据、动态对象 ID 或可重放凭证。
- 脚手架所有写入必须位于 Skill 根目录内，site 与 operation 必须是安全 slug。
- operation 必须含八个非空章节且通过全部知识校验后才能声明已沉淀。
- 普通浏览器操作默认走经验库工作流；录像、CDP screencast 和视频编码只能作为可选快速回归能力。

## Review Focus

- 路径边界：绝对路径、父目录跳转、编码后分隔符和符号链接不能把写入带出 Skill 根目录；由脚手架安全路径测试覆盖。
- 幂等刷新：重复成功运行只能刷新验证日期和索引日期，不能覆盖已验证正文或产生重复行；由脚手架重复运行测试覆盖。
- 知识完整性：缺失 frontmatter、断链、索引遗漏、章节缺失和占位内容必须汇总报告；由校验器失败集合测试覆盖。
- 安全内容：认证字段、Cookie、Token、API Key、签名 URL 和密码不能进入知识文档；由敏感材料测试覆盖。
- 解析兼容性：带引号、列表、空值和 Markdown 表格的受限 frontmatter 不应误报；由成功文档测试覆盖。

---

### Task 1: 建立文档契约和默认导航

**Files:**
- Create: `harness/ego-ops/SKILL.md`
- Create: `harness/ego-ops/agents/openai.yaml`
- Create: `harness/ego-ops/references/portable-llm-prompt.md`
- Create: `harness/ego-ops/references/schemas/site-index.md`
- Create: `harness/ego-ops/references/schemas/operation.md`
- Create: `harness/ego-ops/references/sites/index.md`

**Interfaces:**
- `SKILL.md` 的命令示例使用运行时推导的 `$EGO_OPS_DIR`。
- schema 文档定义脚本和 validator 共同消费的字段、章节与安全约束。

- [x] 写入完整中文 Skill 行为、边界、快速导航和可选快速回归说明。
- [x] 写入中文 schema、便携 LLM 提示词、Agent 元数据和空根站点索引。
- [x] 检查文档中没有真实站点、内部域名、账号或业务操作知识。

### Task 2: 脚手架测试先行

**Files:**
- Test: `harness/ego-ops/tests/scaffold-operation.test.mjs`
- Create: `harness/ego-ops/scripts/scaffold-operation.mjs`

**Interfaces:**
- CLI 参数：`--root`、`--site`、`--domain`、重复 `--alias`、`--operation`、`--title`、`--intent`、`--risk`、`--date`。
- 成功输出中文摘要；参数、路径或文件系统错误返回非零退出码并输出中文错误。

- [x] 写首次创建、重复刷新保留正文、索引去重和安全 slug 的失败测试。
- [x] 运行 `node --test harness/ego-ops/tests/scaffold-operation.test.mjs`，确认测试因脚本不存在或行为缺失而失败。
- [x] 实现标准库脚手架：解析参数、规范化 slug、创建索引与骨架、更新日期、拒绝根目录外写入。
- [x] 运行同一测试文件确认通过，并检查重复索引行数量。

### Task 3: 校验器测试先行

**Files:**
- Test: `harness/ego-ops/tests/validate-knowledge.test.mjs`
- Create: `harness/ego-ops/scripts/validate-knowledge.mjs`

**Interfaces:**
- CLI 参数：`--root <skill-root>`，默认从脚本位置推导 Skill 根目录。
- 成功输出已校验站点与 operation 数量；失败一次性列出全部中文错误并返回非零退出码。

- [x] 写成功 fixture、缺 frontmatter、断链、未登记 operation、缺章节、占位内容和敏感材料测试。
- [x] 运行 `node --test harness/ego-ops/tests/validate-knowledge.test.mjs`，确认测试在校验器缺失时失败。
- [x] 实现受限 frontmatter、日期、路径/索引、章节、占位内容和敏感材料校验。
- [x] 运行同一测试文件确认通过，并验证错误集合不因首个错误而提前停止。

### Task 4: 集成、导航与最终验收

**Files:**
- Modify: `harness/ego-ops/references/sites/index.md`
- Modify: `harness/ego-ops/SKILL.md`
- Modify: `harness/ego-ops/agents/openai.yaml`
- Modify: `harness/ego-ops/references/portable-llm-prompt.md`

**Interfaces:**
- 默认空知识库应能通过 validator；脚手架生成的 operation 在补齐真实证据后应能通过 validator。

- [x] 运行脚手架创建临时示例，填入脱敏、稳定的中文事实，并用 validator 验证完整闭环。
- [x] 检查普通操作默认路径、成功后强制沉淀、失败不刷新日期、可选快速回归能力均与规格一致。
- [x] 运行全部两个 Node 测试文件、空知识库 validator 和脚手架闭环 validator。
- [x] 运行 `git diff --check`、检查工作区状态，确认未执行提交或推送。
