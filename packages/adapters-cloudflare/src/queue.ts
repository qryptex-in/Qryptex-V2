import type { QueueAdapter, QueueJobPayload } from "../../core/src/contracts/ports.ts";
import type { CFQueue } from "./cf-types.ts";

export class CloudflareQueueAdapter implements QueueAdapter {
  private readonly queue: CFQueue<QueueJobPayload>;

  constructor(queue: CFQueue<QueueJobPayload>) {
    this.queue = queue;
  }

  async enqueue(
    payload: QueueJobPayload,
    options?: { delaySeconds?: number }
  ): Promise<void> {
    await this.queue.send(payload, {
      delaySeconds: options?.delaySeconds,
    });
  }
}
