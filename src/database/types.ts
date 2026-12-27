export type SqlParam =
  | string
  | number
  | boolean
  | bigint
  | Uint8Array
  | Date
  | null;

export type DatabaseDialect = "postgres" | "mysql" | "sqlite" | "custom";

export interface QueryResult<TRow = Record<string, unknown>> {
  readonly rows: readonly TRow[];
  readonly rowCount: number;
}

export interface ExecuteResult {
  readonly rowCount: number;
  readonly lastInsertRowId?: number | bigint;
}

export interface DatabaseTransaction {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<QueryResult<TRow>>;
  queryOne<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<TRow | null>;
  execute(sql: string, params?: readonly SqlParam[]): Promise<ExecuteResult>;
  transaction<T>(fn: (tx: DatabaseTransaction) => Promise<T>): Promise<T>;
}

export interface DatabaseAdapter extends DatabaseTransaction {
  readonly dialect: DatabaseDialect;
  connect(): Promise<void>;
  close(): Promise<void>;
  ping(): Promise<boolean>;
}

export interface DatabaseHealthStatus {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly error?: string;
}

/**
 * Structural interface matching NeoORM, Prisma, Drizzle, TypeORM, or custom
 * database clients (zero runtime dependency).
 */
export interface NeoOrmClientLike {
  // NeoORM / generic
  connect?: () => void | Promise<void>;
  close?: () => void | Promise<void>;
  disconnect?: () => void | Promise<void>;
  ping?: () => boolean | Promise<boolean>;
  execute?: (query: { text: string; params: unknown[] }) => Promise<unknown>;
  // Prisma / NeoORM
  $connect?: () => void | Promise<void>;
  $disconnect?: () => void | Promise<void>;
  $queryRawUnsafe?: (query: string, ...values: unknown[]) => Promise<unknown>;
  // TypeORM DataSource
  isInitialized?: boolean;
  initialize?: () => Promise<unknown>;
  destroy?: () => Promise<void>;
  query?: (sql: string, params?: unknown[]) => Promise<unknown>;
  // Drizzle underlying client handle (drizzle-orm >= 0.34)
  $client?: {
    query?: (sql: string, params?: unknown[]) => unknown | Promise<unknown>;
    unsafe?: (sql: string, params?: unknown[]) => Promise<unknown>;
    prepare?: (sql: string) => { get: (...params: unknown[]) => unknown };
    end?: () => void | Promise<void>;
    close?: () => void | Promise<void>;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  transaction?: <T>(fn: (tx: any) => Promise<T>) => Promise<T>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $transaction?: <T>(fn: (tx: any) => Promise<T>) => Promise<T>;
}

export function isDatabaseAdapter(value: unknown): value is DatabaseAdapter {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<DatabaseAdapter>;
  return (
    typeof candidate.dialect === "string" &&
    typeof candidate.connect === "function" &&
    typeof candidate.close === "function" &&
    typeof candidate.ping === "function" &&
    typeof candidate.query === "function" &&
    typeof candidate.execute === "function" &&
    typeof candidate.transaction === "function"
  );
}
