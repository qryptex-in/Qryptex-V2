export type UserRole = "admin" | "user";
export type UserStatus = "active" | "disabled";

export type ExecutionStatus =
  | "accepted"
  | "queued"
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "needs_approval";

export type StepRunStatus =
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "needs_approval";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired";
export type ScheduledJobStatus = "scheduled" | "running" | "completed" | "failed" | "cancelled";

export interface User {
  id: string;
  email: string;
  role: UserRole;
  createdAt: string;
  status: UserStatus;
}

export interface Task {
  id: string;
  userId: string;
  workflowId: string;
  status: ExecutionStatus;
  inputJson: Record<string, unknown>;
  resultJson: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface Execution {
  id: string;
  taskId: string;
  status: ExecutionStatus;
  currentStepId: string | null;
  attempt: number;
  startedAt: string;
  finishedAt: string | null;
  errorJson: Record<string, unknown> | null;
}

export interface StepRun {
  id: string;
  executionId: string;
  stepId: string;
  status: StepRunStatus;
  inputJson: Record<string, unknown>;
  outputJson: Record<string, unknown> | null;
  attempt: number;
  startedAt: string;
  finishedAt: string | null;
}

export interface WorkflowDefinitionRecord {
  id: string;
  version: string;
  definitionJson: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
}

export interface ConversationSession {
  id: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
}

export interface ConversationMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: string;
}

export interface ApprovalRequest {
  id: string;
  taskId: string;
  toolName: string;
  argumentsJson: Record<string, unknown>;
  status: ApprovalStatus;
  expiresAt: string;
  reviewedAt: string | null;
}

export interface ScheduledJob {
  id: string;
  workflowId: string;
  userId: string;
  runAt: string;
  timezone: string;
  status: ScheduledJobStatus;
  idempotencyKey: string;
  inputJson?: Record<string, unknown>;
}

export interface EventEnvelope<TPayload = Record<string, unknown>> {
  eventId: string;
  eventType: string;
  occurredAt: string;
  tenantId: string;
  userId: string;
  correlationId: string;
  payload: TPayload;
}

export interface KnowledgeChunk {
  id: string;
  url: string;
  title: string;
  section: string;
  content: string;
  keywords: string[];
}

export interface KnowledgeSearchHit {
  chunk: KnowledgeChunk;
  score: number;
}
