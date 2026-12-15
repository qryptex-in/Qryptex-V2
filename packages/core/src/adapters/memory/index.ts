import type {
  ApprovalRequest,
  ApprovalStatus,
  ConversationMessage,
  ConversationSession,
  Execution,
  ExecutionStatus,
  KnowledgeChunk,
  KnowledgeSearchHit,
  ScheduledJob,
  ScheduledJobStatus,
  StepRun,
  Task,
  User,
  WorkflowDefinitionRecord,
} from "../../contracts/entities.ts";
import type {
  Clock,
  ConcurrencyAcquireResult,
  ConcurrencyCoordinator,
  ConcurrencyStatus,
  IdGenerator,
  ModelGenerateRequest,
  ModelGenerateResponse,
  ModelProvider,
  QueueAdapter,
  QueueJobPayload,
  QueueMessage,
  SchedulerAdapter,
  SecretProvider,
  StorageAdapter,
} from "../../contracts/ports.ts";
import { RUNTIME_LIMITS } from "../../contracts/workflow.ts";
import { scoreKnowledgeChunks } from "../../knowledge/retriever.ts";

export class SystemClock implements Clock {
  nowIso(): string {
    return new Date().toISOString();
  }
  nowMs(): number {
    return Date.now();
  }
}

export class CryptoIdGenerator implements IdGenerator {
  nextId(prefix = "id"): string {
    const uuid =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    return `${prefix}_${uuid}`;
  }
}

export class StaticSecretProvider implements SecretProvider {
  private readonly secrets: Record<string, string | undefined>;

  constructor(secrets: Record<string, string | undefined>) {
    this.secrets = { ...secrets };
  }

  async get(key: string): Promise<string | undefined> {
    return this.secrets[key];
  }
}

export class InMemoryConcurrencyCoordinator implements ConcurrencyCoordinator {
  private readonly maxSlots: number;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly activeLeases = new Map<string, { ownerKey: string; expiresAtMs: number }>();

  constructor(
    maxSlots: number = RUNTIME_LIMITS.defaultMaxConcurrentAgentSlots,
    clock: Clock = new SystemClock(),
    ids: IdGenerator = new CryptoIdGenerator()
  ) {
    this.maxSlots = Math.max(1, maxSlots);
    this.clock = clock;
    this.ids = ids;
  }

  private pruneExpired(nowMs: number): void {
    for (const [leaseId, lease] of this.activeLeases.entries()) {
      if (lease.expiresAtMs <= nowMs) {
        this.activeLeases.delete(leaseId);
      }
    }
  }

  async acquire(ownerKey: string, ttlMs: number): Promise<ConcurrencyAcquireResult> {
    const nowMs = this.clock.nowMs();
    this.pruneExpired(nowMs);

    if (this.activeLeases.size >= this.maxSlots) {
      return {
        acquired: false,
        activeCount: this.activeLeases.size,
        maxSlots: this.maxSlots,
        retryAfterSeconds: 10,
      };
    }

    const leaseId = this.ids.nextId("lease");
    this.activeLeases.set(leaseId, { ownerKey, expiresAtMs: nowMs + ttlMs });
    return {
      acquired: true,
      leaseId,
      activeCount: this.activeLeases.size,
      maxSlots: this.maxSlots,
    };
  }

  async release(leaseId: string): Promise<void> {
    this.activeLeases.delete(leaseId);
  }

  async status(): Promise<ConcurrencyStatus> {
    this.pruneExpired(this.clock.nowMs());
    return {
      activeCount: this.activeLeases.size,
      maxSlots: this.maxSlots,
    };
  }
}

export class InMemoryStorageAdapter implements StorageAdapter {
  private readonly users = new Map<string, User>();
  private readonly tasks = new Map<string, Task>();
  private readonly executions = new Map<string, Execution>();
  private readonly stepRuns = new Map<string, StepRun>();
  private readonly workflows = new Map<string, WorkflowDefinitionRecord>();
  private readonly sessions = new Map<string, ConversationSession>();
  private readonly messages = new Map<string, ConversationMessage[]>();
  private readonly approvals = new Map<string, ApprovalRequest>();
  private readonly scheduledJobs = new Map<string, ScheduledJob>();
  private readonly processedEvents = new Set<string>();
  private readonly knowledge = new Map<string, KnowledgeChunk>();

  async countUsers(): Promise<number> {
    return this.users.size;
  }

  async getUserById(userId: string): Promise<User | null> {
    return this.users.get(userId) ?? null;
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const normalized = email.trim().toLowerCase();
    for (const u of this.users.values()) {
      if (u.email === normalized) return u;
    }
    return null;
  }

  async createUser(user: User): Promise<void> {
    this.users.set(user.id, { ...user });
  }

  async createTaskAndExecution(task: Task, execution: Execution): Promise<void> {
    this.tasks.set(task.id, { ...task });
    this.executions.set(execution.id, { ...execution });
  }

  async getTaskByIdForUser(taskId: string, userId: string): Promise<Task | null> {
    const task = this.tasks.get(taskId);
    if (!task || task.userId !== userId) return null;
    return { ...task };
  }

  async getTaskByIdInternal(taskId: string): Promise<Task | null> {
    const task = this.tasks.get(taskId);
    return task ? { ...task } : null;
  }

  async countActiveTasksForUser(userId: string): Promise<number> {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (
        task.userId === userId &&
        (task.status === "accepted" ||
          task.status === "queued" ||
          task.status === "running" ||
          task.status === "waiting" ||
          task.status === "needs_approval")
      ) {
        count += 1;
      }
    }
    return count;
  }

  async updateTaskStatus(
    taskId: string,
    status: ExecutionStatus,
    resultJson: Record<string, unknown> | null,
    updatedAt: string
  ): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) return;
    task.status = status;
    if (resultJson !== null) task.resultJson = resultJson;
    task.updatedAt = updatedAt;
  }

  async getExecutionById(executionId: string): Promise<Execution | null> {
    const exe = this.executions.get(executionId);
    return exe ? { ...exe } : null;
  }

  async getLatestExecutionForTask(taskId: string): Promise<Execution | null> {
    let latest: Execution | null = null;
    for (const exe of this.executions.values()) {
      if (exe.taskId === taskId) {
        latest = exe;
      }
    }
    return latest ? { ...latest } : null;
  }

  async updateExecution(
    executionId: string,
    patch: Partial<Pick<Execution, "status" | "currentStepId" | "attempt" | "finishedAt" | "errorJson">>
  ): Promise<void> {
    const exe = this.executions.get(executionId);
    if (!exe) return;
    Object.assign(exe, patch);
  }

  async createStepRun(stepRun: StepRun): Promise<void> {
    this.stepRuns.set(stepRun.id, { ...stepRun });
  }

  async updateStepRun(
    stepRunId: string,
    patch: Partial<Pick<StepRun, "status" | "outputJson" | "finishedAt">>
  ): Promise<void> {
    const sr = this.stepRuns.get(stepRunId);
    if (!sr) return;
    Object.assign(sr, patch);
  }

  async getSucceededStepRun(executionId: string, stepId: string): Promise<StepRun | null> {
    for (const sr of this.stepRuns.values()) {
      if (sr.executionId === executionId && sr.stepId === stepId && sr.status === "succeeded") {
        return { ...sr };
      }
    }
    return null;
  }

  async listStepRuns(executionId: string): Promise<StepRun[]> {
    const list: StepRun[] = [];
    for (const sr of this.stepRuns.values()) {
      if (sr.executionId === executionId) list.push({ ...sr });
    }
    return list;
  }

  async saveWorkflowDefinition(record: WorkflowDefinitionRecord): Promise<void> {
    this.workflows.set(record.id, { ...record });
  }

  async getWorkflowDefinition(workflowId: string): Promise<WorkflowDefinitionRecord | null> {
    const wf = this.workflows.get(workflowId);
    return wf ? { ...wf } : null;
  }

  async upsertSession(session: ConversationSession): Promise<void> {
    this.sessions.set(session.id, { ...session });
  }

  async getSessionForUser(sessionId: string, userId: string): Promise<ConversationSession | null> {
    const s = this.sessions.get(sessionId);
    if (!s || s.userId !== userId) return null;
    return { ...s };
  }

  async appendMessage(message: ConversationMessage): Promise<void> {
    const list = this.messages.get(message.sessionId) ?? [];
    list.push({ ...message });
    this.messages.set(message.sessionId, list);
  }

  async listSessionMessages(
    sessionId: string,
    userId: string,
    limit: number
  ): Promise<ConversationMessage[]> {
    const s = this.sessions.get(sessionId);
    if (!s || s.userId !== userId) return [];
    const list = this.messages.get(sessionId) ?? [];
    return list.slice(-limit).map((m) => ({ ...m }));
  }

  async purgeExpiredSessions(nowIso: string): Promise<number> {
    let removed = 0;
    for (const [id, session] of this.sessions.entries()) {
      if (session.expiresAt <= nowIso) {
        this.sessions.delete(id);
        this.messages.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  async createApprovalRequest(approval: ApprovalRequest): Promise<void> {
    this.approvals.set(approval.id, { ...approval });
  }

  async getApprovalRequest(approvalId: string): Promise<ApprovalRequest | null> {
    const a = this.approvals.get(approvalId);
    return a ? { ...a } : null;
  }

  async updateApprovalStatus(
    approvalId: string,
    status: ApprovalStatus,
    reviewedAt: string
  ): Promise<void> {
    const a = this.approvals.get(approvalId);
    if (!a) return;
    a.status = status;
    a.reviewedAt = reviewedAt;
  }

  async createScheduledJob(job: ScheduledJob): Promise<void> {
    this.scheduledJobs.set(job.id, { ...job });
  }

  async getScheduledJobByIdempotencyKey(idempotencyKey: string): Promise<ScheduledJob | null> {
    for (const job of this.scheduledJobs.values()) {
      if (job.idempotencyKey === idempotencyKey) return { ...job };
    }
    return null;
  }

  async markEventProcessed(eventId: string, _processedAt: string): Promise<boolean> {
    if (this.processedEvents.has(eventId)) return false;
    this.processedEvents.add(eventId);
    return true;
  }

  async upsertKnowledgeChunks(chunks: KnowledgeChunk[]): Promise<void> {
    for (const chunk of chunks) {
      this.knowledge.set(chunk.id, { ...chunk });
    }
  }

  async searchKnowledge(query: string, limit: number): Promise<KnowledgeSearchHit[]> {
    return scoreKnowledgeChunks(Array.from(this.knowledge.values()), query, limit);
  }
}

export class InMemoryQueueAdapter implements QueueAdapter {
  private readonly items: Array<{ receiptId: string; payload: QueueJobPayload; visibleAtMs: number }> =
    [];
  readonly deadLetters: Array<{ payload: QueueJobPayload; reason: string }> = [];
  private readonly clock: Clock;
  private counter = 0;

  constructor(clock: Clock = new SystemClock()) {
    this.clock = clock;
  }

  async enqueue(payload: QueueJobPayload, options?: { delaySeconds?: number }): Promise<void> {
    this.counter += 1;
    const delayMs = (options?.delaySeconds ?? 0) * 1000;
    this.items.push({
      receiptId: `rcpt_${this.counter}`,
      payload: { ...payload },
      visibleAtMs: this.clock.nowMs() + delayMs,
    });
  }

  async receive(maxMessages: number): Promise<QueueMessage[]> {
    const now = this.clock.nowMs();
    const ready: QueueMessage[] = [];
    for (const item of this.items) {
      if (item.visibleAtMs <= now && ready.length < maxMessages) {
        ready.push({ receiptId: item.receiptId, payload: { ...item.payload } });
      }
    }
    return ready;
  }

  async ack(receiptId: string): Promise<void> {
    const idx = this.items.findIndex((i) => i.receiptId === receiptId);
    if (idx >= 0) this.items.splice(idx, 1);
  }

  async nack(receiptId: string, delaySeconds = 5): Promise<void> {
    const item = this.items.find((i) => i.receiptId === receiptId);
    if (item) {
      item.visibleAtMs = this.clock.nowMs() + delaySeconds * 1000;
    }
  }

  async deadLetter(payload: QueueJobPayload, reason: string): Promise<void> {
    this.deadLetters.push({ payload, reason });
  }
}

export class InMemorySchedulerAdapter implements SchedulerAdapter {
  private readonly jobs = new Map<string, ScheduledJob>();

  async schedule(job: ScheduledJob): Promise<void> {
    this.jobs.set(job.id, { ...job });
  }

  async claimDueJobs(nowIso: string, limit: number): Promise<ScheduledJob[]> {
    const claimed: ScheduledJob[] = [];
    for (const job of this.jobs.values()) {
      if (job.status === "scheduled" && job.runAt <= nowIso && claimed.length < limit) {
        job.status = "running";
        claimed.push({ ...job });
      }
    }
    return claimed;
  }

  async updateJobStatus(jobId: string, status: ScheduledJobStatus): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job) job.status = status;
  }
}

export class MockModelProvider implements ModelProvider {
  readonly name = "mock-gemini";
  private readonly responder: (req: ModelGenerateRequest) => Promise<ModelGenerateResponse>;

  constructor(
    responder?: (req: ModelGenerateRequest) => Promise<ModelGenerateResponse>
  ) {
    this.responder =
      responder ??
      (async (req) => {
        const last = req.messages[req.messages.length - 1]?.content ?? "";
        return {
          text: `Grounded answer based on Qryptex context (${last.slice(0, 60)}...)`,
          toolCalls: [],
        };
      });
  }

  generate(request: ModelGenerateRequest): Promise<ModelGenerateResponse> {
    return this.responder(request);
  }
}
