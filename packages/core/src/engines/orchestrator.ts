import type {
  ApprovalRequest,
  Execution,
  ScheduledJob,
  Task,
  User,
  UserRole,
} from "../contracts/entities.ts";
import type {
  Clock,
  ConcurrencyCoordinator,
  IdGenerator,
  Logger,
  ModelProvider,
  QueueAdapter,
  QueueJobPayload,
  SchedulerAdapter,
  StorageAdapter,
} from "../contracts/ports.ts";
import {
  RUNTIME_LIMITS,
  WorkflowDefinitionSchema,
  type ChatQueryRequest,
  type SubmitTaskRequest,
  type WorkflowDefinition,
} from "../contracts/workflow.ts";
import { BUILTIN_WORKFLOWS } from "../workflows/builtins.ts";
import { EventDispatcher } from "./event-dispatcher.ts";
import { PolicyEngine, type ToolPermission } from "./policy-engine.ts";
import { createDefaultToolRegistry, type ToolRegistry } from "./tool-registry.ts";
import { WorkflowEngine } from "./workflow-engine.ts";

export class AgentOccupiedError extends Error {
  readonly code = "AGENT_OCCUPIED";
  readonly retryAfterSeconds: number;

  constructor(
    message = "Agent is occupied, please try after some time.",
    retryAfterSeconds = 10
  ) {
    super(message);
    this.name = "AgentOccupiedError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class UserLimitReachedError extends Error {
  constructor(maxUsers = RUNTIME_LIMITS.maxInitialUsers) {
    super(`Maximum initial user count (${maxUsers}) reached.`);
    this.name = "UserLimitReachedError";
  }
}

export class TooManyConcurrentTasksError extends Error {
  constructor(maxTasks = RUNTIME_LIMITS.maxConcurrentTasksPerUser) {
    super(`Exceeded maximum concurrent tasks per user (${maxTasks}).`);
    this.name = "TooManyConcurrentTasksError";
  }
}

export class WorkflowNotFoundError extends Error {
  constructor(workflowId: string) {
    super(`Workflow "${workflowId}" not found or disabled.`);
    this.name = "WorkflowNotFoundError";
  }
}

export interface OrchestratorDeps {
  storage: StorageAdapter;
  queue: QueueAdapter;
  scheduler: SchedulerAdapter;
  concurrency: ConcurrencyCoordinator;
  model: ModelProvider;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
  tools?: ToolRegistry;
  policy?: PolicyEngine;
  events?: EventDispatcher;
  workflows?: WorkflowDefinition[];
  systemInstructions?: string;
}

export class Orchestrator {
  readonly storage: StorageAdapter;
  readonly queue: QueueAdapter;
  readonly scheduler: SchedulerAdapter;
  readonly concurrency: ConcurrencyCoordinator;
  readonly tools: ToolRegistry;
  readonly policy: PolicyEngine;
  readonly events: EventDispatcher;
  readonly workflowEngine: WorkflowEngine;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  private readonly workflows = new Map<string, WorkflowDefinition>();

  constructor(deps: OrchestratorDeps) {
    this.storage = deps.storage;
    this.queue = deps.queue;
    this.scheduler = deps.scheduler;
    this.concurrency = deps.concurrency;
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.logger = deps.logger;
    this.tools = deps.tools ?? createDefaultToolRegistry();
    this.policy = deps.policy ?? new PolicyEngine();
    this.events =
      deps.events ??
      new EventDispatcher(this.storage, this.clock, this.ids, this.logger);

    this.workflowEngine = new WorkflowEngine({
      storage: this.storage,
      model: deps.model,
      tools: this.tools,
      policy: this.policy,
      events: this.events,
      clock: this.clock,
      ids: this.ids,
      logger: this.logger,
      systemInstructions: deps.systemInstructions,
    });

    for (const wf of [...BUILTIN_WORKFLOWS, ...(deps.workflows ?? [])]) {
      this.workflows.set(wf.id, wf);
    }
  }

  async ensureBuiltinWorkflowsPersisted(): Promise<void> {
    for (const wf of this.workflows.values()) {
      const existing = await this.storage.getWorkflowDefinition(wf.id);
      if (!existing) {
        await this.storage.saveWorkflowDefinition({
          id: wf.id,
          version: wf.version,
          definitionJson: wf as unknown as Record<string, unknown>,
          enabled: true,
          createdAt: this.clock.nowIso(),
        });
      }
    }
  }

  async registerUser(params: { id?: string; email: string; role?: UserRole }): Promise<User> {
    const existing = await this.storage.getUserByEmail(params.email);
    if (existing) return existing;

    const currentCount = await this.storage.countUsers();
    if (currentCount >= RUNTIME_LIMITS.maxInitialUsers) {
      throw new UserLimitReachedError(RUNTIME_LIMITS.maxInitialUsers);
    }

    const user: User = {
      id: params.id ?? this.ids.nextId("usr"),
      email: params.email.trim().toLowerCase(),
      role: params.role ?? "user",
      createdAt: this.clock.nowIso(),
      status: "active",
    };
    await this.storage.createUser(user);
    return user;
  }

  async resolveWorkflow(workflowId: string): Promise<WorkflowDefinition> {
    const stored = await this.storage.getWorkflowDefinition(workflowId);
    if (stored) {
      if (!stored.enabled) throw new WorkflowNotFoundError(workflowId);
      return WorkflowDefinitionSchema.parse(stored.definitionJson);
    }
    const builtin = this.workflows.get(workflowId);
    if (!builtin) throw new WorkflowNotFoundError(workflowId);
    return builtin;
  }

  /**
   * Public website RAG query endpoint execution.
   * Enforces ConcurrencyCoordinator slot limits (4 active slots -> 5th receives occupied fallback).
   */
  async runPublicChatQuery(
    req: ChatQueryRequest,
    ownerKey: string
  ): Promise<{
    reply: string;
    sources: Array<{ title: string; url: string }>;
    sessionId: string;
    grounded: boolean;
  }> {
    const lease = await this.concurrency.acquire(
      ownerKey,
      RUNTIME_LIMITS.defaultLeaseTtlMs
    );

    if (!lease.acquired || !lease.leaseId) {
      this.logger.warn("Public chat request rejected because agent slots are occupied", {
        activeCount: lease.activeCount,
        maxSlots: lease.maxSlots,
      });
      throw new AgentOccupiedError(
        "Agent is occupied, please try after some time.",
        lease.retryAfterSeconds ?? 10
      );
    }

    const sessionId = req.sessionId ?? this.ids.nextId("sess");

    try {
      const workflow = await this.resolveWorkflow("website-query-v1");
      const now = this.clock.nowIso();
      const taskId = this.ids.nextId("tsk");
      const executionId = this.ids.nextId("exe");

      const task: Task = {
        id: taskId,
        userId: "public_anonymous",
        workflowId: workflow.id,
        status: "accepted",
        inputJson: {
          message: req.message,
          sessionId,
          page: req.metadata?.page ?? "/",
        },
        resultJson: null,
        createdAt: now,
        updatedAt: now,
      };

      const execution: Execution = {
        id: executionId,
        taskId,
        status: "accepted",
        currentStepId: workflow.steps[0]?.id ?? null,
        attempt: 1,
        startedAt: now,
        finishedAt: null,
        errorJson: null,
      };

      await this.storage.createTaskAndExecution(task, execution);

      const outcome = await this.workflowEngine.execute({
        task,
        execution,
        workflow,
        visibility: "public",
        grantedPermissions: new Set<ToolPermission>(["read_public_data"]),
        history: req.history,
      });

      if (outcome.status === "failed") {
        throw new Error(outcome.error ?? "Failed to generate answer.");
      }

      const result = outcome.result ?? {};
      return {
        reply: String(result.reply ?? workflow.fallback?.response ?? ""),
        sources: Array.isArray(result.sources)
          ? (result.sources as Array<{ title: string; url: string }>)
          : [],
        sessionId,
        grounded: result.grounded !== false,
      };
    } finally {
      await this.concurrency.release(lease.leaseId);
    }
  }

  /**
   * Accepts an authenticated task/workflow submission, persists state BEFORE enqueueing.
   */
  async submitTask(
    userId: string,
    req: SubmitTaskRequest
  ): Promise<{ task: Task; execution: Execution; scheduledJob?: ScheduledJob }> {
    const workflow = await this.resolveWorkflow(req.workflowId);
    const activeCount = await this.storage.countActiveTasksForUser(userId);
    if (activeCount >= RUNTIME_LIMITS.maxConcurrentTasksPerUser) {
      throw new TooManyConcurrentTasksError(RUNTIME_LIMITS.maxConcurrentTasksPerUser);
    }

    const now = this.clock.nowIso();
    const taskId = this.ids.nextId("tsk");
    const executionId = this.ids.nextId("exe");
    const idempotencyKey = req.idempotencyKey ?? this.ids.nextId("idem");

    const task: Task = {
      id: taskId,
      userId,
      workflowId: workflow.id,
      status: req.runAt ? "waiting" : "queued",
      inputJson: req.input,
      resultJson: null,
      createdAt: now,
      updatedAt: now,
    };

    const execution: Execution = {
      id: executionId,
      taskId,
      status: req.runAt ? "waiting" : "queued",
      currentStepId: workflow.steps[0]?.id ?? null,
      attempt: 1,
      startedAt: now,
      finishedAt: null,
      errorJson: null,
    };

    // Persist authoritative state before acknowledging or enqueueing
    await this.storage.createTaskAndExecution(task, execution);

    if (req.runAt) {
      const existingJob = await this.storage.getScheduledJobByIdempotencyKey(idempotencyKey);
      if (existingJob) {
        return { task, execution, scheduledJob: existingJob };
      }

      const job: ScheduledJob = {
        id: this.ids.nextId("job"),
        workflowId: workflow.id,
        userId,
        runAt: req.runAt,
        timezone: req.timezone ?? "UTC",
        status: "scheduled",
        idempotencyKey,
        inputJson: req.input,
      };
      await this.scheduler.schedule(job);
      return { task, execution, scheduledJob: job };
    }

    await this.queue.enqueue({
      jobId: this.ids.nextId("qjob"),
      taskId,
      executionId,
      workflowId: workflow.id,
      userId,
      visibility: workflow.visibility,
      idempotencyKey,
      attempt: 1,
    });

    return { task, execution };
  }

  async getTaskStatus(
    taskId: string,
    userId: string
  ): Promise<{ task: Task; execution: Execution | null } | null> {
    const task = await this.storage.getTaskByIdForUser(taskId, userId);
    if (!task) return null;
    const execution = await this.storage.getLatestExecutionForTask(task.id);
    return { task, execution };
  }

  async handleQueueJob(payload: QueueJobPayload): Promise<{
    disposition: "ack" | "retry" | "dead_letter";
    delaySeconds?: number;
  }> {
    const task = await this.storage.getTaskByIdInternal(payload.taskId);
    const execution = await this.storage.getExecutionById(payload.executionId);
    if (!task || !execution) {
      return { disposition: "dead_letter" };
    }

    // Idempotent skip if execution already reached a terminal or waiting state
    if (
      execution.status === "succeeded" ||
      execution.status === "cancelled" ||
      execution.status === "needs_approval"
    ) {
      return { disposition: "ack" };
    }

    const lease = await this.concurrency.acquire(
      `task:${task.userId}:${task.id}`,
      RUNTIME_LIMITS.maxWorkflowWallTimeSeconds * 1000
    );

    if (!lease.acquired || !lease.leaseId) {
      return { disposition: "retry", delaySeconds: lease.retryAfterSeconds ?? 5 };
    }

    try {
      const workflow = await this.resolveWorkflow(payload.workflowId);
      const user = await this.storage.getUserById(task.userId);
      const granted = getUserPermissions(user);

      const outcome = await this.workflowEngine.execute({
        task,
        execution,
        workflow,
        visibility: payload.visibility,
        grantedPermissions: granted,
      });

      if (outcome.status === "waiting" && outcome.delaySeconds) {
        await this.queue.enqueue(
          { ...payload, attempt: payload.attempt + 1 },
          { delaySeconds: outcome.delaySeconds }
        );
      }

      return { disposition: "ack" };
    } catch (error) {
      this.logger.error("Queue job processing error", {
        taskId: payload.taskId,
        executionId: payload.executionId,
        attempt: payload.attempt,
        error: error instanceof Error ? error.message : String(error),
      });
      if (payload.attempt >= RUNTIME_LIMITS.maxRetriesPerStep) {
        return { disposition: "dead_letter" };
      }
      return { disposition: "retry", delaySeconds: Math.min(30, 2 ** payload.attempt) };
    } finally {
      await this.concurrency.release(lease.leaseId);
    }
  }

  async processDueScheduledJobs(limit = 10): Promise<number> {
    const due = await this.scheduler.claimDueJobs(this.clock.nowIso(), limit);
    let dispatched = 0;

    for (const job of due) {
      try {
        const result = await this.submitTask(job.userId, {
          workflowId: job.workflowId,
          input: job.inputJson ?? {},
          idempotencyKey: `sched:${job.idempotencyKey}`,
        });
        await this.scheduler.updateJobStatus(job.id, "completed");
        this.logger.info("Scheduled job dispatched", {
          jobId: job.id,
          taskId: result.task.id,
        });
        dispatched += 1;
      } catch (error) {
        await this.scheduler.updateJobStatus(job.id, "failed");
        this.logger.error("Failed to dispatch scheduled job", {
          jobId: job.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return dispatched;
  }

  async reviewApproval(
    approvalId: string,
    userId: string,
    decision: "approved" | "rejected"
  ): Promise<ApprovalRequest | null> {
    const approval = await this.storage.getApprovalRequest(approvalId);
    if (!approval) return null;

    const task = await this.storage.getTaskByIdForUser(approval.taskId, userId);
    if (!task) return null;

    const reviewedAt = this.clock.nowIso();
    await this.storage.updateApprovalStatus(approval.id, decision, reviewedAt);
    const updated: ApprovalRequest = { ...approval, status: decision, reviewedAt };

    const execution = await this.storage.getLatestExecutionForTask(task.id);
    if (!execution) return updated;

    if (decision === "rejected") {
      await this.storage.updateExecution(execution.id, {
        status: "cancelled",
        finishedAt: reviewedAt,
      });
      await this.storage.updateTaskStatus(
        task.id,
        "cancelled",
        { reason: "Approval rejected by user" },
        reviewedAt
      );
      return updated;
    }

    const workflow = await this.resolveWorkflow(task.workflowId);
    const user = await this.storage.getUserById(userId);
    await this.workflowEngine.execute({
      task,
      execution,
      workflow,
      visibility: workflow.visibility,
      grantedPermissions: getUserPermissions(user),
      approvedRequest: updated,
    });

    return updated;
  }
}

function getUserPermissions(user: User | null): ReadonlySet<ToolPermission> {
  if (!user || user.status !== "active") return new Set();
  if (user.role === "admin") {
    return new Set<ToolPermission>([
      "read_public_data",
      "read_runtime_context",
      "read_private_data",
      "write_external_side_effect",
    ]);
  }
  return new Set<ToolPermission>([
    "read_public_data",
    "read_runtime_context",
    "read_private_data",
  ]);
}
