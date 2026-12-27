import type {
  DatabaseAdapter,
  DatabaseDialect,
  DatabaseTransaction,
  ExecuteResult,
  QueryResult,
  SqlParam,
} from "../types.ts";

/**
 * Structural subset of TypeORM `EntityManager` (zero runtime dependency on `typeorm`).
 */
export interface TypeOrmEntityManagerLike {
  query<T = unknown>(sql: string, parameters?: unknown[]): Promise<T>;
  transaction?<T>(
    fn: (manager: TypeOrmEntityManagerLike) => Promise<T>,
  ): Promise<T>;
}

/**
 * Structural subset of TypeORM `DataSource` (zero runtime dependency on `typeorm`).
 */
export interface TypeOrmDataSourceLike extends TypeOrmEntityManagerLike {
  readonly isInitialized: boolean;
  readonly options?: { readonly type?: string };
  initialize(): Promise<unknown>;
  destroy(): Promise<void>;
  transaction<T>(
    fn: (manager: TypeOrmEntityManagerLike) => Promise<T>,
  ): Promise<T>;
}

function inferTypeOrmDialect(
  dataSource: TypeOrmDataSourceLike,
): DatabaseDialect {
  const type = dataSource.options?.type?.toLowerCase();
  if (type === "postgres" || type === "cockroachdb") return "postgres";
  if (type === "mysql" || type === "mariadb") return "mysql";
  if (
    type === "sqlite" ||
    type === "better-sqlite3" ||
    type === "sqljs" ||
    type === "capacitor"
  ) {
    return "sqlite";
  }
  return "custom";
}

function wrapTypeOrmManager(
  manager: TypeOrmEntityManagerLike,
): DatabaseTransaction {
  const tx: DatabaseTransaction = {
    async query<TRow = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<QueryResult<TRow>> {
      const res = await manager.query(sql, params ? [...params] : undefined);
      const rows = Array.isArray(res) ? (res as TRow[]) : [];
      return { rows, rowCount: rows.length };
    },
    async queryOne<TRow = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<TRow | null> {
      const res = await tx.query<TRow>(sql, params);
      return res.rows[0] ?? null;
    },
    async execute(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<ExecuteResult> {
      const res = await manager.query(sql, params ? [...params] : undefined);
      if (Array.isArray(res)) {
        // Postgres RETURNING or [rows, affectedCount] tuple
        const affected = typeof res[1] === "number" ? res[1] : res.length;
        return { rowCount: affected };
      }
      if (res && typeof res === "object") {
        const obj = res as {
          affected?: number;
          affectedRows?: number;
          changes?: number;
          rowCount?: number;
          insertId?: number | bigint;
          lastInsertRowid?: number | bigint;
        };
        return {
          rowCount:
            obj.affected ?? obj.affectedRows ?? obj.changes ?? obj.rowCount ?? 0,
          lastInsertRowId: obj.insertId ?? obj.lastInsertRowid,
        };
      }
      return { rowCount: 0 };
    },
    async transaction<T>(
      fn: (nested: DatabaseTransaction) => Promise<T>,
    ): Promise<T> {
      const sp = `modwire_sp_${Math.random().toString(36).slice(2, 10)}`;
      await manager.query(`SAVEPOINT ${sp}`);
      try {
        const result = await fn(tx);
        await manager.query(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        try {
          await manager.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          await manager.query(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // Ignore secondary rollback errors
        }
        throw err;
      }
    },
  };
  return tx;
}

/**
 * Zero-dependency `DatabaseAdapter` wrapper for TypeORM `DataSource`.
 *
 * Works with `DatabaseModule.forRoot(new TypeOrmAdapter(dataSource), { global: true })`
 * — automatically runs `initialize()` on startup, `destroy()` on shutdown, and `SELECT 1` on `ping()`.
 */
export class TypeOrmAdapter<
  TDataSource extends TypeOrmDataSourceLike = TypeOrmDataSourceLike,
> implements DatabaseAdapter
{
  readonly dialect: DatabaseDialect;
  readonly dataSource: TDataSource;

  constructor(dataSource: TDataSource, dialect?: DatabaseDialect) {
    this.dataSource = dataSource;
    this.dialect = dialect ?? inferTypeOrmDialect(dataSource);
  }

  async connect(): Promise<void> {
    if (!this.dataSource.isInitialized) {
      await this.dataSource.initialize();
    }
  }

  async close(): Promise<void> {
    if (this.dataSource.isInitialized) {
      await this.dataSource.destroy();
    }
  }

  async ping(): Promise<boolean> {
    await this.dataSource.query("SELECT 1");
    return true;
  }

  async query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<QueryResult<TRow>> {
    return wrapTypeOrmManager(this.dataSource).query<TRow>(sql, params);
  }

  async queryOne<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<TRow | null> {
    return wrapTypeOrmManager(this.dataSource).queryOne<TRow>(sql, params);
  }

  async execute(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<ExecuteResult> {
    return wrapTypeOrmManager(this.dataSource).execute(sql, params);
  }

  async transaction<T>(
    fn: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return this.dataSource.transaction((manager) =>
      fn(wrapTypeOrmManager(manager)),
    );
  }
}
