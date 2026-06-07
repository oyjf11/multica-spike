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
