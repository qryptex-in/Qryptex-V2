import type {
  ConcurrencyAcquireResult,
  ConcurrencyCoordinator,
  ConcurrencyStatus,
  IdGenerator,
} from "../../core/src/contracts/ports.ts";
import { RUNTIME_LIMITS } from "../../core/src/contracts/workflow.ts";
import { CryptoIdGenerator } from "../../core/src/adapters/memory/index.ts";
import { withTransaction, type PgPoolLike } from "./sql-client.ts";

const ADVISORY_LOCK_KEY = 74829105;

/**
 * Atomic PostgreSQL-backed concurrency lease coordinator.
 * Enforces MAX_CONCURRENT_AGENT_SLOTS (default 4 -> 5th concurrent user receives occupied fallback)
 * safely across container restarts and multi-process workers.
 */
export class PostgresConcurrencyCoordinator implements ConcurrencyCoordinator {
  private readonly pool: PgPoolLike;
  private readonly maxSlots: number;
  private readonly ids: IdGenerator;

  constructor(
    pool: PgPoolLike,
    maxSlots: number = RUNTIME_LIMITS.defaultMaxConcurrentAgentSlots,
    ids: IdGenerator = new CryptoIdGenerator()
  ) {
    this.pool = pool;
    this.maxSlots = Math.max(1, maxSlots);
    this.ids = ids;
  }

  async acquire(ownerKey: string, ttlMs: number): Promise<ConcurrencyAcquireResult> {
    return withTransaction(this.pool, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock($1)", [ADVISORY_LOCK_KEY]);
      await client.query("DELETE FROM agent_leases WHERE expires_at <= NOW()");

      const countRes = await client.query<{ cnt: string }>(
        "SELECT COUNT(*)::text AS cnt FROM agent_leases"
      );
      const activeCount = Number(countRes.rows[0]?.cnt ?? 0);

      if (activeCount >= this.maxSlots) {
        return {
          acquired: false,
          activeCount,
          maxSlots: this.maxSlots,
          retryAfterSeconds: 10,
        };
      }

      const leaseId = this.ids.nextId("lease");
      const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
      await client.query(
        `INSERT INTO agent_leases (lease_id, owner_key, expires_at)
         VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 second'))`,
        [leaseId, ownerKey, ttlSeconds]
      );

      return {
        acquired: true,
        leaseId,
        activeCount: activeCount + 1,
        maxSlots: this.maxSlots,
      };
    });
  }

  async release(leaseId: string): Promise<void> {
    await this.pool.query("DELETE FROM agent_leases WHERE lease_id = $1", [leaseId]);
  }

  async status(): Promise<ConcurrencyStatus> {
    await this.pool.query("DELETE FROM agent_leases WHERE expires_at <= NOW()");
    const countRes = await this.pool.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM agent_leases"
    );
    return {
      activeCount: Number(countRes.rows[0]?.cnt ?? 0),
      maxSlots: this.maxSlots,
    };
  }
}
