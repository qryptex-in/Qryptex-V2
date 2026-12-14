import type {
  QueueAdapter,
  QueueJobPayload,
  QueueMessage,
} from "../../core/src/contracts/ports.ts";
import { withTransaction, type PgPoolLike } from "./sql-client.ts";

/**
 * PostgreSQL-backed durable queue using SKIP LOCKED (no Redis required for v1).
 */
export class PostgresQueueAdapter implements QueueAdapter {
  private readonly pool: PgPoolLike;

  constructor(pool: PgPoolLike) {
    this.pool = pool;
  }

  async enqueue(
    payload: QueueJobPayload,
    options?: { delaySeconds?: number }
  ): Promise<void> {
    const delaySec = Math.max(0, options?.delaySeconds ?? 0);
    await this.pool.query(
      `INSERT INTO job_queue (job_id, payload_json, status, visible_at, attempts)
       VALUES ($1, $2::jsonb, 'pending', NOW() + ($3 * INTERVAL '1 second'), $4)
       ON CONFLICT (job_id) DO UPDATE SET
         status = 'pending',
         visible_at = EXCLUDED.visible_at,
         attempts = EXCLUDED.attempts,
         payload_json = EXCLUDED.payload_json`,
      [payload.jobId, JSON.stringify(payload), delaySec, payload.attempt]
    );
  }

  async receive(maxMessages: number): Promise<QueueMessage[]> {
    return withTransaction(this.pool, async (client) => {
      const res = await client.query<{ id: string | number; payload_json: QueueJobPayload }>(
        `WITH next_jobs AS (
           SELECT id
           FROM job_queue
           WHERE status = 'pending' AND visible_at <= NOW()
           ORDER BY visible_at ASC, id ASC
           FOR UPDATE SKIP LOCKED
           LIMIT $1
         )
         UPDATE job_queue q
         SET status = 'processing',
             attempts = q.attempts + 1,
             visible_at = NOW() + INTERVAL '60 seconds'
         FROM next_jobs
         WHERE q.id = next_jobs.id
         RETURNING q.id, q.payload_json`,
        [maxMessages]
      );

      return res.rows.map((row) => ({
        receiptId: String(row.id),
        payload: row.payload_json,
      }));
    });
  }

  async ack(receiptId: string): Promise<void> {
    await this.pool.query("UPDATE job_queue SET status = 'acked' WHERE id = $1", [
      Number(receiptId),
    ]);
  }

  async nack(receiptId: string, delaySeconds = 5): Promise<void> {
    await this.pool.query(
      `UPDATE job_queue
       SET status = 'pending',
           visible_at = NOW() + ($2 * INTERVAL '1 second')
       WHERE id = $1`,
      [Number(receiptId), Math.max(1, delaySeconds)]
    );
  }

  async deadLetter(payload: QueueJobPayload, reason: string): Promise<void> {
    await this.pool.query(
      `UPDATE job_queue
       SET status = 'dead_letter',
           dead_letter_reason = $2
       WHERE job_id = $1`,
      [payload.jobId, reason.slice(0, 500)]
    );
  }
}
