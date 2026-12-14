import type { QueueJobPayload } from "../../core/src/contracts/ports.ts";
import type { Orchestrator } from "../../core/src/engines/orchestrator.ts";
import type { CFWorkflow, CFWorkflowEvent, CFWorkflowStep } from "./cf-types.ts";

/**
 * Executes a queued workflow job durably inside Cloudflare Workflows (`step.do` / `step.sleep`),
 * or falls back cleanly to Queue-based execution when Workflows binding is unavailable.
 */
export async function dispatchDurableWorkflowOrQueue(params: {
  payload: QueueJobPayload;
  workflowBinding?: CFWorkflow<QueueJobPayload>;
  orchestrator: Orchestrator;
}): Promise<{ mode: "cloudflare_workflow" | "queue_fallback" }> {
  if (params.workflowBinding) {
    await params.workflowBinding.create({
      id: params.payload.executionId,
      params: params.payload,
    });
    return { mode: "cloudflare_workflow" };
  }

  await params.orchestrator.queue.enqueue(params.payload);
  return { mode: "queue_fallback" };
}

export async function executeCloudflareWorkflowRun(
  event: CFWorkflowEvent<QueueJobPayload>,
  step: CFWorkflowStep,
  orchestrator: Orchestrator
): Promise<{ disposition: string }> {
  const outcome = await step.do("run-orchestrator-job", async () => {
    return orchestrator.handleQueueJob(event.payload);
  });

  if (outcome.disposition === "retry" && outcome.delaySeconds) {
    await step.sleep("retry-backoff", `${outcome.delaySeconds} seconds`);
    await step.do("retry-orchestrator-job", async () => {
      return orchestrator.handleQueueJob({
        ...event.payload,
        attempt: event.payload.attempt + 1,
      });
    });
  }

  return { disposition: outcome.disposition };
}
