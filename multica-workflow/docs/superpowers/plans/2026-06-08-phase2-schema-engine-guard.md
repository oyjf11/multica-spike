# Multica Workflow Phase 2 — Schema Validator, Workflow Engine, Budget Guard

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add deterministic artifact validation (schema-validator), a SQLite-backed workflow engine with stage state machine and fallback logic (workflow-engine), and budget guardrails (budget-guard) on top of the working multica-client + task-poller foundation.

**Architecture:** Three independent layers stacked on the existing `MulticaClient` + `TaskPoller`: (1) `SchemaValidator` reads `result.json` from the agent's `work_dir` and validates it with AJV; (2) `WorkflowEngine` drives the stage state machine, persists every transition to SQLite via two repos, and delegates to `MulticaClient`/`TaskPoller`/`SchemaValidator`; (3) `BudgetGuard` is a stateless helper called at every `executeStage` entry point to check total attempts, per-stage attempts, and wall-clock time. No frameworks — plain TypeScript classes wired together.

**Tech Stack:** Node.js 20, TypeScript 5, execa 9, `ajv` (JSON Schema v7), `better-sqlite3` (sync SQLite), `yaml` (DSL loader), vitest (unit tests — no integration tests for engine/guard).

---

## Critical Context (read before touching any file)

- Project root: `/Users/ouyangjinfeng/multica-spike/multica-workflow`
- TypeScript config: `"module": "NodeNext"`, `"moduleResolution": "NodeNext"` — all imports **must** use `.js` extensions
- `rootDir` is `"."` (covers both `src/` and `tests/`)
- `MULTICA_BIN` env var points to the real binary; unit tests must NOT call the real CLI
- Existing types in `src/multica/types.ts`: `MulticaRun`, `MulticaIssue`, `CreateIssueOptions`, `AssignIssueOptions`, `PollOptions`
- `MulticaClient` methods: `createIssue`, `assignIssue`, `rerunIssue`, `getRuns`, `addComment`
- `TaskPoller.pollUntilDone(issueId, opts)` returns `MulticaRun`
- Agent `work_dir` comes from `MulticaRun.work_dir` (a real filesystem path)
- New deps to install: `ajv`, `better-sqlite3`, `yaml`, `@types/better-sqlite3`

---

## File Map

| File | Responsibility |
|------|---------------|
| `src/multica/types.ts` | **Modify**: add `WorkflowRun`, `StageRun`, `StageDefinition`, `AgentDefinition`, `WorkflowDefinition`, `BudgetConfig`, `GateResult` |
| `schemas/result.schema.json` | Single shared JSON Schema for `result.json` (all stages use same shape) |
| `src/artifacts/schema-validator.ts` | Read `result.json` from `work_dir`, validate with AJV, return `GateResult` |
| `src/persistence/db.ts` | Open better-sqlite3, run migrations, export `db` singleton |
| `src/persistence/workflow-run.repo.ts` | CRUD for `workflow_runs` table |
| `src/persistence/stage-run.repo.ts` | CRUD for `stage_runs` + `workflow_events` tables |
| `src/guard/budget-guard.ts` | Stateless checks: total attempts, per-stage attempts, wall-clock |
| `src/workflow/workflow-loader.ts` | Parse `workflows/feature-delivery.yaml` + `workflows/agents.yaml` |
| `src/workflow/workflow-engine.ts` | `executeStage` state machine — orchestrates everything |
| `workflows/agents.yaml` | Real agent slug → model/cost_tier mapping |
| `workflows/feature-delivery.yaml` | DSL: stages, budget, agent assignments |
| `tests/unit/schema-validator.test.ts` | Unit tests for SchemaValidator |
| `tests/unit/budget-guard.test.ts` | Unit tests for BudgetGuard |
| `tests/unit/workflow-engine.test.ts` | Unit tests for WorkflowEngine (mocked client/poller) |

---

## Task 1: Install new dependencies + add shared types

**Files:**
- Modify: `package.json`
- Modify: `src/multica/types.ts`

- [ ] **Step 1: Install deps**

Run from `/Users/ouyangjinfeng/multica-spike/multica-workflow`:
```bash
npm install ajv better-sqlite3 yaml
npm install --save-dev @types/better-sqlite3
```
Expected: no errors, `package-lock.json` updated.

- [ ] **Step 2: Add new types to `src/multica/types.ts`**

Append to the end of the existing file (keep all existing interfaces intact):

```typescript
// --- Workflow DSL types ---

export interface AgentDefinition {
  id: string;
  cli: string;
  model: string;
  cost_tier: "high" | "mid" | "low" | "lowest";
  runtime_id: string;
}

export interface StageDefinition {
  id: string;
  type?: "human_approval";
  agent?: string;           // agent slug (key in agents map)
  fallback?: string;        // fallback agent slug
  max_fallback_after?: number;
  input?: string[];
  output?: string[];
  gate?: { command: string };
  on_pass?: string;
  on_fail?: string;
  next?: string[];
  timeoutMs?: number;
}

export interface BudgetConfig {
  max_total_attempts: number;
  max_stage_attempts: number;
  max_runtime_minutes: number;
}

export interface WorkflowDefinition {
  id: string;
  version: number;
  budget: BudgetConfig;
  stages: StageDefinition[];
  agents: Record<string, AgentDefinition>;
}

// --- Persistence types ---

export interface WorkflowRun {
  id: string;
  workflow_id: string;
  multica_issue_id: string | null;
  current_stage: string | null;
  status: "running" | "failed" | "completed";
  repository_path: string | null;
  branch_name: string | null;
  total_attempts: number;
  created_at: string;
  updated_at: string;
}

export interface StageRun {
  id: string;
  workflow_run_id: string;
  stage: string;
  agent_slug: string | null;
  model: string | null;
  cost_tier: string | null;
  is_fallback: number;   // 0 | 1
  multica_task_id: string | null;
  status: "QUEUED" | "RUNNING" | "VALIDATING" | "PASSED" | "FAILED" | "WAITING_APPROVAL" | "CANCELLED";
  attempt: number;
  result_path: string | null;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
}

// --- Validator types ---

export interface GateResult {
  passed: boolean;
  reason: string | null;
}

export interface AgentResolution {
  agentSlug: string;
  model: string;
  costTier: string;
  isFallback: boolean;
}
```

- [ ] **Step 3: Verify compile**

Run: `npx tsc --noEmit`
Expected: no errors.

---

## Task 2: JSON Schema + SchemaValidator

**Files:**
- Create: `schemas/result.schema.json`
- Create: `src/artifacts/schema-validator.ts`
- Create: `tests/unit/schema-validator.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// tests/unit/schema-validator.test.ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdirSync, rmSync } from "fs";
import { join } from "path";
import { SchemaValidator } from "../../src/artifacts/schema-validator.js";

const TMP = "/tmp/multica-test-workdir";

beforeEach(() => mkdirSync(TMP, { recursive: true }));
afterEach(() => rmSync(TMP, { recursive: true, force: true }));

const validResult = {
  schema_version: "1.0",
  workflow_run_id: "wf_001",
  stage: "test",
  status: "passed",
  commit_sha: "abc1234",
  artifacts: [],
  checks: [{ name: "unit", status: "passed", command: "pnpm test", exit_code: 0 }],
  blockers: [],
};

describe("SchemaValidator", () => {
  it("passes when result.json is valid and all checks exit_code 0", async () => {
    writeFileSync(join(TMP, "result.json"), JSON.stringify(validResult));
    const v = new SchemaValidator();
    const result = await v.validate(TMP);
    expect(result.passed).toBe(true);
    expect(result.reason).toBeNull();
  });

  it("fails when result.json is missing", async () => {
    const v = new SchemaValidator();
    const result = await v.validate(TMP);
    expect(result.passed).toBe(false);
    expect(result.reason).toMatch(/not found/i);
  });

  it("fails when result.json is invalid JSON", async () => {
    writeFileSync(join(TMP, "result.json"), "not json");
    const v = new SchemaValidator();
    const result = await v.validate(TMP);
    expect(result.passed).toBe(false);
    expect(result.reason).toMatch(/parse/i);
  });

  it("fails when schema validation fails (missing required field)", async () => {
    const bad = { ...validResult };
    delete (bad as Record<string, unknown>)["checks"];
    writeFileSync(join(TMP, "result.json"), JSON.stringify(bad));
    const v = new SchemaValidator();
    const result = await v.validate(TMP);
    expect(result.passed).toBe(false);
    expect(result.reason).toMatch(/schema/i);
  });

  it("fails when any check has non-zero exit_code", async () => {
    const bad = {
      ...validResult,
      checks: [{ name: "unit", status: "failed", command: "pnpm test", exit_code: 1 }],
    };
    writeFileSync(join(TMP, "result.json"), JSON.stringify(bad));
    const v = new SchemaValidator();
    const result = await v.validate(TMP);
    expect(result.passed).toBe(false);
    expect(result.reason).toMatch(/exit_code/i);
  });
});
```

- [ ] **Step 2: Run test — confirm it fails**

Run: `npx vitest run tests/unit/schema-validator.test.ts --reporter=verbose`
Expected: FAIL with "Cannot find module" or similar (SchemaValidator not created yet).

- [ ] **Step 3: Create `schemas/result.schema.json`**

```json
{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "required": ["schema_version", "workflow_run_id", "stage", "status", "commit_sha", "artifacts", "checks", "blockers"],
  "properties": {
    "schema_version": { "type": "string" },
    "workflow_run_id": { "type": "string" },
    "stage": { "type": "string" },
    "status": { "type": "string", "enum": ["passed", "failed"] },
    "commit_sha": { "type": "string" },
    "artifacts": { "type": "array", "items": { "type": "string" } },
    "checks": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["name", "status", "command", "exit_code"],
        "properties": {
          "name": { "type": "string" },
          "status": { "type": "string" },
          "command": { "type": "string" },
          "exit_code": { "type": "integer" }
        }
      }
    },
    "blockers": { "type": "array" }
  },
  "additionalProperties": true
}
```

- [ ] **Step 4: Create `src/artifacts/schema-validator.ts`**

```typescript
// src/artifacts/schema-validator.ts
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { createRequire } from "module";
import Ajv from "ajv";
import type { GateResult } from "../multica/types.js";

const require = createRequire(import.meta.url);
const schema = require("../../schemas/result.schema.json");

const ajv = new Ajv();
const validate = ajv.compile(schema);

export class SchemaValidator {
  async validate(workDir: string): Promise<GateResult> {
    const resultPath = join(workDir, "result.json");

    if (!existsSync(resultPath)) {
      return { passed: false, reason: "result.json not found in work_dir" };
    }

    let data: unknown;
    try {
      data = JSON.parse(readFileSync(resultPath, "utf8"));
    } catch {
      return { passed: false, reason: "Failed to parse result.json" };
    }

    if (!validate(data)) {
      const msg = ajv.errorsText(validate.errors);
      return { passed: false, reason: `Schema validation failed: ${msg}` };
    }

    const result = data as { checks: Array<{ exit_code: number; name: string }> };
    const failing = result.checks.filter((c) => c.exit_code !== 0);
    if (failing.length > 0) {
      return {
        passed: false,
        reason: `Checks with non-zero exit_code: ${failing.map((c) => c.name).join(", ")}`,
      };
    }

    return { passed: true, reason: null };
  }
}
```

- [ ] **Step 5: Run tests — confirm they pass**

Run: `npx vitest run tests/unit/schema-validator.test.ts --reporter=verbose`
Expected: 5/5 PASS.

- [ ] **Step 6: Verify compile**

Run: `npx tsc --noEmit`
Expected: no errors.

---

## Task 3: SQLite persistence (db + repos)

**Files:**
- Create: `src/persistence/db.ts`
- Create: `src/persistence/workflow-run.repo.ts`
- Create: `src/persistence/stage-run.repo.ts`

No unit tests for repos — they are thin wrappers around SQL and are verified by the engine integration in Task 5.

- [ ] **Step 1: Create `src/persistence/db.ts`**

```typescript
// src/persistence/db.ts
import Database from "better-sqlite3";
import { join } from "path";

const DB_PATH = process.env["MULTICA_DB_PATH"] ?? join(process.cwd(), "multica-workflow.db");

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS workflow_runs (
    id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    multica_issue_id TEXT,
    current_stage TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    repository_path TEXT,
    branch_name TEXT,
    total_attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS stage_runs (
    id TEXT PRIMARY KEY,
    workflow_run_id TEXT NOT NULL,
    stage TEXT NOT NULL,
    agent_slug TEXT,
    model TEXT,
    cost_tier TEXT,
    is_fallback INTEGER NOT NULL DEFAULT 0,
    multica_task_id TEXT,
    status TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 1,
    result_path TEXT,
    failure_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS workflow_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workflow_run_id TEXT,
    stage_run_id TEXT,
    event_type TEXT NOT NULL,
    payload TEXT,
    created_at TEXT NOT NULL
  );
`);

export default db;
```

- [ ] **Step 2: Create `src/persistence/workflow-run.repo.ts`**

```typescript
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
    db.prepare(`UPDATE workflow_runs SET ${fields}, updated_at = '${now}' WHERE id = ?`)
      .run({ ...patch, id });
  },
};
```

- [ ] **Step 3: Create `src/persistence/stage-run.repo.ts`**

```typescript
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
    db.prepare(`UPDATE stage_runs SET ${fields}, updated_at = '${now}' WHERE id = ?`)
      .run({ ...patch, id });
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
```

- [ ] **Step 4: Verify compile**

Run: `npx tsc --noEmit`
Expected: no errors.

---

## Task 4: BudgetGuard

**Files:**
- Create: `src/guard/budget-guard.ts`
- Create: `tests/unit/budget-guard.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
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
    expect(guard.shouldRetryStage(2)).toBe(true);  // 2 attempts so far → can retry (would be 3rd)
    expect(guard.shouldRetryStage(3)).toBe(false); // already at limit
  });

  it("fallback: use fallback after max_fallback_after attempts", () => {
    const guard = new BudgetGuard(budget);
    expect(guard.shouldUseFallback(2, 2)).toBe(false); // attempt 2, threshold 2 → not yet
    expect(guard.shouldUseFallback(3, 2)).toBe(true);  // attempt 3, threshold 2 → switch
  });
});
```

- [ ] **Step 2: Run test — confirm it fails**

Run: `npx vitest run tests/unit/budget-guard.test.ts --reporter=verbose`
Expected: FAIL with "Cannot find module".

- [ ] **Step 3: Create `src/guard/budget-guard.ts`**

```typescript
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

  // attemptsThisStage = number of stage_runs already recorded for this stage
  shouldRetryStage(attemptsThisStage: number): boolean {
    return attemptsThisStage < this.budget.max_stage_attempts;
  }

  // attempt = next attempt number (1-based); maxFallbackAfter = stage.max_fallback_after
  shouldUseFallback(attempt: number, maxFallbackAfter: number): boolean {
    return attempt > maxFallbackAfter;
  }
}
```

- [ ] **Step 4: Run tests — confirm they pass**

Run: `npx vitest run tests/unit/budget-guard.test.ts --reporter=verbose`
Expected: 5/5 PASS.

- [ ] **Step 5: Verify compile**

Run: `npx tsc --noEmit`
Expected: no errors.

---

## Task 5: WorkflowLoader (YAML DSL parsing)

**Files:**
- Create: `workflows/agents.yaml`
- Create: `workflows/feature-delivery.yaml`
- Create: `src/workflow/workflow-loader.ts`

- [ ] **Step 1: Create `workflows/agents.yaml`** (real agent IDs from implementation-spec.md §1)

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

- [ ] **Step 2: Create `workflows/feature-delivery.yaml`**

```yaml
id: feature-delivery
version: 1

budget:
  max_total_attempts: 12
  max_stage_attempts: 3
  max_runtime_minutes: 120

stages:
  - id: design
    agent: claude-architect
    output: [artifacts/spec/result.json]
    next: [implement]

  - id: implement
    agent: deepseek-impl
    fallback: gpt-impl-fallback
    max_fallback_after: 2
    output: [artifacts/implementation/result.json]
    on_pass: review
    on_fail: design

  - id: review
    agent: claude-reviewer
    output: [artifacts/review/result.json]
    on_pass: test
    on_fail: implement

  - id: test
    agent: deepseek-tester
    output: [artifacts/test/result.json]
    on_pass: acceptance
    on_fail: implement

  - id: acceptance
    type: human_approval
```

- [ ] **Step 3: Create `src/workflow/workflow-loader.ts`**

```typescript
// src/workflow/workflow-loader.ts
import { readFileSync } from "fs";
import { parse } from "yaml";
import type { WorkflowDefinition } from "../multica/types.js";

export function loadWorkflow(workflowPath: string, agentsPath: string): WorkflowDefinition {
  const wf = parse(readFileSync(workflowPath, "utf8")) as Omit<WorkflowDefinition, "agents">;
  const agentsFile = parse(readFileSync(agentsPath, "utf8")) as { agents: WorkflowDefinition["agents"] };
  return { ...wf, agents: agentsFile.agents };
}
```

- [ ] **Step 4: Verify compile**

Run: `npx tsc --noEmit`
Expected: no errors.

---

## Task 6: WorkflowEngine

**Files:**
- Create: `src/workflow/workflow-engine.ts`
- Create: `tests/unit/workflow-engine.test.ts`

- [ ] **Step 1: Write the failing tests**

```typescript
// tests/unit/workflow-engine.test.ts
import { describe, it, expect, vi, beforeEach } from "vitest";
import { WorkflowEngine } from "../../src/workflow/workflow-engine.js";
import type { WorkflowDefinition, WorkflowRun, MulticaRun } from "../../src/multica/types.js";

// Minimal workflow fixture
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

describe("WorkflowEngine", () => {
  let mockClient: {
    createIssue: ReturnType<typeof vi.fn>;
    assignIssue: ReturnType<typeof vi.fn>;
    rerunIssue: ReturnType<typeof vi.fn>;
    getRuns: ReturnType<typeof vi.fn>;
    addComment: ReturnType<typeof vi.fn>;
  };
  let mockPoller: { pollUntilDone: ReturnType<typeof vi.fn> };
  let mockValidator: { validate: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    mockClient = {
      createIssue: vi.fn().mockResolvedValue({ id: "issue-id", identifier: "COD-1", status: "todo", title: "", description: "", assignee_id: null, assignee_type: null, workspace_id: "ws", created_at: "", updated_at: "" }),
      assignIssue: vi.fn().mockResolvedValue({ id: "issue-id", identifier: "COD-1", status: "todo", title: "", description: "", assignee_id: "agent-id", assignee_type: "agent", workspace_id: "ws", created_at: "", updated_at: "" }),
      rerunIssue: vi.fn().mockResolvedValue(makeCompletedRun()),
      getRuns: vi.fn().mockResolvedValue([makeCompletedRun()]),
      addComment: vi.fn().mockResolvedValue(undefined),
    };
    mockPoller = { pollUntilDone: vi.fn().mockResolvedValue(makeCompletedRun()) };
    mockValidator = { validate: vi.fn().mockResolvedValue({ passed: true, reason: null }) };
  });

  it("runs a stage, validates, marks PASSED when gate passes", async () => {
    const engine = new WorkflowEngine(wf, mockClient as never, mockPoller as never, mockValidator as never);
    const run = await engine.startRun("wf-001");
    expect(run.status).toBe("completed");
    expect(mockClient.createIssue).toHaveBeenCalledOnce();
    expect(mockClient.assignIssue).toHaveBeenCalledOnce();
    expect(mockPoller.pollUntilDone).toHaveBeenCalledOnce();
    expect(mockValidator.validate).toHaveBeenCalledOnce();
  });

  it("retries stage when gate fails, marks FAILED after max_stage_attempts", async () => {
    mockValidator.validate.mockResolvedValue({ passed: false, reason: "checks failed" });
    const engine = new WorkflowEngine(wf, mockClient as never, mockPoller as never, mockValidator as never);
    const run = await engine.startRun("wf-002");
    expect(run.status).toBe("failed");
    // 3 attempts (max_stage_attempts) + gate fails each time
    expect(mockValidator.validate).toHaveBeenCalledTimes(3);
  });

  it("uses fallback agent after max_fallback_after attempts", async () => {
    // First attempt: gate fails → retry → second attempt: gate fails → switch to fallback
    mockValidator.validate
      .mockResolvedValueOnce({ passed: false, reason: "fail 1" })
      .mockResolvedValueOnce({ passed: true, reason: null }); // fallback succeeds

    const engine = new WorkflowEngine(wf, mockClient as never, mockPoller as never, mockValidator as never);
    const run = await engine.startRun("wf-003");
    expect(run.status).toBe("completed");
    // Second assignIssue call should use gpt-fallback
    const calls = mockClient.assignIssue.mock.calls as Array<[{ agentName: string }]>;
    expect(calls[1][0].agentName).toBe("gpt-fallback");
  });

  it("halts with budget_exceeded when total_attempts reaches limit", async () => {
    const tightWf: WorkflowDefinition = {
      ...wf,
      budget: { max_total_attempts: 1, max_stage_attempts: 3, max_runtime_minutes: 120 },
    };
    mockValidator.validate.mockResolvedValue({ passed: false, reason: "fail" });
    const engine = new WorkflowEngine(tightWf, mockClient as never, mockPoller as never, mockValidator as never);
    const run = await engine.startRun("wf-004");
    expect(run.status).toBe("failed");
  });
});
```

- [ ] **Step 2: Run test — confirm it fails**

Run: `npx vitest run tests/unit/workflow-engine.test.ts --reporter=verbose`
Expected: FAIL with "Cannot find module".

- [ ] **Step 3: Create `src/workflow/workflow-engine.ts`**

```typescript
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
    const run: WorkflowRun = workflowRunRepo.create({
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

    await this.executeStage(run, this.wf.stages[0]);
    return workflowRunRepo.findById(runId)!;
  }

  private async executeStage(run: WorkflowRun, stage: StageDefinition): Promise<void> {
    const budgetCheck = this.guard.checkRun(run);
    if (budgetCheck.exceeded) {
      this.failRun(run, budgetCheck.reason!);
      return;
    }

    const resolution = this.resolveAgent(run, stage);
    const now = new Date().toISOString();
    const stageRun = stageRunRepo.create({
      id: randomUUID(),
      workflow_run_id: run.id,
      stage: stage.id,
      agent_slug: resolution.agentSlug,
      model: resolution.model,
      cost_tier: resolution.costTier,
      is_fallback: resolution.isFallback ? 1 : 0,
      multica_task_id: null,
      status: "QUEUED",
      attempt: stageRunRepo.countByStage(run.id, stage.id) + 1,
      result_path: null,
      failure_reason: null,
      created_at: now,
      updated_at: now,
    });
    stageRunRepo.logEvent(run.id, stageRun.id, "stage_dispatched", { agent: resolution.agentSlug });

    const issue = await this.client.createIssue({
      title: `[${this.wf.id}][${stage.id}] workflow stage`,
      description: `Execute stage: ${stage.id}`,
    });
    await this.client.assignIssue({ issueId: issue.id, agentName: resolution.agentSlug });
    stageRunRepo.update(stageRun.id, { status: "RUNNING", multica_task_id: issue.id });
    workflowRunRepo.update(run.id, { multica_issue_id: issue.id });

    let multicaRun: MulticaRun;
    try {
      multicaRun = await this.poller.pollUntilDone(issue.id);
    } catch {
      run.total_attempts++;
      workflowRunRepo.update(run.id, { total_attempts: run.total_attempts });
      stageRunRepo.update(stageRun.id, { status: "FAILED", failure_reason: "poll_timeout" });
      stageRunRepo.logEvent(run.id, stageRun.id, "agent_failed", { reason: "poll_timeout" });
      await this.retryOrFallback(run, stage);
      return;
    }

    if (multicaRun.status === "failed") {
      run.total_attempts++;
      workflowRunRepo.update(run.id, { total_attempts: run.total_attempts });
      stageRunRepo.update(stageRun.id, { status: "FAILED", failure_reason: multicaRun.failure_reason ?? "agent_error" });
      stageRunRepo.logEvent(run.id, stageRun.id, "agent_failed", { reason: multicaRun.failure_reason });
      await this.retryOrFallback(run, stage);
      return;
    }

    stageRunRepo.update(stageRun.id, { status: "VALIDATING" });
    const gate = await this.validator.validate(multicaRun.work_dir);
    if (!gate.passed) {
      run.total_attempts++;
      workflowRunRepo.update(run.id, { total_attempts: run.total_attempts });
      stageRunRepo.update(stageRun.id, { status: "FAILED", failure_reason: gate.reason });
      stageRunRepo.logEvent(run.id, stageRun.id, "gate_failed", { reason: gate.reason });
      await this.retryOrFallback(run, stage);
      return;
    }

    stageRunRepo.update(stageRun.id, { status: "PASSED" });
    stageRunRepo.logEvent(run.id, stageRun.id, "stage_passed", {});

    const nextStageId = stage.on_pass ?? stage.next?.[0];
    if (!nextStageId) {
      workflowRunRepo.update(run.id, { status: "completed", current_stage: null });
      return;
    }

    const nextStage = this.wf.stages.find((s) => s.id === nextStageId);
    if (!nextStage) {
      workflowRunRepo.update(run.id, { status: "completed", current_stage: null });
      return;
    }

    workflowRunRepo.update(run.id, { current_stage: nextStageId });
    const fresh = workflowRunRepo.findById(run.id)!;
    await this.executeStage(fresh, nextStage);
  }

  private async retryOrFallback(run: WorkflowRun, stage: StageDefinition): Promise<void> {
    const attemptsThisStage = stageRunRepo.countByStage(run.id, stage.id);
    if (!this.guard.shouldRetryStage(attemptsThisStage)) {
      const failStageId = stage.on_fail ?? stage.id;
      const failStage = this.wf.stages.find((s) => s.id === failStageId) ?? stage;
      workflowRunRepo.update(run.id, { current_stage: failStage.id });
      const fresh = workflowRunRepo.findById(run.id)!;
      await this.executeStage(fresh, failStage);
      return;
    }
    workflowRunRepo.update(run.id, { current_stage: stage.id });
    const fresh = workflowRunRepo.findById(run.id)!;
    await this.executeStage(fresh, stage);
  }

  private resolveAgent(run: WorkflowRun, stage: StageDefinition): AgentResolution {
    const nextAttempt = stageRunRepo.countByStage(run.id, stage.id) + 1;
    const useFallback =
      !!stage.fallback &&
      this.guard.shouldUseFallback(nextAttempt, stage.max_fallback_after ?? Infinity);
    const slug = useFallback ? stage.fallback! : stage.agent!;
    const def = this.wf.agents[slug];
    return { agentSlug: slug, model: def.model, costTier: def.cost_tier, isFallback: useFallback };
  }

  private failRun(run: WorkflowRun, reason: string): void {
    workflowRunRepo.update(run.id, { status: "failed" });
    stageRunRepo.logEvent(run.id, null, "run_failed", { reason });
  }
}
```

- [ ] **Step 4: Run tests — confirm they pass**

Run: `npx vitest run tests/unit/workflow-engine.test.ts --reporter=verbose`
Expected: 4/4 PASS.

- [ ] **Step 5: Run all unit tests**

Run: `npx vitest run tests/unit --reporter=verbose`
Expected: all passing (schema-validator + budget-guard + workflow-engine).

- [ ] **Step 6: Verify compile**

Run: `npx tsc --noEmit`
Expected: no errors.

---

## Self-Review

**Spec coverage:**

- §7 `result.json` schema + validation: Task 2 ✅
- §7 `checks[].exit_code` all-zero check: Task 2 ✅
- §8 SQLite tables (`workflow_runs`, `stage_runs`, `workflow_events`): Task 3 ✅
- §8 Stage state machine (QUEUED→RUNNING→VALIDATING→PASSED/FAILED): Task 6 ✅
- §10.2 `total_attempts` incremented on every agent fail AND gate fail: Task 6 ✅
- §10.3 `retryOrFallback` logic: Task 6 ✅
- §10.4 `max_total_attempts`, `max_stage_attempts`, `max_runtime_minutes`: Task 4 + 6 ✅
- §5 fallback agent switch after `max_fallback_after`: Task 4 (`shouldUseFallback`) + Task 6 (`resolveAgent`) ✅
- §8 `is_fallback` field in `stage_runs`: Task 6 ✅
- §8 `model` + `cost_tier` recorded in `stage_runs`: Task 6 ✅
- DSL YAML loading: Task 5 ✅
- Real agent slugs from spec §1: `workflows/agents.yaml` Task 5 ✅

**Not in this plan (intentionally deferred):**
- `human-approval` stage (`type: human_approval`) — engine marks it but doesn't block on stdin yet
- Gate `command` execution (`gate.command`) — schema validator covers result.json; shell gate scripts are a V1.1 extension
- `multica issue rerun` for fallback (engine re-creates issue instead) — acceptable simplification for V1

**Placeholder scan:** No TBD/TODO found.

**Type consistency:**
- `GateResult` defined in Task 1, used in Tasks 2, 6 ✅
- `AgentResolution` defined in Task 1, used in Task 6 ✅
- `WorkflowRun`, `StageRun` defined in Task 1, used in Tasks 3, 4, 6 ✅
- `BudgetGuard.shouldUseFallback(attempt, maxFallbackAfter)` — called in Task 6 with `(nextAttempt, stage.max_fallback_after ?? Infinity)` ✅
