import type {
  DatabaseAdapter,
  DatabaseDialect,
  DatabaseTransaction,
  ExecuteResult,
  QueryResult,
  SqlParam,
} from "../types.ts";

/**
 * Structural subset of `PrismaClient` (zero runtime dependency on `@prisma/client`).
 */
export interface PrismaTransactionLike {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

export interface PrismaClientLike extends PrismaTransactionLike {
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
  $transaction<T>(fn: (tx: PrismaTransactionLike) => Promise<T>): Promise<T>;
}

function wrapPrismaTx(txClient: PrismaTransactionLike): DatabaseTransaction {
  const tx: DatabaseTransaction = {
    async query<TRow = Record<string, unknown>>(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<QueryResult<TRow>> {
      const rows = await txClient.$queryRawUnsafe<TRow[]>(
        sql,
        ...(params ?? []),
      );
      const list = Array.isArray(rows) ? rows : [];
      return { rows: list, rowCount: list.length };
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
      const rowCount = await txClient.$executeRawUnsafe(sql, ...(params ?? []));
      return { rowCount: Number(rowCount) || 0 };
    },
    async transaction<T>(
      fn: (nested: DatabaseTransaction) => Promise<T>,
    ): Promise<T> {
      // Prisma interactive transactions do not expose nested savepoint callbacks;
      // execute within the active transaction using a manual SAVEPOINT.
      const sp = `modwire_sp_${Math.random().toString(36).slice(2, 10)}`;
      await txClient.$executeRawUnsafe(`SAVEPOINT ${sp}`);
      try {
        const result = await fn(tx);
        await txClient.$executeRawUnsafe(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        try {
          await txClient.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${sp}`);
          await txClient.$executeRawUnsafe(`RELEASE SAVEPOINT ${sp}`);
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
 * Zero-dependency `DatabaseAdapter` wrapper for `PrismaClient`.
 *
 * Works with `DatabaseModule.forRoot(new PrismaAdapter(prisma), { global: true })`
 * so both `db.query()` / `db.execute()` / `db.ping()` and `adapter.prisma` are available.
 */
export class PrismaAdapter<TClient extends PrismaClientLike = PrismaClientLike>
  implements DatabaseAdapter
{
  readonly dialect: DatabaseDialect;
  readonly prisma: TClient;

  constructor(prisma: TClient, dialect: DatabaseDialect = "postgres") {
    this.prisma = prisma;
    this.dialect = dialect;
  }

  async connect(): Promise<void> {
    await this.prisma.$connect();
  }

  async close(): Promise<void> {
    await this.prisma.$disconnect();
  }

  async ping(): Promise<boolean> {
    await this.prisma.$queryRawUnsafe("SELECT 1");
    return true;
  }

  async query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<QueryResult<TRow>> {
    return wrapPrismaTx(this.prisma).query<TRow>(sql, params);
  }

  async queryOne<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<TRow | null> {
    return wrapPrismaTx(this.prisma).queryOne<TRow>(sql, params);
  }

  async execute(
    sql: string,
    params?: readonly SqlParam[],
  ): Promise<ExecuteResult> {
    return wrapPrismaTx(this.prisma).execute(sql, params);
  }

  async transaction<T>(
    fn: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction((tx) => fn(wrapPrismaTx(tx)));
  }
}
