import { z } from "zod";
import type { Clock, ModelToolDeclaration, StorageAdapter } from "../contracts/ports.ts";
import type { ToolPermission } from "./policy-engine.ts";

export interface ToolExecutionContext {
  userId: string;
  visibility: "public" | "private";
  storage: StorageAdapter;
  clock: Clock;
}

export interface RegisteredTool<TInput = Record<string, unknown>, TOutput = unknown> {
  name: string;
  description: string;
  enabled: boolean;
  permission: ToolPermission;
  sideEffect: boolean;
  timeoutSeconds: number;
  idempotent: boolean;
  inputSchema: z.ZodType<TInput>;
  parametersJsonSchema: Record<string, unknown>;
  handler: (input: TInput, ctx: ToolExecutionContext) => Promise<TOutput>;
}

export class ToolValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolValidationError";
  }
}

export class ToolTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolTimeoutError";
  }
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool<any, any>>();

  register<TInput, TOutput>(tool: RegisteredTool<TInput, TOutput>): void {
    this.tools.set(tool.name, tool);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  listForVisibility(visibility: "public" | "private"): ModelToolDeclaration[] {
    const declarations: ModelToolDeclaration[] = [];
    for (const tool of this.tools.values()) {
      if (!tool.enabled) continue;
      if (visibility === "public" && (tool.sideEffect || tool.permission !== "read_public_data")) {
        continue;
      }
      declarations.push({
        name: tool.name,
        description: tool.description,
        parametersSchema: tool.parametersJsonSchema,
      });
    }
    return declarations;
  }

  async execute(
    name: string,
    rawInput: Record<string, unknown>,
    ctx: ToolExecutionContext
  ): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new ToolValidationError(`Unknown tool "${name}".`);
    }

    const parsed = tool.inputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]?.message ?? "Invalid tool input";
      throw new ToolValidationError(`Tool "${name}" input validation failed: ${issue}`);
    }

    const timeoutMs = Math.max(1000, tool.timeoutSeconds * 1000);
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      return await Promise.race([
        tool.handler(parsed.data, ctx),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new ToolTimeoutError(`Tool "${name}" timed out after ${tool.timeoutSeconds}s.`)),
            timeoutMs
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

/**
 * Creates the static v1 tool registry matching the blueprint specification.
 */
export function createDefaultToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();

  registry.register({
    name: "website_knowledge_search",
    description:
      "Search published Qryptex website pages, services, and FAQs for grounded information.",
    enabled: true,
    permission: "read_public_data",
    sideEffect: false,
    timeoutSeconds: 10,
    idempotent: true,
    inputSchema: z.object({
      query: z.string().trim().min(1).max(500),
      limit: z.number().int().min(1).max(8).optional().default(4),
    }),
    parametersJsonSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query for Qryptex public website knowledge" },
        limit: { type: "integer", description: "Maximum number of chunks to return (1-8)" },
      },
      required: ["query"],
    },
    handler: async (input, ctx) => {
      const hits = await ctx.storage.searchKnowledge(input.query, input.limit);
      return {
        count: hits.length,
        results: hits.map((h) => ({
          title: h.chunk.title,
          section: h.chunk.section,
          url: h.chunk.url,
          content: h.chunk.content,
          score: Number(h.score.toFixed(2)),
        })),
      };
    },
  });

  registry.register({
    name: "current_time",
    description: "Returns the current UTC timestamp from the runtime clock.",
    enabled: true,
    permission: "read_runtime_context",
    sideEffect: false,
    timeoutSeconds: 5,
    idempotent: true,
    inputSchema: z.object({}),
    parametersJsonSchema: {
      type: "object",
      properties: {},
    },
    handler: async (_input, ctx) => ({
      utcIso: ctx.clock.nowIso(),
      epochMs: ctx.clock.nowMs(),
    }),
  });

  return registry;
}
