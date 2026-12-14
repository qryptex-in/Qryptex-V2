import { WorkflowEntrypoint } from "cloudflare:workers";
import {
  AgentConcurrencyDO,
  CloudflareQueueAdapter,
  D1SchedulerAdapter,
  D1StorageAdapter,
  DurableObjectConcurrencyCoordinator,
  KvRateLimiter,
  executeCloudflareWorkflowRun,
  type CFExecutionContext,
  type CFMessageBatch,
  type CFQueue,
  type CFScheduledController,
  type CFWorkflow,
  type CFWorkflowEvent,
  type CFWorkflowStep,
  type D1Database,
  type DurableObjectNamespace,
  type KVNamespace,
} from "../../../packages/adapters-cloudflare/src/index.ts";
import {
  CryptoIdGenerator,
  Orchestrator,
  StructuredConsoleLogger,
  SystemClock,
  createRuntimeHttpHandler,
  type QueueJobPayload,
  type SecretProvider,
} from "../../../packages/core/src/index.ts";
import { GeminiModelProvider } from "../../../packages/providers-gemini/src/index.ts";

export interface WorkerEnv {
  DB: D1Database;
  CACHE: KVNamespace;
  TASK_QUEUE: CFQueue<QueueJobPayload>;
  CONCURRENCY_DO: DurableObjectNamespace;
  QRYPTEX_WORKFLOW?: CFWorkflow<QueueJobPayload>;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  SESSION_SIGNING_SECRET?: string;
  ALLOWED_ORIGINS?: string;
  MAX_CONCURRENT_AGENT_SLOTS?: string;
}

class WorkerSecretProvider implements SecretProvider {
  private readonly env: WorkerEnv;

  constructor(env: WorkerEnv) {
    this.env = env;
  }

  async get(key: string): Promise<string | undefined> {
    if (key === "GEMINI_API_KEY") return this.env.GEMINI_API_KEY;
    if (key === "GEMINI_MODEL") return this.env.GEMINI_MODEL;
    if (key === "SESSION_SIGNING_SECRET") return this.env.SESSION_SIGNING_SECRET;
    return undefined;
  }
}

function buildOrchestrator(env: WorkerEnv) {
  const clock = new SystemClock();
  const ids = new CryptoIdGenerator();
  const logger = new StructuredConsoleLogger("info");
  const secrets = new WorkerSecretProvider(env);

  const storage = new D1StorageAdapter(env.DB);
  const queue = new CloudflareQueueAdapter(env.TASK_QUEUE);
  const scheduler = new D1SchedulerAdapter(env.DB);
  const concurrency = new DurableObjectConcurrencyCoordinator(env.CONCURRENCY_DO);
  const model = new GeminiModelProvider({
    secrets,
    logger,
    model: env.GEMINI_MODEL,
  });

  const orchestrator = new Orchestrator({
    storage,
    queue,
    scheduler,
    concurrency,
    model,
    clock,
    ids,
    logger,
  });

  return { orchestrator, clock, logger, secrets };
}

export { AgentConcurrencyDO };

export class QryptexWorkflow extends WorkflowEntrypoint<WorkerEnv, QueueJobPayload> {
  async run(
    event: CFWorkflowEvent<QueueJobPayload>,
    step: CFWorkflowStep
  ): Promise<{ disposition: string }> {
    const { orchestrator } = buildOrchestrator(this.env);
    return executeCloudflareWorkflowRun(event, step, orchestrator);
  }
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    _ctx: CFExecutionContext
  ): Promise<Response> {
    const { orchestrator, clock, secrets } = buildOrchestrator(env);
    const rateLimiter = new KvRateLimiter(env.CACHE, clock);
    const allowedOrigins = (env.ALLOWED_ORIGINS ?? "https://qryptex.in,http://localhost:4321")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);

    const handler = createRuntimeHttpHandler({
      orchestrator,
      rateLimiter,
      secrets,
      allowedOrigins,
    });

    return handler(request);
  },

  async queue(
    batch: CFMessageBatch<QueueJobPayload>,
    env: WorkerEnv
  ): Promise<void> {
    const { orchestrator, logger } = buildOrchestrator(env);

    for (const msg of batch.messages) {
      try {
        if (env.QRYPTEX_WORKFLOW) {
          await env.QRYPTEX_WORKFLOW.create({
            id: msg.body.executionId,
            params: msg.body,
          });
          msg.ack();
          continue;
        }

        const outcome = await orchestrator.handleQueueJob(msg.body);
        if (outcome.disposition === "ack") {
          msg.ack();
        } else if (outcome.disposition === "retry") {
          msg.retry({ delaySeconds: outcome.delaySeconds ?? 5 });
        } else {
          logger.error("Queue message exceeded retries; relying on DLQ", {
            jobId: msg.body.jobId,
          });
          msg.retry({ delaySeconds: 30 });
        }
      } catch (err) {
        logger.error("Cloudflare Queue consumer error", {
          jobId: msg.body.jobId,
          error: err instanceof Error ? err.message : String(err),
        });
        msg.retry({ delaySeconds: 10 });
      }
    }
  },

  async scheduled(
    _controller: CFScheduledController,
    env: WorkerEnv,
    ctx: CFExecutionContext
  ): Promise<void> {
    const { orchestrator } = buildOrchestrator(env);
    ctx.waitUntil(orchestrator.processDueScheduledJobs(10));
  },
};
