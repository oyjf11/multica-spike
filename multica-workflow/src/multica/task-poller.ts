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
