export type ToolPermission =
  | "read_public_data"
  | "read_runtime_context"
  | "read_private_data"
  | "write_external_side_effect";

export interface PolicyEvaluationContext {
  visibility: "public" | "private";
  userId: string;
  grantedPermissions: ReadonlySet<ToolPermission>;
  approvedRequestId?: string;
}

export interface PolicyToolMetadata {
  name: string;
  enabled: boolean;
  permission: ToolPermission;
  sideEffect: boolean;
}

export type PolicyDecision =
  | { allowed: true; requiresApproval: false }
  | { allowed: true; requiresApproval: true; reason: string }
  | { allowed: false; reason: string };

/**
 * Deny-by-default security policy engine governing tool execution and memory access.
 */
export class PolicyEngine {
  evaluateToolCall(
    tool: PolicyToolMetadata | undefined,
    ctx: PolicyEvaluationContext
  ): PolicyDecision {
    if (!tool) {
      return { allowed: false, reason: "Tool is not registered in the trusted registry." };
    }

    if (!tool.enabled) {
      return { allowed: false, reason: `Tool "${tool.name}" is disabled.` };
    }

    // Rule: Public website chatbot requests cannot invoke private tools or side-effect tools
    if (ctx.visibility === "public") {
      if (tool.sideEffect || tool.permission !== "read_public_data") {
        return {
          allowed: false,
          reason: `Public requests cannot invoke tool "${tool.name}" (permission: ${tool.permission}).`,
        };
      }
      return { allowed: true, requiresApproval: false };
    }

    // Rule: Explicit permission required for every tool call
    if (!ctx.grantedPermissions.has(tool.permission)) {
      return {
        allowed: false,
        reason: `Missing required permission "${tool.permission}" for tool "${tool.name}".`,
      };
    }

    // Rule: Side-effecting tools require explicit human approval in v1
    if (tool.sideEffect && !ctx.approvedRequestId) {
      return {
        allowed: true,
        requiresApproval: true,
        reason: `External side-effect tool "${tool.name}" requires explicit human approval in v1.`,
      };
    }

    return { allowed: true, requiresApproval: false };
  }

  canAccessPrivateMemory(visibility: "public" | "private"): boolean {
    return visibility === "private";
  }
}
