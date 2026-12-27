import { describe, expect, test } from "bun:test";
import {
  App,
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Module,
  Post,
  type OnModuleInit,
} from "../../src/index.ts";
import { Database, DatabaseModule } from "../../src/database/index.ts";
import { BunSqlDriver, BunSqliteDriver } from "../../src/database/bun/index.ts";

describe("Bun Native Database Drivers (modwire/database/bun)", () => {
  test("BunSqliteDriver supports CRUD, atomic transactions, nested savepoints, ping, and lifecycle inside App", async () => {
    const DbModule = DatabaseModule.forRoot(new BunSqliteDriver(":memory:"));

    @Injectable()
    class NotesRepo implements OnModuleInit {
      constructor(private readonly db: Database) {}

      async onModuleInit() {
        await this.db.execute(
          "CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL)",
        );
      }

      async findAll() {
        const res = await this.db.query<{ id: number; title: string }>(
          "SELECT id, title FROM notes ORDER BY id ASC",
        );
        return res.rows;
      }

      async create(title: string) {
        const res = await this.db.execute(
          "INSERT INTO notes (title) VALUES (?)",
          [title],
        );
        return { id: Number(res.lastInsertRowId), title };
      }

      async createPairOrRollback(a: string, b: string, failSecond: boolean) {
        return this.db.transaction(async (tx) => {
          await tx.execute("INSERT INTO notes (title) VALUES (?)", [a]);
          if (failSecond) {
            throw new Error("Simulated failure");
          }
          await tx.execute("INSERT INTO notes (title) VALUES (?)", [b]);
        });
      }

      async nestedSavepointDemo() {
        return this.db.transaction(async (outer) => {
          await outer.execute("INSERT INTO notes (title) VALUES (?)", [
            "outer-ok",
          ]);
          try {
            await this.db.transaction(async (inner) => {
              await inner.execute("INSERT INTO notes (title) VALUES (?)", [
                "inner-rolled-back",
              ]);
              throw new Error("inner fail");
            });
          } catch {
            // inner savepoint rolled back; outer should commit
          }
        });
      }
    }

    @Controller("/notes")
    class NotesController {
      constructor(
        private readonly repo: NotesRepo,
        private readonly db: Database,
      ) {}

      @Get("/")
      list() {
        return this.repo.findAll();
      }

      @Post("/")
      @HttpCode(201)
      create(@Body() body: { title: string }) {
        return this.repo.create(body.title);
      }

      @Get("/health")
      health() {
        return this.db.ping();
      }
    }

    @Module({
      imports: [DbModule],
      providers: [NotesRepo],
      controllers: [NotesController],
    })
    class AppModule {}

    const app = new App({ module: AppModule });
    await app.init();

    // Health check
    const healthRes = await app.fetch(
      new Request("http://localhost/notes/health"),
    );
    expect(((await healthRes.json()) as { ok: boolean }).ok).toBe(true);

    // Create & list
    const created = await app.fetch(
      new Request("http://localhost/notes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "First" }),
      }),
    );
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ id: 1, title: "First" });

    // Transaction rollback leaves DB untouched
    const repo = app.get(NotesRepo, AppModule);
    await expect(
      repo.createPairOrRollback("RolledBackA", "RolledBackB", true),
    ).rejects.toThrow("Simulated failure");

    // Nested savepoint rolls back inner only while outer commits
    await repo.nestedSavepointDemo();

    const listRes = await app.fetch(new Request("http://localhost/notes"));
    expect(await listRes.json()).toEqual([
      { id: 1, title: "First" },
      { id: 2, title: "outer-ok" },
    ]);

    // Default SQLite pragmas and queryOne()
    const db = app.get(Database, DbModule);
    const fk = await db.queryOne<{ foreign_keys: number }>(
      "PRAGMA foreign_keys",
    );
    const busy = await db.queryOne<{ timeout: number }>("PRAGMA busy_timeout");
    expect(fk?.foreign_keys).toBe(1);
    expect(busy?.timeout).toBe(5000);
    expect(
      await db.queryOne("SELECT id FROM notes WHERE id = ?", [9999]),
    ).toBeNull();

    // Concurrent top-level transactions are serialized (rollback in A never wipes B)
    const [txAResult, txBResult] = await Promise.allSettled([
      db.transaction(async (tx) => {
        await tx.execute("INSERT INTO notes (title) VALUES (?)", [
          "concurrent-A-rolled-back",
        ]);
        await Bun.sleep(15);
        throw new Error("A failed");
      }),
      db.transaction(async (tx) => {
        await tx.execute("INSERT INTO notes (title) VALUES (?)", [
          "concurrent-B-committed",
        ]);
        return "B-ok";
      }),
    ]);
    expect(txAResult.status).toBe("rejected");
    expect(txBResult).toEqual({ status: "fulfilled", value: "B-ok" });

    const afterConcurrent = await db.query<{ title: string }>(
      "SELECT title FROM notes ORDER BY id ASC",
    );
    expect(afterConcurrent.rows.map((r) => r.title)).toEqual([
      "First",
      "outer-ok",
      "concurrent-B-committed",
    ]);

    await app.close();
  });

  test("BunSqlDriver works with Bun.SQL sqlite://:memory: including nested savepoints, queryOne, and ping", async () => {
    const driver = new BunSqlDriver("sqlite://:memory:");
    expect(driver.dialect).toBe("sqlite");

    await driver.connect();
    expect(await driver.ping()).toBe(true);

    await driver.execute(
      "CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)",
    );
    await driver.execute("INSERT INTO items (name) VALUES (?)", ["alpha"]);

    // Rollback transaction
    await expect(
      driver.transaction(async (tx) => {
        await tx.execute("INSERT INTO items (name) VALUES (?)", ["temp"]);
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");

    // Commit transaction with nested savepoint rollback
    await driver.transaction(async (tx) => {
      await tx.execute("INSERT INTO items (name) VALUES (?)", ["beta"]);
      try {
        await tx.transaction(async (nested) => {
          await nested.execute("INSERT INTO items (name) VALUES (?)", [
            "nested-rolled-back",
          ]);
          throw new Error("nested abort");
        });
      } catch {
        // nested savepoint rolled back; outer should commit
      }
    });

    const first = await driver.queryOne<{ name: string }>(
      "SELECT name FROM items ORDER BY id ASC LIMIT 1",
    );
    expect(first).toEqual({ name: "alpha" });

    const result = await driver.query<{ name: string }>(
      "SELECT name FROM items ORDER BY id ASC",
    );
    expect(result.rows.map((r) => r.name)).toEqual(["alpha", "beta"]);

    await driver.close();
  });
});
