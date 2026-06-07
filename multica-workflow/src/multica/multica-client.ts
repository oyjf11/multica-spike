// src/multica/multica-client.ts
import { execa } from "execa";
import type { MulticaIssue, MulticaRun, CreateIssueOptions, AssignIssueOptions } from "./types.js";

const MULTICA_BIN = process.env["MULTICA_BIN"] ?? "multica";

export class MulticaClient {
  async createIssue(opts: CreateIssueOptions): Promise<MulticaIssue> {
    const { stdout } = await execa(MULTICA_BIN, [
      "issue", "create",
      "--title", opts.title,
      "--description", opts.description,
      "--allow-duplicate",
      "--output", "json",
    ]);
    return JSON.parse(stdout) as MulticaIssue;
  }

  async assignIssue(opts: AssignIssueOptions): Promise<MulticaIssue> {
    const { stdout } = await execa(MULTICA_BIN, [
      "issue", "assign", opts.issueId,
      "--to", opts.agentName,
      "--output", "json",
    ]);
    // stdout has a status line before the JSON ("Issue COD-X assigned to..."); skip to first {
    const jsonStart = stdout.indexOf("{");
    return JSON.parse(stdout.slice(jsonStart)) as MulticaIssue;
  }

  async rerunIssue(issueId: string): Promise<MulticaRun> {
    const { stdout } = await execa(MULTICA_BIN, [
      "issue", "rerun", issueId,
      "--output", "json",
    ]);
    return JSON.parse(stdout) as MulticaRun;
  }

  async getRuns(issueId: string): Promise<MulticaRun[]> {
    const { stdout } = await execa(MULTICA_BIN, [
      "issue", "runs", issueId,
      "--output", "json",
    ]);
    return JSON.parse(stdout) as MulticaRun[];
  }

  async addComment(issueId: string, content: string): Promise<void> {
    await execa(MULTICA_BIN, [
      "issue", "comment", "add", issueId,
      "--content", content,
    ]);
  }
}
