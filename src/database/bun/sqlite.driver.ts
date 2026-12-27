import { AsyncLocalStorage } from "node:async_hooks";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import type {
  DatabaseAdapter,
  DatabaseTransaction,
  ExecuteResult,
  QueryResult,
  SqlParam,
} from "../types.ts";

export interface BunSqliteOptions {
  readonly readonly?: boolean;
  readonly create?: boolean;
  readonly readwrite?: boolean;
  readonly strict?: boolean;
  /** Enable WAL journal mode for file-backed databases (default: `true`). */
  readonly wal?: boolean;
  /** Enable `PRAGMA foreign_keys = ON` (default: `true`). */
  readonly foreignKeys?: boolean;
  /** Set `PRAGMA busy_timeout` in milliseconds, or `false` to disable (default: `5000`). */
  readonly busyTimeout?: number | false;
}

function toSqliteBindings(params?: readonly SqlParam[]): SQLQueryBindings[] {
  if (!params || params.length === 0) return [];
  return params.map((p) => {
    if (p instanceof Date) return p.toISOString();
    if (typeof p === "boolean") return p ? 1 : 0;
    return p;
  });
}

interface SqliteTxContext {
  depth: number;
}

/**
 * Zero-dependency SQLite driver backed by Bun's built-in `bun:sqlite`.
 *
 * - Enables `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`, and
 *   `PRAGMA journal_mode = WAL` (for file-backed databases) by default.
 * - Serializes concurrent top-level transactions so parallel HTTP requests
 *   never interleave into each other's SQLite transaction.
 * - Supports nested savepoint transactions via both `tx.transaction()` and
 *   re-entrant `db.transaction()` inside the same async context.
 */
export class BunSqliteDriver implements DatabaseAdapter {
  readonly dialect = "sqlite" as const;

  private readonly filename: string;
  private readonly options: BunSqliteOptions;
  private db: Database | undefined;
  private readonly txStorage = new AsyncLocalStorage<SqliteTxContext>();
  private txTail: Promise<void> = Promise.resolve();

  constructor(filename = ":memory:", options: BunSqliteOptions = {}) {
    this.filename = filename;
    this.options = options;
  }

  private getDb(): Database {
    if (!this.db) {
      const db = new Database(this.filename, {
        readonly: this.options.readonly,
        create: this.options.create,
        readwrite: this.options.readwrite,
        strict: this.options.strict,
      });

      if (this.options.foreignKeys !== false) {
        db.run("PRAGMA foreign_keys = ON");
      }
      if (this.options.busyTimeout !== false) {
        const timeout = Math.max(0, Math.floor(this.options.busyTimeout ?? 5000));
        db.run(`PRAGMA busy_timeout = ${timeout}`);
      }
      if (
        this.options.wal !== false &&
        !this.options.readonly &&
        this.filename !== ":memory:"
      ) {
        db.run("PRAGMA journal_mode = WAL");
      }

      this.db = db;
    }
    return this.db;
  }

  async connect(): Promise<void> {
    this.getDb();
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = undefined;
    }
  }

  async ping(): Promise<boolean> {
    const db = this.getDb();
    const row = db.query("SELECT 1 AS ok").get() as { ok: number } | null;
    return row?.ok === 1;
  }

  async query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<QueryResult<TRow>> {
    const db = this.getDb();
    const stmt = db.query(sql);
    const bindings = toSqliteBindings(params);
    const rows = stmt.all(...bindings) as TRow[];
    return { rows, rowCount: rows.length };
  }

  async queryOne<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<TRow | null> {
    const res = await this.query<TRow>(sql, params);
    return res.rows[0] ?? null;
  }

  async execute(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<ExecuteResult> {
    const db = this.getDb();
    const stmt = db.query(sql);
    const bindings = toSqliteBindings(params);
    const result = stmt.run(...bindings);
    return {
      rowCount: result.changes,
      lastInsertRowId: result.lastInsertRowid,
    };
  }

  async transaction<T>(fn: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    const activeCtx = this.txStorage.getStore();
    if (activeCtx) {
      // Nested transaction within the same async execution context -> SAVEPOINT
      return this.runSavepoint(activeCtx, fn);
    }

    // Top-level transaction -> serialize via mutex queue so concurrent requests
    // never interleave into each other's SQLite transaction.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.txTail;
    this.txTail = prev.then(() => gate);
    await prev;

    const db = this.getDb();
    const ctx: SqliteTxContext = { depth: 1 };
    const tx = this.createTxHandle(ctx);

    try {
      db.run("BEGIN");
      const value = await this.txStorage.run(ctx, () => fn(tx));
      db.run("COMMIT");
      return value;
    } catch (err) {
      try {
        db.run("ROLLBACK");
      } catch {
        // Ignore secondary rollback errors (e.g. if connection was closed)
      }
      throw err;
    } finally {
      release();
    }
  }

  private async runSavepoint<T>(
    ctx: SqliteTxContext,
    fn: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const db = this.getDb();
    ctx.depth++;
    const savepoint = `modwire_sp_${ctx.depth}`;
    const tx = this.createTxHandle(ctx);

    db.run(`SAVEPOINT ${savepoint}`);
    try {
      const value = await fn(tx);
      db.run(`RELEASE SAVEPOINT ${savepoint}`);
      return value;
    } catch (err) {
      try {
        db.run(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.run(`RELEASE SAVEPOINT ${savepoint}`);
      } catch {
        // Ignore secondary rollback errors
      }
      throw err;
    } finally {
      ctx.depth--;
    }
  }

  private createTxHandle(ctx: SqliteTxContext): DatabaseTransaction {
    return {
      query: (sql, params) => this.query(sql, params),
      queryOne: (sql, params) => this.queryOne(sql, params),
      execute: (sql, params) => this.execute(sql, params),
      transaction: (fn) => this.runSavepoint(ctx, fn),
    };
  }
}
