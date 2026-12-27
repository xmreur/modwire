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

const DATE_TIME_RE =
  /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isValidFormat(value: string, format: string): boolean {
  switch (format) {
    case "date-time":
      return DATE_TIME_RE.test(value) && !Number.isNaN(Date.parse(value));
    case "date": {
      if (!DATE_RE.test(value)) return false;
      const [y, m, d] = value.split("-").map(Number);
      const dt = new Date(Date.UTC(y!, m! - 1, d!));
      return (
        dt.getUTCFullYear() === y &&
        dt.getUTCMonth() === m! - 1 &&
        dt.getUTCDate() === d
      );
    }
    case "time":
      return TIME_RE.test(value);
    case "email":
      return EMAIL_RE.test(value);
    case "uuid":
      return UUID_RE.test(value);
    case "uri":
    case "url":
      try {
        new URL(value);
        return true;
      } catch {
        return false;
      }
    case "ipv4": {
      const m = IPV4_RE.exec(value);
      if (!m) return false;
      return m.slice(1).every((part) => {
        const n = Number(part);
        return n >= 0 && n <= 255 && String(n) === part;
      });
    }
    case "ipv6": {
      try {
        new URL(`http://[${value}]`);
        return value.includes(":");
      } catch {
        return false;
      }
    }
    case "byte":
      return value.length % 4 === 0 && BASE64_RE.test(value);
    default:
      // Unknown custom formats pass through per JSON Schema spec
      return true;
  }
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
  }

  if (schema.oneOf) {
    let matchCount = 0;
    for (const branch of schema.oneOf) {
      const subIssues: StandardSchemaIssue[] = [];
      validateJsonValue(branch, value, path, subIssues, schemas, depth + 1);
      if (subIssues.length === 0) {
        matchCount++;
      }
    }
    if (matchCount === 0) {
      issues.push({
        message: "Value does not match any schema in oneOf",
        path,
      });
    } else if (matchCount > 1) {
      issues.push({
        message: `Value matches ${matchCount} schemas in oneOf (expected exactly 1)`,
        path,
      });
    }
  }

  if (schema.allOf) {
    for (const branch of schema.allOf) {
      validateJsonValue(branch, value, path, issues, schemas, depth + 1);
    }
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

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      issues.push({
        message: `Expected string length >= ${schema.minLength}`,
        path,
      });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      issues.push({
        message: `Expected string length <= ${schema.maxLength}`,
        path,
      });
    }
    if (schema.pattern !== undefined) {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          issues.push({
            message: `String does not match pattern ${schema.pattern}`,
            path,
          });
        }
      } catch {
        // Ignore invalid regex in schema definition
      }
    }
    if (schema.format !== undefined && !isValidFormat(value, schema.format)) {
      issues.push({
        message: `Expected string matching format "${schema.format}"`,
        path,
      });
    }
    return;
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push({
        message: `Expected number >= ${schema.minimum}`,
        path,
      });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      issues.push({
        message: `Expected number <= ${schema.maximum}`,
        path,
      });
    }
    if (
      schema.exclusiveMinimum !== undefined &&
      value <= schema.exclusiveMinimum
    ) {
      issues.push({
        message: `Expected number > ${schema.exclusiveMinimum}`,
        path,
      });
    }
    if (
      schema.exclusiveMaximum !== undefined &&
      value >= schema.exclusiveMaximum
    ) {
      issues.push({
        message: `Expected number < ${schema.exclusiveMaximum}`,
        path,
      });
    }
    if (schema.multipleOf !== undefined && schema.multipleOf > 0) {
      const rem = Math.abs(value % schema.multipleOf);
      if (rem > 1e-9 && Math.abs(rem - schema.multipleOf) > 1e-9) {
        issues.push({
          message: `Expected number to be a multiple of ${schema.multipleOf}`,
          path,
        });
      }
    }
    return;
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
    if (schema.uniqueItems) {
      const seen = new Set<string>();
      for (let i = 0; i < value.length; i++) {
        const key = JSON.stringify(value[i]);
        if (seen.has(key)) {
          issues.push({
            message: "Array items must be unique",
            path: [...path, i],
          });
          break;
        }
        seen.add(key);
      }
    }
    let itemsStartIndex = 0;
    if (schema.prefixItems) {
      itemsStartIndex = schema.prefixItems.length;
      const limit = Math.min(value.length, schema.prefixItems.length);
      for (let i = 0; i < limit; i++) {
        validateJsonValue(
          schema.prefixItems[i]!,
          value[i],
          [...path, i],
          issues,
          schemas,
          depth + 1,
        );
      }
    }
    if (schema.items) {
      for (let i = itemsStartIndex; i < value.length; i++) {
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
    const keys = Object.keys(record).filter((k) => record[k] !== undefined);

    if (
      schema.minProperties !== undefined &&
      keys.length < schema.minProperties
    ) {
      issues.push({
        message: `Expected at least ${schema.minProperties} propert${schema.minProperties === 1 ? "y" : "ies"}`,
        path,
      });
    }
    if (
      schema.maxProperties !== undefined &&
      keys.length > schema.maxProperties
    ) {
      issues.push({
        message: `Expected at most ${schema.maxProperties} propert${schema.maxProperties === 1 ? "y" : "ies"}`,
        path,
      });
    }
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
    if (schema.additionalProperties === false) {
      const known = new Set(Object.keys(schema.properties ?? {}));
      for (const key of keys) {
        if (!known.has(key)) {
          issues.push({
            message: `Unexpected additional property "${key}"`,
            path: [...path, key],
          });
        }
      }
    } else if (
      schema.additionalProperties &&
      typeof schema.additionalProperties === "object"
    ) {
      const known = new Set(Object.keys(schema.properties ?? {}));
      for (const key of keys) {
        if (!known.has(key)) {
          validateJsonValue(
            schema.additionalProperties,
            record[key],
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
    if (
      types.includes("integer") &&
      !types.includes("number") &&
      !Number.isInteger(num)
    ) {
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
