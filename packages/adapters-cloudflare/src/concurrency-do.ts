import type {
  ConcurrencyAcquireResult,
  ConcurrencyCoordinator,
  ConcurrencyStatus,
} from "../../core/src/contracts/ports.ts";
import { RUNTIME_LIMITS } from "../../core/src/contracts/workflow.ts";
import type { DurableObjectNamespace, DurableObjectState } from "./cf-types.ts";

interface LeaseRecord {
  ownerKey: string;
  expiresAtMs: number;
}

const LEASES_STORAGE_KEY = "active_agent_leases";

/**
 * Cloudflare Durable Object enforcing global atomic concurrency slots across edge isolates.
 * Default MAX_CONCURRENT_AGENT_SLOTS = 4 -> 5th concurrent user gets HTTP 503 occupied response.
 */
export class AgentConcurrencyDO {
  private readonly state: DurableObjectState;
  private readonly maxSlots: number;
  private leases = new Map<string, LeaseRecord>();
  private hydrated = false;

  constructor(
    state: DurableObjectState,
    env?: { MAX_CONCURRENT_AGENT_SLOTS?: string }
  ) {
    this.state = state;
    const parsed = Number(env?.MAX_CONCURRENT_AGENT_SLOTS);
    this.maxSlots =
      Number.isFinite(parsed) && parsed > 0
        ? Math.floor(parsed)
        : RUNTIME_LIMITS.defaultMaxConcurrentAgentSlots;
  }

  private async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    await this.state.blockConcurrencyWhile(async () => {
      const saved = await this.state.storage.get<Record<string, LeaseRecord>>(LEASES_STORAGE_KEY);
      if (saved) {
        this.leases = new Map(Object.entries(saved));
      }
      this.hydrated = true;
    });
  }

  private async pruneExpired(nowMs: number): Promise<boolean> {
    let changed = false;
    for (const [id, lease] of this.leases.entries()) {
      if (lease.expiresAtMs <= nowMs) {
        this.leases.delete(id);
        changed = true;
      }
    }
    if (changed) {
      await this.persist();
    }
    return changed;
  }

  private async persist(): Promise<void> {
    await this.state.storage.put(
      LEASES_STORAGE_KEY,
      Object.fromEntries(this.leases.entries())
    );
  }

  async fetch(request: Request): Promise<Response> {
    await this.ensureHydrated();
    const url = new URL(request.url);
    const nowMs = Date.now();
    await this.pruneExpired(nowMs);

    if (request.method === "POST" && url.pathname === "/acquire") {
      const body = (await request.json().catch(() => ({}))) as {
        ownerKey?: string;
        ttlMs?: number;
      };

      if (this.leases.size >= this.maxSlots) {
        const result: ConcurrencyAcquireResult = {
          acquired: false,
          activeCount: this.leases.size,
          maxSlots: this.maxSlots,
          retryAfterSeconds: 10,
        };
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      const leaseId = `lease_${crypto.randomUUID()}`;
      const ttlMs = Math.max(1000, Number(body.ttlMs ?? RUNTIME_LIMITS.defaultLeaseTtlMs));
      this.leases.set(leaseId, {
        ownerKey: body.ownerKey ?? "anon",
        expiresAtMs: nowMs + ttlMs,
      });
      await this.persist();

      const result: ConcurrencyAcquireResult = {
        acquired: true,
        leaseId,
        activeCount: this.leases.size,
        maxSlots: this.maxSlots,
      };
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "POST" && url.pathname === "/release") {
      const body = (await request.json().catch(() => ({}))) as { leaseId?: string };
      if (body.leaseId && this.leases.delete(body.leaseId)) {
        await this.persist();
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "GET" && url.pathname === "/status") {
      const status: ConcurrencyStatus = {
        activeCount: this.leases.size,
        maxSlots: this.maxSlots,
      };
      return new Response(JSON.stringify(status), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("Not Found", { status: 404 });
  }
}

export class DurableObjectConcurrencyCoordinator implements ConcurrencyCoordinator {
  private readonly ns: DurableObjectNamespace;
  private readonly objectName: string;

  constructor(ns: DurableObjectNamespace, objectName = "global-agent-pool") {
    this.ns = ns;
    this.objectName = objectName;
  }

  private getStub() {
    return this.ns.get(this.ns.idFromName(this.objectName));
  }

  async acquire(ownerKey: string, ttlMs: number): Promise<ConcurrencyAcquireResult> {
    const res = await this.getStub().fetch("https://concurrency.internal/acquire", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ownerKey, ttlMs }),
    });
    return (await res.json()) as ConcurrencyAcquireResult;
  }

  async release(leaseId: string): Promise<void> {
    await this.getStub().fetch("https://concurrency.internal/release", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ leaseId }),
    });
  }

  async status(): Promise<ConcurrencyStatus> {
    const res = await this.getStub().fetch("https://concurrency.internal/status", {
      method: "GET",
    });
    return (await res.json()) as ConcurrencyStatus;
  }
}
