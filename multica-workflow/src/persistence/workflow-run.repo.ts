// src/persistence/workflow-run.repo.ts
import db from "./db.js";
import type { WorkflowRun } from "../multica/types.js";

export const workflowRunRepo = {
  create(run: WorkflowRun): WorkflowRun {
    db.prepare(`
      INSERT INTO workflow_runs
        (id, workflow_id, multica_issue_id, current_stage, status, repository_path, branch_name, total_attempts, created_at, updated_at)
      VALUES
        (@id, @workflow_id, @multica_issue_id, @current_stage, @status, @repository_path, @branch_name, @total_attempts, @created_at, @updated_at)
    `).run(run);
    return run;
  },

  findById(id: string): WorkflowRun | undefined {
    return db.prepare("SELECT * FROM workflow_runs WHERE id = ?").get(id) as WorkflowRun | undefined;
  },

  update(id: string, patch: Partial<WorkflowRun>): void {
    const now = new Date().toISOString();
    const fields = Object.keys(patch).map((k) => `${k} = @${k}`).join(", ");
    db.prepare(`UPDATE workflow_runs SET ${fields}, updated_at = @updated_at WHERE id = @id`)
      .run({ ...patch, id, updated_at: now });
  },

  deleteById(id: string): void {
    // Also delete associated stage_runs and events for clean test isolation.
    db.prepare("DELETE FROM workflow_events WHERE workflow_run_id = ?").run(id);
    db.prepare("DELETE FROM stage_runs WHERE workflow_run_id = ?").run(id);
    db.prepare("DELETE FROM workflow_runs WHERE id = ?").run(id);
  },
};
