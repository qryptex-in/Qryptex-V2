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
  StepRun,
  Task,
  User,
  WorkflowDefinitionRecord,
} from "../../core/src/contracts/entities.ts";
import type { StorageAdapter } from "../../core/src/contracts/ports.ts";
import { scoreKnowledgeChunks, tokenizeQuery } from "../../core/src/knowledge/retriever.ts";
import type { D1Database } from "./cf-types.ts";

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return (raw as T) ?? fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class D1StorageAdapter implements StorageAdapter {
  private readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async countUsers(): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS cnt FROM users")
      .first<{ cnt: number }>();
    return Number(row?.cnt ?? 0);
  }

  async getUserById(userId: string): Promise<User | null> {
    const row = await this.db
      .prepare("SELECT id, email, role, created_at, status FROM users WHERE id = ? LIMIT 1")
      .bind(userId)
      .first<Record<string, unknown>>();
    return row ? mapUser(row) : null;
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const row = await this.db
      .prepare("SELECT id, email, role, created_at, status FROM users WHERE email = ? LIMIT 1")
      .bind(email.trim().toLowerCase())
      .first<Record<string, unknown>>();
    return row ? mapUser(row) : null;
  }

  async createUser(user: User): Promise<void> {
    await this.db
      .prepare("INSERT INTO users (id, email, role, created_at, status) VALUES (?, ?, ?, ?, ?)")
      .bind(user.id, user.email, user.role, user.createdAt, user.status)
      .run();
  }

  async createTaskAndExecution(task: Task, execution: Execution): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO tasks (id, user_id, workflow_id, status, input_json, result_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          task.id,
          task.userId,
          task.workflowId,
          task.status,
          JSON.stringify(task.inputJson),
          task.resultJson ? JSON.stringify(task.resultJson) : null,
          task.createdAt,
          task.updatedAt
        ),
      this.db
        .prepare(
          `INSERT INTO executions (id, task_id, status, current_step_id, attempt, started_at, finished_at, error_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          execution.id,
          execution.taskId,
          execution.status,
          execution.currentStepId,
          execution.attempt,
          execution.startedAt,
          execution.finishedAt,
          execution.errorJson ? JSON.stringify(execution.errorJson) : null
        ),
    ]);
  }

  async getTaskByIdForUser(taskId: string, userId: string): Promise<Task | null> {
    const row = await this.db
      .prepare(
        `SELECT id, user_id, workflow_id, status, input_json, result_json, created_at, updated_at
         FROM tasks WHERE id = ? AND user_id = ? LIMIT 1`
      )
      .bind(taskId, userId)
      .first<Record<string, unknown>>();
    return row ? mapTask(row) : null;
  }

  async getTaskByIdInternal(taskId: string): Promise<Task | null> {
    const row = await this.db
      .prepare(
        `SELECT id, user_id, workflow_id, status, input_json, result_json, created_at, updated_at
         FROM tasks WHERE id = ? LIMIT 1`
      )
      .bind(taskId)
      .first<Record<string, unknown>>();
    return row ? mapTask(row) : null;
  }

  async countActiveTasksForUser(userId: string): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM tasks
         WHERE user_id = ? AND status IN ('accepted', 'queued', 'running', 'waiting', 'needs_approval')`
      )
      .bind(userId)
      .first<{ cnt: number }>();
    return Number(row?.cnt ?? 0);
  }

  async updateTaskStatus(
    taskId: string,
    status: ExecutionStatus,
    resultJson: Record<string, unknown> | null,
    updatedAt: string
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE tasks
         SET status = ?,
             result_json = COALESCE(?, result_json),
             updated_at = ?
         WHERE id = ?`
      )
      .bind(status, resultJson ? JSON.stringify(resultJson) : null, updatedAt, taskId)
      .run();
  }

  async getExecutionById(executionId: string): Promise<Execution | null> {
    const row = await this.db
      .prepare(
        `SELECT id, task_id, status, current_step_id, attempt, started_at, finished_at, error_json
         FROM executions WHERE id = ? LIMIT 1`
      )
      .bind(executionId)
      .first<Record<string, unknown>>();
    return row ? mapExecution(row) : null;
  }

  async getLatestExecutionForTask(taskId: string): Promise<Execution | null> {
    const row = await this.db
      .prepare(
        `SELECT id, task_id, status, current_step_id, attempt, started_at, finished_at, error_json
         FROM executions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1`
      )
      .bind(taskId)
      .first<Record<string, unknown>>();
    return row ? mapExecution(row) : null;
  }

  async updateExecution(
    executionId: string,
    patch: Partial<Pick<Execution, "status" | "currentStepId" | "attempt" | "finishedAt" | "errorJson">>
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE executions
         SET status = COALESCE(?, status),
             current_step_id = COALESCE(?, current_step_id),
             attempt = COALESCE(?, attempt),
             finished_at = COALESCE(?, finished_at),
             error_json = CASE WHEN ? = 1 THEN ? ELSE error_json END
         WHERE id = ?`
      )
      .bind(
        patch.status ?? null,
        patch.currentStepId ?? null,
        patch.attempt ?? null,
        patch.finishedAt ?? null,
        patch.errorJson !== undefined ? 1 : 0,
        patch.errorJson ? JSON.stringify(patch.errorJson) : null,
        executionId
      )
      .run();
  }

  async createStepRun(stepRun: StepRun): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO step_runs (id, execution_id, step_id, status, input_json, output_json, attempt, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        stepRun.id,
        stepRun.executionId,
        stepRun.stepId,
        stepRun.status,
        JSON.stringify(stepRun.inputJson),
        stepRun.outputJson ? JSON.stringify(stepRun.outputJson) : null,
        stepRun.attempt,
        stepRun.startedAt,
        stepRun.finishedAt
      )
      .run();
  }

  async updateStepRun(
    stepRunId: string,
    patch: Partial<Pick<StepRun, "status" | "outputJson" | "finishedAt">>
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE step_runs
         SET status = COALESCE(?, status),
             output_json = COALESCE(?, output_json),
             finished_at = COALESCE(?, finished_at)
         WHERE id = ?`
      )
      .bind(
        patch.status ?? null,
        patch.outputJson ? JSON.stringify(patch.outputJson) : null,
        patch.finishedAt ?? null,
        stepRunId
      )
      .run();
  }

  async getSucceededStepRun(executionId: string, stepId: string): Promise<StepRun | null> {
    const row = await this.db
      .prepare(
        `SELECT id, execution_id, step_id, status, input_json, output_json, attempt, started_at, finished_at
         FROM step_runs WHERE execution_id = ? AND step_id = ? AND status = 'succeeded' LIMIT 1`
      )
      .bind(executionId, stepId)
      .first<Record<string, unknown>>();
    return row ? mapStepRun(row) : null;
  }

  async listStepRuns(executionId: string): Promise<StepRun[]> {
    const res = await this.db
      .prepare(
        `SELECT id, execution_id, step_id, status, input_json, output_json, attempt, started_at, finished_at
         FROM step_runs WHERE execution_id = ? ORDER BY started_at ASC`
      )
      .bind(executionId)
      .all<Record<string, unknown>>();
    return res.results.map(mapStepRun);
  }

  async saveWorkflowDefinition(record: WorkflowDefinitionRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO workflow_definitions (id, version, definition_json, enabled, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           version = excluded.version,
           definition_json = excluded.definition_json,
           enabled = excluded.enabled`
      )
      .bind(
        record.id,
        record.version,
        JSON.stringify(record.definitionJson),
        record.enabled ? 1 : 0,
        record.createdAt
      )
      .run();
  }

  async getWorkflowDefinition(workflowId: string): Promise<WorkflowDefinitionRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT id, version, definition_json, enabled, created_at
         FROM workflow_definitions WHERE id = ? LIMIT 1`
      )
      .bind(workflowId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      id: String(row.id),
      version: String(row.version),
      definitionJson: parseJson(row.definition_json, {}),
      enabled: Number(row.enabled) === 1,
      createdAt: String(row.created_at),
    };
  }

  async upsertSession(session: ConversationSession): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO conversation_sessions (id, user_id, created_at, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET expires_at = excluded.expires_at`
      )
      .bind(session.id, session.userId, session.createdAt, session.expiresAt)
      .run();
  }

  async getSessionForUser(sessionId: string, userId: string): Promise<ConversationSession | null> {
    const row = await this.db
      .prepare(
        `SELECT id, user_id, created_at, expires_at
         FROM conversation_sessions WHERE id = ? AND user_id = ? LIMIT 1`
      )
      .bind(sessionId, userId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      id: String(row.id),
      userId: String(row.user_id),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
    };
  }

  async appendMessage(message: ConversationMessage): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO conversation_messages (id, session_id, role, content, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(message.id, message.sessionId, message.role, message.content, message.createdAt)
      .run();
  }

  async listSessionMessages(
    sessionId: string,
    userId: string,
    limit: number
  ): Promise<ConversationMessage[]> {
    const res = await this.db
      .prepare(
        `SELECT m.id, m.session_id, m.role, m.content, m.created_at
         FROM conversation_messages m
         INNER JOIN conversation_sessions s ON s.id = m.session_id
         WHERE m.session_id = ? AND s.user_id = ?
         ORDER BY m.created_at DESC
         LIMIT ?`
      )
      .bind(sessionId, userId, limit)
      .all<Record<string, unknown>>();
    return res.results.reverse().map((row) => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      role: row.role as ConversationMessage["role"],
      content: String(row.content),
      createdAt: String(row.created_at),
    }));
  }

  async purgeExpiredSessions(nowIso: string): Promise<number> {
    const res = await this.db
      .prepare("DELETE FROM conversation_sessions WHERE expires_at <= ?")
      .bind(nowIso)
      .run();
    return Number(res.meta?.changes ?? 0);
  }

  async createApprovalRequest(approval: ApprovalRequest): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO approval_requests (id, task_id, tool_name, arguments_json, status, expires_at, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        approval.id,
        approval.taskId,
        approval.toolName,
        JSON.stringify(approval.argumentsJson),
        approval.status,
        approval.expiresAt,
        approval.reviewedAt
      )
      .run();
  }

  async getApprovalRequest(approvalId: string): Promise<ApprovalRequest | null> {
    const row = await this.db
      .prepare(
        `SELECT id, task_id, tool_name, arguments_json, status, expires_at, reviewed_at
         FROM approval_requests WHERE id = ? LIMIT 1`
      )
      .bind(approvalId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      toolName: String(row.tool_name),
      argumentsJson: parseJson(row.arguments_json, {}),
      status: row.status as ApprovalStatus,
      expiresAt: String(row.expires_at),
      reviewedAt: row.reviewed_at ? String(row.reviewed_at) : null,
    };
  }

  async updateApprovalStatus(
    approvalId: string,
    status: ApprovalStatus,
    reviewedAt: string
  ): Promise<void> {
    await this.db
      .prepare("UPDATE approval_requests SET status = ?, reviewed_at = ? WHERE id = ?")
      .bind(status, reviewedAt, approvalId)
      .run();
  }

  async createScheduledJob(job: ScheduledJob): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO scheduled_jobs (id, workflow_id, user_id, run_at, timezone, status, idempotency_key, input_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        job.id,
        job.workflowId,
        job.userId,
        job.runAt,
        job.timezone,
        job.status,
        job.idempotencyKey,
        job.inputJson ? JSON.stringify(job.inputJson) : null
      )
      .run();
  }

  async getScheduledJobByIdempotencyKey(idempotencyKey: string): Promise<ScheduledJob | null> {
    const row = await this.db
      .prepare(
        `SELECT id, workflow_id, user_id, run_at, timezone, status, idempotency_key, input_json
         FROM scheduled_jobs WHERE idempotency_key = ? LIMIT 1`
      )
      .bind(idempotencyKey)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      id: String(row.id),
      workflowId: String(row.workflow_id),
      userId: String(row.user_id),
      runAt: String(row.run_at),
      timezone: String(row.timezone),
      status: row.status as ScheduledJob["status"],
      idempotencyKey: String(row.idempotency_key),
      inputJson: row.input_json ? parseJson(row.input_json, undefined) : undefined,
    };
  }

  async markEventProcessed(eventId: string, processedAt: string): Promise<boolean> {
    const res = await this.db
      .prepare("INSERT OR IGNORE INTO event_dedup (event_id, processed_at) VALUES (?, ?)")
      .bind(eventId, processedAt)
      .run();
    return Number(res.meta?.changes ?? 0) > 0;
  }

  async upsertKnowledgeChunks(chunks: KnowledgeChunk[]): Promise<void> {
    const stmts = [];
    for (const chunk of chunks) {
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO knowledge_documents (id, url, title, section, content, keywords_json)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (id) DO UPDATE SET
               url = excluded.url,
               title = excluded.title,
               section = excluded.section,
               content = excluded.content,
               keywords_json = excluded.keywords_json`
          )
          .bind(
            chunk.id,
            chunk.url,
            chunk.title,
            chunk.section,
            chunk.content,
            JSON.stringify(chunk.keywords)
          )
      );
      stmts.push(this.db.prepare("DELETE FROM knowledge_fts WHERE id = ?").bind(chunk.id));
      stmts.push(
        this.db
          .prepare("INSERT INTO knowledge_fts (id, title, section, content) VALUES (?, ?, ?, ?)")
          .bind(chunk.id, chunk.title, chunk.section, chunk.content)
      );
    }
    if (stmts.length > 0) {
      await this.db.batch(stmts);
    }
  }

  async searchKnowledge(query: string, limit: number): Promise<KnowledgeSearchHit[]> {
    const tokens = tokenizeQuery(query);
    let rows: Record<string, unknown>[] = [];

    if (tokens.length > 0) {
      const ftsQuery = tokens.map((t) => `"${t}"`).join(" OR ");
      try {
        const res = await this.db
          .prepare(
            `SELECT d.id, d.url, d.title, d.section, d.content, d.keywords_json
             FROM knowledge_fts f
             INNER JOIN knowledge_documents d ON d.id = f.id
             WHERE knowledge_fts MATCH ?
             LIMIT ?`
          )
          .bind(ftsQuery, Math.max(limit * 3, 12))
          .all<Record<string, unknown>>();
        rows = res.results;
      } catch {
        rows = [];
      }
    }

    if (rows.length === 0) {
      const fallbackRes = await this.db
        .prepare("SELECT id, url, title, section, content, keywords_json FROM knowledge_documents LIMIT 200")
        .all<Record<string, unknown>>();
      rows = fallbackRes.results;
    }

    const chunks: KnowledgeChunk[] = rows.map((row) => ({
      id: String(row.id),
      url: String(row.url),
      title: String(row.title),
      section: String(row.section),
      content: String(row.content),
      keywords: parseJson<string[]>(row.keywords_json, []),
    }));

    return scoreKnowledgeChunks(chunks, query, limit);
  }
}

function mapUser(row: Record<string, unknown>): User {
  return {
    id: String(row.id),
    email: String(row.email),
    role: row.role as User["role"],
    createdAt: String(row.created_at),
    status: row.status as User["status"],
  };
}

function mapTask(row: Record<string, unknown>): Task {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    workflowId: String(row.workflow_id),
    status: row.status as ExecutionStatus,
    inputJson: parseJson(row.input_json, {}),
    resultJson: row.result_json ? parseJson(row.result_json, null) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapExecution(row: Record<string, unknown>): Execution {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    status: row.status as ExecutionStatus,
    currentStepId: row.current_step_id ? String(row.current_step_id) : null,
    attempt: Number(row.attempt ?? 1),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    errorJson: row.error_json ? parseJson(row.error_json, null) : null,
  };
}

function mapStepRun(row: Record<string, unknown>): StepRun {
  return {
    id: String(row.id),
    executionId: String(row.execution_id),
    stepId: String(row.step_id),
    status: row.status as StepRun["status"],
    inputJson: parseJson(row.input_json, {}),
    outputJson: row.output_json ? parseJson(row.output_json, null) : null,
    attempt: Number(row.attempt ?? 1),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
  };
}
