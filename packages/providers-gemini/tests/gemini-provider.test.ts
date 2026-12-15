import assert from "node:assert/strict";
import test from "node:test";
import { StaticSecretProvider, StructuredConsoleLogger } from "../../core/src/index.ts";
import { GeminiModelProvider, GeminiProviderError } from "../src/index.ts";

test("GeminiModelProvider sends x-goog-api-key header, retries 429, and parses text + toolCalls", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;

  globalThis.fetch = async (url, init) => {
    calls += 1;
    const headers = init?.headers as Record<string, string>;
    assert.equal(headers["x-goog-api-key"], "test-gemini-key");
    assert.equal(String(url).includes("test-gemini-key"), false);
    assert.equal(String(url).includes("gemini-2.5-pro"), true);

    if (calls === 1) {
      return new Response("Rate limited", { status: 429 });
    }

    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { text: "Checking Qryptex services." },
                {
                  functionCall: {
                    name: "website_knowledge_search",
                    args: { query: "cybersecurity" },
                  },
                },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const provider = new GeminiModelProvider({
      secrets: new StaticSecretProvider({
        GEMINI_API_KEY: "test-gemini-key",
        GEMINI_MODEL: "models/gemini-2.5-pro",
      }),
      logger: new StructuredConsoleLogger("error"),
    });

    const res = await provider.generate({
      systemPrompt: "System",
      messages: [{ role: "user", content: "Hello" }],
    });

    assert.equal(calls, 2);
    assert.equal(res.text, "Checking Qryptex services.");
    assert.deepEqual(res.toolCalls, [
      { name: "website_knowledge_search", arguments: { query: "cybersecurity" } },
    ]);
    assert.deepEqual(res.usage, { inputTokens: 10, outputTokens: 20 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GeminiModelProvider fails cleanly when GEMINI_API_KEY is missing", async () => {
  const provider = new GeminiModelProvider({
    secrets: new StaticSecretProvider({}),
    logger: new StructuredConsoleLogger("error"),
  });

  await assert.rejects(
    () =>
      provider.generate({
        systemPrompt: "System",
        messages: [{ role: "user", content: "Hello" }],
      }),
    GeminiProviderError
  );
});
