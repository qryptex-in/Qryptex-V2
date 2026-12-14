import type { ConversationMessage, ConversationSession } from "../contracts/entities.ts";
import type { Clock, IdGenerator, StorageAdapter } from "../contracts/ports.ts";
import { RUNTIME_LIMITS } from "../contracts/workflow.ts";
import { PolicyEngine } from "./policy-engine.ts";

export class MemoryAccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryAccessDeniedError";
  }
}

/**
 * Manages durable user-scoped conversation sessions and task context with 30-day UTC retention.
 */
export class MemoryManager {
  private readonly storage: StorageAdapter;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly policy: PolicyEngine;

  constructor(
    storage: StorageAdapter,
    clock: Clock,
    ids: IdGenerator,
    policy = new PolicyEngine()
  ) {
    this.storage = storage;
    this.clock = clock;
    this.ids = ids;
    this.policy = policy;
  }

  async ensureSession(
    sessionId: string,
    userId: string,
    visibility: "public" | "private"
  ): Promise<ConversationSession> {
    if (!this.policy.canAccessPrivateMemory(visibility)) {
      throw new MemoryAccessDeniedError("Public requests cannot access private user memory.");
    }

    const existing = await this.storage.getSessionForUser(sessionId, userId);
    if (existing) return existing;

    const nowMs = this.clock.nowMs();
    const expiresMs = nowMs + RUNTIME_LIMITS.memoryRetentionDays * 24 * 60 * 60 * 1000;
    const session: ConversationSession = {
      id: sessionId,
      userId,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
    };
    await this.storage.upsertSession(session);
    return session;
  }

  async appendMessage(
    sessionId: string,
    userId: string,
    visibility: "public" | "private",
    role: "user" | "assistant" | "system",
    content: string
  ): Promise<ConversationMessage> {
    await this.ensureSession(sessionId, userId, visibility);
    const msg: ConversationMessage = {
      id: this.ids.nextId("msg"),
      sessionId,
      role,
      content,
      createdAt: this.clock.nowIso(),
    };
    await this.storage.appendMessage(msg);
    return msg;
  }

  async getRecentMessages(
    sessionId: string,
    userId: string,
    visibility: "public" | "private",
    limit = 20
  ): Promise<ConversationMessage[]> {
    if (!this.policy.canAccessPrivateMemory(visibility)) {
      throw new MemoryAccessDeniedError("Public requests cannot read private user memory.");
    }
    return this.storage.listSessionMessages(sessionId, userId, limit);
  }

  async purgeExpired(): Promise<number> {
    return this.storage.purgeExpiredSessions(this.clock.nowIso());
  }
}
