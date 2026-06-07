# Multica Workflow Orchestrator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a TypeScript orchestration layer that drives multi-agent research pipelines through Multica's CLI, with polling, schema validation, and budget guardrails.

**Architecture:** A thin CLI wrapper (`MulticaClient`) shells out to `multica` CLI via `execa`; a `TaskPoller` drives exponential-backoff polling; together they form the foundation for the full workflow engine. The user mandated a strict build order: client → poller → integration test → then schema/engine/guard.

**Tech Stack:** Node.js 20, TypeScript 5, execa 9 (ESM), vitest, no framework.

---

## Critical Context

- Agent IDs from `implementation-spec.md` section 1 are hardcoded real values — use them directly.
- `MULTICA_WORKSPACES_ROOT` = `/Users/ouyangjinfeng/multica_workspaces_desktop-api.multica.ai`
- `WORKSPACE_ID` = `fa76de9f-7b7e-472e-ab13-571fc4e7af9d`
- `claude-architect` agent ID = `a621d75e-bb40-41c7-8cbb-78f32123463c`
- multica assign uses `--to <agent-name>` (fuzzy match by name), NOT `--to-id`
- `multica issue runs <issue-id> --output json` returns array sorted by `created_at` descending
- Run status values: `queued | running | completed | failed`
- `work_dir` is on the run object, not the issue
- Polling data: hello-world task took ~40s; use 5s start, 2× backoff, cap 30s, timeout 30min

---

## File Map

| File | Responsibility |
|------|---------------|
| `src/multica/multica-client.ts` | execa wrapper — createIssue, assignIssue, rerunIssue, getRuns, addComment |
| `src/multica/task-poller.ts` | Exponential-backoff polling loop |
| `src/multica/types.ts` | Shared TypeScript interfaces for Run, Issue, etc. |
| `tests/integration/multica-pipeline.test.ts` | Integration test: create → assign claude-architect → poll to completed |
| `package.json` | Project config, scripts, deps |
| `tsconfig.json` | TypeScript config |

---

## Task 1: Project Scaffold

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`

- [ ] **Step 1: Write package.json**

```json
{
  "name": "multica-workflow",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "build": "tsc --noEmit",
    "test": "vitest run",
    "test:integration": "vitest run tests/integration"
  },
  "dependencies": {
    "execa": "^9.5.2"
  },
  "devDependencies": {
    "@types/node": "^20.0.0",
    "typescript": "^5.4.0",
    "vitest": "^2.0.0"
  }
}
```

- [ ] **Step 2: Write tsconfig.json**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true
  },
  "include": ["src/**/*", "tests/**/*"]
}
```

- [ ] **Step 3: Install dependencies**

Run: `npm install`
Expected: `node_modules/` created, `package-lock.json` written, no errors.

- [ ] **Step 4: Verify TypeScript resolves**

Run: `npx tsc --noEmit --allowJs`
Expected: No errors (no source files yet, that's fine — just confirming compiler setup).

- [ ] **Step 5: Commit**

```bash
git init
git add package.json tsconfig.json package-lock.json
git commit -m "chore: project scaffold"
```

---

## Task 2: Shared Types

**Files:**
- Create: `src/multica/types.ts`

- [ ] **Step 1: Write the type file**

```typescript
// src/multica/types.ts

export interface MulticaRun {
  id: string;
  issue_id: string;
  agent_id: string;
  runtime_id: string;
  status: "queued" | "running" | "completed" | "failed";
  failure_reason: string | null;
  error: string | null;
  work_dir: string;
  relative_work_dir: string;
  started_at: string | null;
  completed_at: string | null;
  attempt: number;
  result: {
    output: string;
    pr_url: string;
    session_id: string;
    work_dir: string;
  } | null;
}

export interface MulticaIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  status: string;
  assignee_id: string | null;
  assignee_type: string | null;
  workspace_id: string;
  created_at: string;
  updated_at: string;
}

export interface CreateIssueOptions {
  title: string;
  description: string;
}

export interface AssignIssueOptions {
  issueId: string;
  agentName: string; // fuzzy match by name, e.g. "claude-architect"
}

export interface PollOptions {
  intervalMs?: number;       // starting interval, default 5000
  maxIntervalMs?: number;    // backoff cap, default 30000
  timeoutMs?: number;        // total timeout, default 1800000 (30min)
}
```

- [ ] **Step 2: Verify types compile**

Run: `npx tsc --noEmit`
Expected: No errors.

- [ ] **Step 3: Commit**

```bash
git add src/multica/types.ts
git commit -m "feat: add shared multica types"
```

---

## Task 3: MulticaClient

**Files:**
- Create: `src/multica/multica-client.ts`

- [ ] **Step 1: Write the client**

```typescript
// src/multica/multica-client.ts
import { execa } from "execa";
import type { MulticaIssue, MulticaRun, CreateIssueOptions, AssignIssueOptions } from "./types.js";

export class MulticaClient {
  async createIssue(opts: CreateIssueOptions): Promise<MulticaIssue> {
    const { stdout } = await execa("multica", [
      "issue", "create",
      "--title", opts.title,
      "--description", opts.description,
      "--output", "json",
    ]);
    return JSON.parse(stdout) as MulticaIssue;
  }

  async assignIssue(opts: AssignIssueOptions): Promise<MulticaIssue> {
    const { stdout } = await execa("multica", [
      "issue", "assign", opts.issueId,
      "--to", opts.agentName,
      "--output", "json",
    ]);
    // stdout may contain a status line before the JSON; grab the last JSON object
    const jsonStart = stdout.lastIndexOf("{");
    return JSON.parse(stdout.slice(jsonStart)) as MulticaIssue;
  }

  async rerunIssue(issueId: string): Promise<MulticaRun> {
    const { stdout } = await execa("multica", [
      "issue", "rerun", issueId,
      "--output", "json",
    ]);
    return JSON.parse(stdout) as MulticaRun;
  }

  async getRuns(issueId: string): Promise<MulticaRun[]> {
    const { stdout } = await execa("multica", [
      "issue", "runs", issueId,
      "--output", "json",
    ]);
    return JSON.parse(stdout) as MulticaRun[];
  }

  async addComment(issueId: string, content: string): Promise<void> {
    await execa("multica", [
      "issue", "comment", "add", issueId,
      "--content", content,
    ]);
  }
}
```

- [ ] **Step 2: Verify types compile**

Run: `npx tsc --noEmit`
Expected: No errors.

- [ ] **Step 3: Commit**

```bash
git add src/multica/multica-client.ts
git commit -m "feat: implement MulticaClient CLI wrapper"
```

---

## Task 4: TaskPoller

**Files:**
- Create: `src/multica/task-poller.ts`

- [ ] **Step 1: Write the poller**

```typescript
// src/multica/task-poller.ts
import type { MulticaClient } from "./multica-client.js";
import type { MulticaRun, PollOptions } from "./types.js";

const TERMINAL_STATUSES = new Set(["completed", "failed"]);

export class TaskPoller {
  constructor(private client: MulticaClient) {}

  async pollUntilDone(issueId: string, opts: PollOptions = {}): Promise<MulticaRun> {
    const intervalMs = opts.intervalMs ?? 5000;
    const maxIntervalMs = opts.maxIntervalMs ?? 30000;
    const timeoutMs = opts.timeoutMs ?? 30 * 60 * 1000;

    const deadline = Date.now() + timeoutMs;
    let currentInterval = intervalMs;

    while (Date.now() < deadline) {
      await sleep(currentInterval);

      const runs = await this.client.getRuns(issueId);
      if (runs.length > 0) {
        // runs are sorted newest-first; take the latest
        const latest = runs[0];
        if (TERMINAL_STATUSES.has(latest.status)) {
          return latest;
        }
      }

      // exponential backoff, capped
      currentInterval = Math.min(currentInterval * 2, maxIntervalMs);
    }

    throw new Error(`Polling timed out after ${timeoutMs}ms for issue ${issueId}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
```

- [ ] **Step 2: Verify types compile**

Run: `npx tsc --noEmit`
Expected: No errors.

- [ ] **Step 3: Commit**

```bash
git add src/multica/task-poller.ts
git commit -m "feat: implement TaskPoller with exponential backoff"
```

---

## Task 5: Integration Test

**Files:**
- Create: `tests/integration/multica-pipeline.test.ts`

This test hits the real Multica daemon. It creates an issue, assigns `claude-architect` (agent ID `a621d75e-bb40-41c7-8cbb-78f32123463c`), and polls until the run reaches `completed`. The test has a 5-minute timeout because real agent tasks take ~40s minimum.

- [ ] **Step 1: Write the test**

```typescript
// tests/integration/multica-pipeline.test.ts
import { describe, it, expect } from "vitest";
import { MulticaClient } from "../../src/multica/multica-client.js";
import { TaskPoller } from "../../src/multica/task-poller.js";

// Real agent IDs from implementation-spec.md §1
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

      // 3. Poll until completed (5-minute timeout, 5s start, 30s cap)
      const run = await poller.pollUntilDone(issue.id, {
        intervalMs: 5000,
        maxIntervalMs: 30000,
        timeoutMs: 5 * 60 * 1000,
      });
      console.log(`Run ${run.id} finished: status=${run.status}`);
      console.log(`work_dir: ${run.work_dir}`);

      expect(run.status).toBe("completed");
      expect(run.work_dir).toBeTruthy();
      expect(run.failure_reason).toBeNull();
    },
    // vitest timeout in ms — 6 minutes to give the agent room
    6 * 60 * 1000,
  );
});
```

- [ ] **Step 2: Add vitest config to package.json**

Update the `"scripts"` section and add a `"vitest"` config key:

```json
{
  "name": "multica-workflow",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "build": "tsc --noEmit",
    "test": "vitest run",
    "test:integration": "vitest run tests/integration"
  },
  "vitest": {
    "testTimeout": 360000
  },
  "dependencies": {
    "execa": "^9.5.2"
  },
  "devDependencies": {
    "@types/node": "^20.0.0",
    "typescript": "^5.4.0",
    "vitest": "^2.0.0"
  }
}
```

- [ ] **Step 3: Verify types compile**

Run: `npx tsc --noEmit`
Expected: No errors.

- [ ] **Step 4: Run the integration test**

Run: `npm run test:integration -- --reporter=verbose`
Expected output (approximate):
```
✓ tests/integration/multica-pipeline.test.ts
  ✓ Multica pipeline integration
    ✓ create issue → assign claude-architect → poll to completed (≈60s)
```
The test will take ~60s. Watch the console logs for issue identifier and run status.

- [ ] **Step 5: Commit**

```bash
git add tests/integration/multica-pipeline.test.ts package.json
git commit -m "test: integration test for create→assign→poll pipeline"
```

---

## Self-Review Checklist

**Spec coverage:**
- §4.1 `createIssue` — Task 3 ✅
- §4.2 `assignIssue` with `--to <name>` — Task 3 ✅
- §4.3 `getRuns` — Task 3 ✅
- §4.4 `rerunIssue` — Task 3 ✅
- §4.7 `addComment` — Task 3 ✅
- §7 polling params: 5s start, 2× backoff, 30s cap — Task 4 ✅
- §2 real agent IDs in integration test — Task 5 ✅
- Assign uses `--to <agent-name>` (not `--to-id`) — confirmed from probe.md spike data ✅

**Placeholder scan:** No TBD, TODO, or unimplemented stubs.

**Type consistency:**
- `MulticaRun`, `MulticaIssue` defined in Task 2 and used in Tasks 3, 4, 5 — names match.
- `PollOptions` defined in `types.ts`, used in `task-poller.ts` and test — names match.

---

## After Task 5 Passes — Remaining Work (Not Yet Planned)

Once the integration test is green, proceed with:
- `src/artifacts/schema-validator.ts` — AJV wrapper for result.json schemas
- `src/workflow/workflow-engine.ts` — state machine driving executeStage
- `src/guard/budget-guard.ts` — max_stage_attempts, max_total_attempts, wall-clock timeout

These are intentionally deferred per the user's instruction: "确认第3步测试通过后，再继续实现".
