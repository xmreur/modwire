import { BadRequestError, UnprocessableEntityError } from "../core/errors.ts";
import type {
  StandardSchemaIssue,
  StandardSchemaV1,
} from "../core/types.ts";
import type { JsonSchema } from "../openapi/metadata.ts";

export async function validateWithSchema<T>(
  schema: StandardSchemaV1<unknown, T>,
  value: unknown,
  source: string,
): Promise<T> {
  const result = await schema["~standard"].validate(value);
  if (result.issues && result.issues.length > 0) {
    throw new UnprocessableEntityError(
      `Validation failed for ${source}`,
      {
        source,
        issues: result.issues.map((issue) => ({
          message: issue.message,
          path: issue.path?.map((seg) =>
            typeof seg === "object" && seg !== null && "key" in seg
              ? seg.key
              : seg,
          ),
        })),
      },
      "VALIDATION_ERROR",
    );
  }
  return (result as { value: T }).value;
}

function resolveRef(
  schema: JsonSchema,
  schemas?: Readonly<Record<string, JsonSchema>>,
): JsonSchema {
  if (!schema.$ref || !schemas) return schema;
  const prefix = "#/components/schemas/";
  if (!schema.$ref.startsWith(prefix)) return schema;
  const name = schema.$ref.slice(prefix.length);
  return schemas[name] ?? schema;
}

function validateJsonValue(
  rawSchema: JsonSchema,
  value: unknown,
  path: PropertyKey[],
  issues: StandardSchemaIssue[],
  schemas?: Readonly<Record<string, JsonSchema>>,
  depth = 0,
): void {
  if (depth > 32) return;
  const schema = resolveRef(rawSchema, schemas);

  if (schema.const !== undefined && value !== schema.const) {
    issues.push({
      message: `Expected constant value ${JSON.stringify(schema.const)}`,
      path,
    });
    return;
  }

  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    issues.push({
      message: `Expected one of: ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`,
      path,
    });
    return;
  }

  if (schema.anyOf) {
    const matched = schema.anyOf.some((branch) => {
      const subIssues: StandardSchemaIssue[] = [];
      validateJsonValue(branch, value, path, subIssues, schemas, depth + 1);
      return subIssues.length === 0;
    });
    if (!matched) {
      issues.push({ message: "Value does not match any allowed schema", path });
    }
    return;
  }

  if (schema.allOf) {
    for (const branch of schema.allOf) {
      validateJsonValue(branch, value, path, issues, schemas, depth + 1);
    }
    return;
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type)
      ? schema.type
      : [schema.type];
    const actualType =
      value === null
        ? "null"
        : Array.isArray(value)
          ? "array"
          : typeof value;

    const typeMatches = allowedTypes.some((t) => {
      if (t === "integer") {
        return typeof value === "number" && Number.isInteger(value);
      }
      return t === actualType;
    });

    if (!typeMatches) {
      issues.push({
        message: `Expected type ${allowedTypes.join(" | ")}, received ${actualType}`,
        path,
      });
      return;
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      issues.push({
        message: `Expected at least ${schema.minItems} item(s)`,
        path,
      });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      issues.push({
        message: `Expected at most ${schema.maxItems} item(s)`,
        path,
      });
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        validateJsonValue(
          schema.items,
          value[i],
          [...path, i],
          issues,
          schemas,
          depth + 1,
        );
      }
    }
    return;
  }

  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    if (schema.required) {
      for (const key of schema.required) {
        if (!(key in record) || record[key] === undefined) {
          issues.push({
            message: `Missing required property "${key}"`,
            path: [...path, key],
          });
        }
      }
    }
    if (schema.properties) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (key in record && record[key] !== undefined) {
          validateJsonValue(
            propSchema,
            record[key],
            [...path, key],
            issues,
            schemas,
            depth + 1,
          );
        }
      }
    }
    if (
      schema.additionalProperties &&
      typeof schema.additionalProperties === "object"
    ) {
      const known = new Set(Object.keys(schema.properties ?? {}));
      for (const [key, val] of Object.entries(record)) {
        if (!known.has(key)) {
          validateJsonValue(
            schema.additionalProperties,
            val,
            [...path, key],
            issues,
            schemas,
            depth + 1,
          );
        }
      }
    }
  }
}

/**
 * Coerces string HTTP parameter values (path, query, header, cookie) to match
 * their extracted OpenAPI/TypeScript primitive type (`number`, `integer`, `boolean`).
 */
export function coerceParamValue(
  value: unknown,
  schema: JsonSchema,
  label: string,
): unknown {
  if (value === undefined || typeof value !== "string") {
    return value;
  }

  const types = Array.isArray(schema.type)
    ? schema.type
    : schema.type
      ? [schema.type]
      : [];

  if (types.includes("integer") || types.includes("number")) {
    const trimmed = value.trim();
    const num = Number(trimmed);
    if (trimmed.length === 0 || Number.isNaN(num) || !Number.isFinite(num)) {
      throw new BadRequestError(
        `Invalid numeric value for ${label}: "${value}"`,
        { parameter: label, value, expected: types },
        "INVALID_PARAMETER",
      );
    }
    if (types.includes("integer") && !types.includes("number") && !Number.isInteger(num)) {
      throw new BadRequestError(
        `Expected integer value for ${label}: "${value}"`,
        { parameter: label, value, expected: "integer" },
        "INVALID_PARAMETER",
      );
    }
    return num;
  }

  if (types.includes("boolean")) {
    const lower = value.toLowerCase();
    if (lower === "true" || lower === "1") return true;
    if (lower === "false" || lower === "0") return false;
    throw new BadRequestError(
      `Invalid boolean value for ${label}: "${value}"`,
      { parameter: label, value, expected: "boolean" },
      "INVALID_PARAMETER",
    );
  }

  return value;
}

/**
 * Wraps a JSON Schema (such as one extracted by the Modwire CLI) as a
 * zero-dependency Standard Schema v1 validator, supporting `#/components/schemas/*` `$ref`s.
 */
export function createJsonSchemaValidator<T = unknown>(
  schema: JsonSchema,
  schemas?: Readonly<Record<string, JsonSchema>>,
): StandardSchemaV1<unknown, T> {
  return {
    "~standard": {
      version: 1,
      vendor: "modwire",
      validate(value: unknown) {
        const issues: StandardSchemaIssue[] = [];
        validateJsonValue(schema, value, [], issues, schemas);
        if (issues.length > 0) {
          return { issues };
        }
        return { value: value as T };
      },
    },
  };
}
