// src/workflow/workflow-engine.ts
import { randomUUID } from "crypto";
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

export class WorkflowEngine {
  private guard: BudgetGuard;

  constructor(
    private wf: WorkflowDefinition,
    private client: MulticaClient,
    private poller: TaskPoller,
    private validator: SchemaValidator,
  ) {
    this.guard = new BudgetGuard(wf.budget);
  }

  async startRun(runId: string): Promise<WorkflowRun> {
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

    await this.executeStage(runId, this.wf.stages[0]);
    return workflowRunRepo.findById(runId)!;
  }

  private async executeStage(runId: string, stage: StageDefinition): Promise<void> {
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
      description: `Execute stage: ${stage.id}`,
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
      await this.retryOrFallback(runId, stage);
      return;
    }

    if (multicaRun.status === "failed") {
      workflowRunRepo.update(runId, { total_attempts: workflowRunRepo.findById(runId)!.total_attempts + 1 });
      stageRunRepo.update(stageRun.id, { status: "FAILED", failure_reason: multicaRun.failure_reason ?? "agent_error" });
      stageRunRepo.logEvent(runId, stageRun.id, "agent_failed", { reason: multicaRun.failure_reason });
      await this.retryOrFallback(runId, stage);
      return;
    }

    stageRunRepo.update(stageRun.id, { status: "VALIDATING" });
    const gate = await this.validator.validate(multicaRun.work_dir);
    if (!gate.passed) {
      workflowRunRepo.update(runId, { total_attempts: workflowRunRepo.findById(runId)!.total_attempts + 1 });
      stageRunRepo.update(stageRun.id, { status: "FAILED", failure_reason: gate.reason });
      stageRunRepo.logEvent(runId, stageRun.id, "gate_failed", { reason: gate.reason });
      await this.retryOrFallback(runId, stage);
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
    await this.executeStage(runId, nextStage);
  }

  private async retryOrFallback(runId: string, stage: StageDefinition): Promise<void> {
    const attemptsThisStage = stageRunRepo.countByStage(runId, stage.id);
    if (!this.guard.shouldRetryStage(attemptsThisStage)) {
      // Exhausted retries for this stage
      if (stage.on_fail) {
        // Transition to an explicitly defined failure stage
        const failStage = this.wf.stages.find((s) => s.id === stage.on_fail);
        if (failStage && failStage.id !== stage.id) {
          workflowRunRepo.update(runId, { current_stage: failStage.id });
          await this.executeStage(runId, failStage);
          return;
        }
      }
      // No distinct on_fail stage — mark run as failed
      this.failRun(runId, `stage_exhausted:${stage.id}`);
      return;
    }
    workflowRunRepo.update(runId, { current_stage: stage.id });
    await this.executeStage(runId, stage);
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
