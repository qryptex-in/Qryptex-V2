import type { ScheduledJob, ScheduledJobStatus } from "../../core/src/contracts/entities.ts";
import type { SchedulerAdapter } from "../../core/src/contracts/ports.ts";
import { withTransaction, type PgPoolLike } from "./sql-client.ts";

export class PostgresSchedulerAdapter implements SchedulerAdapter {
  private readonly pool: PgPoolLike;

  constructor(pool: PgPoolLike) {
    this.pool = pool;
  }

  async schedule(job: ScheduledJob): Promise<void> {
    await this.pool.query(
      `INSERT INTO scheduled_jobs (id, workflow_id, user_id, run_at, timezone, status, idempotency_key, input_json)
       VALUES ($1, $2, $3, $4::timestamptz, $5, $6, $7, $8::jsonb)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        job.id,
        job.workflowId,
        job.userId,
        job.runAt,
        job.timezone,
        job.status,
        job.idempotencyKey,
        job.inputJson ? JSON.stringify(job.inputJson) : null,
      ]
    );
  }

  async claimDueJobs(nowIso: string, limit: number): Promise<ScheduledJob[]> {
    return withTransaction(this.pool, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `WITH due AS (
           SELECT id
           FROM scheduled_jobs
           WHERE status = 'scheduled' AND run_at <= $1::timestamptz
           ORDER BY run_at ASC
           FOR UPDATE SKIP LOCKED
           LIMIT $2
         )
         UPDATE scheduled_jobs s
         SET status = 'running'
         FROM due
         WHERE s.id = due.id
         RETURNING s.id, s.workflow_id, s.user_id, s.run_at, s.timezone, s.status, s.idempotency_key, s.input_json`,
        [nowIso, limit]
      );

      return res.rows.map((row) => ({
        id: String(row.id),
        workflowId: String(row.workflow_id),
        userId: String(row.user_id),
        runAt:
          row.run_at instanceof Date ? row.run_at.toISOString() : String(row.run_at),
        timezone: String(row.timezone),
        status: row.status as ScheduledJobStatus,
        idempotencyKey: String(row.idempotency_key),
        inputJson: (row.input_json as Record<string, unknown> | null) ?? undefined,
      }));
    });
  }

  async updateJobStatus(jobId: string, status: ScheduledJobStatus): Promise<void> {
    await this.pool.query("UPDATE scheduled_jobs SET status = $2 WHERE id = $1", [
      jobId,
      status,
    ]);
  }
}
