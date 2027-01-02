import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCli } from "../../cli/index.ts";
import {
  App,
  Body,
  ConflictError,
  Controller,
  Delete,
  Get,
  Module,
  NotFoundError,
  Param,
  Post,
  Query,
  Sse,
  UploadedFile,
  type SseEvent,
} from "../../src/index.ts";

describe("modwire client (Typed Fetch SDK Generator)", () => {
  test("generates a zero-dependency typed Fetch SDK and executes end-to-end against app.fetch", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-client-e2e-"));
    try {
      const srcImport = path.resolve(import.meta.dir, "../../src/index.ts");
      const entryFile = path.join(tmpDir, "main.ts");
      const clientOut = path.join(tmpDir, "sdk", "client.ts");

      await writeFile(
        entryFile,
        `import {
  Body,
  ConflictError,
  Controller,
  Delete,
  Get,
  Module,
  NotFoundError,
  Param,
  Post,
  Query,
  Sse,
  UploadedFile,
  type SseEvent,
} from "${srcImport}";

export interface ItemDto {
  id: string;
  name: string;
}

export interface CreateItemDto {
  name: string;
}

@Controller("/items")
class ItemsController {
  @Get("/")
  list(@Query("page") page = 1, @Query("tag") tag?: string): { page: number; tag?: string; items: ItemDto[] } {
    return { page, tag, items: [{ id: "1", name: "First" }] };
  }

  @Get("/:id")
  findOne(@Param("id") id: string): ItemDto {
    if (id === "missing") throw new NotFoundError("Item not found");
    return { id, name: "Found" };
  }

  @Post("/")
  create(@Body() body: CreateItemDto): ItemDto {
    if (body.name === "dup") throw new ConflictError("Duplicate item");
    return { id: "new-1", name: body.name };
  }

  @Post("/upload")
  upload(
    @UploadedFile("file") file: File,
    @Body() meta: { caption: string },
  ): { filename: string; caption: string } {
    return { filename: file.name, caption: meta.caption };
  }

  @Sse("/events", { heartbeatMs: false })
  async *events(): AsyncGenerator<SseEvent<{ msg: string }>> {
    yield { event: "hello", data: { msg: "streamed" } };
  }

  @Delete("/:id")
  remove(@Param("id") id: string): void {
    void id;
  }
}

@Module({ controllers: [ItemsController] })
export class AppModule {}
`,
        "utf8",
      );

      // 1. Run `modwire client --out sdk/client.ts`
      const code = await runCli([
        "client",
        "--cwd",
        tmpDir,
        "--entry",
        entryFile,
        "--tsconfig",
        path.resolve(import.meta.dir, "../../tsconfig.json"),
        "--out",
        clientOut,
      ]);
      expect(code).toBe(0);

      const generated = await readFile(clientOut, "utf8");
      expect(generated).toContain("export type ItemDto =");
      expect(generated).toContain("export type CreateItemDto =");
      expect(generated).toContain("export class ApiError");
      expect(generated).toContain("export type ItemsFindOneError =");
      expect(generated).toContain("export function createClient(");
      // Zero external imports in generated SDK
      expect(generated).not.toMatch(/^\s*import\s+/m);

      // 2. Build a matching runtime App and execute the generated SDK directly against app.fetch
      @Controller("/items")
      class RuntimeItemsController {
        @Get("/")
        list(@Query("page") page = "1", @Query("tag") tag?: string) {
          return { page: Number(page), tag, items: [{ id: "1", name: "First" }] };
        }

        @Get("/:id")
        findOne(@Param("id") id: string) {
          if (id === "missing") throw new NotFoundError("Item not found");
          return { id, name: "Found" };
        }

        @Post("/")
        create(@Body() body: { name: string }) {
          if (body.name === "dup") throw new ConflictError("Duplicate item");
          return { id: "new-1", name: body.name };
        }

        @Post("/upload")
        upload(
          @UploadedFile("file") file: File,
          @Body() meta: { caption: string },
        ) {
          return { filename: file.name, caption: meta.caption };
        }

        @Sse("/events", { heartbeatMs: false })
        async *events(): AsyncGenerator<SseEvent<{ msg: string }>> {
          yield { event: "hello", data: { msg: "streamed" } };
        }

        @Delete("/:id")
        remove(@Param("id") id: string): void {
          void id;
        }
      }

      @Module({ controllers: [RuntimeItemsController] })
      class RuntimeAppModule {}

      const app = await App.create(RuntimeAppModule, { metadata: false });

      const sdkMod = (await import(clientOut)) as {
        createClient: (opts: {
          baseUrl: string;
          fetch: (req: Request) => Promise<Response>;
          headers?: () => Record<string, string>;
        }) => {
          items: {
            list(opts?: { query?: { page?: number; tag?: string } }): Promise<{
              page: number;
              tag?: string;
              items: Array<{ id: string; name: string }>;
            }>;
            findOne(opts: { params: { id: string } }): Promise<{
              id: string;
              name: string;
            }>;
            create(opts: { body: { name: string } }): Promise<{
              id: string;
              name: string;
            }>;
            upload(opts: {
              body: { file: File; caption: string };
            }): Promise<{ filename: string; caption: string }>;
            events(): Promise<Response>;
            remove(opts: { params: { id: string } }): Promise<void>;
          };
        };
        ApiError: new (...args: unknown[]) => Error & {
          status: number;
          code: string;
        };
      };

      const client = sdkMod.createClient({
        baseUrl: "http://localhost",
        fetch: (req) => app.fetch(req),
        headers: () => ({ "x-client": "modwire-sdk" }),
      });

      expect(await client.items.list({ query: { page: 2, tag: "featured" } })).toEqual({
        page: 2,
        tag: "featured",
        items: [{ id: "1", name: "First" }],
      });

      expect(await client.items.findOne({ params: { id: "42" } })).toEqual({
        id: "42",
        name: "Found",
      });

      expect(await client.items.create({ body: { name: "Widget" } })).toEqual({
        id: "new-1",
        name: "Widget",
      });

      expect(
        await client.items.upload({
          body: {
            file: new File(["hello"], "notes.txt", { type: "text/plain" }),
            caption: "My notes",
          },
        }),
      ).toEqual({ filename: "notes.txt", caption: "My notes" });

      const sseRes = await client.items.events();
      expect(sseRes.headers.get("content-type")).toBe(
        "text/event-stream; charset=utf-8",
      );
      expect(await sseRes.text()).toBe('event: hello\ndata: {"msg":"streamed"}\n\n');

      expect(await client.items.remove({ params: { id: "42" } })).toBeUndefined();

      // Standardized ApiError on 404
      let caught: unknown;
      try {
        await client.items.findOne({ params: { id: "missing" } });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(sdkMod.ApiError);
      expect((caught as { status: number; code: string; message: string }).status).toBe(404);
      expect((caught as { status: number; code: string; message: string }).code).toBe("NOT_FOUND");

      // 3. Test `--metadata` + `--name` mode (direct from .modwire/metadata.json without TS compiler)
      const customOut = path.join(tmpDir, "sdk", "custom-api.ts");
      const metaPath = path.join(tmpDir, ".modwire", "metadata.json");
      const code2 = await runCli([
        "client",
        "--cwd",
        tmpDir,
        "--metadata",
        metaPath,
        "--name",
        "createCustomApi",
        "--out",
        customOut,
      ]);
      expect(code2).toBe(0);
      const customCode = await readFile(customOut, "utf8");
      expect(customCode).toContain("export function createCustomApi(");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
