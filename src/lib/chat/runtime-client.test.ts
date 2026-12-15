import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import http from "node:http";
import test from "node:test";
import {
  chatRequestSchema,
  queryAgentRuntime,
  RuntimeOccupiedError,
  RuntimeRateLimitError,
  RuntimeUnavailableError,
  signShortLivedApiToken,
} from "./runtime-client.ts";

test("signShortLivedApiToken produces valid v1 HMAC-SHA256 token", () => {
  const secret = "0123456789abcdef0123456789abcdef";
  const token = signShortLivedApiToken(secret, "qryptex-session-1234", 120, 1700000000);
  const parts = token.split(".");
  assert.equal(parts.length, 3);
  assert.equal(parts[0], "v1");

  const expectedSig = createHmac("sha256", secret)
    .update(`v1.${parts[1]}`)
    .digest("base64url");
  assert.equal(parts[2], expectedSig);

  const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  assert.equal(claims.iss, "qryptex-web");
  assert.equal(claims.aud, "api.qryptex.in");
  assert.equal(claims.sub, "qryptex-session-1234");
  assert.equal(claims.exp - claims.iat, 120);
});

test("chatRequestSchema validates sessionId format and message bounds", () => {
  assert.equal(
    chatRequestSchema.safeParse({ message: "hi", sessionId: "qryptex-12345678" }).success,
    true
  );
  assert.equal(
    chatRequestSchema.safeParse({ message: "hi", sessionId: "bad" }).success,
    false
  );
  assert.equal(
    chatRequestSchema.safeParse({ message: "   ", sessionId: "qryptex-12345678" }).success,
    false
  );
});

test("queryAgentRuntime maps success, busy, rate limit, and offline responses", async () => {
  let mode: "ok" | "busy" | "rate" | "offline" = "ok";
  let seenAuth = "";
  let seenBody = "";

  const server = http.createServer((req, res) => {
    seenAuth = String(req.headers.authorization ?? "");
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seenBody = Buffer.concat(chunks).toString("utf8");
      res.setHeader("Content-Type", "application/json");
      if (mode === "ok") {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            request_id: "r1",
            session_id: "qryptex-12345678",
            message: "Hello from phone API",
            provider: "gemini",
            fallback_used: false,
          })
        );
      } else if (mode === "busy") {
        res.statusCode = 503;
        res.setHeader("Retry-After", "5");
        res.end(JSON.stringify({ error: { code: "SERVICE_BUSY", message: "Busy" } }));
      } else if (mode === "rate") {
        res.statusCode = 429;
        res.setHeader("Retry-After", "10");
        res.end(JSON.stringify({ error: { code: "RATE_LIMITED", message: "Slow down" } }));
      } else {
        res.statusCode = 530;
        res.end("Tunnel error");
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const apiUrl = `http://127.0.0.1:${port}`;
  const signingSecret = "0123456789abcdef0123456789abcdef";

  try {
    const okRes = await queryAgentRuntime(
      { message: "What does Qryptex do?", sessionId: "qryptex-12345678" },
      { apiUrl, signingSecret }
    );
    assert.equal(okRes.reply, "Hello from phone API");
    assert.equal(okRes.provider, "gemini");
    assert.ok(seenAuth.startsWith("Bearer v1."));
    assert.deepEqual(JSON.parse(seenBody), {
      message: "What does Qryptex do?",
      session_id: "qryptex-12345678",
    });

    mode = "busy";
    await assert.rejects(
      () => queryAgentRuntime({ message: "hi", sessionId: "qryptex-12345678" }, { apiUrl, signingSecret }),
      RuntimeOccupiedError
    );

    mode = "rate";
    await assert.rejects(
      () => queryAgentRuntime({ message: "hi", sessionId: "qryptex-12345678" }, { apiUrl, signingSecret }),
      RuntimeRateLimitError
    );

    mode = "offline";
    await assert.rejects(
      () => queryAgentRuntime({ message: "hi", sessionId: "qryptex-12345678" }, { apiUrl, signingSecret }),
      RuntimeUnavailableError
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
