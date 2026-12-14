import assert from "node:assert/strict";
import test from "node:test";
import {
  PostgresConcurrencyCoordinator,
  PostgresStorageAdapter,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from "../src/index.ts";

class MockPgPool implements PgPoolLike {
  readonly leases = new Map<string, { ownerKey: string; expiresAtMs: number }>();
  readonly queries: Array<{ sql: string; params: readonly unknown[] }> = [];

  async query<TRow = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = []
  ): Promise<PgQueryResult<TRow>> {
    this.queries.push({ sql, params });

    if (sql.startsWith("DELETE FROM agent_leases WHERE expires_at")) {
      const now = Date.now();
      for (const [id, lease] of this.leases.entries()) {
        if (lease.expiresAtMs <= now) this.leases.delete(id);
      }
      return { rows: [], rowCount: 0 };
    }

    if (sql.startsWith("DELETE FROM agent_leases WHERE lease_id")) {
      const id = String(params[0]);
      const deleted = this.leases.delete(id) ? 1 : 0;
      return { rows: [], rowCount: deleted };
    }

    if (sql.includes("SELECT COUNT(*)::text AS cnt FROM agent_leases")) {
      return {
        rows: [{ cnt: String(this.leases.size) } as unknown as TRow],
        rowCount: 1,
      };
    }

    if (sql.startsWith("INSERT INTO agent_leases")) {
      const [leaseId, ownerKey, ttlSec] = params;
      this.leases.set(String(leaseId), {
        ownerKey: String(ownerKey),
        expiresAtMs: Date.now() + Number(ttlSec) * 1000,
      });
      return { rows: [], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  }

  async connect(): Promise<PgClientLike> {
    const self = this;
    return {
      query: (sql, params) => self.query(sql, params),
      release: () => {},
    };
  }

  async end(): Promise<void> {}
}

test("PostgresConcurrencyCoordinator enforces 4 slots and rejects 5th", async () => {
  const pool = new MockPgPool();
  const coordinator = new PostgresConcurrencyCoordinator(pool, 4);

  const acquiredIds: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const res = await coordinator.acquire(`user-${i}`, 30_000);
    assert.equal(res.acquired, true);
    acquiredIds.push(res.leaseId!);
  }

  const fifth = await coordinator.acquire("user-5", 30_000);
  assert.equal(fifth.acquired, false);
  assert.equal(fifth.activeCount, 4);
  assert.equal(fifth.maxSlots, 4);

  await coordinator.release(acquiredIds[0]!);
  const afterRelease = await coordinator.acquire("user-6", 30_000);
  assert.equal(afterRelease.acquired, true);
});

test("PostgresStorageAdapter scopes private task lookup by user_id", async () => {
  const pool = new MockPgPool();
  const storage = new PostgresStorageAdapter(pool);
  await storage.getTaskByIdForUser("tsk_1", "usr_99");

  const last = pool.queries[pool.queries.length - 1]!;
  assert.equal(last.sql.includes("WHERE id = $1 AND user_id = $2"), true);
  assert.deepEqual(last.params, ["tsk_1", "usr_99"]);
});
