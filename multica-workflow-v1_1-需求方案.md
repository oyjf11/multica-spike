# Multica Workflow Orchestrator — V1.1 需求方案（个人版 · 三模型）

> 定位：在 Multica 之外挂一个**轻量、强约束**的 Workflow 编排层，把多个 Coding Agent（Claude / GPT / DeepSeek）串成一条可验证的研发流水线，并按**模型能力与价格**给每个阶段分配最佳角色。
> 本版聚焦”个人单人使用 + 流程跑通 + 成本可控”，刻意砍掉团队协作、复杂并行、重型基础设施。
> 
> **相对 V1 的新增**：第 4 节（模型→CLI→角色映射）、第 5 节（成本感知回退）、以及对 DSL / Agent 建模的相应改写。

-----

## 0. 设计原则（不可动摇的三条）

1. **不改 Multica 源码。** 只通过 `multica` CLI 调度。Multica 负责”把任务交给某个 Agent 执行”，Orchestrator 负责”决定下一步做什么”。
1. **Agent 产生证据，Workflow 做裁决。** 不相信 Agent 评论里的”已完成、测试通过”，只相信 `result.json` + JSON Schema + 命令 exit code。
1. **状态分离。** Multica Task 状态 ≠ Workflow Stage 状态，二者必须独立建模。一个 Stage 可能包含 Agent 执行 + Shell 校验 + 重试。

-----

## 1. V1 范围

### 包含

- 串行多阶段流水线（design → implement → review → test → acceptance）
- Workflow DSL（YAML）定义 + 加载
- 通过 CLI 创建/分配/查询 Multica Issue
- 轮询任务状态（带退避）
- 产物校验（文件存在 + JSON Schema + exit code）
- 失败回退（review/test 失败退回 implement）
- 重试上限与熔断
- 人工审批节点（acceptance）
- SQLite 持久化 + 审计日志

### 明确不包含（留给 V2）

- 并行节点（前后端同时跑）—— 但状态机预留扩展点
- Multica 原生 UI 集成、Webhook/事件驱动
- 多用户、权限、团队看板
- Redis / BullMQ —— 个人版用进程内定时轮询即可

> 注：虽然并行不在 V1 实现，但 `StageDefinition` 在数据结构上预留 `next: string[]`，避免 V2 大改。

-----

## 2. 架构

```
你 / Telegram / CLI 触发
        │
        ▼
┌─────────────────────────────┐
│  Workflow Orchestrator (TS)  │
│  ├── Workflow Engine         │  ← 状态机
│  ├── Stage Scheduler         │  ← 阶段调度
│  ├── Multica Client (CLI 封装)│
│  ├── Task Poller (轮询+退避)  │
│  ├── Artifact Validator      │  ← 文件 / Schema / exit code
│  ├── Retry & Budget Guard    │  ← 重试上限 + 成本上限
│  ├── Human Approval          │
│  └── SQLite (better-sqlite3) │
└─────────────────────────────┘
        │ multica CLI
        ▼
   Multica Server → Daemon → Claude / Codex / OpenCode
        ▼
   Git Repo / Worktree / artifacts/
```

-----

## 3. 技术栈（个人版精简）

|用途        |选型                                  |说明              |
|----------|------------------------------------|----------------|
|运行时       |Node.js 20+ / TypeScript            |                |
|框架        |无框架，纯 CLI 程序（或 Fastify 仅当需要 HTTP 触发）|个人版不需要 NestJS   |
|持久化       |`better-sqlite3`                    |同步 API，单文件，零运维  |
|调度        |进程内 `setInterval` 轮询                |不引入 Redis/BullMQ|
|Schema 校验 |`ajv`                               |                |
|跑门禁命令     |`execa`                             |                |
|Multica 调用|`execa` 调 `multica` CLI             |                |
|配置        |YAML（`yaml` 包）                      |                |

-----

## 4. 模型 → CLI → 角色 三层映射（本版核心）

### 4.1 关键架构事实

Multica daemon 注册的是**已安装的 Agent CLI**，不是底层模型。所以”按模型能力/价格选角色”的真实落地链路是：

```
模型(Claude / GPT / DeepSeek)
   ↓ 绑定在
Agent CLI(claude / codex / opencode)
   ↓ daemon 启动时检测并注册成
Multica Agent
   ↓ Orchestrator 在 DSL 里按阶段分配
角色(architect / impl / reviewer / tester)
```

### 4.2 三模型绑定的 CLI

|模型      |绑定 CLI               |说明                                                                                                            |
|--------|---------------------|--------------------------------------------------------------------------------------------------------------|
|Claude  |`claude`（Claude Code）|daemon 原生自动检测 ✅                                                                                               |
|GPT     |`codex`（Codex）       |daemon 原生自动检测 ✅                                                                                               |
|DeepSeek|`opencode`（OpenCode） |DeepSeek 是模型/API 提供方，无专属 daemon CLI；通过 OpenCode 的 OpenAI 兼容 provider 接入，配置 `baseURL: https://api.deepseek.com`|

DeepSeek 两档模型按成本分用：

- `deepseek-v4-pro` —— 重推理 / 长链路任务（如 implement）
- `deepseek-v4-flash` —— 便宜的高频模式化任务（如 test）

> ⚠️ **必须实测确认的不确定项**：
> 
> 1. daemon 文档明确写的自动检测对象**只有 `claude` 和 `codex`**。OpenCode 是否被自动注册、注册出来的 agent slug 叫什么，装好后必须用 `multica` 实际查看 agent 列表确认，不能照搬本文档的命名。
> 1. 同一个 `claude` CLI 能否注册成多个逻辑 Agent（architect + reviewer）。若不能，用”同一 claude Agent + 不同阶段指令文件”实现角色区分（见 4.4）。

### 4.3 按能力/价格的角色分配（建议起点）

|阶段        |角色     |模型 / CLI                        |理由                                                                                          |
|----------|-------|--------------------------------|--------------------------------------------------------------------------------------------|
|design    |架构设计   |**Claude** / claude             |设计质量影响全局，推理强；token 量小，贵也值                                                                   |
|implement |编码实现   |**DeepSeek V4 Pro** / opencode  |实现是 token 消耗大头，性价比最高                                                                        |
|review    |代码审查   |**Claude** / claude             |审查需挑剔、要能发现隐蔽问题，Claude 在 review 上判断力强；token 适中（只读 diff + spec）。具体用 Opus 还是 Sonnet 见 4.4 的成本权衡|
|test      |测试编写/执行|**DeepSeek V4 Flash** / opencode|测试相对模式化，用最便宜档                                                                               |
|acceptance|人工审批   |你自己                             |—                                                                                           |

**GPT/Codex 定位**：不固定占阶段，作为 implement 的**成本/能力兜底**——当 DeepSeek 在某语言或某任务上连续失败时切换。三模型都用上，又不浪费。

> ⚠️ 以上分配基于公开能力定位的合理起点，**不是定论**。建议装好后跑 1-2 个真实任务实测，再据实际效果与账单调整。

### 4.4 Agent 按”角色”建模，不按 CLI 建模

因为 Claude 要同时演 architect 和 reviewer，DSL 里的 agent slug 用**角色名**，底层映射到 CLI + 阶段指令文件：

```yaml
agents:
  # ⚠️ model 字段必须填各 CLI 实际接受的模型标识，下面均为占位符，Week 0 实测后替换
  claude-architect:   { cli: claude,   model: claude-opus,       cost_tier: high }
  claude-reviewer:    { cli: claude,   model: claude-sonnet,     cost_tier: mid }
  deepseek-impl:      { cli: opencode, model: deepseek-v4-pro,   cost_tier: low }
  deepseek-tester:    { cli: opencode, model: deepseek-v4-flash, cost_tier: lowest }
  gpt-impl-fallback:  { cli: codex,    model: gpt-5,             cost_tier: high }
```

> **reviewer 模型权衡**：上表 reviewer 默认 Sonnet 是”够用且省钱”的选择——review 输入是结构化的 diff + spec，多数情况 Sonnet 足以发现问题。若你的代码复杂、对漏判零容忍，把 reviewer 也提到 Opus（架构与审查都用最强模型，implement/test 用 DeepSeek 省下的钱足够覆盖）。这是个可按实测调的旋钮，不是定论。

-----

## 5. 成本感知回退（本版核心）

在 V1 的失败回退基础上，增加**跨模型的成本感知降级/升级**：

```yaml
stages:
  - id: implement
    agent: deepseek-impl          # 主力：低成本
    fallback: gpt-impl-fallback   # 连续失败 N 次后切高能力模型
    max_fallback_after: 2         # DeepSeek 失败 2 次才升级，避免一遇错就烧贵模型
```

裁决与回退优先级：

```
implement 阶段失败
        │
        ▼  attempt < max_fallback_after ？
        ├── 是 → 用同一个 deepseek-impl 重试（便宜，先试几次）
        └── 否 → 切换到 gpt-impl-fallback（贵，但能力更强兜底）
                    │
                    ▼  仍失败且超过 max_stage_attempts ？
                    └── 退回 design 或整体熔断
```

这套”低成本主力 + 高能力兜底”与第 6 节 DSL 的 `budget` 全局护栏配合：既省钱，又不会因为便宜模型反复失败而卡死流程。

**成本记账（V1.1 轻量版）**：在 `workflow_events` 里记录每个 stage_run 实际用的 `model` 和 `cost_tier`，跑完后能粗略看出钱花在哪个阶段/哪个模型上。精确 token 计费留给 V2。

-----

## 6. Workflow DSL

```yaml
# .ai-workflow/feature-delivery.yaml
id: feature-delivery
version: 1

# agents 块见第 4.4 节定义（角色 → CLI/model/cost_tier）
agents_ref: .ai-workflow/agents.yaml

# 全局预算护栏
budget:
  max_total_attempts: 12      # 整个 workflow 所有阶段重试次数上限（熔断）
  max_stage_attempts: 3       # 单阶段最大重试
  max_runtime_minutes: 120    # 整个流程墙钟超时

stages:
  - id: design
    agent: claude-architect    # Claude：设计质量优先
    input: [requirement.md]
    output: [artifacts/spec/sdd.md, artifacts/spec/result.json]
    gate:
      command: node scripts/validate-design.mjs
    next: [implement]          # 单元素数组，为 V2 并行预留

  - id: implement
    agent: deepseek-impl       # DeepSeek V4 Pro：低成本主力
    fallback: gpt-impl-fallback   # 连续失败后切 GPT 兜底
    max_fallback_after: 2
    input: [artifacts/spec/sdd.md]
    output: [artifacts/implementation/result.json]
    gate:
      command: node scripts/validate-implementation.mjs
    next: [review]

  - id: review
    agent: claude-reviewer     # Claude：挑剔深推理
    input: [artifacts/spec/sdd.md, artifacts/implementation/result.json]
    output: [artifacts/review/result.json]
    gate:
      command: node scripts/validate-review.mjs   # 确定性校验 review 产物（见第7节证据等级说明）
    on_pass: test
    on_fail: implement

  - id: test
    agent: deepseek-tester     # DeepSeek V4 Flash：最便宜档
    output: [artifacts/test/result.json]
    gate:
      command: node scripts/run-quality-gate.mjs
    on_pass: acceptance
    on_fail: implement

  - id: acceptance
    type: human_approval
```

> DSL 由 Orchestrator 解释执行，**绝不交给 Agent 自行解读**。
> agent slug 是**角色名**，底层映射到 CLI + model（见 4.4）。实测后用真实注册出的 slug 替换。

-----

## 7. Agent 产物契约（强约束的核心）

每个 Agent 阶段结束必须写出标准 `result.json`：

```json
{
  "schema_version": "1.0",
  "workflow_run_id": "wf_20260607_001",
  "stage": "test",
  "status": "passed",
  "commit_sha": "2ac91e8",
  "artifacts": ["artifacts/test/junit.xml"],
  "checks": [
    { "name": "unit_test", "status": "passed", "command": "pnpm test", "exit_code": 0 },
    { "name": "e2e", "status": "passed", "command": "pnpm playwright test", "exit_code": 0 }
  ],
  "blockers": []
}
```

### 裁决流程（确定性，无 LLM 参与）

```
Agent Task completed
        │
        ▼  result.json 存在？ ── 否 → 阶段失败
        ▼  JSON Schema 通过？ ── 否 → 阶段失败
        ▼  所有 check exit_code == 0？ ── 否 → 退回 on_fail
        ▼  output 文件都存在？ ── 否 → 阶段失败
        ▼
   进入下一阶段
```

### 证据等级（回应：review 是否信任了 Agent 自述）

不同阶段的 `result.json` 证据强度不同，Orchestrator 据此裁决，**但都不直接采信 Agent 写的 `status` 字段**：

|等级          |阶段              |证据来源                                          |gate 怎么判                                                                                |
|------------|----------------|----------------------------------------------|----------------------------------------------------------------------------------------|
|**强（可执行）**  |test / implement|`checks[].exit_code`——由 Agent 实际跑命令产生         |gate 重新校验 exit_code 全为 0，必要时可由 Orchestrator 自己重跑命令复核                                    |
|**中（结构化断言）**|review          |Agent 给出的 `blockers[]` / 引用的 commit_sha / 文件路径|`validate-review.mjs` 做确定性检查：blockers 是否为空、引用的 commit/文件是否真实存在、是否覆盖了 implement 产出的全部变更文件|

关键原则：**review 的 `status: passed` 本身不算证据**，Orchestrator 不读它来放行。放行依据是 `validate-review.mjs` 对结构化字段的确定性校验结果。这样即使 Claude 在 result.json 里写了 “passed”，只要 blockers 非空或引用了不存在的 commit，gate 照样判失败、退回 implement——符合第 0 节原则 2。

> review 证据等级弱于 test 是事实，无法靠静态校验完全消除（代码”好不好”本就难以纯确定性判定）。V1 的目标是把它从”信任 Agent 自述”降级为”校验 Agent 提供的结构化证据”，而非假装它和 exit_code 同级。

-----

## 8. 数据模型（SQLite）

```sql
-- workflow 运行实例
CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  multica_issue_id TEXT,
  current_stage TEXT,
  status TEXT,              -- running | failed | completed
  repository_path TEXT,
  branch_name TEXT,
  total_attempts INTEGER DEFAULT 0,   -- 熔断计数
  created_at TEXT,
  updated_at TEXT
);

-- 每个阶段的执行记录
CREATE TABLE stage_runs (
  id TEXT PRIMARY KEY,
  workflow_run_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  agent_slug TEXT,
  model TEXT,              -- 实际使用的模型（claude-opus / deepseek-v4-pro ...）
  cost_tier TEXT,          -- high | mid | low | lowest，用于成本归因
  is_fallback INTEGER DEFAULT 0,  -- 是否走了 fallback 模型
  multica_task_id TEXT,
  status TEXT,             -- 见状态机
  attempt INTEGER DEFAULT 1,
  result_path TEXT,
  failure_reason TEXT,
  created_at TEXT,
  updated_at TEXT
);

-- 审计日志（每次状态迁移一条）
CREATE TABLE workflow_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_run_id TEXT,
  stage_run_id TEXT,
  event_type TEXT,         -- stage_dispatched | task_completed | gate_failed | retried | approved ...
  payload TEXT,            -- JSON
  created_at TEXT
);
```

### Stage 状态机

```
        ┌─────────────────────── 重试（attempt+1，未超 max_stage_attempts）
        │                        切换 fallback 也走这条边
        ▼
PENDING → QUEUED → RUNNING ──→ VALIDATING ──→ PASSED ──→（下一阶段 / terminal）
                     │              │
                     │ agent 失败    │ gate 失败
                     ▼              ▼
                   FAILED ◄─────────┘
                     │
                     ├──→ 原地重试 → RUNNING（同阶段，可能换 fallback agent）
                     ├──→ 跨阶段回退（on_fail）→ 目标阶段的新 stage_run（PENDING）
                     └──→ 全局熔断/墙钟 → run.status = FAILED（终止）

human_approval 阶段：RUNNING → WAITING_APPROVAL → PASSED / FAILED
CANCELLED：人工或 run 终止时任意非终态可进入
```

说明：FAILED 不是终态——它通过”原地重试”回到 RUNNING（这是重试核心能力的状态转移边），或通过 `on_fail` 在目标阶段开一条新的 stage_run。只有 run 级熔断/墙钟才真正终止整个流程。每次回到 RUNNING 时 `resolveAgentForAttempt` 重新决定用主力还是 fallback agent。

-----

## 9. Multica Issue 组织方式

采用 **主 Issue + 阶段 Issue**（推荐，审计干净、失败重跑不污染）：

```
MUL-101 [Feature] 用户登录模块          ← 主 Issue
MUL-102 [Design][wf_001] 用户登录模块    ← 分配 claude-architect
MUL-103 [Implement][wf_001] 用户登录模块 ← 分配 deepseek-impl（失败兜底时改派 gpt-impl-fallback）
MUL-104 [Review][wf_001] 用户登录模块    ← 分配 claude-reviewer
MUL-105 [Test][wf_001] 用户登录模块      ← 分配 deepseek-tester
```

每个阶段 Issue 分配给对应角色 Agent，独立审计、独立追踪、可分别统计耗时。

> slug 与第 4.4 / 第 6 节完全一致（角色名，非底层 CLI 名）。implement 阶段在触发 fallback 后，同一个阶段 Issue 会被改派给 `gpt-impl-fallback`——改派记录进 `stage_runs.is_fallback`，不新建阶段 Issue。

-----

## 10. 调度核心逻辑

> 本节代码与第 5 节（成本回退）、第 8 节（落库字段）、第 13 节验收第 6/7 条严格对齐。

### 10.1 阶段形态归一化

阶段有两种形态，先用一个辅助函数把”下一步去哪”统一成一个决策，避免 `next[0]` 在终态/单形态时抛错：

```typescript
type NextDecision =
  | { kind: "next"; stageId: string }
  | { kind: "terminal" };   // 流程正常结束

// 成功后去哪
function resolveOnPass(stage: StageDefinition): NextDecision {
  if (stage.type === "human_approval" && !stage.on_pass && !stage.next) {
    return { kind: "terminal" };
  }
  const target = stage.on_pass ?? stage.next?.[0];
  return target ? { kind: "next", stageId: target } : { kind: "terminal" };
}

// 失败后去哪：优先显式 on_fail；没有则原地重试（同一阶段）
function resolveOnFail(stage: StageDefinition): string {
  return stage.on_fail ?? stage.id;
}
```

### 10.2 主调度（含 fallback + 熔断 + 落库 + 墙钟）

```typescript
async function executeStage(run: WorkflowRun, stage: StageDefinition) {
  // 0a. 全局熔断（任何失败路径都已累加 total_attempts，见下）
  if (run.total_attempts >= budget.max_total_attempts) {
    return failRun(run, "budget_exceeded");
  }
  // 0b. 墙钟超时（run 级，区别于单次 poll 超时）
  if (elapsedMinutes(run.created_at) >= budget.max_runtime_minutes) {
    return failRun(run, "runtime_exceeded");
  }

  // 1. 解析本次该用哪个 agent（含 fallback 决策）
  const { agentSlug, model, costTier, isFallback } = resolveAgentForAttempt(run, stage);

  // 2. 落库：创建 stage_run 记录（验收第 6/7 条依赖）
  const stageRun = await stageRunRepo.create({
    workflow_run_id: run.id,
    stage: stage.id,
    agent_slug: agentSlug,
    model,
    cost_tier: costTier,
    is_fallback: isFallback ? 1 : 0,
    attempt: nextAttemptNumber(run, stage.id),
    status: "QUEUED",
  });
  await events.log(run, stageRun, "stage_dispatched", { agentSlug, model, isFallback });

  // 3. 写指令 + 创建/分配 Issue
  await writeStageInstruction(run, stage, agentSlug);
  const issueId = await multica.ensureStageIssue(run, stage);
  await multica.assignIssue({ issueId, agent: agentSlug });
  await stageRunRepo.update(stageRun.id, { status: "RUNNING", multica_task_id: issueId });

  // 4. 轮询（5s 起步，指数退避封顶 30s，单次 poll 超时独立于 run 墙钟）
  const task = await pollMulticaTask(issueId, {
    intervalMs: 5000, maxIntervalMs: 30000,
    timeoutMs: stage.timeoutMs ?? 30 * 60 * 1000,
  });

  // 5. Agent 执行失败 —— 关键修复：这条路径也要计入熔断
  if (task.status === "failed" || task.status === "timeout") {
    run.total_attempts++;                       // ← 之前漏掉，导致便宜模型反复失败永不熔断
    await workflowRunRepo.update(run.id, { total_attempts: run.total_attempts });
    await stageRunRepo.update(stageRun.id, { status: "FAILED", failure_reason: task.status });
    await events.log(run, stageRun, "agent_failed", { reason: task.status });
    return retryOrFallback(run, stage);         // 统一走重试/兜底决策
  }

  // 6. 确定性裁决
  await stageRunRepo.update(stageRun.id, { status: "VALIDATING" });
  const gate = await validateStageArtifacts(run, stage);
  if (!gate.passed) {
    run.total_attempts++;
    await workflowRunRepo.update(run.id, { total_attempts: run.total_attempts });
    await stageRunRepo.update(stageRun.id, { status: "FAILED", failure_reason: gate.reason });
    await events.log(run, stageRun, "gate_failed", { reason: gate.reason });
    return retryOrFallback(run, stage);
  }

  // 7. 通过
  await stageRunRepo.update(stageRun.id, { status: "PASSED" });
  await events.log(run, stageRun, "stage_passed", {});
  const decision = resolveOnPass(stage);
  return decision.kind === "terminal"
    ? completeRun(run)
    : transitionTo(run, decision.stageId);
}
```

### 10.3 重试 vs 兜底（第 5 节成本回退的代码落点）

```typescript
function retryOrFallback(run: WorkflowRun, stage: StageDefinition) {
  const attemptsThisStage = countAttempts(run, stage.id);

  // 单阶段超限 → 按 on_fail 跨阶段回退（或熔断由 0a 兜住）
  if (attemptsThisStage >= budget.max_stage_attempts) {
    return transitionTo(run, resolveOnFail(stage));
  }
  // 未超限：若配置了 fallback 且已达切换阈值，下次 attempt 自动切贵模型
  //（具体切换在 resolveAgentForAttempt 里读 attempt 数判断，无需额外分支）
  return transitionTo(run, stage.id);   // 原地重试，下次进来 attempt+1
}

// fallback 决策：便宜主力先试，达阈值后切兜底
function resolveAgentForAttempt(run, stage) {
  const attempt = nextAttemptNumber(run, stage.id);
  const useFallback =
    stage.fallback && attempt > (stage.max_fallback_after ?? Infinity);
  const slug = useFallback ? stage.fallback : stage.agent;
  const def = agents[slug];
  return { agentSlug: slug, model: def.model, costTier: def.cost_tier, isFallback: useFallback };
}
```

**轮询策略**：5 秒起步，指数退避封顶 30 秒，避免高频调用压垮本地 daemon。

### 10.4 预算护栏语义（明确定义，回应审核）

- `max_stage_attempts`：**单个阶段**连续 attempt 上限。达到后不再原地重试，按 `on_fail` 跨阶段回退。
- `max_total_attempts`：**整个 run** 所有阶段的 attempt 总和上限。**每一次** agent 执行失败或 gate 失败都 +1（10.2 第 5、6 步均已累加）。这正是防止”单阶段没超 3 次、但 review↔implement↔design 来回横跳烧光预算”的护栏——横跳的每一跳都计入 total。
- `max_runtime_minutes`：run 级墙钟，在每次 `executeStage` 入口检查（10.2 第 0b 步），独立于单次 poll 的 `timeoutMs`。

任一上限触发 → `failRun` 标记 `failed` 并在 `workflow_events` 记原因，满足验收第 3 条。

-----

## 11. 项目结构

```
multica-workflow/
├── src/
│   ├── workflow/
│   │   ├── workflow-engine.ts
│   │   ├── transition-engine.ts
│   │   └── workflow-loader.ts        # YAML 解析
│   ├── multica/
│   │   ├── multica-client.ts         # execa 封装 multica CLI
│   │   ├── issue-service.ts
│   │   └── task-poller.ts            # 轮询 + 退避
│   ├── artifacts/
│   │   ├── artifact-validator.ts
│   │   └── schema-validator.ts       # ajv
│   ├── guard/
│   │   └── budget-guard.ts           # 重试/成本/超时熔断
│   ├── approval/
│   │   └── human-approval.ts         # CLI 交互或等待标记文件
│   └── persistence/
│       ├── db.ts                     # better-sqlite3
│       ├── workflow-run.repo.ts
│       └── stage-run.repo.ts
├── schemas/
│   ├── design-result.schema.json
│   ├── implementation-result.schema.json
│   ├── review-result.schema.json
│   └── test-result.schema.json
├── workflows/
│   ├── feature-delivery.yaml
│   └── agents.yaml                  # 第4.4节的角色→CLI/model映射（被 agents_ref 引用）
└── scripts/                         # 每个 gate.command 都要有对应脚本
    ├── validate-design.mjs          # design 阶段 gate
    ├── validate-implementation.mjs  # implement 阶段 gate（之前漏，DSL 已引用）
    ├── validate-review.mjs          # review 阶段 gate（校验结构化证据，见第7节）
    └── run-quality-gate.mjs         # test 阶段 gate
```

> 一致性约束：DSL 里每个 `gate.command` 引用的脚本都必须在 `scripts/` 存在；每个阶段 `output` 里的 `result.json` 都必须在 `schemas/` 有对应 schema。design/implement/review/test 四个阶段 ↔ 四个 schema ↔ 四个 gate 脚本，一一对应。

-----

## 12. 相比原方案的改进点

|改进     |原方案                                 |本方案                                        |
|-------|------------------------------------|-------------------------------------------|
|轮询频率   |“每隔几秒”                              |5s 起步 + 指数退避封顶 30s，保护 daemon               |
|成本/重试护栏|未提及                                 |DSL 内置 `budget`，单阶段 + 全局熔断 + 墙钟超时          |
|并行扩展   |放到 V2，无预留                           |`next: string[]` 数据结构预留，V2 不大改             |
|V0 定位  |与 V1 并列推荐                           |个人版直接跳过 V0（Squad 评论编排不可靠），从 V1 起步          |
|基础设施   |NestJS + PostgreSQL + Redis + BullMQ|砍到 SQLite + 进程内轮询（个人版够用）                   |
|模型分配   |未涉及                                 |按能力/价格映射：Claude 设计+审查、DeepSeek 实现+测试、GPT 兜底|
|成本控制   |未涉及                                 |成本感知回退（便宜主力 + 贵模型兜底）+ stage_runs 成本归因      |

-----

## 13. 验收标准（V1.1 算完成）

1. 能用一条命令启动一个 workflow run，自动跑完 design → implement → review → test。
1. review/test 失败能自动退回 implement，且不超过 `max_stage_attempts`。
1. 触发全局熔断时整个 run 标记为 `failed` 并记录原因。
1. acceptance 阶段能阻塞等待人工确认。
1. SQLite 里能查到完整的 stage_runs 和 workflow_events 审计链。
1. design/review 走 Claude、implement/test 走 DeepSeek，各阶段实际模型记录在 stage_runs。
1. implement 用 DeepSeek 连续失败达阈值后，能自动切到 GPT 兜底并标记 `is_fallback`。
1. 全程不修改任何 Multica 源码。

> **前置验收（实测确认项，先于上面跑）**：
> 
> - `multica` 能列出 claude / codex / opencode 三个可分配 Agent（确认 OpenCode 被 daemon 识别）。
> - 确认同一 claude 能扮演 architect 与 reviewer 两个角色的方式（多 Agent 注册，或同 Agent + 不同指令）。

-----

## 14. 实施顺序建议

1. **Week 0（半天）** — 装好 claude / codex / opencode，配好 DeepSeek provider，启动 daemon，用 `multica` 确认三个 Agent 都注册成功、记下真实 slug。这是最大不确定性，先验证再写代码。
1. **Week 1** — `multica-client` + `task-poller`：把”创建 Issue → 分配 Agent → 轮到结果”链路打通。
1. **Week 1-2** — `schema-validator` + `artifact-validator`：确定性裁决。
1. **Week 2** — `workflow-engine` + `transition-engine` + SQLite 持久化 + 成本归因字段。
1. **Week 2-3** — `budget-guard` + 成本感知回退 + `human-approval` + 审计日志。
1. 跑通一个真实 feature 端到端，对照第 13 节验收。

> 先打通链路、再加约束、最后做护栏。不要一开始就建完整状态机。