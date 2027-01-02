# OpenAPI 3.1 & Validation

Modwire pairs **compile-time TypeScript 7 OpenAPI 3.1 generation** with **runtime Standard Schema v1 and JSON Schema 2020-12 validation**, keeping your API documentation and runtime behavior in sync without runtime TypeScript overhead.

## Automatic OpenAPI 3.1 Generation

`modwire-cli` uses TypeScript 7's native async compiler API (`typescript/async`) to inspect your entry app (`src/main.ts` by default) and emit `.modwire/metadata.json`.

### What Is Inferred Automatically

- **Routes & Prefixes**: `@Module({ prefix })`, `@Controller()`, HTTP method decorators, `setGlobalPrefix()` / `App({ prefix })`, and `@HttpCode()`.
- **Parameters & Request Bodies**: `@Param`, `@Query`, `@Headers`, `@Cookies`, and `@Body()` types (including optionality).
- **Responses**: Awaited return types (`Promise<T>` unwrapped; `void` / `undefined` → `204 No Content`).
- **Reusable Schemas (`components.schemas`)**: Named interfaces/types, nested objects, arrays, tuples (`prefixItems`), optional & nullable properties, unions (`anyOf`), enums, literal constants, and recursive types.
- **JSDoc Documentation**: Method JSDoc comments become OpenAPI `summary` / `description`; property JSDoc populates schema descriptions.
- **Interprocedural Error Responses**: `ProjectAnalyzer` follows controller → service → helper calls **and** attached middleware (`app.use()`, `ModwireFactory.create(..., { middleware })`, `@Module`, `@Controller`, `@UseMiddleware`) to automatically document thrown `HttpError` (`400`, `401`, `403`, `404`, `409`, `413`, `422`, `429`, `500`), built-in `rateLimitMiddleware(...)` (`429`), and custom `AppError` subclasses alongside standardized `FrameworkError` schemas.
- **Automatic Auth Security Schemes**: Scanning attached middleware automatically detects `bearerAuth`, `basicAuth`, `apiKeyAuth`, and `cookieAuth`, populating `components.securitySchemes` and per-operation `security` requirements.
- **Accurate Diagnostics**: Unsupported or ambiguous constructs (such as returning a raw Fetch `Response` without `@ApiResponse()`) report an `AnalyzerDiagnostic` warning rather than emitting misleading schemas.

### Serving `/openapi.json` & Built-in Scalar `/docs`

```ts
const app = await ModwireFactory.create(AppModule, {
  openapi: {
    title: "Orders API",
    version: "1.0.0",
    description: "Production orders service",
    path: "/openapi.json", // default
    docs: true,            // serves Scalar UI at /docs (or pass { path: "/reference", theme: "purple" })
  },
});
```

Both `/openapi.json` and `/docs` run through app-level middleware so `enableCors()` and `enableSecurityHeaders()` apply cleanly.

### Optional Escape Hatches (`@ApiOperation`, `@ApiResponse`)

Use escape-hatch decorators only when TypeScript types alone cannot express the contract (e.g. a handler returning a raw `Response`):

```ts
import { ApiOperation, ApiResponse, Controller, Get } from "modwire";

@Controller("/files")
export class FilesController {
  @Get("/export")
  @ApiOperation({
    summary: "Download CSV export",
    tags: ["Exports"],
    deprecated: false,
  })
  @ApiResponse(200, {
    description: "CSV file stream",
    contentType: "text/csv",
    schema: { type: "string" },
  })
  exportCsv(): Response {
    return new Response("id,name\n1,Ada\n", {
      headers: { "content-type": "text/csv" },
    });
  }
}
```

---

## Runtime Validation & Coercion

### 1. Explicit Standard Schema v1 Validation (Zod, Valibot, ArkType, etc.)

Pass any [Standard Schema v1](https://github.com/standard-schema/standard-schema) (`~standard`) schema directly to `@Body()`, `@Param()`, `@Query()`, `@Headers()`, or `@Cookies()`:

```ts
import { Body, Controller, Post, Query } from "modwire";
import { z } from "zod";

const createTaskSchema = z.object({
  name: z.string().min(1).max(120),
  priority: z.enum(["low", "medium", "high"]).default("medium"),
});

const pageSchema = z.coerce.number().int().positive();

@Controller("/tasks")
export class TasksController {
  @Post("/")
  create(@Body(createTaskSchema) body: z.infer<typeof createTaskSchema>) {
    return { created: body };
  }

  @Get("/")
  list(@Query("page", pageSchema) page: number) {
    return { page };
  }
}
```

Validation failures return `422 Unprocessable Entity` with code `"VALIDATION_ERROR"` and structured `{ source, issues: [{ message, path }] }` details.

> **Automatic OpenAPI constraint extraction across all Standard Schema libraries:** When you pass a **Zod (v3/v4)**, **Valibot (v1)**, **ArkType (v2)**, **TypeBox**, or Modwire `createJsonSchemaValidator({ ... })` schema to `@Body(Schema)`, `@Query(name, Schema)` / `@Query(Schema)`, `@Param(name, Schema)` / `@Param(Schema)`, `@Headers(name, Schema)`, or `@Cookies(name, Schema)`, Modwire's TypeScript 7 analyzer statically inspects the schema (including imported constants, nested `$ref` DTOs, tuples, unions/intersections, and `.extend()` / `.merge()` / `.pick()` / `.omit()` / `.partial()` / `.required()` chains) and merges constraints into the generated OpenAPI 3.1 schema:
> - **Zod (v3 & v4)**: strings (`.min`, `.max`, `.length`, `.nonempty`, `.email`, `.uuid`, `.ulid`, `.cuid`, `.cuid2`, `.nanoid`, `.url`, `.httpUrl`, `.datetime`, `.date`, `.time`, `.duration`, `.ipv4`, `.ipv6`, `.hostname`, `.base64`, `.jwt`, `.regex`, `.startsWith`, `.endsWith`), numbers (`.int`, `z.int32`, `z.uint32`, `z.int64`, `.min`, `.max`, `.gt`, `.gte`, `.lt`, `.lte`, `.positive`, `.nonnegative`, `.negative`, `.nonpositive`, `.multipleOf`, `.safe`), collections (`z.tuple().rest()`, `z.set()` -> `uniqueItems`, `z.discriminatedUnion`, `z.intersection`, `z.strictObject`, `z.looseObject`, `z.lazy`), and metadata (`.optional`, `.nullable`, `.nullish`, `.default`, `.describe`, `.meta`).
> - **Valibot (v1)**: both `v.*` namespace and direct named imports, including `pipe()` actions (`minLength`, `maxLength`, `length`, `nonEmpty`, `regex`, `email`, `uuid`, `ulid`, `url`, `isoDateTime`, `isoDate`, `isoTime`, `ipv4`, `ipv6`, `base64`, `integer`, `safeInteger`, `minValue`, `maxValue`, `gtValue`, `ltValue`, `multipleOf`, `minEntries`, `maxEntries`, `entries`, `description`, `metadata`) and modifiers (`optional`, `nullable`, `nullish`, `strictObject`, `looseObject`, `objectWithRest`, `picklist`, `variant`, `union`, `intersect`, `tuple`, `set`, `partial`, `required`, `pick`, `omit`).
> - **ArkType (v2)**: `type(...)` object definitions (including `"key?"` optional keys, `"+": "reject"` strict mode, and `"type = default"`), range/comparison DSL (`"3 <= string <= 100"`, `"0 < number.integer <= 50"`, `"number % 5"`, `"1 <= string[] <= 5"`), formats (`string.email`, `string.uuid`, `string.url`, `string.ip.v4`, `string.date.iso`), regex literals, literal unions, and chained `.describe()` / `.or()` / `.and()`.
> - **TypeBox**: `Type.String`, `Type.Number`, `Type.Integer`, `Type.Boolean`, `Type.Literal`, `Type.Object`, `Type.Optional`, `Type.Array`, `Type.Tuple`, `Type.Record`, `Type.Union`, `Type.Intersect`, `Type.Partial`, `Type.Required`, `Type.Pick`, `Type.Omit` with full JSON Schema 2020-12 option extraction.
> - Whole-object `@Query(Schema)` / `@Query() q: { ... }` parameters are expanded into individual `in: "query"` OpenAPI parameters, and TypeScript default parameter values (e.g. `@Query("limit") limit = 20`) emit `default` automatically.
> - **Reusable `$ref` schemas (`components.schemas`)**: Passing a named schema constant to `@Body(UpdateNoteContentDto)` (including `type UpdateNoteContentDto = z.infer<typeof UpdateNoteContentDto>`) automatically hoists the DTO into `components.schemas.UpdateNoteContentDto` and emits `{ "$ref": "#/components/schemas/UpdateNoteContentDto" }` (preferring the parameter's named TypeScript type if present, otherwise the schema constant's name). Named `interface` DTOs are also automatically registered as `$ref`s.

### 2. Zero-Dependency JSON Schema 2020-12 Validator (`createJsonSchemaValidator`)

Validate without installing Zod/Valibot using Modwire's built-in Standard Schema v1 wrapper:

```ts
import { Body, Controller, createJsonSchemaValidator, Post } from "modwire";

const createUserSchema = createJsonSchemaValidator<{
  email: string;
  age: number;
}>({
  type: "object",
  additionalProperties: false,
  required: ["email", "age"],
  properties: {
    email: { type: "string", format: "email", minLength: 5, maxLength: 120 },
    age: { type: "integer", minimum: 18, maximum: 120 },
  },
});

@Controller("/users")
export class UsersController {
  @Post("/")
  create(@Body(createUserSchema) body: { email: string; age: number }) {
    return body;
  }
}
```

**Supported JSON Schema keywords:**
- **Core**: `$ref` (`#/components/schemas/*`), `type` (including `integer` and type arrays), `enum`, `const`, `anyOf`, `oneOf`, `allOf`
- **Strings**: `minLength`, `maxLength`, `pattern`, `format` (`date-time`, `date`, `time`, `email`, `uuid`, `uri`/`url`, `ipv4`, `ipv6`, `byte`)
- **Numbers**: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`
- **Arrays**: `items`, `prefixItems` (tuples), `minItems`, `maxItems`, `uniqueItems`
- **Objects**: `required`, `properties`, `minProperties`, `maxProperties`, `additionalProperties` (`false` or schema)

### 3. Automatic Coercion (`autoCoerce`) & Metadata Validation (`autoValidate`)

When `.modwire/metadata.json` is loaded:

- **`autoCoerce`** (default: `true`): Automatically coerces string `@Param`, `@Query`, `@Headers`, and `@Cookies` values to `number` / `integer` / `boolean` matching their TypeScript type (`400 INVALID_PARAMETER` on invalid values).
- **`autoValidate`** (default: `false`): Validates `@Body()` and required parameters automatically against `.modwire/metadata.json` schemas (including `$ref` resolution) without attaching manual validators:

```ts
const app = await ModwireFactory.create(AppModule, {
  autoCoerce: true,
  autoValidate: true,
});
```
