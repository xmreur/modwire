import { describe, expect, test } from "bun:test";
import {
  App,
  ConfigService,
  Controller,
  createConfigModule,
  Get,
  Injectable,
  Module,
  ModwireError,
  Test,
} from "../../src/index.ts";
import {
  Database,
  DatabaseModule,
  DrizzleAdapter,
  getDatabaseToken,
  InjectDb,
  PrismaAdapter,
  TypeOrmAdapter,
  type DrizzleClientLike,
  type NeoOrmClientLike,
  type PrismaClientLike,
  type TypeOrmDataSourceLike,
} from "../../src/database/index.ts";

interface FakeNeoOrmClient extends NeoOrmClientLike {
  readonly url: string;
  connected: boolean;
  disconnected: boolean;
  executedPing: boolean;
  users: { findMany(): Promise<{ id: number; name: string }[]> };
}

describe("DatabaseModule (modwire/database)", () => {
  test("forRootAsync wires ConfigService, global: true, $connect/$disconnect, auto-ping via execute(), and dual injection", async () => {
    let createdClient: FakeNeoOrmClient | undefined;

    const ConfigModule = createConfigModule({
      values: { databaseUrl: "postgres://localhost:5432/app" },
    });

    const DbModule = DatabaseModule.forRootAsync({
      global: true,
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService<{ databaseUrl: string }>) => {
        const client: FakeNeoOrmClient = {
          url: config.getOrThrow("databaseUrl"),
          connected: false,
          disconnected: false,
          executedPing: false,
          async $connect() {
            this.connected = true;
          },
          async $disconnect() {
            this.disconnected = true;
          },
          async execute(query: { text: string; params: unknown[] }) {
            if (query.text === "SELECT 1") {
              this.executedPing = true;
            }
            return [];
          },
          users: {
            async findMany() {
              return [{ id: 1, name: "Ada" }];
            },
          },
        };
        createdClient = client;
        return client;
      },
    });

    // Feature module does NOT import DbModule — relies on `global: true`
    @Injectable()
    class UsersService {
      constructor(
        @InjectDb() private readonly db: FakeNeoOrmClient,
        private readonly dbHandle: Database<FakeNeoOrmClient>,
      ) {}

      findAll() {
        return this.db.users.findMany();
      }

      health() {
        return this.dbHandle.ping();
      }
    }

    @Controller("/users")
    class UsersController {
      constructor(private readonly users: UsersService) {}

      @Get("/")
      list() {
        return this.users.findAll();
      }

      @Get("/health")
      health() {
        return this.users.health();
      }
    }

    @Module({
      providers: [UsersService],
      controllers: [UsersController],
    })
    class UsersModule {}

    @Module({
      imports: [DbModule, UsersModule],
    })
    class AppModule {}

    const app = new App({ module: AppModule });
    await app.init();

    expect(createdClient?.url).toBe("postgres://localhost:5432/app");
    expect(createdClient?.connected).toBe(true);
    expect(createdClient?.disconnected).toBe(false);

    const db = app.get(Database, DbModule) as Database<FakeNeoOrmClient>;
    expect(db.isConnected).toBe(true);
    expect(() => db.query("SELECT 1")).toThrow(ModwireError);

    const listRes = await app.fetch(new Request("http://localhost/users"));
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual([{ id: 1, name: "Ada" }]);

    const healthRes = await app.fetch(
      new Request("http://localhost/users/health"),
    );
    const health = (await healthRes.json()) as {
      ok: boolean;
      latencyMs: number;
    };
    expect(health.ok).toBe(true);
    expect(createdClient?.executedPing).toBe(true);
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);

    await app.close();
    expect(createdClient?.disconnected).toBe(true);
    expect(db.isConnected).toBe(false);
  });

  test("supports default + named database connections via @InjectDb() and @InjectDb(name, { handle: true })", async () => {
    let closedAnalytics = false;

    const PrimaryDbModule = DatabaseModule.forRoot({ name: "primary-db" });

    const AnalyticsDbModule = DatabaseModule.forRoot(
      "analytics",
      { name: "analytics-db" },
      {
        onClose: () => {
          closedAnalytics = true;
        },
        healthCheck: () => {
          throw new Error("analytics offline");
        },
      },
    );

    @Controller("/dbs")
    class DbsController {
      constructor(
        @InjectDb() private readonly primary: { name: string },
        @InjectDb("analytics") private readonly analytics: { name: string },
        @InjectDb("analytics", { handle: true })
        private readonly analyticsHandle: Database<{ name: string }>,
      ) {}

      @Get("/")
      async info() {
        return {
          primary: this.primary.name,
          analytics: this.analytics.name,
          analyticsHealth: await this.analyticsHandle.ping(),
        };
      }
    }

    @Module({
      imports: [PrimaryDbModule, AnalyticsDbModule],
      controllers: [DbsController],
    })
    class AppModule {}

    const app = new App({ module: AppModule });
    await app.init();

    const res = await app.fetch(new Request("http://localhost/dbs"));
    const body = (await res.json()) as {
      primary: string;
      analytics: string;
      analyticsHealth: { ok: boolean; error?: string };
    };
    expect(body.primary).toBe("primary-db");
    expect(body.analytics).toBe("analytics-db");
    expect(body.analyticsHealth.ok).toBe(false);
    expect(body.analyticsHealth.error).toBe("analytics offline");

    await app.close();
    expect(closedAnalytics).toBe(true);
  });

  test("overriding Database or getDatabaseToken(name) in Test.createTestingModule() also overrides @InjectDb()", async () => {
    const DefaultDb = DatabaseModule.forRoot({
      findItems: () => ["real-default"],
    });
    const SecondaryDb = DatabaseModule.forRoot("archive", {
      findArchived: () => ["real-archive"],
    });

    @Controller("/items")
    class ItemsController {
      constructor(
        @InjectDb() private readonly db: { findItems(): string[] },
        @InjectDb("archive")
        private readonly archive: { findArchived(): string[] },
      ) {}

      @Get("/")
      list() {
        return {
          items: this.db.findItems(),
          archived: this.archive.findArchived(),
        };
      }
    }

    @Module({
      imports: [DefaultDb, SecondaryDb],
      controllers: [ItemsController],
    })
    class ItemsModule {}

    const mod = await Test.createTestingModule({ imports: [ItemsModule] })
      .overrideProvider(Database)
      .useValue(new Database({ findItems: () => ["mock-1", "mock-2"] }))
      .overrideProvider(getDatabaseToken("archive"))
      .useValue(new Database({ findArchived: () => ["mock-archive"] }))
      .compile();

    const res = await mod.fetch(new Request("http://localhost/items"));
    expect(await res.json()).toEqual({
      items: ["mock-1", "mock-2"],
      archived: ["mock-archive"],
    });
    await mod.close();
  });

  test("ping(timeoutMs) fails cleanly when a health check hangs, and closeOnDestroy: false preserves shared clients", async () => {
    let closed = false;
    const db = new Database(
      {
        close: () => {
          closed = true;
        },
      },
      {
        closeOnDestroy: false,
        healthCheck: () =>
          new Promise<boolean>((resolve) => {
            setTimeout(() => resolve(true), 250);
          }),
      },
    );

    const status = await db.ping(25);
    expect(status.ok).toBe(false);
    expect(status.error).toContain("Health check timed out after 25ms");

    await db.onModuleDestroy();
    expect(closed).toBe(false);
  });

  test("PrismaAdapter, DrizzleAdapter, and TypeOrmAdapter implement DatabaseAdapter and auto-detect lifecycle/ping", async () => {
    // 1. PrismaAdapter
    let prismaConnected = false;
    let prismaDisconnected = false;
    const fakePrisma: PrismaClientLike = {
      async $connect() {
        prismaConnected = true;
      },
      async $disconnect() {
        prismaDisconnected = true;
      },
      async $queryRawUnsafe<T>(sql: string) {
        if (sql === "SELECT 1") return [{ ok: 1 }] as T;
        return [{ id: 1, name: "PrismaRow" }] as T;
      },
      async $executeRawUnsafe() {
        return 1;
      },
      async $transaction(fn) {
        return fn(fakePrisma);
      },
    };
    const prismaDb = new Database(new PrismaAdapter(fakePrisma, "postgres"));
    await prismaDb.onModuleInit();
    expect(prismaConnected).toBe(true);
    expect((await prismaDb.ping()).ok).toBe(true);
    expect(await prismaDb.queryOne("SELECT * FROM users")).toEqual({
      id: 1,
      name: "PrismaRow",
    });
    expect((await prismaDb.execute("DELETE FROM users")).rowCount).toBe(1);
    const prismaTxVal = await prismaDb.transaction(async (tx) =>
      tx.queryOne("SELECT * FROM users"),
    );
    expect(prismaTxVal).toEqual({ id: 1, name: "PrismaRow" });
    await prismaDb.onModuleDestroy();
    expect(prismaDisconnected).toBe(true);

    // 2. DrizzleAdapter (with $client pool)
    let drizzleEnded = false;
    const fakeDrizzle: DrizzleClientLike = {
      $client: {
        async query(sql: string) {
          if (sql === "SELECT 1") return { rows: [{ ok: 1 }], rowCount: 1 };
          return { rows: [{ id: 2, name: "DrizzleRow" }], rowCount: 1 };
        },
        async end() {
          drizzleEnded = true;
        },
      },
      async transaction(fn) {
        return fn(fakeDrizzle);
      },
    };
    const drizzleDb = new Database(
      new DrizzleAdapter(fakeDrizzle, { dialect: "postgres" }),
    );
    await drizzleDb.onModuleInit();
    expect((await drizzleDb.ping()).ok).toBe(true);
    expect(await drizzleDb.queryOne("SELECT * FROM users")).toEqual({
      id: 2,
      name: "DrizzleRow",
    });
    expect(
      await drizzleDb.transaction((tx) => tx.queryOne("SELECT * FROM users")),
    ).toEqual({ id: 2, name: "DrizzleRow" });
    await drizzleDb.onModuleDestroy();
    expect(drizzleEnded).toBe(true);

    // 3. TypeOrmAdapter (with DataSource)
    let typeormInitialized = false;
    let typeormDestroyed = false;
    const fakeDataSource: TypeOrmDataSourceLike = {
      get isInitialized() {
        return typeormInitialized && !typeormDestroyed;
      },
      options: { type: "postgres" },
      async initialize() {
        typeormInitialized = true;
        return fakeDataSource;
      },
      async destroy() {
        typeormDestroyed = true;
      },
      async query<T>(sql: string) {
        if (sql === "SELECT 1") return [{ ok: 1 }] as T;
        if (sql.startsWith("INSERT")) return { affected: 1, insertId: 42 } as T;
        return [{ id: 3, name: "TypeOrmRow" }] as T;
      },
      async transaction(fn) {
        return fn(fakeDataSource);
      },
    };
    const typeormAdapter = new TypeOrmAdapter(fakeDataSource);
    expect(typeormAdapter.dialect).toBe("postgres");
    const typeormDb = new Database(typeormAdapter);
    await typeormDb.onModuleInit();
    expect(typeormInitialized).toBe(true);
    expect((await typeormDb.ping()).ok).toBe(true);
    expect(await typeormDb.queryOne("SELECT * FROM users")).toEqual({
      id: 3,
      name: "TypeOrmRow",
    });
    expect(await typeormDb.execute("INSERT INTO users VALUES (1)")).toEqual({
      rowCount: 1,
      lastInsertRowId: 42,
    });
    await typeormDb.onModuleDestroy();
    expect(typeormDestroyed).toBe(true);

    // 4. Direct auto-detection (no adapter wrapper needed for raw TypeORM / Drizzle clients)
    let rawDsInit = false;
    let rawDsDestroy = false;
    const rawDs = new Database({
      get isInitialized() {
        return rawDsInit && !rawDsDestroy;
      },
      async initialize() {
        rawDsInit = true;
      },
      async destroy() {
        rawDsDestroy = true;
      },
      async query() {
        return [{ ok: 1 }];
      },
    });
    await rawDs.onModuleInit();
    expect(rawDsInit).toBe(true);
    expect((await rawDs.ping()).ok).toBe(true);
    await rawDs.onModuleDestroy();
    expect(rawDsDestroy).toBe(true);
  });

  test("retry option retries transient startup connection failures and throws after exhausting attempts", async () => {
    let attempts = 0;
    const flakyDb = new Database(
      {
        async connect() {
          attempts++;
          if (attempts < 3) {
            throw new Error(`ECONNREFUSED attempt ${attempts}`);
          }
        },
      },
      { retry: { attempts: 3, delayMs: 5, backoffMultiplier: 1 } },
    );

    await flakyDb.onModuleInit();
    expect(attempts).toBe(3);
    expect(flakyDb.isConnected).toBe(true);

    let failedAttempts = 0;
    const brokenDb = new Database(
      {
        async connect() {
          failedAttempts++;
          throw new Error("DB unreachable");
        },
      },
      { retry: { attempts: 2, delayMs: 5 } },
    );

    await expect(brokenDb.onModuleInit()).rejects.toThrow("DB unreachable");
    expect(failedAttempts).toBe(2);
    expect(brokenDb.isConnected).toBe(false);
  });
});
