import type {
  Logger,
  ModelGenerateRequest,
  ModelGenerateResponse,
  ModelProvider,
  ModelToolCall,
  SecretProvider,
} from "../../core/src/contracts/ports.ts";

export interface GeminiProviderConfig {
  secrets: SecretProvider;
  logger: Logger;
  model?: string;
  apiBaseUrl?: string;
  requestTimeoutMs?: number;
  maxRetries?: number;
}

export class GeminiProviderError extends Error {
  readonly status?: number;
  readonly retryable: boolean;

  constructor(message: string, status?: number, retryable = false) {
    super(message);
    this.name = "GeminiProviderError";
    this.status = status;
    this.retryable = retryable;
  }
}

interface GeminiCandidatePart {
  text?: string;
  thought?: boolean;
  functionCall?: {
    name?: string;
    args?: Record<string, unknown>;
  };
}

interface GeminiApiResponse {
  candidates?: Array<{
    content?: {
      parts?: GeminiCandidatePart[];
    };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
}

/**
 * Configurable Gemini ModelProvider using Web-standard fetch (portable across Node.js & Cloudflare Workers).
 */
export class GeminiModelProvider implements ModelProvider {
  readonly name = "gemini";
  private readonly secrets: SecretProvider;
  private readonly logger: Logger;
  private readonly configuredModel?: string;
  private readonly apiBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly maxRetries: number;

  constructor(config: GeminiProviderConfig) {
    this.secrets = config.secrets;
    this.logger = config.logger;
    this.configuredModel = config.model;
    this.apiBaseUrl =
      config.apiBaseUrl?.replace(/\/+$/, "") ??
      "https://generativelanguage.googleapis.com/v1beta";
    this.requestTimeoutMs = config.requestTimeoutMs ?? 25_000;
    this.maxRetries = config.maxRetries ?? 2;
  }

  async generate(request: ModelGenerateRequest): Promise<ModelGenerateResponse> {
    const apiKey = (await this.secrets.get("GEMINI_API_KEY"))?.trim();
    if (!apiKey) {
      throw new GeminiProviderError("GEMINI_API_KEY is not configured.", 503, false);
    }

    const envModel = (await this.secrets.get("GEMINI_MODEL"))?.trim();
    const rawModel = envModel || this.configuredModel?.trim() || "gemini-3.5-flash-lite";
    const model = rawModel.replace(/^models\//i, "");
    const endpoint = `${this.apiBaseUrl}/models/${encodeURIComponent(model)}:generateContent`;

    const rawContents = request.messages.map((msg) => {
      if (msg.role === "assistant") {
        return { role: "model" as const, text: msg.content };
      }
      if (msg.role === "tool") {
        return {
          role: "user" as const,
          text: `Tool "${msg.toolName ?? "unknown"}" output: ${msg.content}`,
        };
      }
      return { role: "user" as const, text: msg.content };
    });

    // Ensure conversation begins with a user turn and merges adjacent same-role turns
    const contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];
    for (const item of rawContents) {
      if (contents.length === 0 && item.role === "model") {
        continue;
      }
      const prev = contents[contents.length - 1];
      if (prev && prev.role === item.role) {
        prev.parts[0]!.text = `${prev.parts[0]!.text}\n\n${item.text}`;
      } else {
        contents.push({ role: item.role, parts: [{ text: item.text }] });
      }
    }

    const payload: Record<string, unknown> = {
      systemInstruction: {
        parts: [{ text: request.systemPrompt }],
      },
      contents,
      generationConfig: {
        temperature: request.temperature ?? 0.2,
        maxOutputTokens: request.maxOutputTokens ?? 1200,
      },
    };

    if (request.tools && request.tools.length > 0) {
      payload.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parametersSchema,
          })),
        },
      ];
    }

    const timeoutMs = request.timeoutMs ?? this.requestTimeoutMs;
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          signal: controller.signal,
          body: JSON.stringify(payload),
        });

        if (res.status === 429 || res.status >= 500) {
          const retryableErr = new GeminiProviderError(
            `Gemini API transient failure (HTTP ${res.status}).`,
            res.status,
            true
          );
          lastError = retryableErr;
          if (attempt < this.maxRetries) {
            await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
            continue;
          }
          throw retryableErr;
        }

        if (!res.ok) {
          const errBody = (await res.json().catch(() => null)) as {
            error?: { message?: string };
          } | null;
          const detail = errBody?.error?.message?.trim();
          this.logger.error("Gemini API error response", {
            status: res.status,
            model,
            detail: detail ?? "No error detail returned",
          });
          throw new GeminiProviderError(
            detail
              ? `Gemini API returned HTTP ${res.status}: ${detail}`
              : `Gemini API returned HTTP ${res.status}.`,
            res.status,
            false
          );
        }

        const data = (await res.json()) as GeminiApiResponse;
        const candidate = data.candidates?.[0];
        const parts = candidate?.content?.parts ?? [];

        const textParts: string[] = [];
        const toolCalls: ModelToolCall[] = [];

        for (const part of parts) {
          if (part.thought) continue;
          if (typeof part.text === "string" && part.text.trim()) {
            textParts.push(part.text);
          }
          if (part.functionCall?.name) {
            toolCalls.push({
              name: part.functionCall.name,
              arguments: part.functionCall.args ?? {},
            });
          }
        }

        return {
          text: textParts.join("\n").trim(),
          toolCalls,
          finishReason: candidate?.finishReason,
          usage: data.usageMetadata
            ? {
                inputTokens: data.usageMetadata.promptTokenCount,
                outputTokens: data.usageMetadata.candidatesTokenCount,
              }
            : undefined,
        };
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          lastError = new GeminiProviderError("Gemini API request timed out.", 504, true);
          if (attempt < this.maxRetries) continue;
          throw lastError;
        }
        if (err instanceof GeminiProviderError && !err.retryable) {
          throw err;
        }
        lastError = err;
        if (attempt >= this.maxRetries) break;
      } finally {
        clearTimeout(timer);
      }
    }

    this.logger.error("Gemini provider failed after retries", {
      model,
      error: lastError instanceof Error ? lastError.message : "Unknown error",
    });

    throw lastError instanceof Error
      ? lastError
      : new GeminiProviderError("Gemini provider request failed.", 502, false);
  }
}
