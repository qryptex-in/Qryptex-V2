import type { EventEnvelope } from "../contracts/entities.ts";
import type { Clock, IdGenerator, Logger, StorageAdapter } from "../contracts/ports.ts";

export type EventHandler<TPayload = Record<string, unknown>> = (
  event: EventEnvelope<TPayload>
) => Promise<void>;

/**
 * At-least-once event dispatcher with idempotent consumer deduplication.
 */
export class EventDispatcher {
  private readonly handlers = new Map<string, EventHandler[]>();
  private readonly storage: StorageAdapter;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly logger: Logger;

  constructor(storage: StorageAdapter, clock: Clock, ids: IdGenerator, logger: Logger) {
    this.storage = storage;
    this.clock = clock;
    this.ids = ids;
    this.logger = logger;
  }

  subscribe(eventType: string, handler: EventHandler): void {
    const existing = this.handlers.get(eventType) ?? [];
    existing.push(handler);
    this.handlers.set(eventType, existing);
  }

  createEnvelope<TPayload = Record<string, unknown>>(params: {
    eventType: string;
    tenantId?: string;
    userId: string;
    correlationId: string;
    payload: TPayload;
  }): EventEnvelope<TPayload> {
    return {
      eventId: this.ids.nextId("evt"),
      eventType: params.eventType,
      occurredAt: this.clock.nowIso(),
      tenantId: params.tenantId ?? "qryptex",
      userId: params.userId,
      correlationId: params.correlationId,
      payload: params.payload,
    };
  }

  async dispatch<TPayload = Record<string, unknown>>(
    event: EventEnvelope<TPayload>
  ): Promise<{ delivered: boolean; duplicate: boolean }> {
    const firstTime = await this.storage.markEventProcessed(event.eventId, this.clock.nowIso());
    if (!firstTime) {
      this.logger.debug("Skipping duplicate event delivery", {
        eventId: event.eventId,
        eventType: event.eventType,
        correlationId: event.correlationId,
      });
      return { delivered: false, duplicate: true };
    }

    const list = this.handlers.get(event.eventType) ?? [];
    for (const handler of list) {
      await handler(event as EventEnvelope<Record<string, unknown>>);
    }

    return { delivered: true, duplicate: false };
  }
}
