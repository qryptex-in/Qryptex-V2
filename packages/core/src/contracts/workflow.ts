import { z } from "zod";

export const RUNTIME_LIMITS = {
  maxInitialUsers: 5,
  defaultMaxConcurrentAgentSlots: 4,
  maxConcurrentTasksPerUser: 3,
  maxStepsPerWorkflow: 20,
  maxRetriesPerStep: 3,
  defaultStepTimeoutSeconds: 20,
  maxWorkflowWallTimeSeconds: 300,
  maxModelTurnsPerTask: 5,
  maxToolCallsPerTask: 8,
  maxContextChars: 24_000,
  maxRequestBodyBytes: 32_768,
  memoryRetentionDays: 30,
  defaultLeaseTtlMs: 30_000,
} as const;

export const WorkflowStepTypeSchema = z.enum([
  "validate_input",
  "load_task_context",
  "retrieve_knowledge",
  "model_generate",
  "tool_call",
  "condition",
  "delay",
  "human_approval",
  "emit_event",
  "persist_result",
  "return_result",
]);

export type WorkflowStepType = z.infer<typeof WorkflowStepTypeSchema>;

export const WorkflowStepSchema = z.object({
  id: z.string().trim().min(1).max(64),
  type: WorkflowStepTypeSchema,
  source: z.string().trim().max(128).optional(),
  provider: z.string().trim().max(64).optional(),
  grounded_only: z.boolean().optional(),
  include_sources: z.boolean().optional(),
  tool_name: z.string().trim().max(64).optional(),
  tool_arguments: z.record(z.string(), z.unknown()).optional(),
  requires_policy_check: z.boolean().optional(),
  delay_seconds: z.number().int().min(1).max(3600).optional(),
  event_type: z.string().trim().max(128).optional(),
  condition_key: z.string().trim().max(128).optional(),
  condition_equals: z.unknown().optional(),
  retries: z.number().int().min(0).max(RUNTIME_LIMITS.maxRetriesPerStep).optional(),
  timeout_seconds: z.number().int().min(1).max(120).optional(),
});

export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export const WorkflowDefinitionSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(200),
    version: z.string().trim().min(1).max(32).default("1.0.0"),
    visibility: z.enum(["public", "private"]).default("private"),
    trigger: z.object({
      type: z.enum(["http", "schedule", "manual", "event"]),
      path: z.string().trim().optional(),
    }),
    steps: z.array(WorkflowStepSchema).min(1).max(RUNTIME_LIMITS.maxStepsPerWorkflow),
    fallback: z
      .object({
        when: z.literal("no_relevant_knowledge"),
        response: z.string().trim().min(1),
      })
      .optional(),
  })
  .superRefine((def, ctx) => {
    const seenIds = new Set<string>();
    for (const step of def.steps) {
      if (seenIds.has(step.id)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate workflow step id: ${step.id}`,
        });
      }
      seenIds.add(step.id);
    }
  });

export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

export const ChatQueryRequestSchema = z.object({
  message: z.string().trim().min(1, "Message is required").max(2000, "Message exceeds 2000 characters"),
  sessionId: z.string().trim().min(1).max(128).optional(),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().trim().min(1).max(4000),
      })
    )
    .max(12)
    .optional()
    .default([]),
  metadata: z
    .object({
      page: z.string().max(256).optional(),
    })
    .optional(),
});

export type ChatQueryRequest = z.infer<typeof ChatQueryRequestSchema>;

export const SubmitTaskRequestSchema = z.object({
  workflowId: z.string().trim().min(1).max(128),
  input: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  runAt: z.string().datetime().optional(),
  timezone: z.string().trim().max(64).optional(),
});

export type SubmitTaskRequest = z.infer<typeof SubmitTaskRequestSchema>;
