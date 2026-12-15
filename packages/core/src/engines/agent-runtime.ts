import { z } from "zod";
import type { ApprovalRequest } from "../contracts/entities.ts";
import type {
  Clock,
  IdGenerator,
  Logger,
  ModelMessage,
  ModelProvider,
  StorageAdapter,
} from "../contracts/ports.ts";
import { RUNTIME_LIMITS } from "../contracts/workflow.ts";
import { PolicyEngine, type ToolPermission } from "./policy-engine.ts";
import type { ToolRegistry } from "./tool-registry.ts";

const ModelToolCallSchema = z.object({
  name: z.string().trim().min(1).max(64),
  arguments: z.record(z.string(), z.unknown()).default({}),
});

const ModelOutputSchema = z.object({
  text: z.string(),
  toolCalls: z.array(ModelToolCallSchema).default([]),
});

export interface AgentRunInput {
  taskId: string;
  userId: string;
  visibility: "public" | "private";
  systemPrompt: string;
  initialMessages: ModelMessage[];
  grantedPermissions: ReadonlySet<ToolPermission>;
  approvedRequest?: ApprovalRequest;
}

export type AgentRunResult =
  | {
      status: "completed";
      text: string;
      turnsUsed: number;
      toolCallsExecuted: number;
    }
  | {
      status: "needs_approval";
      approvalRequest: ApprovalRequest;
      reason: string;
    };

function trimContextMessages(messages: ModelMessage[], maxChars: number): ModelMessage[] {
  const result: ModelMessage[] = [];
  let total = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (total + msg.content.length > maxChars && result.length > 0) {
      break;
    }
    total += msg.content.length;
    result.unshift(msg);
  }
  return result;
}

/**
 * Bounded tool-calling agent loop enforcing turn limits, tool call limits,
 * context size limits, schema validation, and PolicyEngine authorization.
 */
export class AgentRuntime {
  private readonly model: ModelProvider;
  private readonly tools: ToolRegistry;
  private readonly policy: PolicyEngine;
  private readonly storage: StorageAdapter;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly logger: Logger;

  constructor(deps: {
    model: ModelProvider;
    tools: ToolRegistry;
    policy: PolicyEngine;
    storage: StorageAdapter;
    clock: Clock;
    ids: IdGenerator;
    logger: Logger;
  }) {
    this.model = deps.model;
    this.tools = deps.tools;
    this.policy = deps.policy;
    this.storage = deps.storage;
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.logger = deps.logger;
  }

  async run(input: AgentRunInput): Promise<AgentRunResult> {
    const conversation: ModelMessage[] = [...input.initialMessages];
    const availableTools = this.tools.listForVisibility(input.visibility);

    let turnsUsed = 0;
    let toolCallsExecuted = 0;

    while (turnsUsed < RUNTIME_LIMITS.maxModelTurnsPerTask) {
      turnsUsed += 1;

      const boundedMessages = trimContextMessages(
        conversation,
        RUNTIME_LIMITS.maxContextChars
      );

      const rawResponse = await this.model.generate({
        systemPrompt: input.systemPrompt,
        messages: boundedMessages,
        tools: availableTools,
        maxOutputTokens: 1200,
        temperature: 0.2,
      });

      const validated = ModelOutputSchema.safeParse({
        text: rawResponse.text ?? "",
        toolCalls: rawResponse.toolCalls ?? [],
      });

      if (!validated.success) {
        throw new Error("Model output failed schema validation.");
      }

      const { text, toolCalls } = validated.data;

      if (toolCalls.length === 0) {
        return {
          status: "completed",
          text: text.trim(),
          turnsUsed,
          toolCallsExecuted,
        };
      }

      for (const call of toolCalls) {
        if (toolCallsExecuted >= RUNTIME_LIMITS.maxToolCallsPerTask) {
          throw new Error("Exceeded maximum tool calls per task.");
        }

        const toolDef = this.tools.get(call.name);
        const approvedForCall =
          input.approvedRequest &&
          input.approvedRequest.status === "approved" &&
          input.approvedRequest.toolName === call.name
            ? input.approvedRequest.id
            : undefined;

        const decision = this.policy.evaluateToolCall(toolDef, {
          visibility: input.visibility,
          userId: input.userId,
          grantedPermissions: input.grantedPermissions,
          approvedRequestId: approvedForCall,
        });

        if (!decision.allowed) {
          this.logger.warn("PolicyEngine denied tool call", {
            taskId: input.taskId,
            toolName: call.name,
            reason: decision.reason,
          });
          conversation.push({
            role: "tool",
            toolName: call.name,
            content: JSON.stringify({ error: decision.reason }),
          });
          continue;
        }

        if (decision.requiresApproval) {
          const expiresAt = new Date(this.clock.nowMs() + 24 * 60 * 60 * 1000).toISOString();
          const approvalRequest: ApprovalRequest = {
            id: this.ids.nextId("apr"),
            taskId: input.taskId,
            toolName: call.name,
            argumentsJson: call.arguments,
            status: "pending",
            expiresAt,
            reviewedAt: null,
          };
          await this.storage.createApprovalRequest(approvalRequest);
          return {
            status: "needs_approval",
            approvalRequest,
            reason: decision.reason,
          };
        }

        toolCallsExecuted += 1;
        const output = await this.tools.execute(call.name, call.arguments, {
          userId: input.userId,
          visibility: input.visibility,
          storage: this.storage,
          clock: this.clock,
        });

        conversation.push({
          role: "tool",
          toolName: call.name,
          content: JSON.stringify(output),
        });
      }
    }

    throw new Error("Exceeded maximum model turns per task.");
  }
}
