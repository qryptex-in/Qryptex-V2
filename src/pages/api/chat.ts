export const prerender = false;

import type { APIRoute } from "astro";
import { getServerEnv } from "../../lib/env";
import { jsonResponse } from "../../lib/http";
import {
  chatRequestSchema,
  queryAgentRuntime,
  RuntimeNotConfiguredError,
  RuntimeOccupiedError,
  RuntimeRateLimitError,
  RuntimeTimeoutError,
  RuntimeUnavailableError,
  RuntimeUpstreamError,
} from "../../lib/chat/runtime-client";

export const GET: APIRoute = async () => {
  const configured = Boolean((await getServerEnv("QRYPTEX_AI_SIGNING_SECRET"))?.trim());
  return jsonResponse({ ok: true, configured }, 200);
};

export const POST: APIRoute = async ({ request }) => {
  if (request.method !== "POST") {
    return jsonResponse({ success: false, message: "Method not allowed" }, 405);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonResponse({ success: false, message: "Invalid JSON payload" }, 400);
  }

  const parsed = chatRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message ?? "Invalid request payload";
    return jsonResponse({ success: false, message: firstIssue }, 400);
  }

  const timeoutRaw = await getServerEnv("QRYPTEX_AI_TIMEOUT_MS");
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : undefined;
  const clientIp =
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const origin = request.headers.get("origin") ?? undefined;

  try {
    const result = await queryAgentRuntime(parsed.data, {
      apiUrl: await getServerEnv("QRYPTEX_AI_API_URL"),
      signingSecret: await getServerEnv("QRYPTEX_AI_SIGNING_SECRET"),
      timeoutMs,
      clientIp,
      origin,
    });

    return jsonResponse(
      {
        success: true,
        reply: result.reply,
        sources: result.sources,
        sessionId: result.sessionId,
      },
      200
    );
  } catch (error) {
    if (error instanceof RuntimeOccupiedError) {
      return jsonResponse(
        {
          success: false,
          code: "AGENT_OCCUPIED",
          message: error.message,
        },
        503,
        { "Retry-After": String(error.retryAfterSeconds) }
      );
    }

    if (error instanceof RuntimeUnavailableError) {
      return jsonResponse(
        {
          success: false,
          code: "ASSISTANT_OFFLINE",
          message: error.message,
        },
        503
      );
    }

    if (error instanceof RuntimeRateLimitError) {
      return jsonResponse(
        {
          success: false,
          code: "RATE_LIMITED",
          message: error.message,
        },
        429,
        { "Retry-After": String(error.retryAfterSeconds) }
      );
    }

    if (error instanceof RuntimeNotConfiguredError) {
      return jsonResponse(
        {
          success: false,
          code: "RUNTIME_NOT_CONFIGURED",
          message:
            "The Qryptex AI assistant is currently unavailable. Please contact our engineering team directly at /contact.",
        },
        503
      );
    }

    if (error instanceof RuntimeTimeoutError) {
      return jsonResponse(
        {
          success: false,
          code: "UPSTREAM_TIMEOUT",
          message: error.message,
        },
        504
      );
    }

    if (error instanceof RuntimeUpstreamError) {
      console.error("QRYPTEX AI API UPSTREAM ERROR:", error.status);
      return jsonResponse(
        {
          success: false,
          code: "UPSTREAM_ERROR",
          message: "Unable to reach the assistant right now. Please try again shortly.",
        },
        502
      );
    }

    console.error("CHAT API ERROR:", error instanceof Error ? error.name : "unknown");
    return jsonResponse(
      {
        success: false,
        code: "INTERNAL_ERROR",
        message: "An unexpected error occurred while processing your message.",
      },
      500
    );
  }
};
