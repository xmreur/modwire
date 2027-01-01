import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProjectAnalyzer } from "../../cli/compiler/analyzer.ts";
import {
  App,
  Controller,
  FRAMEWORK_ERROR_SCHEMA_NAME,
  generateOpenApiDocument,
  Get,
  Module,
} from "../../src/index.ts";

const FIXTURE_FILE = path.resolve(
  import.meta.dir,
  "fixtures/sample-app.ts",
);

describe("TypeScript 7 Analyzer & Automatic OpenAPI 3.1", () => {
  const analyzer = new ProjectAnalyzer();

  afterAll(async () => {
    await analyzer.close();
  });

  test("extracts routes, nested/recursive/nullable/union schemas, params, and framework errors", async () => {
    const metadata = await analyzer.analyze({
      rootFiles: [FIXTURE_FILE],
    });

    expect(metadata.routes.length).toBe(6);

    const doc = generateOpenApiDocument(metadata, {
      title: "Sample Users API",
      version: "2.0.0",
    });

    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info).toEqual({
      title: "Sample Users API",
      version: "2.0.0",
    });

    // Named component schemas + FrameworkError
    expect(doc.components.schemas.User).toBeDefined();
    expect(doc.components.schemas.CreateUser).toBeDefined();
    expect(doc.components.schemas.Address).toBeDefined();
    expect(doc.components.schemas.TreeNode).toBeDefined();
    expect(doc.components.schemas[FRAMEWORK_ERROR_SCHEMA_NAME]).toBeDefined();

    // Verify nullable, optional, enum, and nested $ref properties on User
    const userSchema = doc.components.schemas.User!;
    expect(userSchema.required).toEqual(["id", "name", "role", "bio"]);
    expect(userSchema.properties?.role).toEqual({
      type: "string",
      enum: ["admin", "member"],
    });
    expect(userSchema.properties?.bio).toEqual({
      type: ["string", "null"],
    });
    expect(userSchema.properties?.address).toEqual({
      $ref: "#/components/schemas/Address",
    });

    // Recursive TreeNode does not infinite-loop and references itself via $ref
    const treeSchema = doc.components.schemas.TreeNode!;
    expect(treeSchema.properties?.children).toEqual({
      type: "array",
      items: { $ref: "#/components/schemas/TreeNode" },
    });

    // GET /api/v1/users
    const listOp = doc.paths["/api/v1/users"]?.get;
    expect(listOp).toBeDefined();
    expect(listOp?.summary).toBe("List all users");
    expect(listOp?.parameters).toEqual([
      {
        name: "page",
        in: "query",
        required: false,
        schema: { type: "number" },
      },
    ]);
    expect(listOp?.responses["200"]?.content?.["application/json"]?.schema).toEqual({
      type: "array",
      items: { $ref: "#/components/schemas/User" },
    });
    expect(listOp?.responses["400"]).toBeDefined();
    expect(listOp?.responses["500"]).toBeDefined();

    // GET /api/v1/users/{id}
    const getOneOp = doc.paths["/api/v1/users/{id}"]?.get;
    expect(getOneOp).toBeDefined();
    expect(getOneOp?.parameters?.[0]).toEqual({
      name: "id",
      in: "path",
      required: true,
      schema: { type: "string" },
    });
    expect(getOneOp?.responses["200"]?.content?.["application/json"]?.schema).toEqual({
      $ref: "#/components/schemas/User",
    });
    expect(getOneOp?.responses["404"]).toBeDefined();

    // POST /api/v1/users (protected by SampleAuthMiddleware reading authorization + throwing UnauthorizedError)
    const createOp = doc.paths["/api/v1/users"]?.post;
    expect(createOp).toBeDefined();
    expect(createOp?.security).toEqual([{ bearerAuth: [] }]);
    expect(doc.components.securitySchemes?.bearerAuth).toEqual({
      type: "http",
      scheme: "bearer",
    });
    // Public GET route should NOT require auth
    expect(listOp?.security).toBeUndefined();
    expect(createOp?.requestBody?.required).toBe(true);
    expect(
      createOp?.requestBody?.content["application/json"]?.schema,
    ).toEqual({ $ref: "#/components/schemas/CreateUser" });
    expect(createOp?.responses["201"]).toBeDefined();
    expect(createOp?.responses["401"]).toBeDefined();
    expect(createOp?.responses["409"]).toBeDefined();

    // DELETE /api/v1/users/{id} -> void -> 204
    const deleteOp = doc.paths["/api/v1/users/{id}"]?.delete;
    expect(deleteOp?.responses["204"]).toBeDefined();

    // Raw Response handler emits MODWIRE_DYNAMIC_RESPONSE warning
    expect(
      metadata.diagnostics.some((d) => d.code === "MODWIRE_DYNAMIC_RESPONSE"),
    ).toBe(true);

    // App integration: serves /openapi.json and exposes getOpenApiDocument()
    @Controller("/health")
    class HealthController {
      @Get("/")
      ok() {
        return { ok: true };
      }
    }

    @Module({ controllers: [HealthController] })
    class TestAppModule {}

    const app = new App({
      module: TestAppModule,
      metadata,
      openapi: { title: "Runtime Spec", version: "1.2.3" },
    });
    await app.init();

    expect(app.getOpenApiDocument().info.title).toBe("Runtime Spec");

    const res = await app.fetch(new Request("http://localhost/openapi.json"));
    expect(res.status).toBe(200);
    const served = (await res.json()) as { openapi: string; info: { title: string } };
    expect(served.openapi).toBe("3.1.0");
    expect(served.info.title).toBe("Runtime Spec");

    await app.close();
  });

  test("extracts Zod runtime constraints (.min, .max, .optional, .email, .int, .regex, .describe, .default, .strict) into OpenAPI 3.1", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-zod-openapi-"));
    try {
      const srcImport = path.resolve(import.meta.dir, "../../src/index.ts");
      const entryFile = path.join(tmpDir, "notes.ts");

      await writeFile(
        entryFile,
        `import { Body, Controller, Get, Module, Param, Patch, Query, type StandardSchemaV1 } from "${srcImport}";

// Minimal typed Zod-like stub to test static AST extraction without external dependencies
interface ZAny extends StandardSchemaV1<any, any> {
  min(n: number): this;
  max(n: number): this;
  int(): this;
  positive(): this;
  email(): this;
  regex(r: RegExp): this;
  describe(d: string): this;
  default(v: unknown): this;
  optional(): this;
  nullable(): this;
  strict(): this;
}
declare const z: {
  string(): ZAny;
  number(): ZAny;
  coerce: { number(): ZAny };
  array(item: ZAny): ZAny;
  object(shape: Record<string, ZAny>): ZAny;
};

export const UpdateNoteContentDto = z.object({
  title: z.string().min(1).max(255).describe("Note title").optional(),
  content: z.string().min(1).max(5000).optional(),
  authorEmail: z.string().email().optional(),
  tags: z.array(z.string().min(1).max(32)).min(1).max(10).optional(),
  slug: z.string().regex(/^[a-z0-9-]+$/).optional(),
  priority: z.number().int().min(1).max(5).default(3).optional(),
}).strict();

export type UpdateNoteContentDto = {
  title?: string;
  content?: string;
  authorEmail?: string;
  tags?: string[];
  slug?: string;
  priority?: number;
};

const PageQuery = z.coerce.number().int().min(1).max(100).optional();

@Controller("/notes")
export class NotesController {
  @Patch("/:id")
  updateNote(
    @Param("id") id: string,
    @Body(UpdateNoteContentDto) body: UpdateNoteContentDto,
  ): { id: string; updated: boolean } {
    return { id, updated: Boolean(body) };
  }

  @Get("/")
  listNotes(@Query("page", PageQuery) page?: number): { page: number } {
    return { page: page ?? 1 };
  }
}

@Module({ controllers: [NotesController] })
export class NotesModule {}
`,
        "utf8",
      );

      const metadata = await analyzer.analyze({
        cwd: tmpDir,
        rootFiles: [entryFile],
        tsconfigPath: path.resolve(import.meta.dir, "../../tsconfig.json"),
      });

      const doc = generateOpenApiDocument(metadata, {
        title: "Notes API",
        version: "1.0.0",
      });

      const patchOp = doc.paths["/notes/{id}"]?.patch;
      expect(patchOp?.requestBody?.required).toBe(true);

      const bodySchemaRef = patchOp?.requestBody?.content["application/json"]?.schema;
      expect(bodySchemaRef).toEqual({
        $ref: "#/components/schemas/UpdateNoteContentDto",
      });
      const bodySchema = doc.components.schemas.UpdateNoteContentDto;

      expect(bodySchema).toEqual({
        type: "object",
        additionalProperties: false,
        properties: {
          title: {
            type: "string",
            minLength: 1,
            maxLength: 255,
            description: "Note title",
          },
          content: {
            type: "string",
            minLength: 1,
            maxLength: 5000,
          },
          authorEmail: {
            type: "string",
            format: "email",
          },
          tags: {
            type: "array",
            minItems: 1,
            maxItems: 10,
            items: {
              type: "string",
              minLength: 1,
              maxLength: 32,
            },
          },
          slug: {
            type: "string",
            pattern: "^[a-z0-9-]+$",
          },
          priority: {
            type: "integer",
            minimum: 1,
            maximum: 5,
            default: 3,
          },
        },
      });

      const listOp = doc.paths["/notes"]?.get;
      expect(listOp?.parameters?.[0]).toEqual({
        name: "page",
        in: "query",
        required: false,
        schema: {
          type: "integer",
          minimum: 1,
          maximum: 100,
        },
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("expands whole-object @Query(), preserves TS default values, extracts createJsonSchemaValidator, and follows nested $ref constraints", async () => {
    const tmpDir = await mkdtemp(
      path.join(os.tmpdir(), "modwire-openapi-parity-"),
    );
    try {
      const srcImport = path.resolve(import.meta.dir, "../../src/index.ts");
      const entryFile = path.join(tmpDir, "app.ts");

      await writeFile(
        entryFile,
        `import {
  Body,
  Controller,
  Cookies,
  createJsonSchemaValidator,
  Get,
  Headers,
  Module,
  Post,
  Query,
  type StandardSchemaV1,
} from "${srcImport}";

interface ZAny extends StandardSchemaV1<any, any> {
  min(n: number): this;
  max(n: number): this;
  int(): this;
  email(): this;
  optional(): this;
}
declare const z: {
  string(): ZAny;
  coerce: { number(): ZAny };
  object(shape: Record<string, ZAny>): ZAny;
};

export interface AuthorDto {
  name: string;
  email: string;
}

export interface CreatePostDto {
  title: string;
  author: AuthorDto;
}

const AuthorSchema = z.object({
  name: z.string().min(2).max(80),
  email: z.string().email(),
});

const CreatePostSchema = z.object({
  title: z.string().min(3).max(200),
  author: AuthorSchema,
});

const ListQuerySchema = z.object({
  search: z.string().min(1).max(64).optional(),
  page: z.coerce.number().int().min(1).optional(),
});

type ListQueryDto = {
  search?: string;
  page?: number;
};

const ApiKeySchema = z.string().min(16);
const SessionSchema = z.string().min(8).optional();

const JsonValidatedBody = createJsonSchemaValidator<{ code: string }>({
  type: "object",
  additionalProperties: false,
  required: ["code"],
  properties: {
    code: { type: "string", minLength: 4, maxLength: 10, pattern: "^[A-Z]+$" },
  },
});

@Controller("/posts")
export class PostsController {
  @Get("/")
  list(
    @Query(ListQuerySchema) query: ListQueryDto,
    @Query("limit") limit = 20,
    @Headers("X-Api-Key", ApiKeySchema) apiKey: string,
    @Cookies("session", SessionSchema) session?: string,
  ): { ok: boolean } {
    return { ok: Boolean(query && limit && apiKey && session !== undefined) };
  }

  @Post("/")
  create(@Body(CreatePostSchema) body: CreatePostDto): CreatePostDto {
    return body;
  }

  @Post("/verify")
  verify(@Body(JsonValidatedBody) body: { code: string }): { code: string } {
    return body;
  }
}

@Module({ controllers: [PostsController] })
export class PostsModule {}
`,
        "utf8",
      );

      const metadata = await analyzer.analyze({
        cwd: tmpDir,
        rootFiles: [entryFile],
        tsconfigPath: path.resolve(import.meta.dir, "../../tsconfig.json"),
      });

      const doc = generateOpenApiDocument(metadata, {
        title: "Posts API",
        version: "1.0.0",
      });

      // 1. Whole-object @Query(ListQuerySchema) expanded + TS default on limit + @Headers/@Cookies schemas
      const listOp = doc.paths["/posts"]?.get;
      expect(listOp?.parameters).toEqual([
        {
          name: "search",
          in: "query",
          required: false,
          schema: { type: "string", minLength: 1, maxLength: 64 },
        },
        {
          name: "page",
          in: "query",
          required: false,
          schema: { type: "integer", minimum: 1 },
        },
        {
          name: "limit",
          in: "query",
          required: false,
          schema: { type: "number", default: 20 },
        },
        {
          name: "x-api-key",
          in: "header",
          required: true,
          schema: { type: "string", minLength: 16 },
        },
        {
          name: "session",
          in: "cookie",
          required: false,
          schema: { type: "string", minLength: 8 },
        },
      ]);

      // 2. Nested $ref (AuthorDto) received Zod constraints
      expect(doc.components.schemas.CreatePostDto).toEqual({
        type: "object",
        properties: {
          title: { type: "string", minLength: 3, maxLength: 200 },
          author: { $ref: "#/components/schemas/AuthorDto" },
        },
        required: ["title", "author"],
      });
      expect(doc.components.schemas.AuthorDto).toEqual({
        type: "object",
        properties: {
          name: { type: "string", minLength: 2, maxLength: 80 },
          email: { type: "string", format: "email" },
        },
        required: ["name", "email"],
      });

      // 3. Built-in createJsonSchemaValidator constraints extracted & hoisted as $ref into OpenAPI
      const verifyOp = doc.paths["/posts/verify"]?.post;
      expect(
        verifyOp?.requestBody?.content["application/json"]?.schema,
      ).toEqual({ $ref: "#/components/schemas/JsonValidatedBody" });
      expect(doc.components.schemas.JsonValidatedBody).toEqual({
        type: "object",
        additionalProperties: false,
        required: ["code"],
        properties: {
          code: {
            type: "string",
            minLength: 4,
            maxLength: 10,
            pattern: "^[A-Z]+$",
          },
        },
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("auto-documents 429 Too Many Requests when rateLimitMiddleware is attached at app, module, controller, or route level", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-ratelimit-oa-"));
    try {
      const srcImport = path.resolve(import.meta.dir, "../../src/index.ts");
      const appFile = path.join(tmpDir, "main.ts");

      await writeFile(
        appFile,
        `import {
  Controller,
  Get,
  Module,
  ModwireFactory,
  Post,
  rateLimitMiddleware,
  UseMiddleware,
} from "${srcImport}";

const strictLimiter = rateLimitMiddleware({
  max: 10,
  windowMs: 60_000,
});

@Controller("/notes")
class NotesController {
  @Get("/")
  list(): { items: string[] } {
    return { items: [] };
  }

  @Post("/")
  @UseMiddleware(strictLimiter)
  create(): { created: boolean } {
    return { created: true };
  }
}

@Module({ controllers: [NotesController] })
class AppModule {}

export async function bootstrap() {
  const app = await ModwireFactory.create(AppModule);
  app.use(
    rateLimitMiddleware({
      max: 100,
      windowMs: 60_000,
      maxBuckets: 10_000,
      trustProxy: false,
    }),
  );
  return app;
}
`,
        "utf8",
      );

      const metadata = await analyzer.analyze({
        cwd: tmpDir,
        rootFiles: [appFile],
        tsconfigPath: path.resolve(import.meta.dir, "../../tsconfig.json"),
      });

      const doc = generateOpenApiDocument(metadata, {
        title: "Rate Limited API",
        version: "1.0.0",
      });

      // Both GET /notes (via app.use(rateLimitMiddleware(...))) and POST /notes have 429 documented
      expect(doc.paths["/notes"]?.get?.responses["429"]).toBeDefined();
      expect(doc.paths["/notes"]?.post?.responses["429"]).toBeDefined();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("recognizes app.enableRateLimit() and suppresses 429 on @SkipRateLimit() routes", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-ratelimit-skip-"));
    try {
      const srcImport = path.resolve(import.meta.dir, "../../src/index.ts");
      const appFile = path.join(tmpDir, "main.ts");

      await writeFile(
        appFile,
        `import {
  Controller,
  Get,
  Module,
  ModwireFactory,
  Post,
  RateLimit,
  SkipRateLimit,
} from "${srcImport}";

@Controller("/api")
class ApiController {
  @Get("/items")
  list(): { ok: boolean } {
    return { ok: true };
  }

  @Get("/health")
  @SkipRateLimit()
  health(): { ok: boolean } {
    return { ok: true };
  }
}

@Controller("/internal")
@SkipRateLimit()
class InternalController {
  @Get("/ping")
  ping(): { ok: boolean } {
    return { ok: true };
  }

  @Post("/export")
  @RateLimit({ max: 2, windowMs: 60_000 })
  exportData(): { ok: boolean } {
    return { ok: true };
  }
}

@Module({ controllers: [ApiController, InternalController] })
class AppModule {}

export async function bootstrap() {
  const app = await ModwireFactory.create(AppModule);
  app.enableRateLimit({ max: 100, windowMs: 60_000 });
  return app;
}
`,
        "utf8",
      );

      const metadata = await analyzer.analyze({
        cwd: tmpDir,
        rootFiles: [appFile],
        tsconfigPath: path.resolve(import.meta.dir, "../../tsconfig.json"),
      });

      const doc = generateOpenApiDocument(metadata, {
        title: "Rate Limit Overrides API",
        version: "1.0.0",
      });

      expect(doc.paths["/api/items"]?.get?.responses["429"]).toBeDefined();
      expect(doc.paths["/api/health"]?.get?.responses["429"]).toBeUndefined();
      expect(doc.paths["/internal/ping"]?.get?.responses["429"]).toBeUndefined();
      expect(doc.paths["/internal/export"]?.post?.responses["429"]).toBeDefined();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("extracts @UploadedFile() and @UploadedFiles() into multipart/form-data OpenAPI 3.1 format: binary schemas", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-upload-oa-"));
    try {
      const srcImport = path.resolve(import.meta.dir, "../../src/index.ts");
      const appFile = path.join(tmpDir, "main.ts");

      await writeFile(
        appFile,
        `import {
  Body,
  Controller,
  Module,
  Post,
  UploadedFile,
  UploadedFiles,
} from "${srcImport}";

interface ProfileFields {
  displayName: string;
  bio?: string;
}

@Controller("/media")
class MediaController {
  @Post("/avatar")
  uploadAvatar(
    @UploadedFile("avatar", {
      maxSize: 5 * 1024 * 1024,
      allowedMimeTypes: ["image/png", "image/jpeg"],
    })
    avatar: File,
    @UploadedFile("banner", { required: false })
    banner?: File,
    @Body() fields?: ProfileFields,
  ): { ok: boolean } {
    void avatar;
    void banner;
    void fields;
    return { ok: true };
  }

  @Post("/attachments")
  uploadAttachments(
    @UploadedFiles("attachments", {
      minCount: 1,
      maxCount: 5,
      maxTotalSize: 10 * 1024 * 1024,
      allowedMimeTypes: ["application/pdf"],
    })
    attachments: File[],
  ): { count: number } {
    return { count: attachments.length };
  }
}

@Module({ controllers: [MediaController] })
export class AppModule {}
`,
        "utf8",
      );

      const metadata = await analyzer.analyze({
        cwd: tmpDir,
        rootFiles: [appFile],
        tsconfigPath: path.resolve(import.meta.dir, "../../tsconfig.json"),
      });

      const doc = generateOpenApiDocument(metadata, {
        title: "Media API",
        version: "1.0.0",
      });

      // 1. Single required file + optional file + companion @Body() fields
      const avatarOp = doc.paths["/media/avatar"]?.post;
      expect(avatarOp).toBeDefined();
      expect(avatarOp?.requestBody?.required).toBe(true);
      const avatarMultipart =
        avatarOp?.requestBody?.content["multipart/form-data"];
      expect(avatarMultipart).toBeDefined();
      expect(avatarMultipart?.schema).toEqual({
        type: "object",
        properties: {
          displayName: { type: "string" },
          bio: { type: "string" },
          avatar: {
            type: "string",
            format: "binary",
            description:
              "Max size: 5242880 bytes. Allowed MIME types: image/png, image/jpeg",
          },
          banner: {
            type: "string",
            format: "binary",
          },
        },
        required: ["displayName", "avatar"],
      });
      expect(avatarMultipart?.encoding).toEqual({
        avatar: { contentType: "image/png, image/jpeg" },
      });
      expect(avatarOp?.responses["400"]).toBeDefined();
      expect(avatarOp?.responses["413"]).toBeDefined();
      expect(avatarOp?.responses["415"]).toBeDefined();

      // 2. Multiple files with minItems, maxItems, encoding, and automatic 413/415
      const attachOp = doc.paths["/media/attachments"]?.post;
      expect(attachOp).toBeDefined();
      const attachMultipart =
        attachOp?.requestBody?.content["multipart/form-data"];
      expect(attachMultipart?.schema).toEqual({
        type: "object",
        properties: {
          attachments: {
            type: "array",
            items: { type: "string", format: "binary" },
            minItems: 1,
            maxItems: 5,
            description:
              "Max total size: 10485760 bytes. Allowed MIME types: application/pdf",
          },
        },
        required: ["attachments"],
      });
      expect(attachMultipart?.encoding).toEqual({
        attachments: { contentType: "application/pdf" },
      });
      expect(attachOp?.responses["413"]).toBeDefined();
      expect(attachOp?.responses["415"]).toBeDefined();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("extracts @Sse() routes as GET text/event-stream with unwrapped event schemas and zero dynamic-response warnings", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-sse-oa-"));
    try {
      const srcImport = path.resolve(import.meta.dir, "../../src/index.ts");
      const appFile = path.join(tmpDir, "main.ts");

      await writeFile(
        appFile,
        `import {
  Controller,
  Ctx,
  Module,
  RequestContext,
  Sse,
  type SseEvent,
} from "${srcImport}";

interface JobProgress {
  percent: number;
  status: "running" | "done";
}

@Controller("/jobs")
class JobsController {
  @Sse("/:id/progress")
  async *progress(): AsyncGenerator<SseEvent<JobProgress>> {
    yield { event: "progress", data: { percent: 100, status: "done" } };
  }

  @Sse("/live")
  live(@Ctx() ctx: RequestContext): Response {
    return ctx.sse((stream) => {
      stream.send({ data: "ok" });
      stream.close();
    });
  }
}

@Module({ controllers: [JobsController] })
export class AppModule {}
`,
        "utf8",
      );

      const metadata = await analyzer.analyze({
        cwd: tmpDir,
        rootFiles: [appFile],
        tsconfigPath: path.resolve(import.meta.dir, "../../tsconfig.json"),
      });

      expect(
        metadata.diagnostics.filter((d) => d.code === "MODWIRE_DYNAMIC_RESPONSE"),
      ).toHaveLength(0);

      const doc = generateOpenApiDocument(metadata, {
        title: "SSE API",
        version: "1.0.0",
      });

      const progressOp = doc.paths["/jobs/{id}/progress"]?.get;
      expect(progressOp).toBeDefined();
      const progressStream =
        progressOp?.responses["200"]?.content?.["text/event-stream"];
      expect(progressStream).toBeDefined();
      expect(progressStream?.schema).toMatchObject({
        type: "object",
        properties: {
          data: { $ref: "#/components/schemas/JobProgress" },
        },
        required: ["data"],
      });

      const liveOp = doc.paths["/jobs/live"]?.get;
      expect(liveOp).toBeDefined();
      expect(liveOp?.responses["200"]?.content?.["text/event-stream"]).toEqual({
        schema: {
          type: "string",
          description: "Server-Sent Events stream",
        },
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
