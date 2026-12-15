declare module "cloudflare:workers" {
  export class WorkflowEntrypoint<TEnv = unknown, TParams = unknown> {
    protected readonly env: TEnv;
    constructor(ctx: unknown, env: TEnv);
  }
}
