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
      const bodySchema = bodySchemaRef?.$ref
        ? doc.components.schemas[bodySchemaRef.$ref.replace("#/components/schemas/", "")]
        : bodySchemaRef;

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
});
