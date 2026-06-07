// tests/integration/multica-pipeline.test.ts
import { describe, it, expect } from "vitest";
import { MulticaClient } from "../../src/multica/multica-client.js";
import { TaskPoller } from "../../src/multica/task-poller.js";

const CLAUDE_ARCHITECT_NAME = "claude-architect";

describe("Multica pipeline integration", () => {
  it(
    "create issue → assign claude-architect → poll to completed",
    async () => {
      const client = new MulticaClient();
      const poller = new TaskPoller(client);

      // 1. Create issue
      const issue = await client.createIssue({
        title: "[workflow-test] hello from orchestrator",
        description:
          "请在当前目录创建一个 hello.txt 文件，内容为 hello from orchestrator，然后立即停止。",
      });
      console.log(`Created issue: ${issue.identifier} (${issue.id})`);
      expect(issue.id).toBeTruthy();
      expect(issue.status).toBe("todo");

      // 2. Assign to claude-architect
      const assigned = await client.assignIssue({
        issueId: issue.id,
        agentName: CLAUDE_ARCHITECT_NAME,
      });
      console.log(`Assigned to ${CLAUDE_ARCHITECT_NAME}, issue status: ${assigned.status}`);

      // 3. Poll until completed
      const run = await poller.pollUntilDone(issue.id, {
        intervalMs: 5000,
        maxIntervalMs: 30000,
        timeoutMs: 5 * 60 * 1000,
      });
      console.log(`Run ${run.id} finished: status=${run.status}`);
      console.log(`work_dir: ${run.work_dir}`);

      expect(run.status).toBe("completed");
      expect(run.work_dir).toBeTruthy();
      expect(run.failure_reason ?? null).toBeNull();
    },
    6 * 60 * 1000,
  );
});
