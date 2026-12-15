import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { z } from "zod";
import {
  AgentRuntime,
  CryptoIdGenerator,
  InMemoryConcurrencyCoordinator,
  InMemoryQueueAdapter,
  InMemoryRateLimiter,
  InMemorySchedulerAdapter,
  InMemoryStorageAdapter,
  MemoryAccessDeniedError,
  MemoryManager,
  MockModelProvider,
  Orchestrator,
  PolicyEngine,
  StaticSecretProvider,
  StructuredConsoleLogger,
  SystemClock,
  UserLimitReachedError,
  createDefaultToolRegistry,
  createRuntimeHttpHandler,
  createSessionToken,
} from "../src/index.ts";

function createTestHarness(options?: {
  maxConcurrentSlots?: number;
  modelDelayMs?: number;
  storage?: InMemoryStorageAdapter;
}) {
  const clock = new SystemClock();
  const ids = new CryptoIdGenerator();
  const logger = new StructuredConsoleLogger("error");
  const storage = options?.storage ?? new InMemoryStorageAdapter();
  const queue = new InMemoryQueueAdapter(clock);
  const scheduler = new InMemorySchedulerAdapter();
  const concurrency = new InMemoryConcurrencyCoordinator(
    options?.maxConcurrentSlots ?? 4,
    clock,
    ids
  );
  const secrets = new StaticSecretProvider({
    SESSION_SIGNING_SECRET: "test-signing-secret-0123456789",
  });
  const rateLimiter = new InMemoryRateLimiter(clock);
  const model = new MockModelProvider(async () => {
    if (options?.modelDelayMs) {
      await new Promise((r) => setTimeout(r, options.modelDelayMs));
    }
    return {
      text: "Qryptex provides enterprise cybersecurity, post-quantum cryptography readiness, and private RAG AI systems.",
      toolCalls: [],
    };
  });

  const tools = createDefaultToolRegistry();
  const orchestrator = new Orchestrator({
    storage,
    queue,
    scheduler,
    concurrency,
    model,
    clock,
    ids,
    logger,
    tools,
  });

  const handler = createRuntimeHttpHandler({
    orchestrator,
    rateLimiter,
    secrets,
    allowedOrigins: ["http://localhost:4321"],
  });

  return { clock, ids, storage, queue, scheduler, concurrency, secrets, orchestrator, handler, tools };
}

test("enforces max_initial_users = 5 and rejects 6th user", async () => {
  const { orchestrator } = createTestHarness();

  for (let i = 1; i <= 5; i++) {
    const user = await orchestrator.registerUser({ email: `user${i}@qryptex.in` });
    assert.equal(user.email, `user${i}@qryptex.in`);
  }

  await assert.rejects(
    () => orchestrator.registerUser({ email: "user6@qryptex.in" }),
    UserLimitReachedError
  );
});

test("MAX_CONCURRENT_AGENT_SLOTS = 4 allows 4 concurrent users and returns occupied on 5th user", async () => {
  const { storage, handler } = createTestHarness({
    maxConcurrentSlots: 4,
    modelDelayMs: 80,
  });

  await storage.upsertKnowledgeChunks([
    {
      id: "chunk-1",
      url: "https://qryptex.in/services/cybersecurity",
      title: "Cybersecurity Services",
      section: "Capabilities",
      content: "Qryptex delivers application security, DevSecOps, and Zero Trust architecture.",
      keywords: ["cybersecurity", "devsecops", "zero trust"],
    },
  ]);

  const sendChat = (idx: number) =>
    handler(
      new Request("http://localhost:8787/v1/chat/query", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": `10.0.0.${idx}`,
        },
        body: JSON.stringify({
          message: "What cybersecurity services does Qryptex offer?",
          sessionId: `sess-${idx}`,
        }),
      })
    );

  // Fire 5 concurrent requests simultaneously
  const responses = await Promise.all([1, 2, 3, 4, 5].map((i) => sendChat(i)));
  const statuses = responses.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 200, 200, 200, 503]);

  const occupiedResp = responses.find((r) => r.status === 503)!;
  const occupiedJson = (await occupiedResp.json()) as { code: string; message: string };
  assert.equal(occupiedJson.code, "AGENT_OCCUPIED");
  assert.equal(occupiedJson.message, "Agent is occupied, please try after some time.");
  assert.equal(occupiedResp.headers.get("Retry-After"), "10");

  // Once the 4 active slots finish, a subsequent request succeeds
  const afterResp = await sendChat(6);
  assert.equal(afterResp.status, 200);
});

test("returns grounded fallback when knowledge base has no relevant match", async () => {
  const { handler } = createTestHarness();

  const resp = await handler(
    new Request("http://localhost:8787/v1/chat/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "What is the price of bananas on Mars?",
        sessionId: "sess-fallback",
      }),
    })
  );

  assert.equal(resp.status, 200);
  const body = (await resp.json()) as { reply: string; grounded: boolean; sources: unknown[] };
  assert.equal(
    body.reply,
    "I couldn't find that information in the published Qryptex website. Please contact Qryptex for confirmation."
  );
  assert.equal(body.grounded, false);
  assert.deepEqual(body.sources, []);
});

test("policy engine blocks public chatbot from private memory and side-effect tools", async () => {
  const { storage, clock, ids, tools } = createTestHarness();
  const policy = new PolicyEngine();
  const memory = new MemoryManager(storage, clock, ids, policy);

  await assert.rejects(
    () => memory.ensureSession("pub-1", "public_anonymous", "public"),
    MemoryAccessDeniedError
  );

  tools.register({
    name: "email_send",
    description: "Send external email",
    enabled: true,
    permission: "write_external_side_effect",
    sideEffect: true,
    timeoutSeconds: 10,
    idempotent: false,
    inputSchema: z.object({ to: z.string().email() }),
    parametersJsonSchema: { type: "object" },
    handler: async () => ({ sent: true }),
  });

  const decisionPublic = policy.evaluateToolCall(tools.get("email_send"), {
    visibility: "public",
    userId: "public_anonymous",
    grantedPermissions: new Set(["read_public_data"]),
  });
  assert.equal(decisionPublic.allowed, false);

  const decisionPrivateUnapproved = policy.evaluateToolCall(tools.get("email_send"), {
    visibility: "private",
    userId: "usr_1",
    grantedPermissions: new Set(["write_external_side_effect"]),
  });
  assert.deepEqual(decisionPrivateUnapproved, {
    allowed: true,
    requiresApproval: true,
    reason: 'External side-effect tool "email_send" requires explicit human approval in v1.',
  });
});

test("agent runtime pauses for human approval on external side effects and executes once approved", async () => {
  const { storage, clock, ids, tools } = createTestHarness();
  let sendCount = 0;

  tools.register({
    name: "email_send",
    description: "Send external email",
    enabled: true,
    permission: "write_external_side_effect",
    sideEffect: true,
    timeoutSeconds: 10,
    idempotent: false,
    inputSchema: z.object({ to: z.string().email(), body: z.string() }),
    parametersJsonSchema: { type: "object" },
    handler: async () => {
      sendCount += 1;
      return { sent: true, count: sendCount };
    },
  });

  let turn = 0;
  const model = new MockModelProvider(async () => {
    turn += 1;
    if (turn === 1 || turn === 2) {
      return {
        text: "",
        toolCalls: [{ name: "email_send", arguments: { to: "client@example.com", body: "Hi" } }],
      };
    }
    return { text: "Email sent.", toolCalls: [] };
  });

  const agent = new AgentRuntime({
    model,
    tools,
    policy: new PolicyEngine(),
    storage,
    clock,
    ids,
    logger: new StructuredConsoleLogger("error"),
  });

  const first = await agent.run({
    taskId: "tsk_1",
    userId: "usr_1",
    visibility: "private",
    systemPrompt: "Assistant",
    initialMessages: [{ role: "user", content: "Send email" }],
    grantedPermissions: new Set(["write_external_side_effect"]),
  });

  assert.equal(first.status, "needs_approval");
  assert.equal(sendCount, 0);

  const approved = { ...first.approvalRequest, status: "approved" as const };
  const second = await agent.run({
    taskId: "tsk_1",
    userId: "usr_1",
    visibility: "private",
    systemPrompt: "Assistant",
    initialMessages: [{ role: "user", content: "Send email" }],
    grantedPermissions: new Set(["write_external_side_effect"]),
    approvedRequest: approved,
  });

  assert.equal(second.status, "completed");
  assert.equal(sendCount, 1);
});

test("duplicate queue delivery is idempotent and task state survives orchestrator restart", async () => {
  const sharedStorage = new InMemoryStorageAdapter();
  const h1 = createTestHarness({ storage: sharedStorage });

  let toolExecutions = 0;
  h1.tools.register({
    name: "audit_ping",
    description: "Idempotent check",
    enabled: true,
    permission: "read_runtime_context",
    sideEffect: false,
    timeoutSeconds: 5,
    idempotent: true,
    inputSchema: z.object({}),
    parametersJsonSchema: { type: "object" },
    handler: async () => {
      toolExecutions += 1;
      return { ok: true, run: toolExecutions };
    },
  });

  const user = await h1.orchestrator.registerUser({ email: "ops@qryptex.in", role: "admin" });
  const submitted = await h1.orchestrator.submitTask(user.id, {
    workflowId: "scheduled-task-v1",
    input: { toolName: "audit_ping", toolArguments: {} },
    idempotencyKey: "idem-ping-1",
  });

  const messages = await h1.queue.receive(10);
  assert.equal(messages.length, 1);

  // Simulate restart by instantiating a brand-new Orchestrator sharing the same durable storage
  const h2 = createTestHarness({ storage: sharedStorage });
  h2.tools.register({
    name: "audit_ping",
    description: "Idempotent check",
    enabled: true,
    permission: "read_runtime_context",
    sideEffect: false,
    timeoutSeconds: 5,
    idempotent: true,
    inputSchema: z.object({}),
    parametersJsonSchema: { type: "object" },
    handler: async () => {
      toolExecutions += 1;
      return { ok: true, run: toolExecutions };
    },
  });

  const res1 = await h2.orchestrator.handleQueueJob(messages[0]!.payload);
  assert.equal(res1.disposition, "ack");
  assert.equal(toolExecutions, 1);

  // Duplicate delivery must NOT re-execute the tool
  const res2 = await h2.orchestrator.handleQueueJob(messages[0]!.payload);
  assert.equal(res2.disposition, "ack");
  assert.equal(toolExecutions, 1);

  const status = await h2.orchestrator.getTaskStatus(submitted.task.id, user.id);
  assert.equal(status?.task.status, "succeeded");
});

test("private routes require valid signed token and enforce user isolation", async () => {
  const { orchestrator, handler, secrets } = createTestHarness();
  const u1 = await orchestrator.registerUser({ email: "u1@qryptex.in" });
  const u2 = await orchestrator.registerUser({ email: "u2@qryptex.in" });

  const secret = (await secrets.get("SESSION_SIGNING_SECRET"))!;
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const tok1 = await createSessionToken({ sub: u1.id, role: u1.role, exp }, secret);
  const tok2 = await createSessionToken({ sub: u2.id, role: u2.role, exp }, secret);

  const unauth = await handler(
    new Request("http://localhost:8787/v1/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workflowId: "scheduled-task-v1", input: {} }),
    })
  );
  assert.equal(unauth.status, 401);

  const created = await handler(
    new Request("http://localhost:8787/v1/tasks", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tok1}`,
      },
      body: JSON.stringify({
        workflowId: "scheduled-task-v1",
        input: { toolName: "current_time" },
      }),
    })
  );
  assert.equal(created.status, 202);
  const { taskId } = (await created.json()) as { taskId: string };

  // User 2 cannot inspect User 1's task
  const forbiddenRead = await handler(
    new Request(`http://localhost:8787/v1/tasks/${taskId}`, {
      headers: { Authorization: `Bearer ${tok2}` },
    })
  );
  assert.equal(forbiddenRead.status, 404);
});

test("packages/core/src contains zero platform-specific imports", () => {
  const coreSrcDir = path.resolve(import.meta.dirname, "../src");
  const forbidden = ["cloudflare:workers", "node:fs", "node:child_process", "from \"pg\"", "from 'pg'"];

  function scanDir(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scanDir(full);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        const content = fs.readFileSync(full, "utf8");
        for (const pattern of forbidden) {
          assert.equal(
            content.includes(pattern),
            false,
            `Forbidden platform import "${pattern}" found in ${full}`
          );
        }
      }
    }
  }

  scanDir(coreSrcDir);
});

test("indexed qryptex-seed.json retrieves grounded Qryptex website chunks", async () => {
  const seedPath = path.resolve(import.meta.dirname, "../src/knowledge/qryptex-seed.json");
  const chunks = JSON.parse(fs.readFileSync(seedPath, "utf8"));
  assert.equal(Array.isArray(chunks) && chunks.length >= 10, true);

  const { storage, handler } = createTestHarness();
  await storage.upsertKnowledgeChunks(chunks);

  const res = await handler(
    new Request("http://localhost:8787/v1/chat/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "Tell me about Qryptex cybersecurity and post-quantum cryptography",
        sessionId: "sess-seed-1",
      }),
    })
  );

  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    success: boolean;
    grounded: boolean;
    sources: Array<{ title: string; url: string }>;
  };
  assert.equal(body.success, true);
  assert.equal(body.grounded, true);
  assert.equal(body.sources.length > 0, true);
});

