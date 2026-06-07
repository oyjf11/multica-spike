// tests/unit/budget-guard.test.ts
import { describe, it, expect } from "vitest";
import { BudgetGuard } from "../../src/guard/budget-guard.js";
import type { BudgetConfig, WorkflowRun } from "../../src/multica/types.js";

const budget: BudgetConfig = {
  max_total_attempts: 12,
  max_stage_attempts: 3,
  max_runtime_minutes: 120,
};

function makeRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: "run-1",
    workflow_id: "wf",
    multica_issue_id: null,
    current_stage: "implement",
    status: "running",
    repository_path: null,
    branch_name: null,
    total_attempts: 0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

describe("BudgetGuard", () => {
  it("allows when all limits clear", () => {
    const guard = new BudgetGuard(budget);
    const run = makeRun({ total_attempts: 5 });
    expect(guard.checkRun(run)).toEqual({ exceeded: false, reason: null });
  });

  it("exceeds when total_attempts >= max_total_attempts", () => {
    const guard = new BudgetGuard(budget);
    const run = makeRun({ total_attempts: 12 });
    const result = guard.checkRun(run);
    expect(result.exceeded).toBe(true);
    expect(result.reason).toMatch(/budget_exceeded/);
  });

  it("exceeds when wall-clock past max_runtime_minutes", () => {
    const guard = new BudgetGuard(budget);
    const oldTime = new Date(Date.now() - 121 * 60 * 1000).toISOString();
    const run = makeRun({ created_at: oldTime });
    const result = guard.checkRun(run);
    expect(result.exceeded).toBe(true);
    expect(result.reason).toMatch(/runtime_exceeded/);
  });

  it("stage limit: blocks retry when attempts >= max_stage_attempts", () => {
    const guard = new BudgetGuard(budget);
    expect(guard.shouldRetryStage(2)).toBe(true);
    expect(guard.shouldRetryStage(3)).toBe(false);
  });

  it("fallback: use fallback after max_fallback_after attempts", () => {
    const guard = new BudgetGuard(budget);
    expect(guard.shouldUseFallback(2, 2)).toBe(false);
    expect(guard.shouldUseFallback(3, 2)).toBe(true);
  });
});
