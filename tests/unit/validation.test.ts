import { describe, expect, test } from "bun:test";
import {
  App,
  Body,
  Controller,
  createJsonSchemaValidator,
  Get,
  Module,
  Param,
  Post,
  Query,
  type ExtractedAppMetadata,
  type StandardSchemaV1,
} from "../../src/index.ts";

describe("Runtime Validation (Standard Schema v1 & JSON Schema)", () => {
  test("validates @Body with createJsonSchemaValidator and returns 422 VALIDATION_ERROR on invalid payload", async () => {
    const createUserSchema = createJsonSchemaValidator<{
      name: string;
      age?: number;
      role: "admin" | "member";
    }>({
      type: "object",
      properties: {
        name: { type: "string" },
        age: { type: "integer" },
        role: { type: "string", enum: ["admin", "member"] },
      },
      required: ["name", "role"],
    });

    const positiveIntParam: StandardSchemaV1<unknown, number> = {
      "~standard": {
        version: 1,
        vendor: "custom-test",
        validate(val) {
          const n = Number(val);
          if (!Number.isInteger(n) || n <= 0) {
            return { issues: [{ message: "Must be a positive integer" }] };
          }
          return { value: n };
        },
      },
    };

    @Controller("/users")
    class UsersController {
      @Post("/")
      create(
        @Body(createUserSchema)
        body: { name: string; age?: number; role: "admin" | "member" },
      ) {
        return { created: body };
      }

      @Get("/:id")
      findOne(
        @Param("id", positiveIntParam) id: number,
        @Query("limit", positiveIntParam) limit: number,
      ) {
        return { id, idType: typeof id, limit, limitType: typeof limit };
      }
    }

    @Module({ controllers: [UsersController] })
    class AppModule {}

    const app = new App({ module: AppModule });
    await app.init();

    // Valid body
    const okRes = await app.fetch(
      new Request("http://localhost/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Ada", age: 30, role: "admin" }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      created: { name: "Ada", age: 30, role: "admin" },
    });

    // Invalid body -> 422 VALIDATION_ERROR
    const badRes = await app.fetch(
      new Request("http://localhost/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ age: 3.5, role: "guest" }),
      }),
    );
    expect(badRes.status).toBe(422);
    const badJson = (await badRes.json()) as {
      status: number;
      code: string;
      details: { source: string; issues: { message: string; path?: unknown[] }[] };
    };
    expect(badJson.code).toBe("VALIDATION_ERROR");
    expect(badJson.details.source).toBe("body");
    expect(badJson.details.issues.length).toBe(3);

    // Transforming Standard Schema on @Param and @Query
    const coerceOk = await app.fetch(
      new Request("http://localhost/users/42?limit=10"),
    );
    expect(coerceOk.status).toBe(200);
    expect(await coerceOk.json()).toEqual({
      id: 42,
      idType: "number",
      limit: 10,
      limitType: "number",
    });

    const coerceBad = await app.fetch(
      new Request("http://localhost/users/abc?limit=10"),
    );
    expect(coerceBad.status).toBe(422);
  });

  test("auto-coerces numeric/boolean @Param & @Query and auto-validates @Body from extracted metadata", async () => {
    @Controller("/items")
    class ItemsController {
      @Get("/:id")
      findOne(
        @Param("id") id: number,
        @Query("active") active?: boolean,
      ) {
        return { id, idType: typeof id, active, activeType: typeof active };
      }

      @Post("/")
      create(@Body() body: { title: string; count: number }) {
        return { created: body };
      }
    }

    @Module({ controllers: [ItemsController] })
    class ItemsModule {}

    const metadata: ExtractedAppMetadata = {
      version: 1,
      generatedAt: new Date().toISOString(),
      routes: [
        {
          method: "GET",
          path: "/items/:id",
          controller: "ItemsController",
          handler: "findOne",
          module: "ItemsModule",
          tags: ["Items"],
          params: [
            { index: 0, in: "path", name: "id", required: true, schema: { type: "number" } },
            { index: 1, in: "query", name: "active", required: false, schema: { type: "boolean" } },
          ],
          responses: [{ status: 200, description: "OK" }],
          errorHints: [],
        },
        {
          method: "POST",
          path: "/items",
          controller: "ItemsController",
          handler: "create",
          module: "ItemsModule",
          tags: ["Items"],
          params: [],
          body: {
            required: true,
            contentType: "application/json",
            schema: { $ref: "#/components/schemas/CreateItem" },
          },
          responses: [{ status: 200, description: "OK" }],
          errorHints: [],
        },
      ],
      schemas: {
        CreateItem: {
          type: "object",
          properties: {
            title: { type: "string" },
            count: { type: "number" },
          },
          required: ["title", "count"],
        },
      },
      diagnostics: [],
    };

    const app = new App({
      module: ItemsModule,
      metadata,
      autoCoerce: true,
      autoValidate: true,
    });
    await app.init();

    // Auto-coerces :id to number and ?active=true to boolean
    const ok = await app.fetch(
      new Request("http://localhost/items/42?active=true"),
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      id: 42,
      idType: "number",
      active: true,
      activeType: "boolean",
    });

    // Rejects invalid numeric param with 400 INVALID_PARAMETER
    const badParam = await app.fetch(new Request("http://localhost/items/nope"));
    expect(badParam.status).toBe(400);
    expect((await badParam.json() as { code: string }).code).toBe(
      "INVALID_PARAMETER",
    );

    // Auto-validates @Body() via $ref schema from metadata -> 422 on invalid payload
    const badBody = await app.fetch(
      new Request("http://localhost/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Widget" }),
      }),
    );
    expect(badBody.status).toBe(422);
    expect((await badBody.json() as { code: string }).code).toBe(
      "VALIDATION_ERROR",
    );

    await app.close();
  });
});
