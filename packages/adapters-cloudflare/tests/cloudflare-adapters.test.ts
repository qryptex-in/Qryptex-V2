import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentConcurrencyDO,
  CloudflareQueueAdapter,
  DurableObjectConcurrencyCoordinator,
  type CFQueue,
  type DurableObjectNamespace,
  type DurableObjectState,
} from "../src/index.ts";

function createMockDurableObjectNamespace(maxSlots = "4"): DurableObjectNamespace {
  const store = new Map<string, unknown>();
  const state: DurableObjectState = {
    storage: {
      async get<T>(key: string) {
        return store.get(key) as T | undefined;
      },
      async put<T>(key: string, value: T) {
        store.set(key, value);
      },
      async delete(key: string) {
        return store.delete(key);
      },
    },
    async blockConcurrencyWhile(fn) {
      return fn();
    },
  };

  const instance = new AgentConcurrencyDO(state, {
    MAX_CONCURRENT_AGENT_SLOTS: maxSlots,
  });

  return {
    idFromName(name: string) {
      return { toString: () => name };
    },
    get() {
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          instance.fetch(new Request(input, init)),
      };
    },
  };
}

test("AgentConcurrencyDO allows 4 concurrent slots and rejects the 5th", async () => {
  const ns = createMockDurableObjectNamespace("4");
  const coordinator = new DurableObjectConcurrencyCoordinator(ns);

  const leases: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const res = await coordinator.acquire(`visitor-${i}`, 30_000);
    assert.equal(res.acquired, true);
    assert.equal(res.maxSlots, 4);
    leases.push(res.leaseId!);
  }

  const fifth = await coordinator.acquire("visitor-5", 30_000);
  assert.equal(fifth.acquired, false);
  assert.equal(fifth.activeCount, 4);
  assert.equal(fifth.retryAfterSeconds, 10);

  await coordinator.release(leases[0]!);
  const statusAfter = await coordinator.status();
  assert.equal(statusAfter.activeCount, 3);

  const sixth = await coordinator.acquire("visitor-6", 30_000);
  assert.equal(sixth.acquired, true);
});

test("CloudflareQueueAdapter forwards delaySeconds on enqueue", async () => {
  const sent: Array<{ body: unknown; delaySeconds?: number }> = [];
  const mockQueue: CFQueue<any> = {
    async send(body, options) {
      sent.push({ body, delaySeconds: options?.delaySeconds });
    },
  };

  const adapter = new CloudflareQueueAdapter(mockQueue);
  await adapter.enqueue(
    {
      jobId: "j1",
      taskId: "t1",
      executionId: "e1",
      workflowId: "scheduled-task-v1",
      userId: "u1",
      visibility: "private",
      idempotencyKey: "k1",
      attempt: 1,
    },
    { delaySeconds: 15 }
  );

  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.delaySeconds, 15);
});
