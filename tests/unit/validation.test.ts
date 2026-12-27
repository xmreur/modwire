import { describe, expect, test } from "bun:test";
import {
  App,
  Body,
  Controller,
  Cookies,
  createJsonSchemaValidator,
  Get,
  Headers,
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

  test("enforces string/number/array/object constraints, format, additionalProperties: false, and oneOf", () => {
    const validator = createJsonSchemaValidator({
      type: "object",
      additionalProperties: false,
      required: ["email", "createdAt", "age", "code", "tags", "choice"],
      properties: {
        email: { type: "string", format: "email", minLength: 5, maxLength: 64 },
        createdAt: { type: "string", format: "date-time" },
        website: { type: "string", format: "uri" },
        id: { type: "string", format: "uuid" },
        code: { type: "string", pattern: "^[A-Z]{3}-\\d{2}$" },
        age: { type: "integer", minimum: 18, maximum: 120, multipleOf: 2 },
        tags: { type: "array", items: { type: "string" }, uniqueItems: true },
        choice: {
          oneOf: [
            { type: "number", minimum: 0 },
            { type: "number", maximum: 10 },
          ],
        },
      },
    });

    // Valid payload: choice=20 matches ONLY the first oneOf branch (>= 0, not <= 10)
    const ok = validator["~standard"].validate({
      email: "ada@example.com",
      createdAt: "2026-12-27T04:00:00Z",
      website: "https://example.com",
      id: "550e8400-e29b-41d4-a716-446655440000",
      code: "ABC-42",
      age: 30,
      tags: ["a", "b"],
      choice: 20,
    });
    expect("issues" in ok && ok.issues).toBeFalsy();

    // Invalid payload triggering every new constraint
    const bad = validator["~standard"].validate({
      email: "bad",
      createdAt: "not-a-date",
      website: "not-a-url",
      id: "not-a-uuid",
      code: "abc-1",
      age: 17,
      tags: ["dup", "dup"],
      choice: 5, // matches BOTH oneOf branches -> fails!
      extraField: "disallowed",
    });
    expect("issues" in bad && bad.issues && bad.issues.length).toBeGreaterThanOrEqual(
      9,
    );
    const messages =
      "issues" in bad && bad.issues ? bad.issues.map((i) => i.message) : [];
    expect(messages.some((m) => m.includes('format "email"'))).toBe(true);
    expect(messages.some((m) => m.includes("length >= 5"))).toBe(true);
    expect(messages.some((m) => m.includes('format "date-time"'))).toBe(true);
    expect(messages.some((m) => m.includes('format "uri"'))).toBe(true);
    expect(messages.some((m) => m.includes('format "uuid"'))).toBe(true);
    expect(messages.some((m) => m.includes("pattern"))).toBe(true);
    expect(messages.some((m) => m.includes("number >= 18"))).toBe(true);
    expect(messages.some((m) => m.includes("multiple of 2"))).toBe(true);
    expect(messages.some((m) => m.includes("unique"))).toBe(true);
    expect(messages.some((m) => m.includes("oneOf"))).toBe(true);
    expect(messages.some((m) => m.includes('additional property "extraField"'))).toBe(
      true,
    );
  });

  test("supports whole-object @Query(schema) and schema validation on @Headers() and @Cookies()", async () => {
    const querySchema = createJsonSchemaValidator<{ search: string }>({
      type: "object",
      required: ["search"],
      properties: { search: { type: "string", minLength: 2 } },
    });
    const headerSchema = createJsonSchemaValidator<string>({
      type: "string",
      minLength: 4,
    });
    const cookieSchema = createJsonSchemaValidator<string>({
      type: "string",
      minLength: 3,
    });

    @Controller("/check")
    class CheckController {
      @Get("/")
      check(
        @Query(querySchema) query: { search: string },
        @Headers("X-Api-Key", headerSchema) apiKey: string,
        @Cookies("sid", cookieSchema) sid: string,
      ) {
        return { query, apiKey, sid };
      }
    }

    @Module({ controllers: [CheckController] })
    class CheckModule {}

    const app = new App({ module: CheckModule, metadata: false });
    await app.init();

    const ok = await app.fetch(
      new Request("http://localhost/check?search=notes", {
        headers: { "X-Api-Key": "secret-key", cookie: "sid=abc123" },
      }),
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      query: { search: "notes" },
      apiKey: "secret-key",
      sid: "abc123",
    });

    const badHeader = await app.fetch(
      new Request("http://localhost/check?search=notes", {
        headers: { "X-Api-Key": "no", cookie: "sid=abc123" },
      }),
    );
    expect(badHeader.status).toBe(422);

    const badQuery = await app.fetch(
      new Request("http://localhost/check?search=a", {
        headers: { "X-Api-Key": "secret-key", cookie: "sid=abc123" },
      }),
    );
    expect(badQuery.status).toBe(422);

    await app.close();
  });
});
