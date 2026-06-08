// tests/unit/workflow-engine.test.ts
process.env["MULTICA_DB_PATH"] = ":memory:";

import { describe, it, expect, vi, beforeEach } from "vitest";
import { WorkflowEngine } from "../../src/workflow/workflow-engine.js";
import type { WorkflowDefinition, MulticaRun } from "../../src/multica/types.js";

const wf: WorkflowDefinition = {
  id: "test-wf",
  version: 1,
  budget: { max_total_attempts: 12, max_stage_attempts: 3, max_runtime_minutes: 120 },
  agents: {
    "claude-architect": {
      id: "a621d75e-bb40-41c7-8cbb-78f32123463c",
      cli: "claude",
      model: "claude-sonnet-4-6",
      cost_tier: "mid",
      runtime_id: "4e7c2144",
    },
    "gpt-fallback": {
      id: "fallback-id",
      cli: "codex",
      model: "gpt-4o",
      cost_tier: "high",
      runtime_id: "590e301d",
    },
  },
  stages: [
    {
      id: "design",
      agent: "claude-architect",
      fallback: "gpt-fallback",
      max_fallback_after: 1,
      output: [],
      on_pass: "done",
    },
  ],
};

function makeCompletedRun(): MulticaRun {
  return {
    id: "run-id",
    issue_id: "issue-id",
    agent_id: "agent-id",
    runtime_id: "rt-id",
    status: "completed",
    work_dir: "/tmp/multica-test-workdir",
    relative_work_dir: "fa76de9f/run-id/workdir",
    started_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
    attempt: 1,
    result: null,
  };
}

function makeClient() {
  return {
    createIssue: vi.fn().mockResolvedValue({ id: "issue-id", identifier: "COD-1", status: "todo", title: "", description: "", assignee_id: null, assignee_type: null, workspace_id: "ws", created_at: "", updated_at: "" }),
    assignIssue: vi.fn().mockResolvedValue({ id: "issue-id", identifier: "COD-1", status: "todo", title: "", description: "", assignee_id: "agent-id", assignee_type: "agent", workspace_id: "ws", created_at: "", updated_at: "" }),
    rerunIssue: vi.fn().mockResolvedValue(makeCompletedRun()),
    getRuns: vi.fn().mockResolvedValue([makeCompletedRun()]),
    addComment: vi.fn().mockResolvedValue(undefined),
  };
}

describe("WorkflowEngine", () => {
  it("runs a stage, validates, marks PASSED when gate passes", async () => {
    const client = makeClient();
    const poller = { pollUntilDone: vi.fn().mockResolvedValue(makeCompletedRun()) };
    const validator = { validate: vi.fn().mockResolvedValue({ passed: true, reason: null }) };

    const engine = new WorkflowEngine(wf, client as never, poller as never, validator as never);
    const run = await engine.startRun("wf-001", "test requirement");
    expect(run.status).toBe("completed");
    expect(client.createIssue).toHaveBeenCalledOnce();
    expect(client.assignIssue).toHaveBeenCalledOnce();
    expect(poller.pollUntilDone).toHaveBeenCalledOnce();
    expect(validator.validate).toHaveBeenCalledOnce();
  });

  it("retries stage when gate fails, marks FAILED after max_stage_attempts", async () => {
    const client = makeClient();
    const poller = { pollUntilDone: vi.fn().mockResolvedValue(makeCompletedRun()) };
    const validator = { validate: vi.fn().mockResolvedValue({ passed: false, reason: "checks failed" }) };

    const engine = new WorkflowEngine(wf, client as never, poller as never, validator as never);
    const run = await engine.startRun("wf-002", "test requirement");
    expect(run.status).toBe("failed");
    expect(validator.validate).toHaveBeenCalledTimes(3);
  });

  it("uses fallback agent after max_fallback_after attempts", async () => {
    const client = makeClient();
    const poller = { pollUntilDone: vi.fn().mockResolvedValue(makeCompletedRun()) };
    const validator = { validate: vi.fn()
      .mockResolvedValueOnce({ passed: false, reason: "fail 1" })
      .mockResolvedValueOnce({ passed: true, reason: null }) };

    const engine = new WorkflowEngine(wf, client as never, poller as never, validator as never);
    const run = await engine.startRun("wf-003", "test requirement");
    expect(run.status).toBe("completed");
    const calls = client.assignIssue.mock.calls as Array<[{ agentName: string }]>;
    expect(calls[1][0].agentName).toBe("gpt-fallback");
  });

  it("halts with budget_exceeded when total_attempts reaches limit", async () => {
    const tightWf: WorkflowDefinition = {
      ...wf,
      budget: { max_total_attempts: 1, max_stage_attempts: 3, max_runtime_minutes: 120 },
    };
    const client = makeClient();
    const poller = { pollUntilDone: vi.fn().mockResolvedValue(makeCompletedRun()) };
    const validator = { validate: vi.fn().mockResolvedValue({ passed: false, reason: "fail" }) };

    const engine = new WorkflowEngine(tightWf, client as never, poller as never, validator as never);
    const run = await engine.startRun("wf-004", "test requirement");
    expect(run.status).toBe("failed");
  });

  describe("human_approval stage", () => {
    const approvalWf: WorkflowDefinition = {
      id: "approval-wf",
      version: 1,
      budget: { max_total_attempts: 12, max_stage_attempts: 3, max_runtime_minutes: 120 },
      agents: {},
      stages: [{ id: "acceptance", type: "human_approval" }],
    };

    it("completes run when user approves", async () => {
      const prompt = vi.fn().mockResolvedValue("y");
      const engine = new WorkflowEngine(
        approvalWf,
        {} as never, {} as never, {} as never,
        prompt,
      );
      const run = await engine.startRun("wf-approve-yes", "test requirement");
      expect(run.status).toBe("completed");
      expect(prompt).toHaveBeenCalledOnce();
    });

    it("fails run when user rejects", async () => {
      const prompt = vi.fn().mockResolvedValue("n");
      const engine = new WorkflowEngine(
        approvalWf,
        {} as never, {} as never, {} as never,
        prompt,
      );
      const run = await engine.startRun("wf-approve-no", "test requirement");
      expect(run.status).toBe("failed");
      expect(prompt).toHaveBeenCalledOnce();
    });
  });
});
