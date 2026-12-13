export const prerender = false;

import type { APIRoute } from "astro";
import {
  chatRequestSchema,
  forwardToN8nWebhook,
  N8nConfigError,
  N8nTimeoutError,
  N8nUpstreamError,
} from "../../lib/chat/n8n";

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

function getEnvVar(name: string): string | undefined {
  const viteEnv = (import.meta.env as Record<string, string | undefined>)[name];
  if (viteEnv) return viteEnv;
  if (typeof process !== "undefined" && process.env) {
    return process.env[name];
  }
  return undefined;
}

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: JSON_HEADERS,
  });
}

export const GET: APIRoute = async () => {
  const configured = Boolean(getEnvVar("N8N_WEBHOOK_URL")?.trim());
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

  const timeoutRaw = getEnvVar("N8N_TIMEOUT_MS");
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : undefined;

  try {
    const result = await forwardToN8nWebhook(parsed.data, {
      webhookUrl: getEnvVar("N8N_WEBHOOK_URL"),
      authHeader: getEnvVar("N8N_WEBHOOK_AUTH_HEADER"),
      authValue: getEnvVar("N8N_WEBHOOK_AUTH_VALUE"),
      timeoutMs,
    });

    return jsonResponse(
      {
        success: true,
        reply: result.reply,
        sources: result.sources,
        sessionId: parsed.data.sessionId,
      },
      200
    );
  } catch (error) {
    if (error instanceof N8nConfigError) {
      return jsonResponse(
        {
          success: false,
          code: "WEBHOOK_NOT_CONFIGURED",
          message: "The RAG assistant endpoint is not configured yet. Please set N8N_WEBHOOK_URL or contact our engineering team directly.",
        },
        503
      );
    }

    if (error instanceof N8nTimeoutError) {
      return jsonResponse(
        {
          success: false,
          code: "UPSTREAM_TIMEOUT",
          message: "The assistant took too long to respond. Please try again.",
        },
        504
      );
    }

    if (error instanceof N8nUpstreamError) {
      console.error("N8N CHAT UPSTREAM ERROR:", error.status, error.detail);
      return jsonResponse(
        {
          success: false,
          code: "UPSTREAM_ERROR",
          message: "Unable to reach the knowledge assistant right now. Please try again shortly.",
        },
        502
      );
    }

    console.error("CHAT API ERROR:", error);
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
