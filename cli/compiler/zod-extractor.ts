import { SymbolFlags, type Checker } from "typescript/async";
import {
  SyntaxKind,
  type CallExpression,
  type Expression,
  type ObjectLiteralExpression,
} from "typescript/ast";
import {
  isArrayLiteralExpression,
  isAsExpression,
  isCallExpression,
  isFalseLiteral,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isNullLiteral,
  isNumericLiteral,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isRegularExpressionLiteral,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isTrueLiteral,
  isVariableDeclaration,
} from "typescript/ast/is";
import type { JsonSchema } from "modwire";

export interface ExtractedZodSchema {
  readonly schema: JsonSchema;
  readonly optional: boolean;
}

function unwrapExpression(expr: Expression): Expression {
  let current = expr;
  while (true) {
    if (isParenthesizedExpression(current)) {
      current = current.expression;
    } else if (isAsExpression(current) || isSatisfiesExpression(current)) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

function getNumericArg(expr: Expression | undefined): number | undefined {
  if (!expr) return undefined;
  const unwrapped = unwrapExpression(expr);
  if (isNumericLiteral(unwrapped)) {
    const val = Number(unwrapped.text);
    return Number.isFinite(val) ? val : undefined;
  }
  if (
    isPrefixUnaryExpression(unwrapped) &&
    unwrapped.operator === SyntaxKind.MinusToken &&
    isNumericLiteral(unwrapped.operand)
  ) {
    const val = -Number(unwrapped.operand.text);
    return Number.isFinite(val) ? val : undefined;
  }
  return undefined;
}

function getStringArg(expr: Expression | undefined): string | undefined {
  if (!expr) return undefined;
  const unwrapped = unwrapExpression(expr);
  if (isStringLiteral(unwrapped) || isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  return undefined;
}

function getRegexPatternArg(expr: Expression | undefined): string | undefined {
  if (!expr) return undefined;
  const unwrapped = unwrapExpression(expr);
  if (isRegularExpressionLiteral(unwrapped)) {
    const text = unwrapped.text;
    const lastSlash = text.lastIndexOf("/");
    if (text.startsWith("/") && lastSlash > 0) {
      return text.slice(1, lastSlash);
    }
  }
  return undefined;
}

function getLiteralValue(expr: Expression | undefined): unknown {
  if (!expr) return undefined;
  const unwrapped = unwrapExpression(expr);
  if (isStringLiteral(unwrapped) || isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  const num = getNumericArg(unwrapped);
  if (num !== undefined) return num;
  if (isTrueLiteral(unwrapped)) return true;
  if (isFalseLiteral(unwrapped)) return false;
  if (isNullLiteral(unwrapped)) return null;
  return undefined;
}

function getPropertyKeyName(node: {
  readonly name: unknown;
}): string | undefined {
  const name = node.name as Expression;
  if (isIdentifier(name)) return name.text;
  if (isStringLiteral(name) || isNumericLiteral(name)) return name.text;
  return undefined;
}

function isZodNamespace(expr: Expression): boolean {
  const unwrapped = unwrapExpression(expr);
  if (isIdentifier(unwrapped)) {
    return unwrapped.text === "z" || unwrapped.text === "zod";
  }
  if (isPropertyAccessExpression(unwrapped)) {
    // e.g. z.coerce or z.iso
    return isZodNamespace(unwrapped.expression);
  }
  return false;
}

function getZodNamespaceChain(expr: Expression): string[] | null {
  const unwrapped = unwrapExpression(expr);
  if (isIdentifier(unwrapped)) {
    return unwrapped.text === "z" || unwrapped.text === "zod" ? [] : null;
  }
  if (isPropertyAccessExpression(unwrapped)) {
    const parent = getZodNamespaceChain(unwrapped.expression);
    if (parent) {
      return [...parent, unwrapped.name.text];
    }
  }
  return null;
}

function addNullable(schema: JsonSchema): JsonSchema {
  if (typeof schema.type === "string") {
    if (schema.type === "null") return schema;
    return { ...schema, type: [schema.type, "null"] };
  }
  if (Array.isArray(schema.type)) {
    if (schema.type.includes("null")) return schema;
    return { ...schema, type: [...schema.type, "null"] };
  }
  if (schema.anyOf) {
    if (schema.anyOf.some((s) => s.type === "null")) return schema;
    return { ...schema, anyOf: [...schema.anyOf, { type: "null" }] };
  }
  return { anyOf: [schema, { type: "null" }] };
}

function getPrimaryType(schema: JsonSchema): string | undefined {
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.type)) {
    return schema.type.find((t) => t !== "null");
  }
  return undefined;
}

async function resolveIdentifierInitializer(
  expr: Expression,
  checker: Checker,
  visited: Set<string>,
): Promise<Expression | null> {
  let sym = await checker.getSymbolAtLocation(expr);
  if (!sym) return null;
  if (sym.flags & SymbolFlags.Alias) {
    sym = await checker.getAliasedSymbol(sym);
  }
  const declHandle = sym.valueDeclaration ?? sym.declarations[0];
  if (!declHandle) return null;

  const visitKey = `${String(declHandle.path)}:${declHandle.index}`;
  if (visited.has(visitKey)) return null;
  visited.add(visitKey);

  const decl = await declHandle.resolve();
  if (!decl || !isVariableDeclaration(decl) || !decl.initializer) return null;
  return decl.initializer;
}

async function extractObjectFields(
  obj: ObjectLiteralExpression,
  checker: Checker,
  visited: Set<string>,
): Promise<{ properties: Record<string, JsonSchema>; required: string[] }> {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];

  for (const prop of obj.properties) {
    if (isPropertyAssignment(prop)) {
      const key = getPropertyKeyName(prop);
      if (!key) continue;
      const field = await extractFromExpr(prop.initializer, checker, visited);
      if (field) {
        properties[key] = field.schema;
        if (!field.optional) {
          required.push(key);
        }
      }
    } else if (isShorthandPropertyAssignment(prop) && isIdentifier(prop.name)) {
      const key = prop.name.text;
      const field = await extractFromExpr(prop.name, checker, visited);
      if (field) {
        properties[key] = field.schema;
        if (!field.optional) {
          required.push(key);
        }
      }
    }
  }

  return { properties, required };
}

function extractBooleanKeyMask(obj: ObjectLiteralExpression): Set<string> {
  const keys = new Set<string>();
  for (const prop of obj.properties) {
    if (!isPropertyAssignment(prop)) continue;
    const key = getPropertyKeyName(prop);
    if (!key) continue;
    if (isTrueLiteral(unwrapExpression(prop.initializer))) {
      keys.add(key);
    }
  }
  return keys;
}

function extractLiteralJsonValue(expr: Expression): unknown {
  const unwrapped = unwrapExpression(expr);
  const primitive = getLiteralValue(unwrapped);
  if (primitive !== undefined) return primitive;

  if (isArrayLiteralExpression(unwrapped)) {
    const arr: unknown[] = [];
    for (const el of unwrapped.elements) {
      const val = extractLiteralJsonValue(el as Expression);
      if (val !== undefined) arr.push(val);
    }
    return arr;
  }

  if (isObjectLiteralExpression(unwrapped)) {
    const obj: Record<string, unknown> = {};
    for (const prop of unwrapped.properties) {
      if (!isPropertyAssignment(prop)) continue;
      const key = getPropertyKeyName(prop);
      if (!key) continue;
      const val = extractLiteralJsonValue(prop.initializer);
      if (val !== undefined) obj[key] = val;
    }
    return obj;
  }

  return undefined;
}

async function extractFromCall(
  call: CallExpression,
  checker: Checker,
  visited: Set<string>,
): Promise<ExtractedZodSchema | null> {
  const callee = unwrapExpression(call.expression);

  // Built-in `createJsonSchemaValidator({ ... })` support
  if (
    isIdentifier(callee) &&
    callee.text === "createJsonSchemaValidator"
  ) {
    const schemaArg = call.arguments[0];
    if (!schemaArg) return null;
    const raw = extractLiteralJsonValue(schemaArg);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return { schema: raw as JsonSchema, optional: false };
    }
    return null;
  }

  if (!isPropertyAccessExpression(callee)) return null;

  const methodName = callee.name.text;
  const receiver = unwrapExpression(callee.expression);

  // Case 1: Root Zod factory call (z.string(), z.object(...), z.coerce.number(), z.iso.datetime(), etc.)
  const nsChain = getZodNamespaceChain(receiver);
  if (nsChain !== null) {
    const fullName =
      nsChain.length > 0 ? `${nsChain.join(".")}.${methodName}` : methodName;

    switch (fullName) {
      case "string":
      case "coerce.string":
        return { schema: { type: "string" }, optional: false };
      case "email":
        return { schema: { type: "string", format: "email" }, optional: false };
      case "uuid":
      case "guid":
        return { schema: { type: "string", format: "uuid" }, optional: false };
      case "url":
        return { schema: { type: "string", format: "uri" }, optional: false };
      case "iso.datetime":
        return {
          schema: { type: "string", format: "date-time" },
          optional: false,
        };
      case "iso.date":
        return { schema: { type: "string", format: "date" }, optional: false };
      case "iso.time":
        return { schema: { type: "string", format: "time" }, optional: false };
      case "ipv4":
        return { schema: { type: "string", format: "ipv4" }, optional: false };
      case "ipv6":
        return { schema: { type: "string", format: "ipv6" }, optional: false };
      case "number":
      case "coerce.number":
        return { schema: { type: "number" }, optional: false };
      case "int":
      case "bigint":
      case "coerce.bigint":
        return { schema: { type: "integer" }, optional: false };
      case "boolean":
      case "coerce.boolean":
        return { schema: { type: "boolean" }, optional: false };
      case "date":
      case "coerce.date":
        return {
          schema: { type: "string", format: "date-time" },
          optional: false,
        };
      case "null":
        return { schema: { type: "null" }, optional: false };
      case "literal": {
        const val = getLiteralValue(call.arguments[0]);
        return val !== undefined
          ? { schema: { const: val }, optional: false }
          : { schema: {}, optional: false };
      }
      case "enum": {
        const arg = call.arguments[0]
          ? unwrapExpression(call.arguments[0])
          : undefined;
        if (arg && isArrayLiteralExpression(arg)) {
          const values = arg.elements
            .map((el) => getLiteralValue(el as Expression))
            .filter((v) => v !== undefined);
          if (values.length > 0) {
            return { schema: { enum: values }, optional: false };
          }
        }
        return { schema: { type: "string" }, optional: false };
      }
      case "object":
      case "strictObject": {
        const arg = call.arguments[0]
          ? unwrapExpression(call.arguments[0])
          : undefined;
        if (arg && isObjectLiteralExpression(arg)) {
          const { properties, required } = await extractObjectFields(
            arg,
            checker,
            visited,
          );
          const schema: JsonSchema = {
            type: "object",
            properties,
            ...(required.length > 0 ? { required } : {}),
            ...(fullName === "strictObject"
              ? { additionalProperties: false }
              : {}),
          };
          return { schema, optional: false };
        }
        return { schema: { type: "object" }, optional: false };
      }
      case "array": {
        const itemArg = call.arguments[0];
        const item = itemArg
          ? await extractFromExpr(itemArg, checker, visited)
          : null;
        return {
          schema: {
            type: "array",
            ...(item ? { items: item.schema } : {}),
          },
          optional: false,
        };
      }
      case "record": {
        const valArg =
          call.arguments.length >= 2 ? call.arguments[1] : call.arguments[0];
        const val = valArg
          ? await extractFromExpr(valArg, checker, visited)
          : null;
        return {
          schema: {
            type: "object",
            ...(val ? { additionalProperties: val.schema } : {}),
          },
          optional: false,
        };
      }
      case "union": {
        const arg = call.arguments[0]
          ? unwrapExpression(call.arguments[0])
          : undefined;
        if (arg && isArrayLiteralExpression(arg)) {
          const variants: JsonSchema[] = [];
          for (const el of arg.elements) {
            const extracted = await extractFromExpr(
              el as Expression,
              checker,
              visited,
            );
            if (extracted) variants.push(extracted.schema);
          }
          if (variants.length > 0) {
            return { schema: { anyOf: variants }, optional: false };
          }
        }
        return { schema: {}, optional: false };
      }
      default:
        return null;
    }
  }

  // Case 2: Chained modifier method on an existing Zod schema
  const base = await extractFromExpr(receiver, checker, visited);
  if (!base) return null;

  const schema: JsonSchema = { ...base.schema };
  let optional = base.optional;
  const primaryType = getPrimaryType(schema);

  switch (methodName) {
    case "optional":
      optional = true;
      break;
    case "nullable":
      return { schema: addNullable(schema), optional };
    case "nullish":
      return { schema: addNullable(schema), optional: true };
    case "min": {
      const n = getNumericArg(call.arguments[0]);
      if (n !== undefined) {
        if (primaryType === "string") schema.minLength = n;
        else if (primaryType === "array") schema.minItems = n;
        else if (primaryType === "number" || primaryType === "integer")
          schema.minimum = n;
      }
      break;
    }
    case "max": {
      const n = getNumericArg(call.arguments[0]);
      if (n !== undefined) {
        if (primaryType === "string") schema.maxLength = n;
        else if (primaryType === "array") schema.maxItems = n;
        else if (primaryType === "number" || primaryType === "integer")
          schema.maximum = n;
      }
      break;
    }
    case "length": {
      const n = getNumericArg(call.arguments[0]);
      if (n !== undefined) {
        if (primaryType === "string") {
          schema.minLength = n;
          schema.maxLength = n;
        } else if (primaryType === "array") {
          schema.minItems = n;
          schema.maxItems = n;
        }
      }
      break;
    }
    case "nonempty": {
      if (primaryType === "string") schema.minLength = 1;
      else if (primaryType === "array") schema.minItems = 1;
      break;
    }
    case "gt": {
      const n = getNumericArg(call.arguments[0]);
      if (n !== undefined) schema.exclusiveMinimum = n;
      break;
    }
    case "gte": {
      const n = getNumericArg(call.arguments[0]);
      if (n !== undefined) schema.minimum = n;
      break;
    }
    case "lt": {
      const n = getNumericArg(call.arguments[0]);
      if (n !== undefined) schema.exclusiveMaximum = n;
      break;
    }
    case "lte": {
      const n = getNumericArg(call.arguments[0]);
      if (n !== undefined) schema.maximum = n;
      break;
    }
    case "positive":
      schema.exclusiveMinimum = 0;
      break;
    case "nonnegative":
      schema.minimum = 0;
      break;
    case "negative":
      schema.exclusiveMaximum = 0;
      break;
    case "nonpositive":
      schema.maximum = 0;
      break;
    case "multipleOf":
    case "step": {
      const n = getNumericArg(call.arguments[0]);
      if (n !== undefined) schema.multipleOf = n;
      break;
    }
    case "int": {
      if (schema.type === "number") {
        schema.type = "integer";
      } else if (Array.isArray(schema.type)) {
        schema.type = schema.type.map((t) => (t === "number" ? "integer" : t));
      } else if (!schema.type) {
        schema.type = "integer";
      }
      break;
    }
    case "email":
      schema.format = "email";
      break;
    case "uuid":
    case "guid":
      schema.format = "uuid";
      break;
    case "url":
      schema.format = "uri";
      break;
    case "datetime":
      schema.format = "date-time";
      break;
    case "date":
      schema.format = "date";
      break;
    case "time":
      schema.format = "time";
      break;
    case "ipv4":
      schema.format = "ipv4";
      break;
    case "ipv6":
      schema.format = "ipv6";
      break;
    case "regex": {
      const pattern = getRegexPatternArg(call.arguments[0]);
      if (pattern !== undefined) schema.pattern = pattern;
      break;
    }
    case "describe": {
      const desc = getStringArg(call.arguments[0]);
      if (desc !== undefined) schema.description = desc;
      break;
    }
    case "default": {
      const val = getLiteralValue(call.arguments[0]);
      if (val !== undefined) schema.default = val;
      optional = true;
      break;
    }
    case "strict":
      schema.additionalProperties = false;
      break;
    case "partial": {
      const arg = call.arguments[0]
        ? unwrapExpression(call.arguments[0])
        : undefined;
      if (arg && isObjectLiteralExpression(arg)) {
        const mask = extractBooleanKeyMask(arg);
        if (schema.required) {
          const nextReq = schema.required.filter((k) => !mask.has(k));
          if (nextReq.length > 0) schema.required = nextReq;
          else delete schema.required;
        }
      } else {
        delete schema.required;
      }
      break;
    }
    case "required": {
      if (schema.properties) {
        const arg = call.arguments[0]
          ? unwrapExpression(call.arguments[0])
          : undefined;
        if (arg && isObjectLiteralExpression(arg)) {
          const mask = extractBooleanKeyMask(arg);
          const reqSet = new Set(schema.required ?? []);
          for (const k of mask) {
            if (k in schema.properties) reqSet.add(k);
          }
          schema.required = [...reqSet];
        } else {
          schema.required = Object.keys(schema.properties);
        }
      }
      break;
    }
    case "pick": {
      const arg = call.arguments[0]
        ? unwrapExpression(call.arguments[0])
        : undefined;
      if (arg && isObjectLiteralExpression(arg) && schema.properties) {
        const mask = extractBooleanKeyMask(arg);
        const nextProps: Record<string, JsonSchema> = {};
        for (const [k, v] of Object.entries(schema.properties)) {
          if (mask.has(k)) nextProps[k] = v;
        }
        schema.properties = nextProps;
        if (schema.required) {
          const nextReq = schema.required.filter((k) => mask.has(k));
          if (nextReq.length > 0) schema.required = nextReq;
          else delete schema.required;
        }
      }
      break;
    }
    case "omit": {
      const arg = call.arguments[0]
        ? unwrapExpression(call.arguments[0])
        : undefined;
      if (arg && isObjectLiteralExpression(arg) && schema.properties) {
        const mask = extractBooleanKeyMask(arg);
        const nextProps: Record<string, JsonSchema> = {};
        for (const [k, v] of Object.entries(schema.properties)) {
          if (!mask.has(k)) nextProps[k] = v;
        }
        schema.properties = nextProps;
        if (schema.required) {
          const nextReq = schema.required.filter((k) => !mask.has(k));
          if (nextReq.length > 0) schema.required = nextReq;
          else delete schema.required;
        }
      }
      break;
    }
    case "extend": {
      const arg = call.arguments[0]
        ? unwrapExpression(call.arguments[0])
        : undefined;
      if (arg && isObjectLiteralExpression(arg)) {
        const extra = await extractObjectFields(arg, checker, visited);
        schema.properties = {
          ...(schema.properties ?? {}),
          ...extra.properties,
        };
        const extraKeys = new Set(Object.keys(extra.properties));
        const nextReq = [
          ...(schema.required ?? []).filter((k) => !extraKeys.has(k)),
          ...extra.required,
        ];
        if (nextReq.length > 0) schema.required = nextReq;
        else delete schema.required;
      }
      break;
    }
    case "merge": {
      const arg = call.arguments[0];
      const other = arg ? await extractFromExpr(arg, checker, visited) : null;
      if (other?.schema.properties) {
        schema.properties = {
          ...(schema.properties ?? {}),
          ...other.schema.properties,
        };
        const otherKeys = new Set(Object.keys(other.schema.properties));
        const nextReq = [
          ...(schema.required ?? []).filter((k) => !otherKeys.has(k)),
          ...(other.schema.required ?? []),
        ];
        if (nextReq.length > 0) schema.required = nextReq;
        else delete schema.required;
      }
      break;
    }
    // Pass-through modifiers that preserve the underlying schema constraints
    case "readonly":
    case "brand":
    case "refine":
    case "superRefine":
    case "trim":
    case "toLowerCase":
    case "toUpperCase":
    case "passthrough":
    case "catchall":
    case "strip":
      break;
    default:
      break;
  }

  return { schema, optional };
}

async function extractFromExpr(
  expr: Expression,
  checker: Checker,
  visited: Set<string>,
): Promise<ExtractedZodSchema | null> {
  const unwrapped = unwrapExpression(expr);

  if (isCallExpression(unwrapped)) {
    return extractFromCall(unwrapped, checker, visited);
  }

  if (isIdentifier(unwrapped)) {
    if (isZodNamespace(unwrapped)) return null;
    const init = await resolveIdentifierInitializer(unwrapped, checker, visited);
    if (!init) return null;
    return extractFromExpr(init, checker, visited);
  }

  return null;
}

export function extractLiteralDefault(expr: Expression | undefined): unknown {
  return getLiteralValue(expr);
}

/**
 * Statically extracts JSON Schema 2020-12 constraints (minLength, maxLength,
 * minimum, maximum, format, pattern, description, default, etc.) from a Zod
 * schema expression passed to `@Body(Schema)`, `@Query(name, Schema)`, or
 * `@Param(name, Schema)`.
 */
export async function extractZodSchemaConstraints(
  expr: Expression,
  checker: Checker,
): Promise<ExtractedZodSchema | null> {
  return extractFromExpr(expr, checker, new Set());
}

const CONSTRAINT_KEYS = [
  "format",
  "description",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minProperties",
  "maxProperties",
  "minItems",
  "maxItems",
  "uniqueItems",
  "default",
] as const;

function applyConstraintsInPlace(
  target: JsonSchema,
  overlay: JsonSchema,
  componentSchemas: Record<string, JsonSchema>,
  visitedRefs: Set<string>,
): void {
  const refPrefix = "#/components/schemas/";
  if (target.$ref?.startsWith(refPrefix)) {
    const refName = target.$ref.slice(refPrefix.length);
    if (!visitedRefs.has(refName)) {
      visitedRefs.add(refName);
      const component = componentSchemas[refName];
      if (component) {
        applyConstraintsInPlace(component, overlay, componentSchemas, visitedRefs);
      }
    }
    return;
  }

  // Upgrade number -> integer when Zod or JSON Schema specifies integer
  if (
    overlay.type === "integer" ||
    (Array.isArray(overlay.type) && overlay.type.includes("integer"))
  ) {
    if (target.type === "number") {
      target.type = "integer";
    } else if (Array.isArray(target.type)) {
      target.type = target.type.map((t) => (t === "number" ? "integer" : t));
    }
  }

  if (
    overlay.additionalProperties !== undefined &&
    target.additionalProperties === undefined
  ) {
    target.additionalProperties = overlay.additionalProperties;
  }

  // If target is a nullable union (anyOf/oneOf containing { type: "null" }), apply scalar constraints
  // onto the non-null branch so constraints stay valid in OpenAPI 3.1.
  const branches = target.anyOf ?? target.oneOf;
  if (
    branches &&
    branches.length === 2 &&
    branches.some((b) => b.type === "null")
  ) {
    const nonNull = branches.find((b) => b.type !== "null");
    if (nonNull) {
      applyConstraintsInPlace(nonNull, overlay, componentSchemas, visitedRefs);
      if (overlay.description !== undefined && target.description === undefined) {
        target.description = overlay.description;
      }
      if (overlay.default !== undefined && target.default === undefined) {
        target.default = overlay.default;
      }
      return;
    }
  }

  for (const key of CONSTRAINT_KEYS) {
    if (overlay[key] !== undefined && target[key] === undefined) {
      (target as Record<string, unknown>)[key] = overlay[key];
    }
  }

  if (target.properties && overlay.properties) {
    for (const [propName, overlayProp] of Object.entries(overlay.properties)) {
      const targetProp = target.properties[propName];
      if (targetProp) {
        applyConstraintsInPlace(
          targetProp,
          overlayProp,
          componentSchemas,
          visitedRefs,
        );
      }
    }
  }

  if (target.items && overlay.items) {
    applyConstraintsInPlace(
      target.items,
      overlay.items,
      componentSchemas,
      visitedRefs,
    );
  }
}

/**
 * Merges extracted Zod or `createJsonSchemaValidator` constraints into a
 * TypeScript-derived `JsonSchema`, following both top-level and nested `$ref`s.
 */
export function mergeSchemaConstraints(
  target: JsonSchema,
  overlay: JsonSchema,
  componentSchemas: Record<string, JsonSchema>,
): JsonSchema {
  if (Object.keys(target).length === 0) {
    return overlay;
  }

  applyConstraintsInPlace(target, overlay, componentSchemas, new Set());
  return target;
}
