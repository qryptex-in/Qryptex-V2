// Structural TypeScript interfaces matching Cloudflare Workers runtime APIs

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: {
    changes?: number;
  };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

export interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface CFQueue<TBody = unknown> {
  send(message: TBody, options?: { delaySeconds?: number }): Promise<void>;
}

export interface CFQueueMessage<TBody = unknown> {
  readonly id: string;
  readonly body: TBody;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface CFMessageBatch<TBody = unknown> {
  readonly queue: string;
  readonly messages: readonly CFQueueMessage<TBody>[];
}

export interface DurableObjectId {
  toString(): string;
}

export interface DurableObjectStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

export interface DurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export interface DurableObjectState {
  storage: DurableObjectStorage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

export interface CFWorkflowInstance {
  id: string;
}

export interface CFWorkflow<TParams = unknown> {
  create(options?: { id?: string; params?: TParams }): Promise<CFWorkflowInstance>;
}

export interface CFWorkflowStep {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: string | number): Promise<void>;
}

export interface CFWorkflowEvent<TParams = unknown> {
  payload: TParams;
  timestamp: Date;
  instanceId: string;
}

export interface CFExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface CFScheduledController {
  cron: string;
  scheduledTime: number;
}
