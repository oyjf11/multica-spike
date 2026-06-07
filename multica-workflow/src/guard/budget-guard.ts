// src/guard/budget-guard.ts
import type { BudgetConfig, WorkflowRun } from "../multica/types.js";

export interface BudgetCheckResult {
  exceeded: boolean;
  reason: string | null;
}

export class BudgetGuard {
  constructor(private budget: BudgetConfig) {}

  checkRun(run: WorkflowRun): BudgetCheckResult {
    if (run.total_attempts >= this.budget.max_total_attempts) {
      return { exceeded: true, reason: "budget_exceeded" };
    }
    const elapsedMinutes = (Date.now() - new Date(run.created_at).getTime()) / 60_000;
    if (elapsedMinutes >= this.budget.max_runtime_minutes) {
      return { exceeded: true, reason: "runtime_exceeded" };
    }
    return { exceeded: false, reason: null };
  }

  shouldRetryStage(attemptsThisStage: number): boolean {
    return attemptsThisStage < this.budget.max_stage_attempts;
  }

  shouldUseFallback(attempt: number, maxFallbackAfter: number): boolean {
    return attempt > maxFallbackAfter;
  }
}
