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
} from "./entities.ts";

export interface QueueJobPayload {
  jobId: string;
  taskId: string;
  executionId: string;
  workflowId: string;
  userId: string;
  visibility: "public" | "private";
  idempotencyKey: string;
  attempt: number;
}

export interface QueueMessage {
  receiptId: string;
  payload: QueueJobPayload;
}

export interface QueueAdapter {
  enqueue(payload: QueueJobPayload, options?: { delaySeconds?: number }): Promise<void>;
  receive?(maxMessages: number): Promise<QueueMessage[]>;
  ack?(receiptId: string): Promise<void>;
  nack?(receiptId: string, delaySeconds?: number): Promise<void>;
  deadLetter?(payload: QueueJobPayload, reason: string): Promise<void>;
}

export interface SchedulerAdapter {
  schedule(job: ScheduledJob): Promise<void>;
  claimDueJobs(nowIso: string, limit: number): Promise<ScheduledJob[]>;
  updateJobStatus(jobId: string, status: ScheduledJobStatus): Promise<void>;
}

export interface ConcurrencyAcquireResult {
  acquired: boolean;
  leaseId?: string;
  activeCount: number;
  maxSlots: number;
  retryAfterSeconds?: number;
}

export interface ConcurrencyStatus {
  activeCount: number;
  maxSlots: number;
}

export interface ConcurrencyCoordinator {
  acquire(ownerKey: string, ttlMs: number): Promise<ConcurrencyAcquireResult>;
  release(leaseId: string): Promise<void>;
  status(): Promise<ConcurrencyStatus>;
}

export interface SecretProvider {
  get(key: string): Promise<string | undefined>;
}

export interface ModelToolDeclaration {
  name: string;
  description: string;
  parametersSchema: Record<string, unknown>;
}

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolName?: string;
}

export interface ModelGenerateRequest {
  systemPrompt: string;
  messages: ModelMessage[];
  tools?: ModelToolDeclaration[];
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}

export interface ModelToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface ModelGenerateResponse {
  text: string;
  toolCalls: ModelToolCall[];
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
  finishReason?: string;
}

export interface ModelProvider {
  readonly name: string;
  generate(request: ModelGenerateRequest): Promise<ModelGenerateResponse>;
}

export interface Clock {
  nowIso(): string;
  nowMs(): number;
}

export interface IdGenerator {
  nextId(prefix?: string): string;
}

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  consume(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
}

export interface StorageAdapter {
  // Users (v1 capped at 5 provisioned accounts)
  countUsers(): Promise<number>;
  getUserById(userId: string): Promise<User | null>;
  getUserByEmail(email: string): Promise<User | null>;
  createUser(user: User): Promise<void>;

  // Tasks & Executions
  createTaskAndExecution(task: Task, execution: Execution): Promise<void>;
  getTaskByIdForUser(taskId: string, userId: string): Promise<Task | null>;
  getTaskByIdInternal(taskId: string): Promise<Task | null>;
  countActiveTasksForUser(userId: string): Promise<number>;
  updateTaskStatus(
    taskId: string,
    status: ExecutionStatus,
    resultJson: Record<string, unknown> | null,
    updatedAt: string
  ): Promise<void>;

  getExecutionById(executionId: string): Promise<Execution | null>;
  getLatestExecutionForTask(taskId: string): Promise<Execution | null>;
  updateExecution(
    executionId: string,
    patch: Partial<Pick<Execution, "status" | "currentStepId" | "attempt" | "finishedAt" | "errorJson">>
  ): Promise<void>;

  // Step Runs
  createStepRun(stepRun: StepRun): Promise<void>;
  updateStepRun(
    stepRunId: string,
    patch: Partial<Pick<StepRun, "status" | "outputJson" | "finishedAt">>
  ): Promise<void>;
  getSucceededStepRun(executionId: string, stepId: string): Promise<StepRun | null>;
  listStepRuns(executionId: string): Promise<StepRun[]>;

  // Workflows
  saveWorkflowDefinition(record: WorkflowDefinitionRecord): Promise<void>;
  getWorkflowDefinition(workflowId: string): Promise<WorkflowDefinitionRecord | null>;

  // Conversation Memory (30-day retention, user-scoped)
  upsertSession(session: ConversationSession): Promise<void>;
  getSessionForUser(sessionId: string, userId: string): Promise<ConversationSession | null>;
  appendMessage(message: ConversationMessage): Promise<void>;
  listSessionMessages(sessionId: string, userId: string, limit: number): Promise<ConversationMessage[]>;
  purgeExpiredSessions(nowIso: string): Promise<number>;

  // Approvals
  createApprovalRequest(approval: ApprovalRequest): Promise<void>;
  getApprovalRequest(approvalId: string): Promise<ApprovalRequest | null>;
  updateApprovalStatus(
    approvalId: string,
    status: ApprovalStatus,
    reviewedAt: string
  ): Promise<void>;

  // Scheduled Jobs & Event Idempotency
  createScheduledJob(job: ScheduledJob): Promise<void>;
  getScheduledJobByIdempotencyKey(idempotencyKey: string): Promise<ScheduledJob | null>;
  markEventProcessed(eventId: string, processedAt: string): Promise<boolean>;

  // Website Knowledge Store
  upsertKnowledgeChunks(chunks: KnowledgeChunk[]): Promise<void>;
  searchKnowledge(query: string, limit: number): Promise<KnowledgeSearchHit[]>;
}
