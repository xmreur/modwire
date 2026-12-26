import { afterAll, describe, expect, test } from "bun:test";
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
});
