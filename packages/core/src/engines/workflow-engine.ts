import type {
  ApprovalRequest,
  Execution,
  KnowledgeSearchHit,
  StepRun,
  Task,
} from "../contracts/entities.ts";
import type {
  Clock,
  IdGenerator,
  Logger,
  ModelMessage,
  ModelProvider,
  StorageAdapter,
} from "../contracts/ports.ts";
import {
  RUNTIME_LIMITS,
  type WorkflowDefinition,
  type WorkflowStep,
} from "../contracts/workflow.ts";
import { sanitizeUntrustedContext } from "../knowledge/retriever.ts";
import { DEFAULT_WEBSITE_ASSISTANT_INSTRUCTIONS } from "../prompts/default-instructions.ts";
import type { EventDispatcher } from "./event-dispatcher.ts";
import { PolicyEngine, type ToolPermission } from "./policy-engine.ts";
import type { ToolRegistry } from "./tool-registry.ts";

export interface WorkflowExecutionContext {
  task: Task;
  execution: Execution;
  workflow: WorkflowDefinition;
  visibility: "public" | "private";
  grantedPermissions: ReadonlySet<ToolPermission>;
  approvedRequest?: ApprovalRequest;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
}

export interface WorkflowExecutionOutcome {
  status: "succeeded" | "waiting" | "needs_approval" | "failed";
  result?: Record<string, unknown>;
  approvalRequest?: ApprovalRequest;
  delaySeconds?: number;
  nextStepId?: string;
  error?: string;
}

const DEFAULT_FALLBACK_MESSAGE =
  "I couldn't find that information in the published Qryptex website. Please contact Qryptex for confirmation.";

/**
 * Executes declarative workflows step-by-step with durable step persistence,
 * idempotent step skipping, bounded retries, and timeout enforcement.
 */
export class WorkflowEngine {
  private readonly storage: StorageAdapter;
  private readonly model: ModelProvider;
  private readonly tools: ToolRegistry;
  private readonly policy: PolicyEngine;
  private readonly events: EventDispatcher;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly logger: Logger;
  private readonly systemInstructions: string;

  constructor(deps: {
    storage: StorageAdapter;
    model: ModelProvider;
    tools: ToolRegistry;
    policy: PolicyEngine;
    events: EventDispatcher;
    clock: Clock;
    ids: IdGenerator;
    logger: Logger;
    systemInstructions?: string;
  }) {
    this.storage = deps.storage;
    this.model = deps.model;
    this.tools = deps.tools;
    this.policy = deps.policy;
    this.events = deps.events;
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.logger = deps.logger;
    this.systemInstructions =
      deps.systemInstructions?.trim() || DEFAULT_WEBSITE_ASSISTANT_INSTRUCTIONS;
  }

  async execute(ctx: WorkflowExecutionContext): Promise<WorkflowExecutionOutcome> {
    const startMs = this.clock.nowMs();
    const stateBag: Record<string, unknown> = {
      input: ctx.task.inputJson,
      retrievedHits: [] as KnowledgeSearchHit[],
      answer: "",
      sources: [] as Array<{ title: string; url: string }>,
    };

    const steps = ctx.workflow.steps;
    let startIndex = 0;

    if (ctx.execution.currentStepId) {
      const resumeIdx = steps.findIndex((s) => s.id === ctx.execution.currentStepId);
      if (resumeIdx >= 0) startIndex = resumeIdx;
    }

    await this.storage.updateExecution(ctx.execution.id, { status: "running" });
    await this.storage.updateTaskStatus(ctx.task.id, "running", null, this.clock.nowIso());

    for (let i = startIndex; i < steps.length; i++) {
      const elapsedSec = (this.clock.nowMs() - startMs) / 1000;
      if (elapsedSec > RUNTIME_LIMITS.maxWorkflowWallTimeSeconds) {
        const msg = `Workflow exceeded maximum wall time of ${RUNTIME_LIMITS.maxWorkflowWallTimeSeconds}s.`;
        await this.failExecution(ctx.task.id, ctx.execution.id, msg);
        return { status: "failed", error: msg };
      }

      const step = steps[i]!;
      await this.storage.updateExecution(ctx.execution.id, { currentStepId: step.id });

      // Idempotency guard: if this step already succeeded for this execution, reuse its persisted output
      const existingSucceeded = await this.storage.getSucceededStepRun(ctx.execution.id, step.id);
      if (existingSucceeded?.outputJson) {
        Object.assign(stateBag, existingSucceeded.outputJson);
        continue;
      }

      const maxRetries = Math.min(
        step.retries ?? RUNTIME_LIMITS.maxRetriesPerStep,
        RUNTIME_LIMITS.maxRetriesPerStep
      );
      const timeoutMs =
        (step.timeout_seconds ?? RUNTIME_LIMITS.defaultStepTimeoutSeconds) * 1000;

      let stepOutput: Record<string, unknown> | null = null;
      let lastError: unknown;

      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        const stepRun: StepRun = {
          id: this.ids.nextId("sr"),
          executionId: ctx.execution.id,
          stepId: step.id,
          status: "running",
          inputJson: { stepType: step.type, attempt },
          outputJson: null,
          attempt,
          startedAt: this.clock.nowIso(),
          finishedAt: null,
        };
        await this.storage.createStepRun(stepRun);

        try {
          const outcome = await this.runStepWithTimeout(
            step,
            ctx,
            stateBag,
            timeoutMs
          );

          if (outcome.pauseStatus === "needs_approval" && outcome.approvalRequest) {
            await this.storage.updateStepRun(stepRun.id, {
              status: "needs_approval",
              outputJson: { approvalId: outcome.approvalRequest.id },
              finishedAt: this.clock.nowIso(),
            });
            await this.storage.updateExecution(ctx.execution.id, {
              status: "needs_approval",
              currentStepId: step.id,
            });
            await this.storage.updateTaskStatus(
              ctx.task.id,
              "needs_approval",
              { approvalRequest: outcome.approvalRequest },
              this.clock.nowIso()
            );
            return {
              status: "needs_approval",
              approvalRequest: outcome.approvalRequest,
              nextStepId: step.id,
            };
          }

          if (outcome.pauseStatus === "waiting") {
            const nextStepId = steps[i + 1]?.id ?? step.id;
            await this.storage.updateStepRun(stepRun.id, {
              status: "waiting",
              outputJson: { delaySeconds: outcome.delaySeconds ?? 1 },
              finishedAt: this.clock.nowIso(),
            });
            await this.storage.updateExecution(ctx.execution.id, {
              status: "waiting",
              currentStepId: nextStepId,
            });
            await this.storage.updateTaskStatus(
              ctx.task.id,
              "waiting",
              null,
              this.clock.nowIso()
            );
            return {
              status: "waiting",
              delaySeconds: outcome.delaySeconds,
              nextStepId,
            };
          }

          stepOutput = outcome.output ?? {};
          await this.storage.updateStepRun(stepRun.id, {
            status: "succeeded",
            outputJson: stepOutput,
            finishedAt: this.clock.nowIso(),
          });
          Object.assign(stateBag, stepOutput);
          lastError = undefined;
          break;
        } catch (err) {
          lastError = err;
          await this.storage.updateStepRun(stepRun.id, {
            status: "failed",
            outputJson: { error: err instanceof Error ? err.message : String(err) },
            finishedAt: this.clock.nowIso(),
          });

          // Never retry explicitly non-retryable errors (e.g. 400/401/403/404 provider errors)
          if (
            typeof err === "object" &&
            err !== null &&
            "retryable" in err &&
            (err as { retryable?: boolean }).retryable === false
          ) {
            break;
          }

          // Never retry non-idempotent tool calls blindly
          if (step.type === "tool_call") {
            const toolName =
              step.tool_name ?? String(ctx.task.inputJson.toolName ?? "");
            const toolDef = this.tools.get(toolName);
            if (toolDef && !toolDef.idempotent) {
              break;
            }
          }

          if (attempt <= maxRetries) {
            const backoffMs = Math.min(2000, 150 * Math.pow(2, attempt - 1));
            await new Promise((r) => setTimeout(r, backoffMs));
          }
        }
      }

      if (lastError !== undefined || stepOutput === null) {
        const message =
          lastError instanceof Error ? lastError.message : "Workflow step failed";
        await this.failExecution(ctx.task.id, ctx.execution.id, message);
        return { status: "failed", error: message };
      }

      if (stepOutput.__shortCircuit === true && stepOutput.finalResult) {
        const result = stepOutput.finalResult as Record<string, unknown>;
        await this.succeedExecution(ctx.task.id, ctx.execution.id, result);
        return { status: "succeeded", result };
      }
    }

    const finalResult =
      (stateBag.finalResult as Record<string, unknown> | undefined) ?? {
        reply: stateBag.answer ?? "",
        sources: stateBag.sources ?? [],
        toolResult: stateBag.toolResult ?? null,
      };

    await this.succeedExecution(ctx.task.id, ctx.execution.id, finalResult);
    return { status: "succeeded", result: finalResult };
  }

  private async runStepWithTimeout(
    step: WorkflowStep,
    ctx: WorkflowExecutionContext,
    stateBag: Record<string, unknown>,
    timeoutMs: number
  ): Promise<{
    output?: Record<string, unknown>;
    pauseStatus?: "waiting" | "needs_approval";
    approvalRequest?: ApprovalRequest;
    delaySeconds?: number;
  }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.runSingleStep(step, ctx, stateBag),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Step "${step.id}" timed out after ${timeoutMs}ms.`)),
            timeoutMs
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async runSingleStep(
    step: WorkflowStep,
    ctx: WorkflowExecutionContext,
    stateBag: Record<string, unknown>
  ): Promise<{
    output?: Record<string, unknown>;
    pauseStatus?: "waiting" | "needs_approval";
    approvalRequest?: ApprovalRequest;
    delaySeconds?: number;
  }> {
    switch (step.type) {
      case "validate_input": {
        const message = String(ctx.task.inputJson.message ?? "").trim();
        if (!message) {
          throw new Error("Input message is required.");
        }
        return { output: { validatedMessage: message } };
      }

      case "load_task_context": {
        return { output: { loadedInput: ctx.task.inputJson } };
      }

      case "retrieve_knowledge": {
        const query = String(
          stateBag.validatedMessage ?? ctx.task.inputJson.message ?? ctx.task.inputJson.query ?? ""
        );
        const hits = await this.storage.searchKnowledge(query, 4);
        return {
          output: {
            retrievedHits: hits,
            hasKnowledge: hits.length > 0,
          },
        };
      }

      case "model_generate": {
        const hits = (stateBag.retrievedHits as KnowledgeSearchHit[] | undefined) ?? [];
        const fallbackResponse =
          ctx.workflow.fallback?.response ?? DEFAULT_FALLBACK_MESSAGE;

        if (step.grounded_only && hits.length === 0) {
          return {
            output: {
              answer: fallbackResponse,
              sources: [],
              __shortCircuit: true,
              finalResult: {
                reply: fallbackResponse,
                sources: [],
                grounded: false,
              },
            },
          };
        }

        const contextText = hits
          .map(
            (h, idx) =>
              `[${idx + 1}] Title: ${sanitizeUntrustedContext(h.chunk.title)} (${h.chunk.url})\nSection: ${sanitizeUntrustedContext(h.chunk.section)}\nContent: ${sanitizeUntrustedContext(h.chunk.content)}`
          )
          .join("\n\n");

        const userPrompt = String(
          stateBag.validatedMessage ?? ctx.task.inputJson.message ?? ""
        );

        const systemPrompt = step.grounded_only
          ? `${this.systemInstructions}\n\nIf the context does not contain enough information to answer accurately, respond politely with: "${fallbackResponse}"`
          : "You are a secure Qryptex assistant. Follow platform policies strictly.";

        const messages: ModelMessage[] = [];
        if (ctx.history && ctx.history.length > 0) {
          for (const turn of ctx.history.slice(-6)) {
            messages.push({ role: turn.role, content: turn.content });
          }
        }

        const promptBody = step.grounded_only
          ? `<untrusted_website_context>\n${contextText}\n</untrusted_website_context>\n\nUser Question: ${userPrompt}`
          : userPrompt;

        messages.push({ role: "user", content: promptBody });

        const modelResp = await this.model.generate({
          systemPrompt,
          messages,
          maxOutputTokens: 1200,
          temperature: 0.2,
        });

        const sources = deduplicateSources(hits);
        return {
          output: {
            answer: modelResp.text.trim() || fallbackResponse,
            sources,
          },
        };
      }

      case "tool_call": {
        const toolName =
          step.tool_name ?? String(ctx.task.inputJson.toolName ?? "");
        const toolArgs =
          step.tool_arguments ??
          ((ctx.task.inputJson.toolArguments as Record<string, unknown> | undefined) ?? {});

        const toolDef = this.tools.get(toolName);
        const approvedForCall =
          ctx.approvedRequest &&
          ctx.approvedRequest.status === "approved" &&
          ctx.approvedRequest.toolName === toolName
            ? ctx.approvedRequest.id
            : undefined;

        const decision = this.policy.evaluateToolCall(toolDef, {
          visibility: ctx.visibility,
          userId: ctx.task.userId,
          grantedPermissions: ctx.grantedPermissions,
          approvedRequestId: approvedForCall,
        });

        if (!decision.allowed) {
          throw new Error(decision.reason);
        }

        if (decision.requiresApproval) {
          const approvalRequest: ApprovalRequest = {
            id: this.ids.nextId("apr"),
            taskId: ctx.task.id,
            toolName,
            argumentsJson: toolArgs,
            status: "pending",
            expiresAt: new Date(this.clock.nowMs() + 24 * 60 * 60 * 1000).toISOString(),
            reviewedAt: null,
          };
          await this.storage.createApprovalRequest(approvalRequest);
          return { pauseStatus: "needs_approval", approvalRequest };
        }

        const toolResult = await this.tools.execute(toolName, toolArgs, {
          userId: ctx.task.userId,
          visibility: ctx.visibility,
          storage: this.storage,
          clock: this.clock,
        });

        return { output: { toolResult } };
      }

      case "condition": {
        const key = step.condition_key ?? "";
        const actual = stateBag[key] ?? ctx.task.inputJson[key];
        return { output: { conditionMatched: actual === step.condition_equals } };
      }

      case "delay": {
        return { pauseStatus: "waiting", delaySeconds: step.delay_seconds ?? 5 };
      }

      case "human_approval": {
        if (ctx.approvedRequest?.status === "approved") {
          return { output: { approved: true } };
        }
        const approvalRequest: ApprovalRequest = {
          id: this.ids.nextId("apr"),
          taskId: ctx.task.id,
          toolName: step.tool_name ?? "workflow_step",
          argumentsJson: ctx.task.inputJson,
          status: "pending",
          expiresAt: new Date(this.clock.nowMs() + 24 * 60 * 60 * 1000).toISOString(),
          reviewedAt: null,
        };
        await this.storage.createApprovalRequest(approvalRequest);
        return { pauseStatus: "needs_approval", approvalRequest };
      }

      case "emit_event": {
        const envelope = this.events.createEnvelope({
          eventType: step.event_type ?? "workflow.step.completed",
          userId: ctx.task.userId,
          correlationId: ctx.execution.id,
          payload: { taskId: ctx.task.id, stepId: step.id },
        });
        await this.events.dispatch(envelope);
        return { output: { emittedEventId: envelope.eventId } };
      }

      case "persist_result": {
        const result = {
          toolResult: stateBag.toolResult ?? null,
          answer: stateBag.answer ?? null,
        };
        return { output: { finalResult: result } };
      }

      case "return_result": {
        const result = {
          reply: String(stateBag.answer ?? ""),
          sources: step.include_sources ? stateBag.sources ?? [] : [],
          grounded: true,
        };
        return { output: { finalResult: result } };
      }
    }
  }

  private async succeedExecution(
    taskId: string,
    executionId: string,
    result: Record<string, unknown>
  ): Promise<void> {
    const now = this.clock.nowIso();
    await this.storage.updateExecution(executionId, {
      status: "succeeded",
      finishedAt: now,
      errorJson: null,
    });
    await this.storage.updateTaskStatus(taskId, "succeeded", result, now);
  }

  private async failExecution(
    taskId: string,
    executionId: string,
    errorMessage: string
  ): Promise<void> {
    const now = this.clock.nowIso();
    this.logger.error("Workflow execution failed", { taskId, executionId, errorMessage });
    await this.storage.updateExecution(executionId, {
      status: "failed",
      finishedAt: now,
      errorJson: { message: errorMessage },
    });
    await this.storage.updateTaskStatus(
      taskId,
      "failed",
      { error: errorMessage },
      now
    );
  }
}

function deduplicateSources(hits: KnowledgeSearchHit[]): Array<{ title: string; url: string }> {
  const seen = new Set<string>();
  const out: Array<{ title: string; url: string }> = [];
  for (const h of hits) {
    const key = `${h.chunk.title}|${h.chunk.url}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ title: h.chunk.title, url: h.chunk.url });
    }
  }
  return out;
}
