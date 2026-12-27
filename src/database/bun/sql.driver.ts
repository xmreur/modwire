import type {
  DatabaseAdapter,
  DatabaseDialect,
  DatabaseTransaction,
  ExecuteResult,
  QueryResult,
  SqlParam,
} from "../types.ts";

export type BunSqlConfig =
  | string
  | URL
  | ConstructorParameters<typeof Bun.SQL>[0];

function inferDialect(config: BunSqlConfig): DatabaseDialect {
  const url =
    typeof config === "string"
      ? config
      : config instanceof URL
        ? config.toString()
        : typeof config === "object" && config !== null && "url" in config
          ? String((config as { url?: unknown }).url ?? "")
          : "";

  const lower = url.toLowerCase();
  if (lower.startsWith("postgres://") || lower.startsWith("postgresql://")) {
    return "postgres";
  }
  if (lower.startsWith("mysql://") || lower.startsWith("mysql2://")) {
    return "mysql";
  }
  if (
    lower.startsWith("sqlite://") ||
    lower.startsWith("file:") ||
    lower === ":memory:"
  ) {
    return "sqlite";
  }
  if (typeof config === "object" && config !== null && "adapter" in config) {
    const adapter = String((config as { adapter?: unknown }).adapter ?? "");
    if (adapter === "postgres" || adapter === "mysql" || adapter === "sqlite") {
      return adapter;
    }
  }
  return "postgres";
}

function normalizeSqlParams(params?: readonly SqlParam[]): unknown[] {
  if (!params || params.length === 0) return [];
  return [...params];
}

interface BunSqlResult extends Array<Record<string, unknown>> {
  readonly count?: number;
  readonly lastInsertRowid?: number | bigint;
}

interface BunTransactionLike {
  unsafe(query: string, params?: unknown[]): Promise<unknown>;
  savepoint?<T>(fn: (sp: BunTransactionLike) => Promise<T>): Promise<T>;
}

function wrapBunTx(bunTx: BunTransactionLike): DatabaseTransaction {
  const tx: DatabaseTransaction = {
    async query<TRow = Record<string, unknown>>(
      queryText: string,
      params?: readonly SqlParam[],
    ): Promise<QueryResult<TRow>> {
      const rows = (await bunTx.unsafe(
        queryText,
        normalizeSqlParams(params),
      )) as unknown as BunSqlResult;
      const arrayRows = Array.from(rows) as unknown as TRow[];
      return {
        rows: arrayRows,
        rowCount: rows.count ?? arrayRows.length,
      };
    },
    async queryOne<TRow = Record<string, unknown>>(
      queryText: string,
      params?: readonly SqlParam[],
    ): Promise<TRow | null> {
      const res = await tx.query<TRow>(queryText, params);
      return res.rows[0] ?? null;
    },
    async execute(
      queryText: string,
      params?: readonly SqlParam[],
    ): Promise<ExecuteResult> {
      const res = (await bunTx.unsafe(
        queryText,
        normalizeSqlParams(params),
      )) as unknown as BunSqlResult;
      return {
        rowCount: res.count ?? res.length ?? 0,
        lastInsertRowId: res.lastInsertRowid,
      };
    },
    async transaction<T>(fn: (nested: DatabaseTransaction) => Promise<T>): Promise<T> {
      if (typeof bunTx.savepoint === "function") {
        return bunTx.savepoint((sp) => fn(wrapBunTx(sp)));
      }
      // Fallback manual savepoint if runtime doesn't expose .savepoint()
      const spName = `modwire_sp_${Math.random().toString(36).slice(2, 10)}`;
      await bunTx.unsafe(`SAVEPOINT ${spName}`);
      try {
        const result = await fn(tx);
        await bunTx.unsafe(`RELEASE SAVEPOINT ${spName}`);
        return result;
      } catch (err) {
        try {
          await bunTx.unsafe(`ROLLBACK TO SAVEPOINT ${spName}`);
          await bunTx.unsafe(`RELEASE SAVEPOINT ${spName}`);
        } catch {
          // Ignore secondary rollback error
        }
        throw err;
      }
    },
  };
  return tx;
}

/**
 * Zero-dependency PostgreSQL / MySQL / SQLite driver backed by Bun 1.5's
 * built-in `Bun.SQL`, supporting parameterized queries, transactions, and
 * nested savepoints.
 */
export class BunSqlDriver implements DatabaseAdapter {
  readonly dialect: DatabaseDialect;

  private readonly config: BunSqlConfig;
  private sql: Bun.SQL | undefined;

  constructor(config: BunSqlConfig, dialect?: DatabaseDialect) {
    this.config = config;
    this.dialect = dialect ?? inferDialect(config);
  }

  private getSql(): Bun.SQL {
    if (!this.sql) {
      this.sql = new Bun.SQL(
        this.config as ConstructorParameters<typeof Bun.SQL>[0],
      );
    }
    return this.sql;
  }

  async connect(): Promise<void> {
    const sql = this.getSql();
    await sql.unsafe("SELECT 1");
  }

  async close(): Promise<void> {
    if (this.sql) {
      await this.sql.close();
      this.sql = undefined;
    }
  }

  async ping(): Promise<boolean> {
    const sql = this.getSql();
    await sql.unsafe("SELECT 1");
    return true;
  }

  async query<TRow = Record<string, unknown>>(
    queryText: string,
    params?: readonly SqlParam[],
  ): Promise<QueryResult<TRow>> {
    const sql = this.getSql();
    const rows = (await sql.unsafe(
      queryText,
      normalizeSqlParams(params),
    )) as unknown as BunSqlResult;
    const arrayRows = Array.from(rows) as unknown as TRow[];
    return {
      rows: arrayRows,
      rowCount: rows.count ?? arrayRows.length,
    };
  }

  async queryOne<TRow = Record<string, unknown>>(
    queryText: string,
    params?: readonly SqlParam[],
  ): Promise<TRow | null> {
    const res = await this.query<TRow>(queryText, params);
    return res.rows[0] ?? null;
  }

  async execute(
    queryText: string,
    params?: readonly SqlParam[],
  ): Promise<ExecuteResult> {
    const sql = this.getSql();
    const res = (await sql.unsafe(
      queryText,
      normalizeSqlParams(params),
    )) as unknown as BunSqlResult;
    return {
      rowCount: res.count ?? res.length ?? 0,
      lastInsertRowId: res.lastInsertRowid,
    };
  }

  async transaction<T>(
    fn: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const sql = this.getSql();
    return sql.begin(async (bunTx) =>
      fn(wrapBunTx(bunTx as unknown as BunTransactionLike)),
    );
  }
}
