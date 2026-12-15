import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";

export const chatRequestSchema = z.object({
  message: z.string().trim().min(1, "Message is required").max(8000, "Message is too long"),
  sessionId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{8,128}$/, "Invalid session identifier"),
});

export type ChatRequestPayload = z.infer<typeof chatRequestSchema>;

export interface ChatSource {
  title: string;
  url?: string;
}

export interface RuntimeQueryResponse {
  reply: string;
  sources: ChatSource[];
  sessionId: string;
  provider?: string;
  fallbackUsed?: boolean;
}

export class RuntimeNotConfiguredError extends Error {
  constructor(message = "Qryptex AI API configuration is incomplete.") {
    super(message);
    this.name = "RuntimeNotConfiguredError";
  }
}

export class RuntimeOccupiedError extends Error {
  readonly retryAfterSeconds: number;

  constructor(
    message = "The assistant is handling high traffic right now. Please try again in a few seconds.",
    retryAfterSeconds = 5
  ) {
    super(message);
    this.name = "RuntimeOccupiedError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class RuntimeUnavailableError extends Error {
  constructor(
    message = "The assistant is temporarily offline. Please try again shortly or reach us at /contact."
  ) {
    super(message);
    this.name = "RuntimeUnavailableError";
  }
}

export class RuntimeRateLimitError extends Error {
  readonly retryAfterSeconds: number;

  constructor(
    message = "Too many requests. Please wait a moment and try again.",
    retryAfterSeconds = 10
  ) {
    super(message);
    this.name = "RuntimeRateLimitError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class RuntimeTimeoutError extends Error {
  constructor(message = "The assistant took too long to respond. Please try again.") {
    super(message);
    this.name = "RuntimeTimeoutError";
  }
}

export class RuntimeUpstreamError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "RuntimeUpstreamError";
    this.status = status;
  }
}

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

/**
 * Mints a short-lived HMAC-SHA256 bearer token compatible with qryptex-ai-assistant (`v1.<payload>.<sig>`).
 */
export function signShortLivedApiToken(
  secret: string,
  sessionId: string,
  ttlSeconds = 120,
  nowSeconds = Math.floor(Date.now() / 1000)
): string {
  if (!secret || secret.length < 32) {
    throw new RuntimeNotConfiguredError("QRYPTEX_AI_SIGNING_SECRET must be at least 32 characters.");
  }

  const claims = {
    iss: "qryptex-web",
    aud: "api.qryptex.in",
    sub: sessionId,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
    jti: randomUUID(),
  };

  const payloadB64 = toBase64Url(JSON.stringify(claims));
  const signingInput = `v1.${payloadB64}`;
  const sig = createHmac("sha256", secret).update(signingInput).digest();
  return `${signingInput}.${toBase64Url(sig)}`;
}

/**
 * Forwards a validated website chat query to the Qryptex Go API (`POST /v1/chat`)
 * using a short-lived server-signed bearer token.
 */
export async function queryAgentRuntime(
  payload: ChatRequestPayload,
  config: {
    apiUrl?: string;
    signingSecret?: string;
    timeoutMs?: number;
    clientIp?: string;
    origin?: string;
  }
): Promise<RuntimeQueryResponse> {
  const baseUrl = (config.apiUrl?.trim() || "https://api.qryptex.in").replace(/\/+$/, "");
  const signingSecret = config.signingSecret?.trim();
  if (!signingSecret) {
    throw new RuntimeNotConfiguredError("QRYPTEX_AI_SIGNING_SECRET is not configured.");
  }

  let endpoint: URL;
  try {
    endpoint = new URL(`${baseUrl}/v1/chat`);
  } catch {
    throw new RuntimeNotConfiguredError("QRYPTEX_AI_API_URL is not a valid URL.");
  }

  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
    throw new RuntimeNotConfiguredError("QRYPTEX_AI_API_URL must use http or https.");
  }

  const token = signShortLivedApiToken(signingSecret, payload.sessionId);

  const timeoutMs =
    typeof config.timeoutMs === "number" && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? config.timeoutMs
      : 30_000;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const allowedOrigin =
    config.origin === "https://www.qryptex.in" ? "https://www.qryptex.in" : "https://qryptex.in";

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "Qryptex-Web-Runtime/1.0",
    Authorization: `Bearer ${token}`,
    Origin: allowedOrigin,
  };
  if (config.clientIp) {
    headers["x-forwarded-for"] = config.clientIp;
  }

  try {
    const res = await fetch(endpoint.toString(), {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        message: payload.message,
        session_id: payload.sessionId,
      }),
    });

    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const errObj =
      data && typeof data.error === "object" && data.error !== null
        ? (data.error as Record<string, unknown>)
        : null;
    const errCode = typeof errObj?.code === "string" ? errObj.code : "";
    const errMessage = typeof errObj?.message === "string" ? errObj.message : "";

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after") ?? 10);
      throw new RuntimeRateLimitError(
        errMessage || "Too many requests. Please wait a moment and try again.",
        Number.isFinite(retryAfter) ? retryAfter : 10
      );
    }

    if (res.status === 503 && errCode === "SERVICE_BUSY") {
      const retryAfter = Number(res.headers.get("retry-after") ?? 5);
      throw new RuntimeOccupiedError(
        errMessage || "The assistant is currently busy. Please retry shortly.",
        Number.isFinite(retryAfter) ? retryAfter : 5
      );
    }

    if (res.status === 502 || res.status === 503 || res.status === 530) {
      throw new RuntimeUnavailableError(
        errMessage ||
          "The Qryptex AI assistant is temporarily offline. Please try again shortly or reach our team at /contact."
      );
    }

    if (res.status === 504) {
      throw new RuntimeTimeoutError();
    }

    if (!res.ok || typeof data?.message !== "string") {
      throw new RuntimeUpstreamError(
        errMessage || `Assistant API responded with HTTP ${res.status}.`,
        res.status
      );
    }

    return {
      reply: data.message,
      sources: [],
      sessionId: typeof data.session_id === "string" ? data.session_id : payload.sessionId,
      provider: typeof data.provider === "string" ? data.provider : undefined,
      fallbackUsed: typeof data.fallback_used === "boolean" ? data.fallback_used : false,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new RuntimeTimeoutError();
    }
    if (err instanceof TypeError) {
      // Network/DNS/tunnel connection failure
      throw new RuntimeUnavailableError();
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
