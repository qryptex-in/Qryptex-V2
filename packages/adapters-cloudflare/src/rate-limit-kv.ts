import type { Clock, RateLimiter, RateLimitResult } from "../../core/src/contracts/ports.ts";
import type { KVNamespace } from "./cf-types.ts";

/**
 * Non-authoritative KV-backed rate limiter for Cloudflare Workers public endpoints.
 * Authoritative execution state always lives in D1 / Workflows.
 */
export class KvRateLimiter implements RateLimiter {
  private readonly kv: KVNamespace;
  private readonly clock: Clock;

  constructor(kv: KVNamespace, clock: Clock) {
    this.kv = kv;
    this.clock = clock;
  }

  async consume(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const windowId = Math.floor(this.clock.nowMs() / windowMs);
    const kvKey = `rl:${key}:${windowId}`;
    const raw = await this.kv.get(kvKey);
    const count = raw ? Number(raw) : 0;

    if (count >= limit) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
      };
    }

    const next = count + 1;
    await this.kv.put(kvKey, String(next), {
      expirationTtl: Math.max(60, Math.ceil(windowMs / 1000) + 30),
    });

    return {
      allowed: true,
      remaining: Math.max(0, limit - next),
      retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
    };
  }
}
