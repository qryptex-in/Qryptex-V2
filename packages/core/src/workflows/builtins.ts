import { WorkflowDefinitionSchema, type WorkflowDefinition } from "../contracts/workflow.ts";

export const WEBSITE_QUERY_WORKFLOW: WorkflowDefinition = WorkflowDefinitionSchema.parse({
  id: "website-query-v1",
  name: "Qryptex public website query",
  version: "1.0.0",
  visibility: "public",
  trigger: {
    type: "http",
    path: "/v1/chat/query",
  },
  steps: [
    { id: "validate", type: "validate_input" },
    { id: "retrieve", type: "retrieve_knowledge", source: "qryptex_public_website" },
    { id: "answer", type: "model_generate", provider: "gemini", grounded_only: true },
    { id: "respond", type: "return_result", include_sources: true },
  ],
  fallback: {
    when: "no_relevant_knowledge",
    response:
      "I couldn't find that information in the published Qryptex website. Please contact Qryptex for confirmation.",
  },
});

export const SCHEDULED_TASK_WORKFLOW: WorkflowDefinition = WorkflowDefinitionSchema.parse({
  id: "scheduled-task-v1",
  name: "Generic scheduled task",
  version: "1.0.0",
  visibility: "private",
  trigger: {
    type: "schedule",
  },
  steps: [
    { id: "load_task", type: "load_task_context" },
    { id: "execute", type: "tool_call", requires_policy_check: true },
    { id: "complete", type: "persist_result" },
  ],
});

export const BUILTIN_WORKFLOWS: readonly WorkflowDefinition[] = [
  WEBSITE_QUERY_WORKFLOW,
  SCHEDULED_TASK_WORKFLOW,
];
