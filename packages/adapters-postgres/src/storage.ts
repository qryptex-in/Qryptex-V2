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
import { scoreKnowledgeChunks } from "../../core/src/knowledge/retriever.ts";
import { withTransaction, type PgPoolLike } from "./sql-client.ts";

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  return String(val ?? "");
}

function toNullableIso(val: unknown): string | null {
  if (val == null) return null;
  return toIso(val);
}

export class PostgresStorageAdapter implements StorageAdapter {
  private readonly pool: PgPoolLike;

  constructor(pool: PgPoolLike) {
    this.pool = pool;
  }

  async countUsers(): Promise<number> {
    const res = await this.pool.query<{ cnt: string }>("SELECT COUNT(*)::text AS cnt FROM users");
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async getUserById(userId: string): Promise<User | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT id, email, role, created_at, status FROM users WHERE id = $1 LIMIT 1",
      [userId]
    );
    const row = res.rows[0];
    return row ? mapUser(row) : null;
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT id, email, role, created_at, status FROM users WHERE email = $1 LIMIT 1",
      [email.trim().toLowerCase()]
    );
    const row = res.rows[0];
    return row ? mapUser(row) : null;
  }

  async createUser(user: User): Promise<void> {
    await this.pool.query(
      `INSERT INTO users (id, email, role, created_at, status)
       VALUES ($1, $2, $3, $4::timestamptz, $5)`,
      [user.id, user.email, user.role, user.createdAt, user.status]
    );
  }

  async createTaskAndExecution(task: Task, execution: Execution): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO tasks (id, user_id, workflow_id, status, input_json, result_json, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::timestamptz, $8::timestamptz)`,
        [
          task.id,
          task.userId,
          task.workflowId,
          task.status,
          JSON.stringify(task.inputJson),
          task.resultJson ? JSON.stringify(task.resultJson) : null,
          task.createdAt,
          task.updatedAt,
        ]
      );

      await client.query(
        `INSERT INTO executions (id, task_id, status, current_step_id, attempt, started_at, finished_at, error_json)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8::jsonb)`,
        [
          execution.id,
          execution.taskId,
          execution.status,
          execution.currentStepId,
          execution.attempt,
          execution.startedAt,
          execution.finishedAt,
          execution.errorJson ? JSON.stringify(execution.errorJson) : null,
        ]
      );
    });
  }

  async getTaskByIdForUser(taskId: string, userId: string): Promise<Task | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, user_id, workflow_id, status, input_json, result_json, created_at, updated_at
       FROM tasks WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [taskId, userId]
    );
    const row = res.rows[0];
    return row ? mapTask(row) : null;
  }

  async getTaskByIdInternal(taskId: string): Promise<Task | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, user_id, workflow_id, status, input_json, result_json, created_at, updated_at
       FROM tasks WHERE id = $1 LIMIT 1`,
      [taskId]
    );
    const row = res.rows[0];
    return row ? mapTask(row) : null;
  }

  async countActiveTasksForUser(userId: string): Promise<number> {
    const res = await this.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM tasks
       WHERE user_id = $1 AND status IN ('accepted', 'queued', 'running', 'waiting', 'needs_approval')`,
      [userId]
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  async updateTaskStatus(
    taskId: string,
    status: ExecutionStatus,
    resultJson: Record<string, unknown> | null,
    updatedAt: string
  ): Promise<void> {
    await this.pool.query(
      `UPDATE tasks
       SET status = $2,
           result_json = COALESCE($3::jsonb, result_json),
           updated_at = $4::timestamptz
       WHERE id = $1`,
      [taskId, status, resultJson ? JSON.stringify(resultJson) : null, updatedAt]
    );
  }

  async getExecutionById(executionId: string): Promise<Execution | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, task_id, status, current_step_id, attempt, started_at, finished_at, error_json
       FROM executions WHERE id = $1 LIMIT 1`,
      [executionId]
    );
    const row = res.rows[0];
    return row ? mapExecution(row) : null;
  }

  async getLatestExecutionForTask(taskId: string): Promise<Execution | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, task_id, status, current_step_id, attempt, started_at, finished_at, error_json
       FROM executions WHERE task_id = $1 ORDER BY started_at DESC LIMIT 1`,
      [taskId]
    );
    const row = res.rows[0];
    return row ? mapExecution(row) : null;
  }

  async updateExecution(
    executionId: string,
    patch: Partial<Pick<Execution, "status" | "currentStepId" | "attempt" | "finishedAt" | "errorJson">>
  ): Promise<void> {
    await this.pool.query(
      `UPDATE executions
       SET status = COALESCE($2, status),
           current_step_id = COALESCE($3, current_step_id),
           attempt = COALESCE($4, attempt),
           finished_at = COALESCE($5::timestamptz, finished_at),
           error_json = CASE WHEN $6::boolean THEN $7::jsonb ELSE error_json END
       WHERE id = $1`,
      [
        executionId,
        patch.status ?? null,
        patch.currentStepId ?? null,
        patch.attempt ?? null,
        patch.finishedAt ?? null,
        patch.errorJson !== undefined,
        patch.errorJson ? JSON.stringify(patch.errorJson) : null,
      ]
    );
  }

  async createStepRun(stepRun: StepRun): Promise<void> {
    await this.pool.query(
      `INSERT INTO step_runs (id, execution_id, step_id, status, input_json, output_json, attempt, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8::timestamptz, $9::timestamptz)`,
      [
        stepRun.id,
        stepRun.executionId,
        stepRun.stepId,
        stepRun.status,
        JSON.stringify(stepRun.inputJson),
        stepRun.outputJson ? JSON.stringify(stepRun.outputJson) : null,
        stepRun.attempt,
        stepRun.startedAt,
        stepRun.finishedAt,
      ]
    );
  }

  async updateStepRun(
    stepRunId: string,
    patch: Partial<Pick<StepRun, "status" | "outputJson" | "finishedAt">>
  ): Promise<void> {
    await this.pool.query(
      `UPDATE step_runs
       SET status = COALESCE($2, status),
           output_json = COALESCE($3::jsonb, output_json),
           finished_at = COALESCE($4::timestamptz, finished_at)
       WHERE id = $1`,
      [
        stepRunId,
        patch.status ?? null,
        patch.outputJson ? JSON.stringify(patch.outputJson) : null,
        patch.finishedAt ?? null,
      ]
    );
  }

  async getSucceededStepRun(executionId: string, stepId: string): Promise<StepRun | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, execution_id, step_id, status, input_json, output_json, attempt, started_at, finished_at
       FROM step_runs
       WHERE execution_id = $1 AND step_id = $2 AND status = 'succeeded'
       LIMIT 1`,
      [executionId, stepId]
    );
    const row = res.rows[0];
    return row ? mapStepRun(row) : null;
  }

  async listStepRuns(executionId: string): Promise<StepRun[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, execution_id, step_id, status, input_json, output_json, attempt, started_at, finished_at
       FROM step_runs WHERE execution_id = $1 ORDER BY started_at ASC`,
      [executionId]
    );
    return res.rows.map(mapStepRun);
  }

  async saveWorkflowDefinition(record: WorkflowDefinitionRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO workflow_definitions (id, version, definition_json, enabled, created_at)
       VALUES ($1, $2, $3::jsonb, $4, $5::timestamptz)
       ON CONFLICT (id) DO UPDATE SET
         version = EXCLUDED.version,
         definition_json = EXCLUDED.definition_json,
         enabled = EXCLUDED.enabled`,
      [
        record.id,
        record.version,
        JSON.stringify(record.definitionJson),
        record.enabled,
        record.createdAt,
      ]
    );
  }

  async getWorkflowDefinition(workflowId: string): Promise<WorkflowDefinitionRecord | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, version, definition_json, enabled, created_at
       FROM workflow_definitions WHERE id = $1 LIMIT 1`,
      [workflowId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      version: String(row.version),
      definitionJson: row.definition_json as Record<string, unknown>,
      enabled: Boolean(row.enabled),
      createdAt: toIso(row.created_at),
    };
  }

  async upsertSession(session: ConversationSession): Promise<void> {
    await this.pool.query(
      `INSERT INTO conversation_sessions (id, user_id, created_at, expires_at)
       VALUES ($1, $2, $3::timestamptz, $4::timestamptz)
       ON CONFLICT (id) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
      [session.id, session.userId, session.createdAt, session.expiresAt]
    );
  }

  async getSessionForUser(sessionId: string, userId: string): Promise<ConversationSession | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, user_id, created_at, expires_at
       FROM conversation_sessions WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [sessionId, userId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      userId: String(row.user_id),
      createdAt: toIso(row.created_at),
      expiresAt: toIso(row.expires_at),
    };
  }

  async appendMessage(message: ConversationMessage): Promise<void> {
    await this.pool.query(
      `INSERT INTO conversation_messages (id, session_id, role, content, created_at)
       VALUES ($1, $2, $3, $4, $5::timestamptz)`,
      [message.id, message.sessionId, message.role, message.content, message.createdAt]
    );
  }

  async listSessionMessages(
    sessionId: string,
    userId: string,
    limit: number
  ): Promise<ConversationMessage[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT m.id, m.session_id, m.role, m.content, m.created_at
       FROM conversation_messages m
       INNER JOIN conversation_sessions s ON s.id = m.session_id
       WHERE m.session_id = $1 AND s.user_id = $2
       ORDER BY m.created_at DESC
       LIMIT $3`,
      [sessionId, userId, limit]
    );
    return res.rows.reverse().map((row) => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      role: row.role as ConversationMessage["role"],
      content: String(row.content),
      createdAt: toIso(row.created_at),
    }));
  }

  async purgeExpiredSessions(nowIso: string): Promise<number> {
    const res = await this.pool.query(
      "DELETE FROM conversation_sessions WHERE expires_at <= $1::timestamptz",
      [nowIso]
    );
    return res.rowCount ?? 0;
  }

  async createApprovalRequest(approval: ApprovalRequest): Promise<void> {
    await this.pool.query(
      `INSERT INTO approval_requests (id, task_id, tool_name, arguments_json, status, expires_at, reviewed_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6::timestamptz, $7::timestamptz)`,
      [
        approval.id,
        approval.taskId,
        approval.toolName,
        JSON.stringify(approval.argumentsJson),
        approval.status,
        approval.expiresAt,
        approval.reviewedAt,
      ]
    );
  }

  async getApprovalRequest(approvalId: string): Promise<ApprovalRequest | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, task_id, tool_name, arguments_json, status, expires_at, reviewed_at
       FROM approval_requests WHERE id = $1 LIMIT 1`,
      [approvalId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      toolName: String(row.tool_name),
      argumentsJson: row.arguments_json as Record<string, unknown>,
      status: row.status as ApprovalStatus,
      expiresAt: toIso(row.expires_at),
      reviewedAt: toNullableIso(row.reviewed_at),
    };
  }

  async updateApprovalStatus(
    approvalId: string,
    status: ApprovalStatus,
    reviewedAt: string
  ): Promise<void> {
    await this.pool.query(
      `UPDATE approval_requests SET status = $2, reviewed_at = $3::timestamptz WHERE id = $1`,
      [approvalId, status, reviewedAt]
    );
  }

  async createScheduledJob(job: ScheduledJob): Promise<void> {
    await this.pool.query(
      `INSERT INTO scheduled_jobs (id, workflow_id, user_id, run_at, timezone, status, idempotency_key, input_json)
       VALUES ($1, $2, $3, $4::timestamptz, $5, $6, $7, $8::jsonb)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        job.id,
        job.workflowId,
        job.userId,
        job.runAt,
        job.timezone,
        job.status,
        job.idempotencyKey,
        job.inputJson ? JSON.stringify(job.inputJson) : null,
      ]
    );
  }

  async getScheduledJobByIdempotencyKey(idempotencyKey: string): Promise<ScheduledJob | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT id, workflow_id, user_id, run_at, timezone, status, idempotency_key, input_json
       FROM scheduled_jobs WHERE idempotency_key = $1 LIMIT 1`,
      [idempotencyKey]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      workflowId: String(row.workflow_id),
      userId: String(row.user_id),
      runAt: toIso(row.run_at),
      timezone: String(row.timezone),
      status: row.status as ScheduledJob["status"],
      idempotencyKey: String(row.idempotency_key),
      inputJson: (row.input_json as Record<string, unknown> | null) ?? undefined,
    };
  }

  async markEventProcessed(eventId: string, processedAt: string): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO event_dedup (event_id, processed_at)
       VALUES ($1, $2::timestamptz)
       ON CONFLICT (event_id) DO NOTHING`,
      [eventId, processedAt]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async upsertKnowledgeChunks(chunks: KnowledgeChunk[]): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      for (const chunk of chunks) {
        await client.query(
          `INSERT INTO knowledge_documents (id, url, title, section, content, keywords_json)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)
           ON CONFLICT (id) DO UPDATE SET
             url = EXCLUDED.url,
             title = EXCLUDED.title,
             section = EXCLUDED.section,
             content = EXCLUDED.content,
             keywords_json = EXCLUDED.keywords_json`,
          [
            chunk.id,
            chunk.url,
            chunk.title,
            chunk.section,
            chunk.content,
            JSON.stringify(chunk.keywords),
          ]
        );
      }
    });
  }

  async searchKnowledge(query: string, limit: number): Promise<KnowledgeSearchHit[]> {
    // Retrieve candidate rows via PostgreSQL full-text search, then score consistently with core BM25
    const tsvRes = await this.pool.query<Record<string, unknown>>(
      `SELECT id, url, title, section, content, keywords_json
       FROM knowledge_documents
       WHERE search_tsv @@ websearch_to_tsquery('english', $1)
       LIMIT $2`,
      [query, Math.max(limit * 3, 12)]
    );

    const rows =
      tsvRes.rows.length > 0
        ? tsvRes.rows
        : (
            await this.pool.query<Record<string, unknown>>(
              `SELECT id, url, title, section, content, keywords_json FROM knowledge_documents LIMIT 200`
            )
          ).rows;

    const chunks: KnowledgeChunk[] = rows.map((row) => ({
      id: String(row.id),
      url: String(row.url),
      title: String(row.title),
      section: String(row.section),
      content: String(row.content),
      keywords: Array.isArray(row.keywords_json) ? (row.keywords_json as string[]) : [],
    }));

    return scoreKnowledgeChunks(chunks, query, limit);
  }
}

function mapUser(row: Record<string, unknown>): User {
  return {
    id: String(row.id),
    email: String(row.email),
    role: row.role as User["role"],
    createdAt: toIso(row.created_at),
    status: row.status as User["status"],
  };
}

function mapTask(row: Record<string, unknown>): Task {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    workflowId: String(row.workflow_id),
    status: row.status as ExecutionStatus,
    inputJson: row.input_json as Record<string, unknown>,
    resultJson: (row.result_json as Record<string, unknown> | null) ?? null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapExecution(row: Record<string, unknown>): Execution {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    status: row.status as ExecutionStatus,
    currentStepId: row.current_step_id ? String(row.current_step_id) : null,
    attempt: Number(row.attempt ?? 1),
    startedAt: toIso(row.started_at),
    finishedAt: toNullableIso(row.finished_at),
    errorJson: (row.error_json as Record<string, unknown> | null) ?? null,
  };
}

function mapStepRun(row: Record<string, unknown>): StepRun {
  return {
    id: String(row.id),
    executionId: String(row.execution_id),
    stepId: String(row.step_id),
    status: row.status as StepRun["status"],
    inputJson: row.input_json as Record<string, unknown>,
    outputJson: (row.output_json as Record<string, unknown> | null) ?? null,
    attempt: Number(row.attempt ?? 1),
    startedAt: toIso(row.started_at),
    finishedAt: toNullableIso(row.finished_at),
  };
}
