// src/workflow/workflow-engine.ts
import { randomUUID } from "crypto";
import { createInterface } from "readline";
import type {
  WorkflowDefinition, WorkflowRun, StageDefinition,
  AgentResolution, MulticaRun,
} from "../multica/types.js";
import type { MulticaClient } from "../multica/multica-client.js";
import type { TaskPoller } from "../multica/task-poller.js";
import type { SchemaValidator } from "../artifacts/schema-validator.js";
import { BudgetGuard } from "../guard/budget-guard.js";
import { workflowRunRepo } from "../persistence/workflow-run.repo.js";
import { stageRunRepo } from "../persistence/stage-run.repo.js";

export type PromptFn = (question: string) => Promise<string>;

function defaultPrompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

export class WorkflowEngine {
  private guard: BudgetGuard;
  private prompt: PromptFn;

  constructor(
    private wf: WorkflowDefinition,
    private client: MulticaClient,
    private poller: TaskPoller,
    private validator: SchemaValidator,
    prompt?: PromptFn,
  ) {
    this.guard = new BudgetGuard(wf.budget);
    this.prompt = prompt ?? defaultPrompt;
  }

  async startRun(runId: string, requirement: string): Promise<WorkflowRun> {
    const now = new Date().toISOString();
    // Clean up any stale rows from a previous run with the same id (e.g., in tests).
    workflowRunRepo.deleteById(runId);
    workflowRunRepo.create({
      id: runId,
      workflow_id: this.wf.id,
      multica_issue_id: null,
      current_stage: this.wf.stages[0].id,
      status: "running",
      repository_path: null,
      branch_name: null,
      total_attempts: 0,
      created_at: now,
      updated_at: now,
    });

    await this.executeStage(runId, this.wf.stages[0], requirement);
    return workflowRunRepo.findById(runId)!;
  }

  private async executeStage(runId: string, stage: StageDefinition, requirement: string): Promise<void> {
    if (stage.type === "human_approval") {
      await this.executeHumanApproval(runId, stage, requirement);
      return;
    }

    const run = workflowRunRepo.findById(runId)!;
    const budgetCheck = this.guard.checkRun(run);
    if (budgetCheck.exceeded) {
      this.failRun(runId, budgetCheck.reason!);
      return;
    }

    const resolution = this.resolveAgent(runId, stage);
    const now = new Date().toISOString();
    const stageRun = stageRunRepo.create({
      id: randomUUID(),
      workflow_run_id: runId,
      stage: stage.id,
      agent_slug: resolution.agentSlug,
      model: resolution.model,
      cost_tier: resolution.costTier,
      is_fallback: resolution.isFallback ? 1 : 0,
      multica_task_id: null,
      status: "QUEUED",
      attempt: stageRunRepo.countByStage(runId, stage.id) + 1,
      result_path: null,
      failure_reason: null,
      created_at: now,
      updated_at: now,
    });
    stageRunRepo.logEvent(runId, stageRun.id, "stage_dispatched", { agent: resolution.agentSlug });

    const issue = await this.client.createIssue({
      title: `[${this.wf.id}][${stage.id}] workflow stage`,
      description: buildStageDescription(stage.id, requirement, runId),
    });
    await this.client.assignIssue({ issueId: issue.id, agentName: resolution.agentSlug });
    stageRunRepo.update(stageRun.id, { status: "RUNNING", multica_task_id: issue.id });
    workflowRunRepo.update(runId, { multica_issue_id: issue.id });

    let multicaRun: MulticaRun;
    try {
      multicaRun = await this.poller.pollUntilDone(issue.id);
    } catch {
      workflowRunRepo.update(runId, { total_attempts: workflowRunRepo.findById(runId)!.total_attempts + 1 });
      stageRunRepo.update(stageRun.id, { status: "FAILED", failure_reason: "poll_timeout" });
      stageRunRepo.logEvent(runId, stageRun.id, "agent_failed", { reason: "poll_timeout" });
      await this.retryOrFallback(runId, stage, requirement);
      return;
    }

    if (multicaRun.status === "failed") {
      workflowRunRepo.update(runId, { total_attempts: workflowRunRepo.findById(runId)!.total_attempts + 1 });
      stageRunRepo.update(stageRun.id, { status: "FAILED", failure_reason: multicaRun.failure_reason ?? "agent_error" });
      stageRunRepo.logEvent(runId, stageRun.id, "agent_failed", { reason: multicaRun.failure_reason });
      await this.retryOrFallback(runId, stage, requirement);
      return;
    }

    stageRunRepo.update(stageRun.id, { status: "VALIDATING" });
    const gate = await this.validator.validate(multicaRun.work_dir);
    if (!gate.passed) {
      workflowRunRepo.update(runId, { total_attempts: workflowRunRepo.findById(runId)!.total_attempts + 1 });
      stageRunRepo.update(stageRun.id, { status: "FAILED", failure_reason: gate.reason });
      stageRunRepo.logEvent(runId, stageRun.id, "gate_failed", { reason: gate.reason });
      await this.retryOrFallback(runId, stage, requirement);
      return;
    }

    stageRunRepo.update(stageRun.id, { status: "PASSED" });
    stageRunRepo.logEvent(runId, stageRun.id, "stage_passed", {});

    const nextStageId = stage.on_pass ?? stage.next?.[0];
    if (!nextStageId) {
      workflowRunRepo.update(runId, { status: "completed", current_stage: null });
      return;
    }

    const nextStage = this.wf.stages.find((s) => s.id === nextStageId);
    if (!nextStage) {
      workflowRunRepo.update(runId, { status: "completed", current_stage: null });
      return;
    }

    workflowRunRepo.update(runId, { current_stage: nextStageId });
    await this.executeStage(runId, nextStage, requirement);
  }

  private async executeHumanApproval(runId: string, stage: StageDefinition, requirement: string): Promise<void> {
    const now = new Date().toISOString();
    const stageRun = stageRunRepo.create({
      id: randomUUID(),
      workflow_run_id: runId,
      stage: stage.id,
      agent_slug: null,
      model: null,
      cost_tier: null,
      is_fallback: 0,
      multica_task_id: null,
      status: "WAITING_APPROVAL",
      attempt: stageRunRepo.countByStage(runId, stage.id) + 1,
      result_path: null,
      failure_reason: null,
      created_at: now,
      updated_at: now,
    });
    stageRunRepo.logEvent(runId, stageRun.id, "stage_dispatched", { type: "human_approval" });
    workflowRunRepo.update(runId, { current_stage: stage.id });

    const answer = await this.prompt(
      `\n[Approval required] Stage: ${stage.id}\n需求：${requirement}\nApprove? [y/n]: `,
    );

    if (answer.trim().toLowerCase() === "y") {
      stageRunRepo.update(stageRun.id, { status: "PASSED" });
      stageRunRepo.logEvent(runId, stageRun.id, "stage_passed", { approved: true });

      const nextStageId = stage.on_pass ?? stage.next?.[0];
      if (!nextStageId) {
        workflowRunRepo.update(runId, { status: "completed", current_stage: null });
        return;
      }
      const nextStage = this.wf.stages.find((s) => s.id === nextStageId);
      if (!nextStage) {
        workflowRunRepo.update(runId, { status: "completed", current_stage: null });
        return;
      }
      workflowRunRepo.update(runId, { current_stage: nextStageId });
      await this.executeStage(runId, nextStage, requirement);
    } else {
      stageRunRepo.update(stageRun.id, { status: "FAILED", failure_reason: "rejected_by_human" });
      stageRunRepo.logEvent(runId, stageRun.id, "approval_rejected", {});
      this.failRun(runId, "approval_rejected");
    }
  }

  private async retryOrFallback(runId: string, stage: StageDefinition, requirement: string): Promise<void> {
    const attemptsThisStage = stageRunRepo.countByStage(runId, stage.id);
    if (!this.guard.shouldRetryStage(attemptsThisStage)) {
      if (stage.on_fail) {
        const failStage = this.wf.stages.find((s) => s.id === stage.on_fail);
        if (failStage && failStage.id !== stage.id) {
          workflowRunRepo.update(runId, { current_stage: failStage.id });
          await this.executeStage(runId, failStage, requirement);
          return;
        }
      }
      this.failRun(runId, `stage_exhausted:${stage.id}`);
      return;
    }
    workflowRunRepo.update(runId, { current_stage: stage.id });
    await this.executeStage(runId, stage, requirement);
  }

  private resolveAgent(runId: string, stage: StageDefinition): AgentResolution {
    const nextAttempt = stageRunRepo.countByStage(runId, stage.id) + 1;
    const useFallback =
      !!stage.fallback &&
      this.guard.shouldUseFallback(nextAttempt, stage.max_fallback_after ?? Infinity);
    const slug = useFallback ? stage.fallback! : stage.agent!;
    const def = this.wf.agents[slug];
    return { agentSlug: slug, model: def.model, costTier: def.cost_tier, isFallback: useFallback };
  }

  private failRun(runId: string, reason: string): void {
    workflowRunRepo.update(runId, { status: "failed" });
    stageRunRepo.logEvent(runId, null, "run_failed", { reason });
  }
}

function buildStageDescription(stageId: string, requirement: string, runId: string): string {
  const resultSpec = `
## 必须写入的 result.json 格式（严格遵守，不得自创格式）

将以下 JSON 写入对应路径，所有字段必填：

\`\`\`json
{
  "schema_version": "1.0",
  "workflow_run_id": "${runId}",
  "stage": "${stageId}",
  "status": "passed",
  "commit_sha": "<当前 git commit sha，若无 git 则填空字符串>",
  "artifacts": ["<本阶段产出文件路径列表>"],
  "checks": [
    { "name": "<检查名>", "status": "passed", "command": "<执行的命令>", "exit_code": 0 }
  ],
  "blockers": []
}
\`\`\`

- \`checks\` 数组不可为空，至少写一条（可以是验证文件存在的检查）
- \`exit_code\` 必须为整数 0 表示通过
- \`blockers\` 若无问题则为空数组 \`[]\`
`;

  const templates: Record<string, string> = {
    design:
      `你是架构设计 agent。请根据以下需求输出详细的软件设计文档，写入 artifacts/spec/sdd.md，并将执行结果写入 artifacts/spec/result.json。\n\n需求：\n${requirement}\n${resultSpec}`,
    implement:
      `你是编码实现 agent。请根据 artifacts/spec/sdd.md 实现功能，将执行结果写入 artifacts/implementation/result.json。\n\n原始需求：\n${requirement}\n${resultSpec}`,
    review:
      `你是代码审查 agent。请审查实现产物，输出结构化审查结果到 artifacts/review/result.json，包含 blockers 数组和引用的 commit_sha。\n\n原始需求：\n${requirement}\n${resultSpec}`,
    test:
      `你是测试 agent。请编写并执行测试，将结果写入 artifacts/test/result.json，包含 checks 数组和每条命令的 exit_code。\n\n原始需求：\n${requirement}\n${resultSpec}`,
  };
  return templates[stageId] ?? `Execute stage: ${stageId}\n\n需求：\n${requirement}\n${resultSpec}`;
}
