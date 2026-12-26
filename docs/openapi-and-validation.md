# Automatic OpenAPI 3.1 & Validation

## How OpenAPI 3.1 Generation Works

`modwire-cli` uses TypeScript 7's native Go-backed compiler API (`typescript/async`) to inspect your `@Module()`, `@Controller()`, route, parameter, and `@UseMiddleware()` declarations and emit `.modwire/metadata.json`.

It automatically infers:
- Path, query, header, cookie, and `@Body()` request schemas
- Awaited handler return types (`Promise<T>` unwrapped; `void` → `204`)
- Named reusable components (`#/components/schemas/*`) including nested objects, arrays, tuples, optional/nullable properties, unions, enums, and recursive types
- JSDoc summaries and descriptions
- Standardized `FrameworkError` responses (`400`, `404`, `500`) plus interprocedurally scanned `HttpError` and custom `AppError` throws across controllers, services, and middleware

Optional escape hatches (`@ApiOperation()`, `@ApiResponse()`) are available for edge cases such as handlers returning raw `Response` objects.

## Runtime Coercion & Validation

- **Explicit Standard Schema v1 validation**: Pass any Standard Schema v1 validator (Zod, Valibot, ArkType, or Modwire's built-in `createJsonSchemaValidator()`) to `@Body(schema)`, `@Query("page", schema)`, or `@Param("id", schema)`. Validation failures return a standardized `422 VALIDATION_ERROR`.
- **Automatic coercion (`autoCoerce`)**: Enabled by default when metadata is loaded — coerces numeric and boolean `@Param`/`@Query`/`@Headers`/`@Cookies` values from strings (returning `400 INVALID_PARAMETER` on invalid input).
- **Metadata auto-validation (`autoValidate: true`)**: Validates `@Body()` and required parameters directly against `.modwire/metadata.json` schemas (including `$ref` resolution) without extra schema libraries.
