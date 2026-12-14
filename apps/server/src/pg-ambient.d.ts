declare module "pg" {
  export interface QueryResult<TRow = Record<string, unknown>> {
    rows: TRow[];
    rowCount: number | null;
  }
  export interface PoolClient {
    query<TRow = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[]
    ): Promise<QueryResult<TRow>>;
    release(): void;
  }
  export class Pool {
    constructor(config?: { connectionString?: string; max?: number });
    query<TRow = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[]
    ): Promise<QueryResult<TRow>>;
    connect(): Promise<PoolClient>;
    end(): Promise<void>;
  }
}
