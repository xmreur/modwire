# Database Module (`modwire/database`)

Modwire provides a modular, zero-dependency database integration split into two subpath exports:

- **`modwire/database`** — Portable DI & lifecycle management (`Database`, `DatabaseModule`, `@InjectDb`, `getDatabaseToken`, `getDatabaseClientToken`, `PrismaAdapter`, `DrizzleAdapter`, `TypeOrmAdapter`, `DatabaseAdapter`).
- **`modwire/database/bun`** — Zero-dependency Bun native drivers (`BunSqlDriver` for Postgres/MySQL/SQLite via `Bun.SQL`, and `BunSqliteDriver` via `bun:sqlite`).

## Quick Start with NeoORM (Recommended)

[NeoORM](https://github.com/xmreur/neoorm) is the recommended ORM for Modwire. Register it once in `AppModule` with `{ global: true }` — Modwire automatically handles `$connect()`, `$disconnect()`, and `ping()` via `SELECT 1`:

```ts
// src/app.module.ts
import { Controller, Get, Module } from "modwire";
import { Database, DatabaseModule } from "modwire/database";
import { createNeoOrmClient } from "neoorm";
import { manifest } from "./generated/neoorm/manifest.ts";
import { TasksModule } from "./tasks/tasks.module.ts";

@Controller("/health")
export class HealthController {
  constructor(private readonly db: Database) {}

  @Get("/")
  async health() {
    return { status: "ok", database: await this.db.ping() };
  }
}

@Module({
  imports: [
    DatabaseModule.forRoot(() => createNeoOrmClient(manifest), {
      global: true,
    }),
    TasksModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
```

Inject the raw NeoORM client directly in any service with `@InjectDb()` (no `.client` hop):

```ts
import { Injectable } from "modwire";
import { InjectDb } from "modwire/database";
import type { NeoOrmClient } from "../generated/neoorm/client.ts";

@Injectable()
export class TasksService {
  constructor(@InjectDb() private readonly db: NeoOrmClient) {}

  findAll() {
    return this.db.tasks.findMany({ orderBy: { createdAt: "asc" } });
  }
}
```

### Async Factory with `ConfigService`

```ts
DatabaseModule.forRootAsync({
  global: true,
  imports: [ConfigModule],
  inject: [ConfigService],
  useFactory: (config: ConfigService<{ databaseUrl: string }>) =>
    createNeoOrmClient(manifest, { url: config.getOrThrow("databaseUrl") }),
});
```

---

## Bun Native SQL & SQLite Drivers (`modwire/database/bun`)

For direct parameterized SQL without an ORM, inject `Database` directly (no decorator needed):

```ts
import { Injectable, Module } from "modwire";
import { Database, DatabaseModule } from "modwire/database";
import { BunSqlDriver, BunSqliteDriver } from "modwire/database/bun";

@Module({
  imports: [
    // Embedded SQLite via bun:sqlite:
    DatabaseModule.forRoot(new BunSqliteDriver("./app.sqlite"), { global: true }),
    // Or Postgres / MySQL / SQLite via Bun.SQL:
    // DatabaseModule.forRoot(new BunSqlDriver(process.env.DATABASE_URL!), { global: true }),
  ],
})
export class AppModule {}

@Injectable()
export class TasksService {
  constructor(private readonly db: Database) {}

  async list() {
    const { rows } = await this.db.query<{ id: number; title: string }>(
      "SELECT id, title FROM tasks ORDER BY id ASC",
    );
    return rows;
  }

  async findOne(id: number) {
    return this.db.queryOne<{ id: number; title: string }>(
      "SELECT id, title FROM tasks WHERE id = ?",
      [id],
    );
  }

  async createWithNestedSavepoint(title: string) {
    return this.db.transaction(async (tx) => {
      const { lastInsertRowId } = await tx.execute(
        "INSERT INTO tasks (title) VALUES (?)",
        [title],
      );
      await tx.transaction(async (savepoint) => {
        await savepoint.execute(
          "INSERT INTO audit_log (task_id) VALUES (?)",
          [Number(lastInsertRowId)],
        );
      });
      return Number(lastInsertRowId);
    });
  }
}
```

### `BunSqliteDriver` Production Defaults
- Automatically sets `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`, and `PRAGMA journal_mode = WAL` (for file-backed DBs). Override via `new BunSqliteDriver(path, { wal, foreignKeys, busyTimeout })`.
- Serializes concurrent top-level `db.transaction()` calls via an async mutex + `AsyncLocalStorage`, so parallel HTTP requests never interleave while nested `tx.transaction()` / `db.transaction()` calls safely use `SAVEPOINT`.

### `BunSqlDriver`
- Infers dialect (`postgres`, `mysql`, `sqlite`) from URL or config.
- Supports `query()`, `queryOne()`, `execute()`, `ping()`, and nested `tx.transaction()` savepoints via `bunTx.savepoint()`.

---

## Prisma, Drizzle & TypeORM

All three work with **zero runtime dependencies** in two ways:

1. **Direct auto-detection** — pass the raw client to `DatabaseModule.forRoot(client, { global: true })` and inject it via `@InjectDb()`. Modwire automatically handles `$connect()`/`$disconnect()`, `initialize()`/`destroy()`, `$client.end()`/`$client.close()`, and `SELECT 1` `ping()`.
2. **Unified `DatabaseAdapter` wrappers** — wrap with `PrismaAdapter`, `DrizzleAdapter`, or `TypeOrmAdapter` to also get `db.query()`, `db.queryOne()`, `db.execute()`, and `db.transaction()`:

```ts
import {
  DatabaseModule,
  DrizzleAdapter,
  PrismaAdapter,
  TypeOrmAdapter,
} from "modwire/database";

// Direct auto-detection:
DatabaseModule.forRoot(prisma, { global: true });
DatabaseModule.forRoot(drizzleDb, { global: true });
DatabaseModule.forRoot(typeOrmDataSource, { global: true });

// Or wrapped as DatabaseAdapter:
DatabaseModule.forRoot(new PrismaAdapter(prisma, "postgres"), { global: true });
DatabaseModule.forRoot(new DrizzleAdapter(drizzleDb, { dialect: "postgres" }), { global: true });
DatabaseModule.forRoot(new TypeOrmAdapter(typeOrmDataSource), { global: true });
```

---

## Multiple Databases

Keep your primary database unnamed and give secondary databases a string name. `@InjectDb(name)` injects the raw client; `@InjectDb(name, { handle: true })` injects the `Database` handle (for `ping()`):

```ts
@Module({
  imports: [
    DatabaseModule.forRoot(primaryDb, { global: true }),
    DatabaseModule.forRoot("analytics", analyticsDb, { global: true }),
    ReportsModule,
  ],
})
export class AppModule {}

@Controller("/reports")
export class ReportsController {
  constructor(
    @InjectDb() private readonly db: AppDb,
    @InjectDb("analytics") private readonly analytics: AnalyticsDb,
    @InjectDb("analytics", { handle: true })
    private readonly analyticsHandle: Database,
  ) {}
}
```

---

## Health Checks, Retries & Lifecycle Options

```ts
DatabaseModule.forRoot(() => createNeoOrmClient(manifest), {
  global: true,
  // Retry transient startup failures (e.g. Docker/K8s cold starts)
  retry: { attempts: 5, delayMs: 500, backoffMultiplier: 2 },
  // Optional lifecycle toggles for externally managed clients:
  // connectOnInit: false,
  // closeOnDestroy: false,
  // Custom hooks:
  // onConnect: async (client) => { ... },
  // onClose: async (client) => { ... },
  // healthCheck: async (client) => true,
});
```

`db.ping(timeoutMs = 5000)` races the health check against a timeout so `/health` never hangs on stalled connections:

```ts
const status = await this.db.ping(3000);
// { ok: boolean, latencyMs: number, error?: string }
```

---

## Mocking in Tests

Overriding `Database` (or `getDatabaseToken(name)`) automatically updates both `Database` and `@InjectDb()` consumers:

```ts
import { Test } from "modwire";
import { Database, getDatabaseToken } from "modwire/database";

const mod = await Test.createTestingModule({ imports: [AppModule] })
  .overrideProvider(Database)
  .useValue(new Database(mockPrimaryClient))
  .overrideProvider(getDatabaseToken("analytics"))
  .useValue(new Database(mockAnalyticsClient))
  .compile();
```
