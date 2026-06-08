// src/cli.ts
import { randomUUID } from "crypto";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { MulticaClient } from "./multica/multica-client.js";
import { TaskPoller } from "./multica/task-poller.js";
import { SchemaValidator } from "./artifacts/schema-validator.js";
import { WorkflowEngine } from "./workflow/workflow-engine.js";
import { loadWorkflow } from "./workflow/workflow-loader.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

const workflowPath = process.argv[2] ?? join(ROOT, "workflows/feature-delivery.yaml");
const agentsPath   = process.argv[3] ?? join(ROOT, "workflows/agents.yaml");
const runId        = process.argv[4] ?? `wf-${randomUUID().slice(0, 8)}`;
const requirement  = process.argv[5] ?? "";

if (!requirement) {
  console.error("Usage: npm start [workflow.yaml] [agents.yaml] [runId] <requirement>");
  process.exit(1);
}

console.log(`Loading workflow: ${workflowPath}`);
console.log(`Run ID: ${runId}`);
console.log(`Requirement: ${requirement}`);

const wf        = loadWorkflow(workflowPath, agentsPath);
const client    = new MulticaClient();
const poller    = new TaskPoller(client);
const validator = new SchemaValidator();
const engine    = new WorkflowEngine(wf, client, poller, validator);

try {
  const run = await engine.startRun(runId, requirement);
  console.log(`\nWorkflow finished: status=${run.status}`);
  if (run.status !== "completed") {
    process.exit(1);
  }
} catch (err) {
  console.error("Unexpected error:", err);
  process.exit(1);
}
