// src/multica/types.ts

export interface MulticaRun {
  id: string;
  issue_id: string;
  agent_id: string;
  runtime_id: string;
  status: "queued" | "running" | "completed" | "failed";
  failure_reason?: string | null;
  error?: string | null;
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
  agentName: string;
}

export interface PollOptions {
  intervalMs?: number;
  maxIntervalMs?: number;
  timeoutMs?: number;
}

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
  agent?: string;
  fallback?: string;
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
  is_fallback: number;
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
