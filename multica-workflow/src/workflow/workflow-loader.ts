// src/workflow/workflow-loader.ts
import { readFileSync } from "fs";
import { parse } from "yaml";
import type { WorkflowDefinition } from "../multica/types.js";

export function loadWorkflow(workflowPath: string, agentsPath: string): WorkflowDefinition {
  const wf = parse(readFileSync(workflowPath, "utf8")) as Omit<WorkflowDefinition, "agents">;
  const agentsFile = parse(readFileSync(agentsPath, "utf8")) as { agents: WorkflowDefinition["agents"] };
  return { ...wf, agents: agentsFile.agents };
}
