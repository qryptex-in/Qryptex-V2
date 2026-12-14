import type { Logger } from "../contracts/ports.ts";

const SENSITIVE_KEY_PATTERN =
  /api[-_]?key|secret|token|password|authorization|cookie|credential|private[-_]?key/i;

export function redactSensitiveData(value: unknown, depth = 0): unknown {
  if (depth > 5 || value == null) return value;

  if (typeof value === "string") {
    if (/^bearer\s+/i.test(value) || /^AIza[0-9A-Za-z_-]{20,}$/.test(value)) {
      return "[REDACTED]";
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, depth + 1));
  }

  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        output[k] = "[REDACTED]";
      } else {
        output[k] = redactSensitiveData(v, depth + 1);
      }
    }
    return output;
  }

  return value;
}

export class StructuredConsoleLogger implements Logger {
  private readonly minLevel: "debug" | "info" | "warn" | "error";

  constructor(minLevel: "debug" | "info" | "warn" | "error" = "info") {
    this.minLevel = minLevel;
  }

  private shouldLog(level: "debug" | "info" | "warn" | "error"): boolean {
    const rank = { debug: 0, info: 1, warn: 2, error: 3 };
    return rank[level] >= rank[this.minLevel];
  }

  private write(level: "debug" | "info" | "warn" | "error", message: string, meta?: Record<string, unknown>): void {
    if (!this.shouldLog(level)) return;
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      message,
      ...(meta ? { meta: redactSensitiveData(meta) } : {}),
    };
    const serialized = JSON.stringify(entry);
    if (level === "error") {
      console.error(serialized);
    } else if (level === "warn") {
      console.warn(serialized);
    } else {
      console.log(serialized);
    }
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    this.write("debug", message, meta);
  }
  info(message: string, meta?: Record<string, unknown>): void {
    this.write("info", message, meta);
  }
  warn(message: string, meta?: Record<string, unknown>): void {
    this.write("warn", message, meta);
  }
  error(message: string, meta?: Record<string, unknown>): void {
    this.write("error", message, meta);
  }
}
