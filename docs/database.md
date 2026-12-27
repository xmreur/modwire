# Database Module (`modwire/database`)

Modwire provides a modular, zero-dependency database integration split into two subpath exports:

- **`modwire/database`** — Portable, runtime-independent DI & lifecycle management (`Database`, `DatabaseModule`, `InjectDb`, `getDatabaseToken`, `getDatabaseClientToken`, `DatabaseAdapter`).
- **`modwire/database/bun`** — Zero-dependency Bun native drivers (`BunSqlDriver` for Postgres/MySQL/SQLite via `Bun.SQL`, and `BunSqliteDriver` via `bun:sqlite`).

## Quick Start with NeoORM (Recommended)

[NeoORM](https://github.com/xmreur/neoorm) is the recommended ORM for Modwire. Register its generated `db` once in `AppModule` with `{ global: true }` — Modwire automatically handles `$connect()`, `$disconnect()`, and `ping()` via `SELECT 1`:

```ts
// src/app.module.ts
import { Controller, Get, Module } from "modwire";
import { Database, DatabaseModule } from "modwire/database";
import { db } from "./generated/neoorm/client.ts";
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
  imports: [DatabaseModule.forRoot(db, { global: true }), TasksModule],
  controllers: [HealthController],
})
export class AppModule {}
```

Inject the raw NeoORM client directly with `@InjectDb()` (no `.client` hop):

```ts
// src/tasks/tasks.service.ts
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

Or use `DatabaseModule.forRootAsync()` with `ConfigService`:

```ts
DatabaseModule.forRootAsync({
  global: true,
  imports: [ConfigModule],
  inject: [ConfigService],
  useFactory: (config: ConfigService<{ databaseUrl: string }>) =>
    createNeoOrmClient(manifest, { url: config.getOrThrow("databaseUrl") }),
});
```

## Bun Native SQL & SQLite Drivers

For raw SQL with `BunSqliteDriver` or `BunSqlDriver`, inject `Database` directly (no decorator needed):

```ts
import { Injectable, Module } from "modwire";
import { Database, DatabaseModule } from "modwire/database";
import { BunSqlDriver, BunSqliteDriver } from "modwire/database/bun";

@Module({
  imports: [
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

  async create(title: string) {
    return this.db.transaction(async (tx) => {
      const { lastInsertRowId } = await tx.execute(
        "INSERT INTO tasks (title) VALUES (?)",
        [title],
      );
      return Number(lastInsertRowId);
    });
  }
}
```

## Drizzle, Prisma, and TypeORM

All three work out of the box with zero runtime dependencies — either pass the raw client directly (Modwire auto-detects `$connect`/`$disconnect`, `initialize()`/`destroy()`, `$client.end()`/`close()`, and `SELECT 1` ping), or wrap with `PrismaAdapter`, `DrizzleAdapter`, or `TypeOrmAdapter` to also get `DatabaseAdapter` methods (`query`, `queryOne`, `execute`, `transaction`):

```ts
import {
  DatabaseModule,
  DrizzleAdapter,
  InjectDb,
  PrismaAdapter,
  TypeOrmAdapter,
} from "modwire/database";

// Direct auto-detection (inject raw client via @InjectDb()):
DatabaseModule.forRoot(prisma, { global: true });
DatabaseModule.forRoot(drizzleDb, { global: true });
DatabaseModule.forRoot(typeOrmDataSource, { global: true });

// Or with DatabaseAdapter wrappers (adds unified db.query / db.queryOne / db.execute / db.transaction):
DatabaseModule.forRoot(new PrismaAdapter(prisma, "postgres"), { global: true });
DatabaseModule.forRoot(new DrizzleAdapter(drizzleDb, { dialect: "postgres" }), { global: true });
DatabaseModule.forRoot(new TypeOrmAdapter(typeOrmDataSource), { global: true });
```

## Health Checks & Lifecycle Options

`db.ping(timeoutMs = 5000)` races the health check against a timeout so `/health` never hangs on stalled connections:

```ts
const status = await this.db.ping(3000); // { ok: boolean, latencyMs: number, error?: string }
```

For shared clients whose lifecycle is managed outside Modwire, pass `{ connectOnInit: false, closeOnDestroy: false }`.

For Docker/Kubernetes cold starts where the database may accept connections a moment after the app starts, pass `retry`:

```ts
DatabaseModule.forRoot(() => createNeoOrmClient(manifest), {
  global: true,
  retry: { attempts: 5, delayMs: 500, backoffMultiplier: 2 },
});
```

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
    @InjectDb("analytics", { handle: true }) private readonly analyticsHandle: Database,
  ) {}
}
```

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
