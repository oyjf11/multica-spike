# Multica Workflow Orchestrator — 实施规格
# 基于 Week 0 spike 实测，供 code agent 直接使用

## 1. 真实 Agent ID 表

| 角色 | agent name | agent ID | runtime | model |
|------|-----------|----------|---------|-------|
| claude-architect | claude-architect | a621d75e-bb40-41c7-8cbb-78f32123463c | Claude (4e7c2144) | claude-sonnet-4-6 |
| claude-reviewer  | claude-reviewer  | 80672460-8cc4-4cce-a377-32d40d1af3f0 | Claude (4e7c2144) | claude-sonnet-4-6 |
| deepseek-impl    | deepseek-impl    | 6fc2af4c-b8aa-4341-bbf0-e273424982eb | Opencode (31d7d922) | deepseek/deepseek-chat |
| deepseek-tester  | deepseek-tester  | a43c5cd7-dc8c-4b3e-8c8a-1db95e95c70d | Opencode (31d7d922) | deepseek/deepseek-chat |
| gpt-impl-fallback| gpt-impl-fallback| 182f510c-ee13-4e94-91cc-9f47291184ea | Codex (590e301d) | gpt-4o |

注：claude-architect 已从 claude-opus-4-5 改为 claude-sonnet-4-6（opus 渠道不稳定）

## 2. Runtime ID 表

| runtime name | provider | runtime ID |
|-------------|---------|-----------|
| Claude      | claude   | 4e7c2144-4e99-464d-af18-3b05441656f2 |
| Opencode    | opencode | 31d7d922-f97a-40c2-a1ee-e329b7908aab |
| Codex       | codex    | 590e301d-a8a7-408a-8c26-ad7d5f8f003f |
| Openclaw    | openclaw | 5c0b9bb9-06ae-4607-b88e-56188b39220b |
| Hermes      | hermes   | 1538e268-96de-4dc9-8874-ca0911e80e08 |

## 3. Workspace / 全局常量

| 变量 | 值 |
|------|---|
| WORKSPACE_ID | fa76de9f-7b7e-472e-ab13-571fc4e7af9d |
| MULTICA_WORKSPACES_ROOT | /Users/ouyangjinfeng/multica_workspaces_desktop-api.multica.ai |

## 4. CLI 接口契约（MulticaClient 实现依据）

### 4.1 创建 Issue
```
multica issue create --title "..." --description "..." --output json
```
返回字段：id (UUID), identifier (COD-N), status ("todo")

### 4.2 分配 Agent
```
multica issue assign <issue-id> --to <agent-name> --output json
# 或用 UUID：--to-id <agent-id>
```
分配后 agent 自动触发执行，无需额外 start 命令。

### 4.3 查询执行状态
```
multica issue runs <issue-id> --output json
```
返回数组，按 created_at 倒序。关键字段：
- id: run UUID
- status: queued | running | completed | failed
- failure_reason: null | "api_invalid_request" | "agent_error.provider_server_error" | ...
- error: 错误详情字符串
- work_dir: agent 工作目录绝对路径
- result.output: agent 完成时的摘要文本
- started_at / completed_at: 时间戳

### 4.4 重跑（失败后重试同一 issue）
```
multica issue rerun <issue-id> --output json
```
返回新的 run 对象（新 run ID，status: queued）

### 4.5 改派（fallback 时换 agent）
```
multica issue assign <issue-id> --to <fallback-agent-name> --output json
# 然后 rerun
multica issue rerun <issue-id> --output json
```

### 4.6 Issue 状态变更
```
multica issue status <issue-id> <status>
# status 枚举: todo | in_progress | in_review | done | blocked | backlog | cancelled
```

### 4.7 查评论（读 agent 产出）
```
multica issue comment list <issue-id> --output json
```
返回数组，关键字段：id, author_type (agent|member), content, created_at

## 5. 指令注入机制（实测确认）

Multica 在每次 run 启动时自动注入到 workdir：
- `CLAUDE.md`：agent instructions + 完整 multica workflow 指引（由平台管理，勿手动写入）
- `.agent_context/issue_context.md`：issue ID + 可用 skills 列表

**结论：Orchestrator 无需另写指令文件。**
任务描述通过 `multica issue create --description` 传入即可，
agent 自己会读 issue description 作为任务内容。
如需阶段专属指令，把指令写进 issue description 或追加评论。

## 6. 产物落盘位置

agent 执行的 workdir 路径：
```
{MULTICA_WORKSPACES_ROOT}/{WORKSPACE_ID}/{RUN_ID_PREFIX}/workdir/
```

从 `multica issue runs` 的 `work_dir` 字段直接读取，无需拼接。
agent 写的所有文件（包括 result.json）都在这个目录下。

## 7. 轮询参数（实测数据）

| 任务类型 | 实测耗时 |
|---------|---------|
| hello world (claude-sonnet) | ~40s (poll 4次×10s) |
| 预计复杂任务 | 3~10分钟 |

**轮询策略**：5s 起步，指数退避，封顶 30s（与需求方案一致）
**单次 poll timeout**：30分钟（stage.timeoutMs）

## 8. failure_reason 枚举（已观测到的）

| failure_reason | 含义 | 处理 |
|---------------|------|------|
| api_invalid_request | 模型不支持/runtime 不匹配 | 检查 agent runtime 配置，不重试 |
| agent_error.provider_server_error | API 503 临时故障 | 可重试 |
| null (completed) | 正常完成 | — |

## 9. 关键架构修正（对比需求方案）

1. **opencode runtime 已确认存在**，slug 为 `opencode`（非 hermes），DeepSeek 通过 opencode 接入 ✅
2. **agent 必须绑定正确 runtime**，否则模型路由错误（已踩坑）
3. **claude-opus-4-5 渠道不稳定**，architect/reviewer 统一用 claude-sonnet-4-6
4. **指令注入无需手写文件**，description + instructions 字段即可
5. **rerun 命令**用于重试，assign+rerun 用于 fallback 切换
6. **issue status 自动由 agent 更新**（in_progress → in_review → done）

## 10. agents.yaml 真实版本

```yaml
agents:
  claude-architect:
    id: a621d75e-bb40-41c7-8cbb-78f32123463c
    cli: claude
    model: claude-sonnet-4-6
    cost_tier: mid
    runtime_id: 4e7c2144-4e99-464d-af18-3b05441656f2

  claude-reviewer:
    id: 80672460-8cc4-4cce-a377-32d40d1af3f0
    cli: claude
    model: claude-sonnet-4-6
    cost_tier: mid
    runtime_id: 4e7c2144-4e99-464d-af18-3b05441656f2

  deepseek-impl:
    id: 6fc2af4c-b8aa-4341-bbf0-e273424982eb
    cli: opencode
    model: deepseek/deepseek-chat
    cost_tier: low
    runtime_id: 31d7d922-f97a-40c2-a1ee-e329b7908aab

  deepseek-tester:
    id: a43c5cd7-dc8c-4b3e-8c8a-1db95e95c70d
    cli: opencode
    model: deepseek/deepseek-chat
    cost_tier: lowest
    runtime_id: 31d7d922-f97a-40c2-a1ee-e329b7908aab

  gpt-impl-fallback:
    id: 182f510c-ee13-4e94-91cc-9f47291184ea
    cli: codex
    model: gpt-4o
    cost_tier: high
    runtime_id: 590e301d-a8a7-408a-8c26-ad7d5f8f003f
```
