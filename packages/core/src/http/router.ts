import { z } from "zod";
import type { RateLimiter, SecretProvider } from "../contracts/ports.ts";
import {
  ChatQueryRequestSchema,
  RUNTIME_LIMITS,
  SubmitTaskRequestSchema,
} from "../contracts/workflow.ts";
import {
  AgentOccupiedError,
  type Orchestrator,
  TooManyConcurrentTasksError,
  WorkflowNotFoundError,
} from "../engines/orchestrator.ts";
import { verifySessionToken } from "./auth.ts";

export interface HttpHandlerOptions {
  orchestrator: Orchestrator;
  rateLimiter: RateLimiter;
  secrets: SecretProvider;
  allowedOrigins: readonly string[];
  publicRateLimitPerMinute?: number;
}

const ApprovalDecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
});

function buildCorsHeaders(
  origin: string | null,
  allowedOrigins: readonly string[]
): Record<string, string> {
  const headers: Record<string, string> = {
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };

  if (origin && (allowedOrigins.includes("*") || allowedOrigins.includes(origin))) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return headers;
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

async function readBoundedJson(request: Request): Promise<unknown> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json.");
  }

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > RUNTIME_LIMITS.maxRequestBodyBytes) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds maximum size limit.");
  }

  const rawText = await request.text();
  if (new TextEncoder().encode(rawText).byteLength > RUNTIME_LIMITS.maxRequestBodyBytes) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds maximum size limit.");
  }

  try {
    return JSON.parse(rawText);
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Malformed JSON request body.");
  }
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function getClientIp(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "127.0.0.1"
  );
}

/**
 * Creates a platform-neutral Fetch API router shared identically by Node.js and Cloudflare Workers.
 */
export function createRuntimeHttpHandler(options: HttpHandlerOptions) {
  const {
    orchestrator,
    rateLimiter,
    secrets,
    allowedOrigins,
    publicRateLimitPerMinute = 30,
  } = options;

  return async function handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const origin = request.headers.get("origin");
    const cors = buildCorsHeaders(origin, allowedOrigins);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      // 1. GET /health
      if (request.method === "GET" && path === "/health") {
        const concurrency = await orchestrator.concurrency.status();
        return jsonResponse(
          {
            ok: true,
            service: "qryptex-agent-runtime",
            timestamp: orchestrator.clock.nowIso(),
            concurrency,
          },
          200,
          cors
        );
      }

      // 2. POST /v1/chat/query (public, rate-limited, guarded by ConcurrencyCoordinator)
      if (request.method === "POST" && path === "/v1/chat/query") {
        const ip = getClientIp(request);
        const body = await readBoundedJson(request);
        const parsed = ChatQueryRequestSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              success: false,
              code: "VALIDATION_ERROR",
              message: parsed.error.issues[0]?.message ?? "Invalid request payload.",
            },
            400,
            cors
          );
        }

        const rateKey = `chat:${ip}:${parsed.data.sessionId ?? "anon"}`;
        const rl = await rateLimiter.consume(rateKey, publicRateLimitPerMinute, 60_000);
        if (!rl.allowed) {
          return jsonResponse(
            {
              success: false,
              code: "RATE_LIMITED",
              message: "Too many requests. Please wait a moment and try again.",
            },
            429,
            { ...cors, "Retry-After": String(rl.retryAfterSeconds) }
          );
        }

        const result = await orchestrator.runPublicChatQuery(
          parsed.data,
          `chat:${ip}:${parsed.data.sessionId ?? "anon"}`
        );

        return jsonResponse({ success: true, ...result }, 200, cors);
      }

      // All /v1/tasks, /v1/workflows, /v1/approvals routes require signed user authentication
      const authHeader = request.headers.get("authorization") ?? "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const signingSecret = (await secrets.get("SESSION_SIGNING_SECRET")) ?? "";
      const claims = token
        ? await verifySessionToken(
            token,
            signingSecret,
            Math.floor(orchestrator.clock.nowMs() / 1000)
          )
        : null;

      if (!claims) {
        return jsonResponse(
          { success: false, code: "UNAUTHORIZED", message: "Valid Bearer session token required." },
          401,
          cors
        );
      }

      const user = await orchestrator.storage.getUserById(claims.sub);
      if (!user || user.status !== "active") {
        return jsonResponse(
          { success: false, code: "FORBIDDEN", message: "User account not active." },
          403,
          cors
        );
      }

      // 3. POST /v1/tasks
      if (request.method === "POST" && path === "/v1/tasks") {
        const body = await readBoundedJson(request);
        const parsed = SubmitTaskRequestSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              success: false,
              code: "VALIDATION_ERROR",
              message: parsed.error.issues[0]?.message ?? "Invalid task request.",
            },
            400,
            cors
          );
        }

        const submitted = await orchestrator.submitTask(user.id, parsed.data);
        return jsonResponse(
          {
            success: true,
            taskId: submitted.task.id,
            executionId: submitted.execution.id,
            status: submitted.task.status,
          },
          202,
          cors
        );
      }

      // 4. GET /v1/tasks/:taskId
      const taskMatch = path.match(/^\/v1\/tasks\/([^/]+)$/);
      if (request.method === "GET" && taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]!);
        const status = await orchestrator.getTaskStatus(taskId, user.id);
        if (!status) {
          return jsonResponse(
            { success: false, code: "NOT_FOUND", message: "Task not found." },
            404,
            cors
          );
        }
        return jsonResponse(
          {
            success: true,
            task: status.task,
            execution: status.execution,
          },
          200,
          cors
        );
      }

      // 5. POST /v1/workflows/:workflowId/run
      const wfMatch = path.match(/^\/v1\/workflows\/([^/]+)\/run$/);
      if (request.method === "POST" && wfMatch) {
        const workflowId = decodeURIComponent(wfMatch[1]!);
        const body = await readBoundedJson(request);
        const parsed = SubmitTaskRequestSchema.omit({ workflowId: true }).safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            {
              success: false,
              code: "VALIDATION_ERROR",
              message: parsed.error.issues[0]?.message ?? "Invalid workflow run request.",
            },
            400,
            cors
          );
        }

        const submitted = await orchestrator.submitTask(user.id, {
          ...parsed.data,
          workflowId,
        });
        return jsonResponse(
          {
            success: true,
            taskId: submitted.task.id,
            executionId: submitted.execution.id,
            status: submitted.task.status,
          },
          202,
          cors
        );
      }

      // 6. POST /v1/approvals/:approvalId
      const approvalMatch = path.match(/^\/v1\/approvals\/([^/]+)$/);
      if (request.method === "POST" && approvalMatch) {
        const approvalId = decodeURIComponent(approvalMatch[1]!);
        const body = await readBoundedJson(request);
        const parsed = ApprovalDecisionSchema.safeParse(body);
        if (!parsed.success) {
          return jsonResponse(
            { success: false, code: "VALIDATION_ERROR", message: "decision must be approved or rejected." },
            400,
            cors
          );
        }

        const updated = await orchestrator.reviewApproval(
          approvalId,
          user.id,
          parsed.data.decision
        );
        if (!updated) {
          return jsonResponse(
            { success: false, code: "NOT_FOUND", message: "Approval request not found." },
            404,
            cors
          );
        }
        return jsonResponse({ success: true, approval: updated }, 200, cors);
      }

      return jsonResponse({ success: false, code: "NOT_FOUND", message: "Route not found." }, 404, cors);
    } catch (error) {
      if (error instanceof AgentOccupiedError) {
        return jsonResponse(
          {
            success: false,
            code: error.code,
            message: error.message,
          },
          503,
          { ...cors, "Retry-After": String(error.retryAfterSeconds) }
        );
      }

      if (error instanceof HttpError) {
        return jsonResponse({ success: false, code: error.code, message: error.message }, error.status, cors);
      }

      if (error instanceof TooManyConcurrentTasksError) {
        return jsonResponse(
          { success: false, code: "TOO_MANY_TASKS", message: error.message },
          429,
          cors
        );
      }

      if (error instanceof WorkflowNotFoundError) {
        return jsonResponse(
          { success: false, code: "WORKFLOW_NOT_FOUND", message: error.message },
          404,
          cors
        );
      }

      orchestrator.logger.error("Unhandled HTTP error", {
        path,
        error: error instanceof Error ? error.message : String(error),
      });

      return jsonResponse(
        { success: false, code: "INTERNAL_ERROR", message: "Internal Server Error" },
        500,
        cors
      );
    }
  };
}
