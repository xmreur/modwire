import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProjectAnalyzer } from "../../cli/compiler/analyzer.ts";
import { generateOpenApiDocument } from "../../src/index.ts";

const analyzer = new ProjectAnalyzer();

afterAll(async () => {
  await analyzer.close();
});

describe("Full Standard Schema JSON Constraint Extraction", () => {
  test("extracts extended Zod v3/v4 constraints (tuple, set, int32, ulid, base64, startsWith, meta, looseObject, lazy)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-zod-full-"));
    try {
      const srcImport = path.resolve(import.meta.dir, "../../src/index.ts");
      const appFile = path.join(tmpDir, "main.ts");

      await writeFile(
        appFile,
        `import { Body, Controller, Module, Post } from "${srcImport}";

declare const z: any;

const InnerDto = z.object({
  token: z.string().base64().meta({ description: "Base64 token" }),
});

const ExtendedZodDto = z.looseObject({
  id: z.ulid(),
  count: z.int32(),
  prefix: z.string().startsWith("mw_"),
  tags: z.set(z.string().min(2)),
  coords: z.tuple([z.number().min(-90).max(90), z.number().min(-180).max(180)]),
  nested: z.lazy(() => InnerDto),
});

interface ExtendedZodInput {
  id: string;
  count: number;
  prefix: string;
  tags: string[];
  coords: [number, number];
  nested: { token: string };
}

@Controller("/zod")
class ZodController {
  @Post("/extended")
  create(@Body(ExtendedZodDto) body: ExtendedZodInput): { ok: boolean } {
    void body;
    return { ok: true };
  }
}

@Module({ controllers: [ZodController] })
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
        title: "Zod Full API",
        version: "1.0.0",
      });

      expect(doc.components.schemas.ExtendedZodInput).toEqual({
        type: "object",
        additionalProperties: true,
        properties: {
          id: { type: "string", format: "ulid" },
          count: {
            type: "integer",
            minimum: -2147483648,
            maximum: 2147483647,
          },
          prefix: { type: "string", pattern: "^mw_" },
          tags: {
            type: "array",
            items: { type: "string", minLength: 2 },
            uniqueItems: true,
          },
          coords: {
            type: "array",
            prefixItems: [
              { type: "number", minimum: -90, maximum: 90 },
              { type: "number", minimum: -180, maximum: 180 },
            ],
            minItems: 2,
            maxItems: 2,
          },
          nested: {
            type: "object",
            properties: {
              token: {
                type: "string",
                format: "byte",
                description: "Base64 token",
              },
            },
            required: ["token"],
          },
        },
        required: ["id", "count", "prefix", "tags", "coords", "nested"],
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("extracts Valibot v1 constraints (both v.* namespace and named imports + pipe actions)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-valibot-oa-"));
    try {
      const srcImport = path.resolve(import.meta.dir, "../../src/index.ts");
      const appFile = path.join(tmpDir, "main.ts");

      await writeFile(
        appFile,
        `import { Body, Controller, Get, Module, Post, Query } from "${srcImport}";

declare const v: any;
declare const pipe: any;
declare const string: any;
declare const number: any;
declare const integer: any;
declare const minLength: any;
declare const maxLength: any;
declare const minValue: any;
declare const maxValue: any;
declare const email: any;
declare const object: any;
declare const optional: any;
declare const description: any;

const CreateMemberValibot = v.strictObject({
  name: v.pipe(v.string(), v.minLength(2), v.maxLength(80), v.description("Full name")),
  email: pipe(string(), email(), maxLength(120)),
  age: v.pipe(v.number(), v.integer(), v.minValue(18), v.maxValue(120), v.multipleOf(1)),
  website: v.optional(v.pipe(v.string(), v.url())),
  role: v.picklist(["admin", "member"]),
  tags: v.pipe(v.array(v.pipe(v.string(), v.nonEmpty())), v.minLength(1), v.maxLength(5)),
});

const QueryValibot = object({
  page: optional(pipe(number(), integer(), minValue(1), maxValue(100)), 1),
  q: optional(pipe(string(), minLength(2), description("Search query"))),
});

interface CreateMemberDto {
  name: string;
  email: string;
  age: number;
  website?: string;
  role: "admin" | "member";
  tags: string[];
}

interface MemberQuery {
  page?: number;
  q?: string;
}

@Controller("/members")
class MembersController {
  @Post("/")
  create(@Body(CreateMemberValibot) body: CreateMemberDto): { ok: boolean } {
    void body;
    return { ok: true };
  }

  @Get("/")
  list(@Query(QueryValibot) query: MemberQuery): { items: string[] } {
    void query;
    return { items: [] };
  }
}

@Module({ controllers: [MembersController] })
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
        title: "Valibot API",
        version: "1.0.0",
      });

      expect(doc.components.schemas.CreateMemberDto).toEqual({
        type: "object",
        additionalProperties: false,
        properties: {
          name: {
            type: "string",
            minLength: 2,
            maxLength: 80,
            description: "Full name",
          },
          email: {
            type: "string",
            format: "email",
            maxLength: 120,
          },
          age: {
            type: "integer",
            minimum: 18,
            maximum: 120,
            multipleOf: 1,
          },
          website: {
            type: "string",
            format: "uri",
          },
          role: {
            type: "string",
            enum: ["admin", "member"],
          },
          tags: {
            type: "array",
            items: { type: "string", minLength: 1 },
            minItems: 1,
            maxItems: 5,
          },
        },
        required: ["name", "email", "age", "role", "tags"],
      });

      const listParams = doc.paths["/members"]?.get?.parameters;
      expect(listParams).toEqual([
        {
          name: "page",
          in: "query",
          required: false,
          schema: { type: "integer", minimum: 1, maximum: 100, default: 1 },
        },
        {
          name: "q",
          in: "query",
          required: false,
          description: "Search query",
          schema: { type: "string", minLength: 2, description: "Search query" },
        },
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("extracts ArkType v2 DSL constraints (ranges, formats, regex, optional keys, strict '+', defaults, unions)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-arktype-oa-"));
    try {
      const srcImport = path.resolve(import.meta.dir, "../../src/index.ts");
      const appFile = path.join(tmpDir, "main.ts");

      await writeFile(
        appFile,
        `import { Body, Controller, Module, Post } from "${srcImport}";

declare const type: any;

const CreateOrderArk = type({
  "+": "reject",
  sku: "/^[A-Z]{3}-\\\\d{4}$/",
  title: "3 <= string <= 100",
  email: "string.email",
  id: "string.uuid",
  quantity: "0 < number.integer <= 50",
  step: "number % 5",
  status: "'pending' | 'paid'",
  tags: "1 <= string[] <= 5",
  "note?": "string <= 200",
  priority: "number.integer = 1",
}).describe("Order creation payload");

interface CreateOrderDto {
  sku: string;
  title: string;
  email: string;
  id: string;
  quantity: number;
  step: number;
  status: "pending" | "paid";
  tags: string[];
  note?: string;
  priority?: number;
}

@Controller("/orders")
class OrdersController {
  @Post("/")
  create(@Body(CreateOrderArk) body: CreateOrderDto): { ok: boolean } {
    void body;
    return { ok: true };
  }
}

@Module({ controllers: [OrdersController] })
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
        title: "ArkType API",
        version: "1.0.0",
      });

      expect(doc.components.schemas.CreateOrderDto).toEqual({
        type: "object",
        additionalProperties: false,
        description: "Order creation payload",
        properties: {
          sku: { type: "string", pattern: "^[A-Z]{3}-\\d{4}$" },
          title: { type: "string", minLength: 3, maxLength: 100 },
          email: { type: "string", format: "email" },
          id: { type: "string", format: "uuid" },
          quantity: { type: "integer", exclusiveMinimum: 0, maximum: 50 },
          step: { type: "number", multipleOf: 5 },
          status: { type: "string", enum: ["paid", "pending"] },
          tags: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: 5,
          },
          note: { type: "string", maxLength: 200 },
          priority: { type: "integer", default: 1 },
        },
        required: [
          "sku",
          "title",
          "email",
          "id",
          "quantity",
          "step",
          "status",
          "tags",
        ],
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("extracts TypeBox Type.* constraints directly into OpenAPI 3.1", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-typebox-oa-"));
    try {
      const srcImport = path.resolve(import.meta.dir, "../../src/index.ts");
      const appFile = path.join(tmpDir, "main.ts");

      await writeFile(
        appFile,
        `import { Body, Controller, Module, Post } from "${srcImport}";

declare const Type: any;

const CreateProductTypeBox = Type.Object(
  {
    name: Type.String({ minLength: 2, maxLength: 120, description: "Product name" }),
    price: Type.Number({ exclusiveMinimum: 0, multipleOf: 0.01 }),
    stock: Type.Integer({ minimum: 0, maximum: 10000 }),
    tags: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 10, uniqueItems: true })),
    dimensions: Type.Tuple([Type.Number({ minimum: 0 }), Type.Number({ minimum: 0 })]),
  },
  { additionalProperties: false, minProperties: 3 },
);

interface CreateProductDto {
  name: string;
  price: number;
  stock: number;
  tags?: string[];
  dimensions: [number, number];
}

@Controller("/products")
class ProductsController {
  @Post("/")
  create(@Body(CreateProductTypeBox) body: CreateProductDto): { ok: boolean } {
    void body;
    return { ok: true };
  }
}

@Module({ controllers: [ProductsController] })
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
        title: "TypeBox API",
        version: "1.0.0",
      });

      expect(doc.components.schemas.CreateProductDto).toEqual({
        type: "object",
        additionalProperties: false,
        minProperties: 3,
        properties: {
          name: {
            type: "string",
            minLength: 2,
            maxLength: 120,
            description: "Product name",
          },
          price: { type: "number", exclusiveMinimum: 0, multipleOf: 0.01 },
          stock: { type: "integer", minimum: 0, maximum: 10000 },
          tags: {
            type: "array",
            items: { type: "string", minLength: 1 },
            minItems: 1,
            maxItems: 10,
            uniqueItems: true,
          },
          dimensions: {
            type: "array",
            prefixItems: [
              { type: "number", minimum: 0 },
              { type: "number", minimum: 0 },
            ],
            minItems: 2,
            maxItems: 2,
          },
        },
        required: ["name", "price", "stock", "dimensions"],
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
