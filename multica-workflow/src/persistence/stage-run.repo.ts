// src/persistence/stage-run.repo.ts
import db from "./db.js";
import type { StageRun } from "../multica/types.js";

export const stageRunRepo = {
  create(run: StageRun): StageRun {
    db.prepare(`
      INSERT INTO stage_runs
        (id, workflow_run_id, stage, agent_slug, model, cost_tier, is_fallback, multica_task_id, status, attempt, result_path, failure_reason, created_at, updated_at)
      VALUES
        (@id, @workflow_run_id, @stage, @agent_slug, @model, @cost_tier, @is_fallback, @multica_task_id, @status, @attempt, @result_path, @failure_reason, @created_at, @updated_at)
    `).run(run);
    return run;
  },

  update(id: string, patch: Partial<StageRun>): void {
    const now = new Date().toISOString();
    const fields = Object.keys(patch).map((k) => `${k} = @${k}`).join(", ");
    db.prepare(`UPDATE stage_runs SET ${fields}, updated_at = @updated_at WHERE id = @id`)
      .run({ ...patch, id, updated_at: now });
  },

  countByStage(workflowRunId: string, stage: string): number {
    const row = db.prepare(
      "SELECT COUNT(*) as n FROM stage_runs WHERE workflow_run_id = ? AND stage = ?"
    ).get(workflowRunId, stage) as { n: number };
    return row.n;
  },

  logEvent(workflowRunId: string, stageRunId: string | null, eventType: string, payload: unknown): void {
    db.prepare(`
      INSERT INTO workflow_events (workflow_run_id, stage_run_id, event_type, payload, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(workflowRunId, stageRunId, eventType, JSON.stringify(payload), new Date().toISOString());
  },
};
