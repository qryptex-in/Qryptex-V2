import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  PostgresConcurrencyCoordinator,
  PostgresQueueAdapter,
  PostgresSchedulerAdapter,
  PostgresStorageAdapter,
  runPostgresMigrations,
  type PgPoolLike,
} from "../../../packages/adapters-postgres/src/index.ts";
import {
  CryptoIdGenerator,
  InMemoryConcurrencyCoordinator,
  InMemoryQueueAdapter,
  InMemoryRateLimiter,
  InMemorySchedulerAdapter,
  InMemoryStorageAdapter,
  Orchestrator,
  RUNTIME_LIMITS,
  StructuredConsoleLogger,
  SystemClock,
  createRuntimeHttpHandler,
  type ConcurrencyCoordinator,
  type KnowledgeChunk,
  type QueueAdapter,
  type SchedulerAdapter,
  type SecretProvider,
  type StorageAdapter,
} from "../../../packages/core/src/index.ts";
import { GeminiModelProvider } from "../../../packages/providers-gemini/src/index.ts";

/**
 * Loads .env files without overwriting already-present environment variables (e.g., Docker Compose env).
 */
function loadEnvFileIfExists(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const hashIdx = value.indexOf(" #");
      if (hashIdx !== -1) {
        value = value.slice(0, hashIdx).trim();
      }
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

class EnvSecretProvider implements SecretProvider {
  async get(key: string): Promise<string | undefined> {
    const direct = process.env[key];
    if (direct) return direct;
    const filePath = process.env[`${key}_FILE`];
    if (filePath && fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, "utf8").trim();
    }
    return undefined;
  }
}

async function seedKnowledgeFromFile(
  storage: StorageAdapter,
  logger: StructuredConsoleLogger
): Promise<void> {
  const seedPath =
    process.env.KNOWLEDGE_SEED_PATH ??
    path.resolve(import.meta.dirname, "../../../packages/core/src/knowledge/qryptex-seed.json");

  if (!fs.existsSync(seedPath)) {
    logger.warn("Knowledge seed file not found; skipping seed", { seedPath });
    return;
  }

  const raw = fs.readFileSync(seedPath, "utf8");
  const chunks = JSON.parse(raw) as KnowledgeChunk[];
  if (Array.isArray(chunks) && chunks.length > 0) {
    await storage.upsertKnowledgeChunks(chunks);
    logger.info("Knowledge chunks synchronized", { count: chunks.length });
  }
}

async function loadSystemInstructions(
  logger: StructuredConsoleLogger
): Promise<string | undefined> {
  const instructionsPath =
    process.env.SYSTEM_INSTRUCTIONS_PATH?.trim() ||
    path.resolve(import.meta.dirname, "../../../prompts/qryptex-assistant.md");

  if (!fs.existsSync(instructionsPath)) {
    logger.warn("System instructions file not found; using built-in defaults", {
      instructionsPath,
    });
    return undefined;
  }

  const content = fs.readFileSync(instructionsPath, "utf8").trim();
  if (!content) return undefined;
  logger.info("Loaded model system instructions", { instructionsPath });
  return content;
}

async function main(): Promise<void> {
  // Load local .env files (apps/server/.env first, then repository root .env)
  loadEnvFileIfExists(path.resolve(import.meta.dirname, "../.env"));
  loadEnvFileIfExists(path.resolve(import.meta.dirname, "../../../.env"));

  const logger = new StructuredConsoleLogger(
    (process.env.LOG_LEVEL as "debug" | "info" | "warn" | "error") ?? "info"
  );
  const clock = new SystemClock();
  const ids = new CryptoIdGenerator();
  const secrets = new EnvSecretProvider();

  const maxSlots = Number(
    process.env.MAX_CONCURRENT_AGENT_SLOTS ?? RUNTIME_LIMITS.defaultMaxConcurrentAgentSlots
  );
  const appEnv = (process.env.APP_ENV ?? "development").toLowerCase();
  const runtimeAdapter = (process.env.RUNTIME_ADAPTER ?? "docker").toLowerCase();
  const databaseUrl = process.env.DATABASE_URL?.trim();

  let pool: PgPoolLike | null = null;
  let storage: StorageAdapter;
  let queue: QueueAdapter;
  let scheduler: SchedulerAdapter;
  let concurrency: ConcurrencyCoordinator;

  if (runtimeAdapter !== "memory" && databaseUrl) {
    const pgModule = await import("pg");
    const pgPool = new pgModule.Pool({
      connectionString: databaseUrl,
      max: Number(process.env.PG_POOL_MAX ?? 10),
    });
    pool = pgPool;

    const applied = await runPostgresMigrations(pgPool);
    if (applied.length > 0) {
      logger.info("Applied PostgreSQL migrations", { applied });
    }

    storage = new PostgresStorageAdapter(pgPool);
    queue = new PostgresQueueAdapter(pgPool);
    scheduler = new PostgresSchedulerAdapter(pgPool);
    concurrency = new PostgresConcurrencyCoordinator(pgPool, maxSlots, ids);
  } else {
    if (appEnv === "production" && runtimeAdapter !== "memory") {
      throw new Error(
        "DATABASE_URL is required in production. Run via `docker compose up --build` or set DATABASE_URL."
      );
    }

    logger.warn(
      "Starting @qryptex/server in ephemeral in-memory dev mode (no durable persistence). Set DATABASE_URL or run `docker compose up --build` for PostgreSQL.",
      { appEnv, runtimeAdapter }
    );
    storage = new InMemoryStorageAdapter();
    queue = new InMemoryQueueAdapter(clock);
    scheduler = new InMemorySchedulerAdapter();
    concurrency = new InMemoryConcurrencyCoordinator(maxSlots, clock, ids);
  }

  const model = new GeminiModelProvider({
    secrets,
    logger,
    model: process.env.GEMINI_MODEL || undefined,
  });

  const systemInstructions = await loadSystemInstructions(logger);

  const orchestrator = new Orchestrator({
    storage,
    queue,
    scheduler,
    concurrency,
    model,
    clock,
    ids,
    logger,
    systemInstructions,
  });

  await orchestrator.ensureBuiltinWorkflowsPersisted();
  await seedKnowledgeFromFile(storage, logger);

  const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? "http://localhost:4321")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  const httpHandler = createRuntimeHttpHandler({
    orchestrator,
    rateLimiter: new InMemoryRateLimiter(clock),
    secrets,
    allowedOrigins,
  });

  const mode = (process.env.PROCESS_MODE ?? "single").toLowerCase();
  const runApi = mode === "single" || mode === "api";
  const runWorker = mode === "single" || mode === "worker";

  let server: http.Server | undefined;
  let workerTimer: ReturnType<typeof setInterval> | undefined;
  let schedulerTimer: ReturnType<typeof setInterval> | undefined;
  let shuttingDown = false;

  if (runApi) {
    const port = Number(process.env.PORT ?? 8787);
    server = http.createServer(async (req, res) => {
      try {
        const origin = `http://${req.headers.host ?? `localhost:${port}`}`;
        const url = new URL(req.url ?? "/", origin);

        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(", "));
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > RUNTIME_LIMITS.maxRequestBodyBytes + 1024) {
            res.writeHead(413, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                success: false,
                code: "PAYLOAD_TOO_LARGE",
                message: "Request body exceeds maximum size limit.",
              })
            );
            return;
          }
          chunks.push(buf);
        }

        const hasBody = req.method !== "GET" && req.method !== "HEAD" && chunks.length > 0;
        const webReq = new Request(url.toString(), {
          method: req.method,
          headers,
          body: hasBody ? Buffer.concat(chunks) : undefined,
        });

        const webRes = await httpHandler(webReq);
        const outHeaders: Record<string, string> = {};
        webRes.headers.forEach((value, key) => {
          outHeaders[key] = value;
        });

        res.writeHead(webRes.status, outHeaders);
        const bodyBuf = Buffer.from(await webRes.arrayBuffer());
        res.end(bodyBuf);
      } catch (err) {
        logger.error("Node HTTP bridge error", {
          error: err instanceof Error ? err.message : String(err),
        });
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
        }
        res.end(JSON.stringify({ success: false, message: "Internal Server Error" }));
      }
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          reject(
            new Error(
              `Port ${port} is already in use. Stop the existing process on ${port}, or start with PORT=8788 pnpm start and set AGENT_RUNTIME_URL=http://localhost:8788 in .env.`
            )
          );
          return;
        }
        reject(err);
      };
      server!.once("error", onError);
      server!.listen(port, "0.0.0.0", () => {
        server!.off("error", onError);
        resolve();
      });
    });
    logger.info("Qryptex Agent Runtime HTTP API listening", {
      port,
      mode,
      maxSlots,
      storage: pool ? "postgres" : "in-memory-dev",
    });
  }

  if (runWorker) {
    const pollQueue = async () => {
      if (shuttingDown || !queue.receive) return;
      try {
        const messages = await queue.receive(4);
        for (const msg of messages) {
          const outcome = await orchestrator.handleQueueJob(msg.payload);
          if (outcome.disposition === "ack") {
            await queue.ack?.(msg.receiptId);
          } else if (outcome.disposition === "retry") {
            await queue.nack?.(msg.receiptId, outcome.delaySeconds ?? 5);
          } else {
            await queue.deadLetter?.(msg.payload, "Exceeded max attempts");
            await queue.ack?.(msg.receiptId);
          }
        }
      } catch (err) {
        logger.error("Queue polling error", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    const pollScheduler = async () => {
      if (shuttingDown) return;
      try {
        await orchestrator.processDueScheduledJobs(10);
      } catch (err) {
        logger.error("Scheduler polling error", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    workerTimer = setInterval(() => void pollQueue(), 1500);
    schedulerTimer = setInterval(() => void pollScheduler(), 5000);
    logger.info("Background queue & scheduler loops active", { mode });
  }

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down qryptex-agent-runtime server");
    if (workerTimer) clearInterval(workerTimer);
    if (schedulerTimer) clearInterval(schedulerTimer);
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    if (pool) {
      await pool.end();
    }
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main().catch((err) => {
  console.error("FATAL SERVER STARTUP ERROR:", err);
  process.exit(1);
});
