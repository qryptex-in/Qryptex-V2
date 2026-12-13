import { z } from "zod";

export const chatHistoryItemSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().trim().min(1).max(4000),
});

export const chatRequestSchema = z.object({
  message: z.string().trim().min(1, "Message is required").max(2000, "Message is too long"),
  sessionId: z.string().trim().min(1).max(128),
  history: z.array(chatHistoryItemSchema).max(20).optional().default([]),
  metadata: z
    .object({
      page: z.string().max(256).optional(),
    })
    .optional(),
});

export type ChatRequestPayload = z.infer<typeof chatRequestSchema>;

export interface ChatSource {
  title: string;
  url?: string;
}

export interface ParsedN8nReply {
  reply: string;
  sources: ChatSource[];
}

export interface N8nEnvConfig {
  webhookUrl?: string;
  authHeader?: string;
  authValue?: string;
  timeoutMs?: number;
}

const REPLY_KEYS = [
  "output",
  "text",
  "response",
  "reply",
  "answer",
  "message",
  "content",
  "result",
] as const;

/**
 * Extracts a human-readable string from common n8n webhook or Chat Trigger JSON shapes.
 */
function extractTextFromObject(value: unknown, depth = 0): string | null {
  if (depth > 4 || value == null) return null;

  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  if (Array.isArray(value)) {
    const parts = value
      .map((item) => extractTextFromObject(item, depth + 1))
      .filter((item): item is string => Boolean(item));
    return parts.length > 0 ? parts.join("\n\n") : null;
  }

  if (typeof value === "object") {
    const record = value as Record<string, unknown>;

    for (const key of REPLY_KEYS) {
      if (key in record) {
        const extracted = extractTextFromObject(record[key], depth + 1);
        if (extracted) return extracted;
      }
    }

    for (const nestedKey of ["data", "json", "body", "payload"]) {
      if (nestedKey in record) {
        const extracted = extractTextFromObject(record[nestedKey], depth + 1);
        if (extracted) return extracted;
      }
    }
  }

  return null;
}

/**
 * Normalizes optional RAG source citations returned by n8n workflows.
 */
function extractSources(value: unknown, depth = 0): ChatSource[] {
  if (depth > 3 || value == null) return [];

  if (Array.isArray(value)) {
    if (value.length > 0 && typeof value[0] === "object" && value[0] !== null) {
      const first = value[0] as Record<string, unknown>;
      if ("sources" in first || "citations" in first || "documents" in first) {
        return extractSources(first, depth + 1);
      }
    }
    return [];
  }

  if (typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const candidateList =
    record.sources ?? record.citations ?? record.documents ?? record.context;

  if (!Array.isArray(candidateList)) {
    for (const nestedKey of ["data", "json", "result"]) {
      if (nestedKey in record) {
        const nested = extractSources(record[nestedKey], depth + 1);
        if (nested.length > 0) return nested;
      }
    }
    return [];
  }

  const seen = new Set<string>();
  const normalized: ChatSource[] = [];

  for (const item of candidateList) {
    if (typeof item === "string") {
      const title = item.trim();
      if (title && !seen.has(title)) {
        seen.add(title);
        normalized.push({ title });
      }
      continue;
    }

    if (item && typeof item === "object") {
      const src = item as Record<string, unknown>;
      const metadata =
        src.metadata && typeof src.metadata === "object"
          ? (src.metadata as Record<string, unknown>)
          : undefined;

      const rawTitle =
        src.title ??
        src.name ??
        src.source ??
        src.documentName ??
        metadata?.title ??
        metadata?.source ??
        metadata?.fileName;

      const rawUrl = src.url ?? src.href ?? src.link ?? metadata?.url;
      const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
      const url =
        typeof rawUrl === "string" && /^https?:\/\//i.test(rawUrl.trim())
          ? rawUrl.trim()
          : undefined;

      if (title && !seen.has(title)) {
        seen.add(title);
        normalized.push({ title, url });
      }
    }

    if (normalized.length >= 6) break;
  }

  return normalized;
}

/**
 * Parses NDJSON responses emitted when n8n Chat Trigger streaming is enabled.
 */
function parseNdjsonStream(rawText: string): string | null {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) return null;

  let combined = "";
  let matchedStreamLine = false;

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed.type === "item" && typeof parsed.content === "string") {
        matchedStreamLine = true;
        combined += parsed.content;
      } else if (typeof parsed.output === "string") {
        matchedStreamLine = true;
        combined += parsed.output;
      }
    } catch {
      return null;
    }
  }

  return matchedStreamLine && combined.trim().length > 0 ? combined.trim() : null;
}

/**
 * Parses any n8n webhook response (JSON, array, NDJSON stream, or plain text).
 */
export function parseN8nResponse(rawText: string, contentType = ""): ParsedN8nReply {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      reply: "I received an empty response from the knowledge base. Please try rephrasing your question.",
      sources: [],
    };
  }

  const looksJson =
    contentType.includes("application/json") ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[");

  if (looksJson) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const reply = extractTextFromObject(parsed);
      const sources = extractSources(parsed);

      if (reply) {
        return { reply, sources };
      }
    } catch {
      const streamed = parseNdjsonStream(trimmed);
      if (streamed) {
        return { reply: streamed, sources: [] };
      }
    }
  }

  const streamedFallback = parseNdjsonStream(trimmed);
  if (streamedFallback) {
    return { reply: streamedFallback, sources: [] };
  }

  return { reply: trimmed, sources: [] };
}

/**
 * Forwards a validated user chat turn to the configured n8n RAG webhook.
 */
export async function forwardToN8nWebhook(
  payload: ChatRequestPayload,
  config: N8nEnvConfig
): Promise<ParsedN8nReply> {
  const webhookUrl = config.webhookUrl?.trim();
  if (!webhookUrl) {
    throw new N8nConfigError("N8N_WEBHOOK_URL is not configured.");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(webhookUrl);
  } catch {
    throw new N8nConfigError("N8N_WEBHOOK_URL is not a valid URL.");
  }

  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new N8nConfigError("N8N_WEBHOOK_URL must use http or https.");
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, application/x-ndjson",
  };

  if (config.authHeader?.trim() && config.authValue?.trim()) {
    headers[config.authHeader.trim()] = config.authValue.trim();
  }

  const timeoutMs =
    typeof config.timeoutMs === "number" && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? config.timeoutMs
      : 45_000;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(parsedUrl.toString(), {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        action: "sendMessage",
        chatInput: payload.message,
        message: payload.message,
        query: payload.message,
        sessionId: payload.sessionId,
        history: payload.history,
        metadata: {
          source: "qryptex-web",
          page: payload.metadata?.page || "/",
        },
      }),
    });

    const rawText = await response.text();

    if (!response.ok) {
      throw new N8nUpstreamError(
        `n8n webhook responded with status ${response.status}`,
        response.status,
        rawText.slice(0, 300)
      );
    }

    return parseN8nResponse(rawText, response.headers.get("content-type") ?? "");
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new N8nTimeoutError("The RAG assistant took too long to respond.");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export class N8nConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "N8nConfigError";
  }
}

export class N8nTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "N8nTimeoutError";
  }
}

export class N8nUpstreamError extends Error {
  status: number;
  detail: string;

  constructor(message: string, status: number, detail = "") {
    super(message);
    this.name = "N8nUpstreamError";
    this.status = status;
    this.detail = detail;
  }
}
