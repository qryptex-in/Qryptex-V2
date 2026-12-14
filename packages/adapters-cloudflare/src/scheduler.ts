import type { ScheduledJob, ScheduledJobStatus } from "../../core/src/contracts/entities.ts";
import type { SchedulerAdapter } from "../../core/src/contracts/ports.ts";
import type { D1Database } from "./cf-types.ts";

export class D1SchedulerAdapter implements SchedulerAdapter {
  private readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async schedule(job: ScheduledJob): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO scheduled_jobs (id, workflow_id, user_id, run_at, timezone, status, idempotency_key, input_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        job.id,
        job.workflowId,
        job.userId,
        job.runAt,
        job.timezone,
        job.status,
        job.idempotencyKey,
        job.inputJson ? JSON.stringify(job.inputJson) : null
      )
      .run();
  }

  async claimDueJobs(nowIso: string, limit: number): Promise<ScheduledJob[]> {
    const dueRes = await this.db
      .prepare(
        `SELECT id, workflow_id, user_id, run_at, timezone, status, idempotency_key, input_json
         FROM scheduled_jobs
         WHERE status = 'scheduled' AND run_at <= ?
         ORDER BY run_at ASC
         LIMIT ?`
      )
      .bind(nowIso, limit)
      .all<Record<string, unknown>>();

    const claimed: ScheduledJob[] = [];
    for (const row of dueRes.results) {
      const id = String(row.id);
      const updateRes = await this.db
        .prepare("UPDATE scheduled_jobs SET status = 'running' WHERE id = ? AND status = 'scheduled'")
        .bind(id)
        .run();

      if (Number(updateRes.meta?.changes ?? 0) > 0) {
        claimed.push({
          id,
          workflowId: String(row.workflow_id),
          userId: String(row.user_id),
          runAt: String(row.run_at),
          timezone: String(row.timezone),
          status: "running",
          idempotencyKey: String(row.idempotency_key),
          inputJson:
            typeof row.input_json === "string"
              ? (JSON.parse(row.input_json) as Record<string, unknown>)
              : undefined,
        });
      }
    }

    return claimed;
  }

  async updateJobStatus(jobId: string, status: ScheduledJobStatus): Promise<void> {
    await this.db
      .prepare("UPDATE scheduled_jobs SET status = ? WHERE id = ?")
      .bind(status, jobId)
      .run();
  }
}
