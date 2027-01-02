import { SymbolFlags, type Checker } from "typescript/async";
import {
  SyntaxKind,
  type CallExpression,
  type Expression,
  type ObjectLiteralExpression,
} from "typescript/ast";
import {
  isArrayLiteralExpression,
  isArrowFunction,
  isAsExpression,
  isBlock,
  isCallExpression,
  isFalseLiteral,
  isFunctionExpression,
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
  isReturnStatement,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isTrueLiteral,
  isVariableDeclaration,
} from "typescript/ast/is";
import type { JsonSchema } from "modwire";

export interface ExtractedStandardSchema {
  readonly schema: JsonSchema;
  readonly optional: boolean;
}

/** Backwards-compatible alias for `ExtractedStandardSchema`. */
export type ExtractedZodSchema = ExtractedStandardSchema;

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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

function extractLazyReturnExpr(expr: Expression | undefined): Expression | undefined {
  if (!expr) return undefined;
  const unwrapped = unwrapExpression(expr);
  if (isArrowFunction(unwrapped)) {
    if (!isBlock(unwrapped.body)) {
      return unwrapped.body;
    }
    for (const stmt of unwrapped.body.statements) {
      if (isReturnStatement(stmt) && stmt.expression) {
        return stmt.expression;
      }
    }
  } else if (isFunctionExpression(unwrapped)) {
    for (const stmt of unwrapped.body.statements) {
      if (isReturnStatement(stmt) && stmt.expression) {
        return stmt.expression;
      }
    }
  }
  return undefined;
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

function upgradeToInteger(schema: JsonSchema): void {
  if (schema.type === "number") {
    schema.type = "integer";
  } else if (Array.isArray(schema.type)) {
    schema.type = schema.type.map((t) => (t === "number" ? "integer" : t));
  } else if (!schema.type) {
    schema.type = "integer";
  }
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

function extractStringKeyArray(expr: Expression | undefined): Set<string> | null {
  if (!expr) return null;
  const unwrapped = unwrapExpression(expr);
  if (!isArrayLiteralExpression(unwrapped)) return null;
  const keys = new Set<string>();
  for (const el of unwrapped.elements) {
    const s = getStringArg(el as Expression);
    if (s !== undefined) keys.add(s);
  }
  return keys;
}

function applyObjectPartial(schema: JsonSchema, mask?: Set<string>): void {
  if (mask) {
    if (schema.required) {
      const nextReq = schema.required.filter((k) => !mask.has(k));
      if (nextReq.length > 0) schema.required = nextReq;
      else delete schema.required;
    }
  } else {
    delete schema.required;
  }
}

function applyObjectRequired(schema: JsonSchema, mask?: Set<string>): void {
  if (!schema.properties) return;
  if (mask) {
    const reqSet = new Set(schema.required ?? []);
    for (const k of mask) {
      if (k in schema.properties) reqSet.add(k);
    }
    schema.required = [...reqSet];
  } else {
    schema.required = Object.keys(schema.properties);
  }
}

function applyObjectPick(schema: JsonSchema, mask: Set<string>): void {
  if (!schema.properties) return;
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

function applyObjectOmit(schema: JsonSchema, mask: Set<string>): void {
  if (!schema.properties) return;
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

const KNOWN_JSON_SCHEMA_OPTION_KEYS = [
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
  "additionalProperties",
  "default",
] as const;

function applyJsonSchemaOptionsObject(
  schema: JsonSchema,
  expr: Expression | undefined,
): void {
  if (!expr) return;
  const raw = extractLiteralJsonValue(expr);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const rec = raw as Record<string, unknown>;
  for (const key of KNOWN_JSON_SCHEMA_OPTION_KEYS) {
    if (rec[key] !== undefined) {
      (schema as Record<string, unknown>)[key] = rec[key];
    }
  }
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

// ============================================================================
// 1. Zod (v3 & v4) Namespace Detection
// ============================================================================

function isZodNamespace(expr: Expression): boolean {
  const unwrapped = unwrapExpression(expr);
  if (isIdentifier(unwrapped)) {
    return unwrapped.text === "z" || unwrapped.text === "zod";
  }
  if (isPropertyAccessExpression(unwrapped)) {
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

// ============================================================================
// 2. Valibot (v1) Extractor (Namespace `v.*` & Direct Named Imports)
// ============================================================================

function isValibotNamespace(expr: Expression): boolean {
  const unwrapped = unwrapExpression(expr);
  return (
    isIdentifier(unwrapped) &&
    (unwrapped.text === "v" || unwrapped.text === "valibot")
  );
}

const VALIBOT_NAMED_FACTORIES = new Set([
  "pipe",
  "string",
  "number",
  "boolean",
  "bigint",
  "date",
  "null_",
  "literal",
  "picklist",
  "enum_",
  "object",
  "strictObject",
  "looseObject",
  "objectWithRest",
  "array",
  "tuple",
  "record",
  "union",
  "variant",
  "intersect",
  "set",
  "optional",
  "nullable",
  "nullish",
  "nonOptional",
  "partial",
  "required",
  "pick",
  "omit",
  "lazy",
]);

function getValibotCallName(call: CallExpression): string | null {
  const callee = unwrapExpression(call.expression);
  if (isPropertyAccessExpression(callee) && isValibotNamespace(callee.expression)) {
    return callee.name.text;
  }
  if (isIdentifier(callee) && VALIBOT_NAMED_FACTORIES.has(callee.text)) {
    return callee.text;
  }
  return null;
}

function getValibotActionName(call: CallExpression): string | null {
  const callee = unwrapExpression(call.expression);
  if (isPropertyAccessExpression(callee) && isValibotNamespace(callee.expression)) {
    return callee.name.text;
  }
  if (isIdentifier(callee)) {
    return callee.text;
  }
  return null;
}

function applyValibotAction(schema: JsonSchema, actionExpr: Expression): void {
  const unwrapped = unwrapExpression(actionExpr);
  if (!isCallExpression(unwrapped)) return;
  const actionName = getValibotActionName(unwrapped);
  if (!actionName) return;

  const primaryType = getPrimaryType(schema);
  const arg0 = unwrapped.arguments[0];

  switch (actionName) {
    case "minLength": {
      const n = getNumericArg(arg0);
      if (n !== undefined) {
        if (primaryType === "array") schema.minItems = n;
        else schema.minLength = n;
      }
      break;
    }
    case "maxLength": {
      const n = getNumericArg(arg0);
      if (n !== undefined) {
        if (primaryType === "array") schema.maxItems = n;
        else schema.maxLength = n;
      }
      break;
    }
    case "length": {
      const n = getNumericArg(arg0);
      if (n !== undefined) {
        if (primaryType === "array") {
          schema.minItems = n;
          schema.maxItems = n;
        } else {
          schema.minLength = n;
          schema.maxLength = n;
        }
      }
      break;
    }
    case "nonEmpty": {
      if (primaryType === "array") schema.minItems = 1;
      else schema.minLength = 1;
      break;
    }
    case "regex": {
      const pattern = getRegexPatternArg(arg0);
      if (pattern !== undefined) schema.pattern = pattern;
      break;
    }
    case "startsWith": {
      const prefix = getStringArg(arg0);
      if (prefix !== undefined && schema.pattern === undefined) {
        schema.pattern = `^${escapeRegExp(prefix)}`;
      }
      break;
    }
    case "endsWith": {
      const suffix = getStringArg(arg0);
      if (suffix !== undefined && schema.pattern === undefined) {
        schema.pattern = `${escapeRegExp(suffix)}$`;
      }
      break;
    }
    case "email":
      schema.format = "email";
      break;
    case "uuid":
      schema.format = "uuid";
      break;
    case "ulid":
      schema.format = "ulid";
      break;
    case "cuid2":
      schema.format = "cuid2";
      break;
    case "url":
      schema.format = "uri";
      break;
    case "isoDateTime":
    case "isoTimestamp":
      schema.format = "date-time";
      break;
    case "isoDate":
      schema.format = "date";
      break;
    case "isoTime":
    case "isoTimeSecond":
      schema.format = "time";
      break;
    case "ipv4":
      schema.format = "ipv4";
      break;
    case "ipv6":
      schema.format = "ipv6";
      break;
    case "base64":
      schema.format = "byte";
      break;
    case "integer":
      upgradeToInteger(schema);
      break;
    case "safeInteger":
      upgradeToInteger(schema);
      schema.minimum ??= -9007199254740991;
      schema.maximum ??= 9007199254740991;
      break;
    case "minValue": {
      const n = getNumericArg(arg0);
      if (n !== undefined) schema.minimum = n;
      break;
    }
    case "maxValue": {
      const n = getNumericArg(arg0);
      if (n !== undefined) schema.maximum = n;
      break;
    }
    case "value": {
      const v = getLiteralValue(arg0);
      if (v !== undefined) schema.const = v;
      break;
    }
    case "gtValue": {
      const n = getNumericArg(arg0);
      if (n !== undefined) schema.exclusiveMinimum = n;
      break;
    }
    case "ltValue": {
      const n = getNumericArg(arg0);
      if (n !== undefined) schema.exclusiveMaximum = n;
      break;
    }
    case "multipleOf": {
      const n = getNumericArg(arg0);
      if (n !== undefined) schema.multipleOf = n;
      break;
    }
    case "minEntries": {
      const n = getNumericArg(arg0);
      if (n !== undefined) schema.minProperties = n;
      break;
    }
    case "maxEntries": {
      const n = getNumericArg(arg0);
      if (n !== undefined) schema.maxProperties = n;
      break;
    }
    case "entries": {
      const n = getNumericArg(arg0);
      if (n !== undefined) {
        schema.minProperties = n;
        schema.maxProperties = n;
      }
      break;
    }
    case "description": {
      const desc = getStringArg(arg0);
      if (desc !== undefined) schema.description = desc;
      break;
    }
    case "metadata": {
      const raw = arg0 ? extractLiteralJsonValue(arg0) : undefined;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const desc = (raw as Record<string, unknown>).description;
        if (typeof desc === "string") schema.description = desc;
      }
      break;
    }
    // Pass-through actions
    case "trim":
    case "toLowerCase":
    case "toUpperCase":
    case "transform":
    case "check":
    case "brand":
    case "readonly":
    case "finite":
    case "title":
      break;
    default:
      break;
  }
}

async function extractValibotCall(
  call: CallExpression,
  checker: Checker,
  visited: Set<string>,
): Promise<ExtractedStandardSchema | null> {
  const fnName = getValibotCallName(call);
  if (!fnName) return null;

  switch (fnName) {
    case "pipe": {
      const baseArg = call.arguments[0];
      if (!baseArg) return null;
      const base = await extractFromExpr(baseArg, checker, visited);
      if (!base) return null;
      const schema: JsonSchema = { ...base.schema };
      for (let i = 1; i < call.arguments.length; i++) {
        applyValibotAction(schema, call.arguments[i]!);
      }
      return { schema, optional: base.optional };
    }
    case "string":
      return { schema: { type: "string" }, optional: false };
    case "number":
      return { schema: { type: "number" }, optional: false };
    case "boolean":
      return { schema: { type: "boolean" }, optional: false };
    case "bigint":
      return { schema: { type: "integer", format: "int64" }, optional: false };
    case "date":
      return { schema: { type: "string", format: "date-time" }, optional: false };
    case "null_":
      return { schema: { type: "null" }, optional: false };
    case "literal": {
      const val = getLiteralValue(call.arguments[0]);
      return val !== undefined
        ? { schema: { const: val }, optional: false }
        : { schema: {}, optional: false };
    }
    case "picklist": {
      const arg = call.arguments[0] ? unwrapExpression(call.arguments[0]) : undefined;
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
    case "enum_":
      return { schema: { type: "string" }, optional: false };
    case "object":
    case "strictObject":
    case "looseObject":
    case "objectWithRest": {
      const arg = call.arguments[0] ? unwrapExpression(call.arguments[0]) : undefined;
      if (!arg || !isObjectLiteralExpression(arg)) {
        return { schema: { type: "object" }, optional: false };
      }
      const { properties, required } = await extractObjectFields(arg, checker, visited);
      let additionalProperties: boolean | JsonSchema | undefined;
      if (fnName === "strictObject") additionalProperties = false;
      else if (fnName === "looseObject") additionalProperties = true;
      else if (fnName === "objectWithRest" && call.arguments[1]) {
        const rest = await extractFromExpr(call.arguments[1], checker, visited);
        if (rest) additionalProperties = rest.schema;
      }
      return {
        schema: {
          type: "object",
          properties,
          ...(required.length > 0 ? { required } : {}),
          ...(additionalProperties !== undefined ? { additionalProperties } : {}),
        },
        optional: false,
      };
    }
    case "array": {
      const item = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      return {
        schema: {
          type: "array",
          ...(item ? { items: item.schema } : {}),
        },
        optional: false,
      };
    }
    case "set": {
      const item = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      return {
        schema: {
          type: "array",
          ...(item ? { items: item.schema } : {}),
          uniqueItems: true,
        },
        optional: false,
      };
    }
    case "tuple": {
      const arg = call.arguments[0] ? unwrapExpression(call.arguments[0]) : undefined;
      if (arg && isArrayLiteralExpression(arg)) {
        const prefixItems: JsonSchema[] = [];
        for (const el of arg.elements) {
          const item = await extractFromExpr(el as Expression, checker, visited);
          prefixItems.push(item ? item.schema : {});
        }
        return {
          schema: {
            type: "array",
            prefixItems,
            minItems: prefixItems.length,
            maxItems: prefixItems.length,
          },
          optional: false,
        };
      }
      return { schema: { type: "array" }, optional: false };
    }
    case "record": {
      const valArg = call.arguments.length >= 2 ? call.arguments[1] : call.arguments[0];
      const val = valArg ? await extractFromExpr(valArg, checker, visited) : null;
      return {
        schema: {
          type: "object",
          ...(val ? { additionalProperties: val.schema } : {}),
        },
        optional: false,
      };
    }
    case "union":
    case "variant": {
      const listArg = fnName === "variant" ? call.arguments[1] : call.arguments[0];
      const unwrapped = listArg ? unwrapExpression(listArg) : undefined;
      if (unwrapped && isArrayLiteralExpression(unwrapped)) {
        const branches: JsonSchema[] = [];
        for (const el of unwrapped.elements) {
          const extracted = await extractFromExpr(el as Expression, checker, visited);
          if (extracted) branches.push(extracted.schema);
        }
        if (branches.length > 0) {
          return {
            schema: fnName === "variant" ? { oneOf: branches } : { anyOf: branches },
            optional: false,
          };
        }
      }
      return { schema: {}, optional: false };
    }
    case "intersect": {
      const arg = call.arguments[0] ? unwrapExpression(call.arguments[0]) : undefined;
      if (arg && isArrayLiteralExpression(arg)) {
        const branches: JsonSchema[] = [];
        for (const el of arg.elements) {
          const extracted = await extractFromExpr(el as Expression, checker, visited);
          if (extracted) branches.push(extracted.schema);
        }
        if (branches.length > 0) {
          return { schema: { allOf: branches }, optional: false };
        }
      }
      return { schema: {}, optional: false };
    }
    case "optional": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      if (!inner) return null;
      const schema: JsonSchema = { ...inner.schema };
      const defaultVal = getLiteralValue(call.arguments[1]);
      if (defaultVal !== undefined) schema.default = defaultVal;
      return { schema, optional: true };
    }
    case "nullable": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      if (!inner) return null;
      const schema = addNullable({ ...inner.schema });
      const defaultVal = getLiteralValue(call.arguments[1]);
      if (defaultVal !== undefined) schema.default = defaultVal;
      return { schema, optional: inner.optional };
    }
    case "nullish": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      if (!inner) return null;
      const schema = addNullable({ ...inner.schema });
      const defaultVal = getLiteralValue(call.arguments[1]);
      if (defaultVal !== undefined) schema.default = defaultVal;
      return { schema, optional: true };
    }
    case "nonOptional": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      return inner ? { schema: inner.schema, optional: false } : null;
    }
    case "partial": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      if (!inner) return null;
      const schema: JsonSchema = { ...inner.schema };
      const keys = extractStringKeyArray(call.arguments[1]) ?? undefined;
      applyObjectPartial(schema, keys);
      return { schema, optional: inner.optional };
    }
    case "required": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      if (!inner) return null;
      const schema: JsonSchema = { ...inner.schema };
      const keys = extractStringKeyArray(call.arguments[1]) ?? undefined;
      applyObjectRequired(schema, keys);
      return { schema, optional: inner.optional };
    }
    case "pick": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      const keys = extractStringKeyArray(call.arguments[1]);
      if (!inner || !keys) return inner;
      const schema: JsonSchema = { ...inner.schema };
      applyObjectPick(schema, keys);
      return { schema, optional: inner.optional };
    }
    case "omit": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      const keys = extractStringKeyArray(call.arguments[1]);
      if (!inner || !keys) return inner;
      const schema: JsonSchema = { ...inner.schema };
      applyObjectOmit(schema, keys);
      return { schema, optional: inner.optional };
    }
    case "lazy": {
      const body = extractLazyReturnExpr(call.arguments[0]);
      return body ? extractFromExpr(body, checker, visited) : null;
    }
    default:
      return null;
  }
}

// ============================================================================
// 3. TypeBox (`Type.*` / `T.*`) Extractor
// ============================================================================

function isTypeBoxNamespace(expr: Expression): boolean {
  const unwrapped = unwrapExpression(expr);
  return (
    isIdentifier(unwrapped) &&
    (unwrapped.text === "Type" || unwrapped.text === "T")
  );
}

async function extractTypeBoxCall(
  call: CallExpression,
  checker: Checker,
  visited: Set<string>,
): Promise<ExtractedStandardSchema | null> {
  const callee = unwrapExpression(call.expression);
  if (!isPropertyAccessExpression(callee) || !isTypeBoxNamespace(callee.expression)) {
    return null;
  }

  const method = callee.name.text;
  switch (method) {
    case "String": {
      const schema: JsonSchema = { type: "string" };
      applyJsonSchemaOptionsObject(schema, call.arguments[0]);
      return { schema, optional: false };
    }
    case "Number": {
      const schema: JsonSchema = { type: "number" };
      applyJsonSchemaOptionsObject(schema, call.arguments[0]);
      return { schema, optional: false };
    }
    case "Integer": {
      const schema: JsonSchema = { type: "integer" };
      applyJsonSchemaOptionsObject(schema, call.arguments[0]);
      return { schema, optional: false };
    }
    case "Boolean": {
      const schema: JsonSchema = { type: "boolean" };
      applyJsonSchemaOptionsObject(schema, call.arguments[0]);
      return { schema, optional: false };
    }
    case "Null":
      return { schema: { type: "null" }, optional: false };
    case "Literal": {
      const val = getLiteralValue(call.arguments[0]);
      const schema: JsonSchema = val !== undefined ? { const: val } : {};
      applyJsonSchemaOptionsObject(schema, call.arguments[1]);
      return { schema, optional: false };
    }
    case "Object": {
      const arg = call.arguments[0] ? unwrapExpression(call.arguments[0]) : undefined;
      if (arg && isObjectLiteralExpression(arg)) {
        const { properties, required } = await extractObjectFields(arg, checker, visited);
        const schema: JsonSchema = {
          type: "object",
          properties,
          ...(required.length > 0 ? { required } : {}),
        };
        applyJsonSchemaOptionsObject(schema, call.arguments[1]);
        return { schema, optional: false };
      }
      const schema: JsonSchema = { type: "object" };
      applyJsonSchemaOptionsObject(schema, call.arguments[1]);
      return { schema, optional: false };
    }
    case "Optional":
    case "ReadonlyOptional": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      return inner ? { schema: inner.schema, optional: true } : null;
    }
    case "Readonly": {
      return call.arguments[0]
        ? extractFromExpr(call.arguments[0], checker, visited)
        : null;
    }
    case "Array": {
      const item = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      const schema: JsonSchema = {
        type: "array",
        ...(item ? { items: item.schema } : {}),
      };
      applyJsonSchemaOptionsObject(schema, call.arguments[1]);
      return { schema, optional: false };
    }
    case "Tuple": {
      const arg = call.arguments[0] ? unwrapExpression(call.arguments[0]) : undefined;
      if (arg && isArrayLiteralExpression(arg)) {
        const prefixItems: JsonSchema[] = [];
        for (const el of arg.elements) {
          const item = await extractFromExpr(el as Expression, checker, visited);
          prefixItems.push(item ? item.schema : {});
        }
        const schema: JsonSchema = {
          type: "array",
          prefixItems,
          minItems: prefixItems.length,
          maxItems: prefixItems.length,
        };
        applyJsonSchemaOptionsObject(schema, call.arguments[1]);
        return { schema, optional: false };
      }
      return { schema: { type: "array" }, optional: false };
    }
    case "Record": {
      const valArg = call.arguments.length >= 2 ? call.arguments[1] : call.arguments[0];
      const val = valArg ? await extractFromExpr(valArg, checker, visited) : null;
      const schema: JsonSchema = {
        type: "object",
        ...(val ? { additionalProperties: val.schema } : {}),
      };
      applyJsonSchemaOptionsObject(schema, call.arguments[2]);
      return { schema, optional: false };
    }
    case "Union": {
      const arg = call.arguments[0] ? unwrapExpression(call.arguments[0]) : undefined;
      if (arg && isArrayLiteralExpression(arg)) {
        const branches: JsonSchema[] = [];
        for (const el of arg.elements) {
          const extracted = await extractFromExpr(el as Expression, checker, visited);
          if (extracted) branches.push(extracted.schema);
        }
        if (branches.length > 0) {
          const schema: JsonSchema = { anyOf: branches };
          applyJsonSchemaOptionsObject(schema, call.arguments[1]);
          return { schema, optional: false };
        }
      }
      return { schema: {}, optional: false };
    }
    case "Intersect": {
      const arg = call.arguments[0] ? unwrapExpression(call.arguments[0]) : undefined;
      if (arg && isArrayLiteralExpression(arg)) {
        const branches: JsonSchema[] = [];
        for (const el of arg.elements) {
          const extracted = await extractFromExpr(el as Expression, checker, visited);
          if (extracted) branches.push(extracted.schema);
        }
        if (branches.length > 0) {
          const schema: JsonSchema = { allOf: branches };
          applyJsonSchemaOptionsObject(schema, call.arguments[1]);
          return { schema, optional: false };
        }
      }
      return { schema: {}, optional: false };
    }
    case "Partial": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      if (!inner) return null;
      const schema: JsonSchema = { ...inner.schema };
      applyObjectPartial(schema);
      return { schema, optional: inner.optional };
    }
    case "Required": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      if (!inner) return null;
      const schema: JsonSchema = { ...inner.schema };
      applyObjectRequired(schema);
      return { schema, optional: inner.optional };
    }
    case "Pick": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      const keys = extractStringKeyArray(call.arguments[1]);
      if (!inner || !keys) return inner;
      const schema: JsonSchema = { ...inner.schema };
      applyObjectPick(schema, keys);
      return { schema, optional: inner.optional };
    }
    case "Omit": {
      const inner = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      const keys = extractStringKeyArray(call.arguments[1]);
      if (!inner || !keys) return inner;
      const schema: JsonSchema = { ...inner.schema };
      applyObjectOmit(schema, keys);
      return { schema, optional: inner.optional };
    }
    default:
      return null;
  }
}

// ============================================================================
// 4. ArkType (v2) Extractor (`type(...)` DSL & Object Definitions)
// ============================================================================

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < input.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && input.startsWith(delimiter, i)) {
      parts.push(input.slice(start, i).trim());
      i += delimiter.length - 1;
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts.filter((p) => p.length > 0);
}

function parseArkLiteral(raw: string): unknown {
  const s = raw.trim();
  if (
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function applyArkBound(
  schema: JsonSchema,
  op: string,
  value: number,
  side: "lower" | "upper" | "exact" | "modulo",
): void {
  const primary = getPrimaryType(schema);
  if (side === "modulo") {
    schema.multipleOf = value;
    return;
  }
  if (primary === "string") {
    if (side === "exact") {
      schema.minLength = value;
      schema.maxLength = value;
    } else if (side === "lower") {
      schema.minLength = op === ">" ? value + 1 : value;
    } else {
      schema.maxLength = op === "<" ? value - 1 : value;
    }
  } else if (primary === "array") {
    if (side === "exact") {
      schema.minItems = value;
      schema.maxItems = value;
    } else if (side === "lower") {
      schema.minItems = op === ">" ? value + 1 : value;
    } else {
      schema.maxItems = op === "<" ? value - 1 : value;
    }
  } else {
    if (side === "exact") {
      schema.minimum = value;
      schema.maximum = value;
    } else if (side === "lower") {
      if (op === ">") schema.exclusiveMinimum = value;
      else schema.minimum = value;
    } else {
      if (op === "<") schema.exclusiveMaximum = value;
      else schema.maximum = value;
    }
  }
}

function parseArkBaseAtom(raw: string): JsonSchema | null {
  const s = raw.trim();
  if (!s) return null;

  // Parenthesized sub-expression
  if (s.startsWith("(") && s.endsWith(")")) {
    const inner = parseArkTypeString(s.slice(1, -1));
    return inner ? inner.schema : null;
  }

  // Regex literal `/.../`
  if (s.startsWith("/") && s.lastIndexOf("/") > 0) {
    const lastSlash = s.lastIndexOf("/");
    return { type: "string", pattern: s.slice(1, lastSlash) };
  }

  // Array suffix `T[]`
  if (s.endsWith("[]")) {
    const elem = parseArkBaseAtom(s.slice(0, -2));
    return { type: "array", ...(elem ? { items: elem } : {}) };
  }

  // Literal string/number/boolean/null
  const lit = parseArkLiteral(s);
  if (lit !== undefined) {
    if (lit === null) return { type: "null" };
    return { type: typeof lit, const: lit };
  }

  // Known ArkType keywords & string formats
  switch (s) {
    case "string":
    case "string.length":
      return { type: "string" };
    case "string.email":
      return { type: "string", format: "email" };
    case "string.uuid":
    case "string.uuid.v1":
    case "string.uuid.v2":
    case "string.uuid.v3":
    case "string.uuid.v4":
    case "string.uuid.v5":
    case "string.uuid.v6":
    case "string.uuid.v7":
    case "string.uuid.v8":
      return { type: "string", format: "uuid" };
    case "string.url":
      return { type: "string", format: "uri" };
    case "string.ip.v4":
      return { type: "string", format: "ipv4" };
    case "string.ip.v6":
      return { type: "string", format: "ipv6" };
    case "string.date.iso":
      return { type: "string", format: "date-time" };
    case "string.date":
      return { type: "string", format: "date" };
    case "string.alpha":
      return { type: "string", pattern: "^[A-Za-z]+$" };
    case "string.alphanumeric":
      return { type: "string", pattern: "^[A-Za-z0-9]+$" };
    case "string.digits":
      return { type: "string", pattern: "^[0-9]+$" };
    case "number":
      return { type: "number" };
    case "number.integer":
      return { type: "integer" };
    case "boolean":
      return { type: "boolean" };
    case "Date":
      return { type: "string", format: "date-time" };
    case "unknown":
    case "any":
      return {};
    default:
      return null;
  }
}

function parseArkTerm(raw: string): JsonSchema | null {
  const s = raw.trim();

  // Double-sided range: `3 <= string <= 100`, `0 < number <= 100`, `1 <= string[] <= 10`
  const doubleRange =
    /^(-?\d+(?:\.\d+)?)\s*(<=|<)\s*([A-Za-z0-9_.[\]()]+)\s*(<=|<)\s*(-?\d+(?:\.\d+)?)$/.exec(
      s,
    );
  if (doubleRange) {
    const low = Number(doubleRange[1]);
    const lowOp = doubleRange[2] === "<" ? ">" : ">=";
    const base = parseArkBaseAtom(doubleRange[3]!);
    const highOp = doubleRange[4]!;
    const high = Number(doubleRange[5]);
    if (base) {
      const schema: JsonSchema = { ...base };
      applyArkBound(schema, lowOp, low, "lower");
      applyArkBound(schema, highOp, high, "upper");
      return schema;
    }
  }

  // Right-hand bound: `string >= 3`, `number.integer > 0`, `number % 5`, `string == 10`
  const rightBound =
    /^([A-Za-z0-9_.[\]()]+)\s*(>=|<=|==|>|<|%)\s*(-?\d+(?:\.\d+)?)$/.exec(s);
  if (rightBound) {
    const base = parseArkBaseAtom(rightBound[1]!);
    const op = rightBound[2]!;
    const num = Number(rightBound[3]);
    if (base) {
      const schema: JsonSchema = { ...base };
      if (op === "%") applyArkBound(schema, op, num, "modulo");
      else if (op === "==") applyArkBound(schema, op, num, "exact");
      else if (op === ">" || op === ">=") applyArkBound(schema, op, num, "lower");
      else applyArkBound(schema, op, num, "upper");
      return schema;
    }
  }

  // Left-hand bound: `3 <= string`, `0 < number`
  const leftBound =
    /^(-?\d+(?:\.\d+)?)\s*(<=|<|>=|>)\s*([A-Za-z0-9_.[\]()]+)$/.exec(s);
  if (leftBound) {
    const num = Number(leftBound[1]);
    const rawOp = leftBound[2]!;
    const base = parseArkBaseAtom(leftBound[3]!);
    if (base) {
      const schema: JsonSchema = { ...base };
      if (rawOp === "<" || rawOp === "<=") {
        applyArkBound(schema, rawOp === "<" ? ">" : ">=", num, "lower");
      } else {
        applyArkBound(schema, rawOp === ">" ? "<" : "<=", num, "upper");
      }
      return schema;
    }
  }

  return parseArkBaseAtom(s);
}

function parseArkTypeString(raw: string): ExtractedStandardSchema | null {
  let expr = raw.trim();
  if (!expr) return null;

  // 1. Default value suffix: `<type> = <literal>`
  let optional = false;
  let defaultVal: unknown;
  const eqParts = splitTopLevel(expr, " = ");
  if (eqParts.length === 2) {
    const parsedDefault = parseArkLiteral(eqParts[1]!);
    if (parsedDefault !== undefined) {
      expr = eqParts[0]!;
      defaultVal = parsedDefault;
      optional = true;
    }
  }

  // 2. Union branches: `A | B`
  const unionParts = splitTopLevel(expr, " | ");
  if (unionParts.length > 1) {
    const schemas: JsonSchema[] = [];
    let hasNull = false;
    for (const part of unionParts) {
      const sub = parseArkTypeString(part);
      if (!sub) return null;
      if (sub.schema.type === "null") {
        hasNull = true;
      } else {
        schemas.push(sub.schema);
      }
    }

    let result: JsonSchema;
    if (schemas.length === 0) {
      result = { type: "null" };
    } else if (
      schemas.every((s) => s.const !== undefined && s.type === "string")
    ) {
      const values = schemas.map((s) => s.const);
      result = hasNull
        ? { type: ["string", "null"], enum: [...values, null] }
        : { type: "string", enum: values };
    } else if (
      schemas.every((s) => s.const !== undefined && s.type === "number")
    ) {
      const values = schemas.map((s) => s.const);
      result = hasNull
        ? { type: ["number", "null"], enum: [...values, null] }
        : { type: "number", enum: values };
    } else if (schemas.length === 1 && hasNull) {
      result = addNullable(schemas[0]!);
    } else {
      result = {
        anyOf: hasNull ? [...schemas, { type: "null" }] : schemas,
      };
    }

    if (defaultVal !== undefined) result.default = defaultVal;
    return { schema: result, optional };
  }

  // 3. Intersection / chained constraints: `string >= 3 & <= 50` or `number.integer >= 0 & <= 150`
  const interParts = splitTopLevel(expr, " & ");
  if (interParts.length > 1) {
    const first = parseArkTerm(interParts[0]!);
    if (!first) return null;
    const merged: JsonSchema = { ...first };

    for (let i = 1; i < interParts.length; i++) {
      const part = interParts[i]!;
      const standaloneBound = /^(>=|<=|==|>|<|%)\s*(-?\d+(?:\.\d+)?)$/.exec(
        part,
      );
      if (standaloneBound) {
        const op = standaloneBound[1]!;
        const num = Number(standaloneBound[2]);
        if (op === "%") applyArkBound(merged, op, num, "modulo");
        else if (op === "==") applyArkBound(merged, op, num, "exact");
        else if (op === ">" || op === ">=")
          applyArkBound(merged, op, num, "lower");
        else applyArkBound(merged, op, num, "upper");
        continue;
      }
      const next = parseArkTerm(part);
      if (next) {
        Object.assign(merged, next);
      }
    }

    if (defaultVal !== undefined) merged.default = defaultVal;
    return { schema: merged, optional };
  }

  const single = parseArkTerm(expr);
  if (!single) return null;
  const schema: JsonSchema = { ...single };
  if (defaultVal !== undefined) schema.default = defaultVal;
  return { schema, optional };
}

async function extractArkDefinition(
  expr: Expression,
  checker: Checker,
  visited: Set<string>,
): Promise<ExtractedStandardSchema | null> {
  const unwrapped = unwrapExpression(expr);

  const str = getStringArg(unwrapped);
  if (str !== undefined) {
    return parseArkTypeString(str);
  }

  const regex = getRegexPatternArg(unwrapped);
  if (regex !== undefined) {
    return { schema: { type: "string", pattern: regex }, optional: false };
  }

  if (isArrayLiteralExpression(unwrapped)) {
    const prefixItems: JsonSchema[] = [];
    for (const el of unwrapped.elements) {
      const item = await extractArkDefinition(el as Expression, checker, visited);
      prefixItems.push(item ? item.schema : {});
    }
    return {
      schema: {
        type: "array",
        prefixItems,
        minItems: prefixItems.length,
        maxItems: prefixItems.length,
      },
      optional: false,
    };
  }

  if (isObjectLiteralExpression(unwrapped)) {
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    let additionalProperties: boolean | undefined;

    for (const prop of unwrapped.properties) {
      if (!isPropertyAssignment(prop)) continue;
      const rawKey = getPropertyKeyName(prop);
      if (!rawKey) continue;

      if (rawKey === "+") {
        const mode = getStringArg(prop.initializer);
        if (mode === "reject") additionalProperties = false;
        continue;
      }

      const isOptionalKey = rawKey.endsWith("?");
      const key = isOptionalKey ? rawKey.slice(0, -1) : rawKey;
      const field = await extractArkDefinition(prop.initializer, checker, visited);
      if (field) {
        properties[key] = field.schema;
        if (!isOptionalKey && !field.optional) {
          required.push(key);
        }
      }
    }

    return {
      schema: {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
        ...(additionalProperties !== undefined ? { additionalProperties } : {}),
      },
      optional: false,
    };
  }

  return extractFromExpr(unwrapped, checker, visited);
}

async function extractArkTypeCall(
  call: CallExpression,
  checker: Checker,
  visited: Set<string>,
): Promise<ExtractedStandardSchema | null> {
  const callee = unwrapExpression(call.expression);
  const isArkFactory =
    (isIdentifier(callee) && callee.text === "type") ||
    (isPropertyAccessExpression(callee) &&
      isIdentifier(callee.expression) &&
      callee.expression.text === "arktype" &&
      callee.name.text === "type");

  if (!isArkFactory) return null;
  const arg0 = call.arguments[0];
  if (!arg0) return null;
  return extractArkDefinition(arg0, checker, visited);
}

// ============================================================================
// 5. Unified Call & Expression Dispatch
// ============================================================================

async function extractFromCall(
  call: CallExpression,
  checker: Checker,
  visited: Set<string>,
): Promise<ExtractedStandardSchema | null> {
  const callee = unwrapExpression(call.expression);

  // Built-in `createJsonSchemaValidator({ ... })` support
  if (isIdentifier(callee) && callee.text === "createJsonSchemaValidator") {
    const schemaArg = call.arguments[0];
    if (!schemaArg) return null;
    const raw = extractLiteralJsonValue(schemaArg);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return { schema: raw as JsonSchema, optional: false };
    }
    return null;
  }

  // ArkType `type(...)`
  const arkResult = await extractArkTypeCall(call, checker, visited);
  if (arkResult) return arkResult;

  // TypeBox `Type.*(...)` / `T.*(...)`
  const typeBoxResult = await extractTypeBoxCall(call, checker, visited);
  if (typeBoxResult) return typeBoxResult;

  // Valibot `v.*(...)` or direct named Valibot calls
  const valibotResult = await extractValibotCall(call, checker, visited);
  if (valibotResult) return valibotResult;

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
      case "ulid":
        return { schema: { type: "string", format: "ulid" }, optional: false };
      case "cuid":
        return { schema: { type: "string", format: "cuid" }, optional: false };
      case "cuid2":
        return { schema: { type: "string", format: "cuid2" }, optional: false };
      case "nanoid":
        return { schema: { type: "string", format: "nanoid" }, optional: false };
      case "url":
      case "httpUrl":
        return { schema: { type: "string", format: "uri" }, optional: false };
      case "hostname":
        return {
          schema: { type: "string", format: "hostname" },
          optional: false,
        };
      case "base64":
        return { schema: { type: "string", format: "byte" }, optional: false };
      case "jwt":
        return { schema: { type: "string", format: "jwt" }, optional: false };
      case "iso.datetime":
        return {
          schema: { type: "string", format: "date-time" },
          optional: false,
        };
      case "iso.date":
        return { schema: { type: "string", format: "date" }, optional: false };
      case "iso.time":
        return { schema: { type: "string", format: "time" }, optional: false };
      case "iso.duration":
        return {
          schema: { type: "string", format: "duration" },
          optional: false,
        };
      case "ipv4":
        return { schema: { type: "string", format: "ipv4" }, optional: false };
      case "ipv6":
        return { schema: { type: "string", format: "ipv6" }, optional: false };
      case "number":
      case "coerce.number":
      case "float32":
      case "float64":
        return { schema: { type: "number" }, optional: false };
      case "int":
        return { schema: { type: "integer" }, optional: false };
      case "int32":
        return {
          schema: {
            type: "integer",
            minimum: -2147483648,
            maximum: 2147483647,
          },
          optional: false,
        };
      case "uint32":
        return {
          schema: { type: "integer", minimum: 0, maximum: 4294967295 },
          optional: false,
        };
      case "int64":
      case "bigint":
      case "coerce.bigint":
        return {
          schema: { type: "integer", format: "int64" },
          optional: false,
        };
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
      case "enum":
      case "nativeEnum": {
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
      case "strictObject":
      case "looseObject": {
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
              : fullName === "looseObject"
                ? { additionalProperties: true }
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
      case "set": {
        const itemArg = call.arguments[0];
        const item = itemArg
          ? await extractFromExpr(itemArg, checker, visited)
          : null;
        return {
          schema: {
            type: "array",
            ...(item ? { items: item.schema } : {}),
            uniqueItems: true,
          },
          optional: false,
        };
      }
      case "tuple": {
        const arg = call.arguments[0]
          ? unwrapExpression(call.arguments[0])
          : undefined;
        if (arg && isArrayLiteralExpression(arg)) {
          const prefixItems: JsonSchema[] = [];
          for (const el of arg.elements) {
            const item = await extractFromExpr(
              el as Expression,
              checker,
              visited,
            );
            prefixItems.push(item ? item.schema : {});
          }
          return {
            schema: {
              type: "array",
              prefixItems,
              minItems: prefixItems.length,
              maxItems: prefixItems.length,
            },
            optional: false,
          };
        }
        return { schema: { type: "array" }, optional: false };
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
      case "union":
      case "discriminatedUnion": {
        const listArg =
          fullName === "discriminatedUnion"
            ? call.arguments[1]
            : call.arguments[0];
        const arg = listArg ? unwrapExpression(listArg) : undefined;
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
            return {
              schema:
                fullName === "discriminatedUnion"
                  ? { oneOf: variants }
                  : { anyOf: variants },
              optional: false,
            };
          }
        }
        return { schema: {}, optional: false };
      }
      case "intersection": {
        const left = call.arguments[0]
          ? await extractFromExpr(call.arguments[0], checker, visited)
          : null;
        const right = call.arguments[1]
          ? await extractFromExpr(call.arguments[1], checker, visited)
          : null;
        if (left && right) {
          return {
            schema: { allOf: [left.schema, right.schema] },
            optional: false,
          };
        }
        return { schema: {}, optional: false };
      }
      case "lazy": {
        const body = extractLazyReturnExpr(call.arguments[0]);
        return body ? extractFromExpr(body, checker, visited) : null;
      }
      case "preprocess": {
        return call.arguments[1]
          ? extractFromExpr(call.arguments[1], checker, visited)
          : null;
      }
      case "pipe": {
        return call.arguments[0]
          ? extractFromExpr(call.arguments[0], checker, visited)
          : null;
      }
      default:
        return null;
    }
  }

  // Case 2: Chained modifier method on an existing schema (Zod / ArkType)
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
    case "array":
      return { schema: { type: "array", items: schema }, optional };
    case "or": {
      const other = call.arguments[0]
        ? await extractArkDefinition(call.arguments[0], checker, visited)
        : null;
      if (other) {
        if (other.schema.type === "null") {
          return { schema: addNullable(schema), optional };
        }
        return { schema: { anyOf: [schema, other.schema] }, optional };
      }
      break;
    }
    case "and": {
      const other = call.arguments[0]
        ? await extractArkDefinition(call.arguments[0], checker, visited)
        : null;
      if (other) {
        return { schema: { allOf: [schema, other.schema] }, optional };
      }
      break;
    }
    case "rest": {
      const restItem = call.arguments[0]
        ? await extractFromExpr(call.arguments[0], checker, visited)
        : null;
      if (restItem && primaryType === "array") {
        schema.items = restItem.schema;
        delete schema.maxItems;
      }
      break;
    }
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
    case "int":
      upgradeToInteger(schema);
      break;
    case "safe":
      schema.minimum ??= -9007199254740991;
      schema.maximum ??= 9007199254740991;
      break;
    case "email":
      schema.format = "email";
      break;
    case "uuid":
    case "guid":
      schema.format = "uuid";
      break;
    case "ulid":
      schema.format = "ulid";
      break;
    case "cuid":
      schema.format = "cuid";
      break;
    case "cuid2":
      schema.format = "cuid2";
      break;
    case "nanoid":
      schema.format = "nanoid";
      break;
    case "url":
      schema.format = "uri";
      break;
    case "hostname":
      schema.format = "hostname";
      break;
    case "base64":
      schema.format = "byte";
      break;
    case "jwt":
      schema.format = "jwt";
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
    case "duration":
      schema.format = "duration";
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
    case "startsWith": {
      const prefix = getStringArg(call.arguments[0]);
      if (prefix !== undefined && schema.pattern === undefined) {
        schema.pattern = `^${escapeRegExp(prefix)}`;
      }
      break;
    }
    case "endsWith": {
      const suffix = getStringArg(call.arguments[0]);
      if (suffix !== undefined && schema.pattern === undefined) {
        schema.pattern = `${escapeRegExp(suffix)}$`;
      }
      break;
    }
    case "includes": {
      const sub = getStringArg(call.arguments[0]);
      if (sub !== undefined && schema.pattern === undefined) {
        schema.pattern = escapeRegExp(sub);
      }
      break;
    }
    case "describe": {
      const desc = getStringArg(call.arguments[0]);
      if (desc !== undefined) schema.description = desc;
      break;
    }
    case "meta":
    case "configure": {
      const raw = call.arguments[0]
        ? extractLiteralJsonValue(call.arguments[0])
        : undefined;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const desc = (raw as Record<string, unknown>).description;
        if (typeof desc === "string") schema.description = desc;
      }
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
      applyObjectPartial(
        schema,
        arg && isObjectLiteralExpression(arg)
          ? extractBooleanKeyMask(arg)
          : undefined,
      );
      break;
    }
    case "required": {
      const arg = call.arguments[0]
        ? unwrapExpression(call.arguments[0])
        : undefined;
      applyObjectRequired(
        schema,
        arg && isObjectLiteralExpression(arg)
          ? extractBooleanKeyMask(arg)
          : undefined,
      );
      break;
    }
    case "pick": {
      const arg = call.arguments[0]
        ? unwrapExpression(call.arguments[0])
        : undefined;
      if (arg && isObjectLiteralExpression(arg)) {
        applyObjectPick(schema, extractBooleanKeyMask(arg));
      }
      break;
    }
    case "omit": {
      const arg = call.arguments[0]
        ? unwrapExpression(call.arguments[0])
        : undefined;
      if (arg && isObjectLiteralExpression(arg)) {
        applyObjectOmit(schema, extractBooleanKeyMask(arg));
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
    // Pass-through modifiers that preserve the underlying input schema constraints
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
    case "finite":
    case "pipe":
    case "transform":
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
): Promise<ExtractedStandardSchema | null> {
  const unwrapped = unwrapExpression(expr);

  if (isCallExpression(unwrapped)) {
    return extractFromCall(unwrapped, checker, visited);
  }

  if (isIdentifier(unwrapped)) {
    if (
      isZodNamespace(unwrapped) ||
      isValibotNamespace(unwrapped) ||
      isTypeBoxNamespace(unwrapped)
    ) {
      return null;
    }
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
 * Statically extracts JSON Schema 2020-12 constraints across all Standard Schema
 * v1 libraries (Zod v3/v4, Valibot v1, ArkType v2, TypeBox, and Modwire's
 * `createJsonSchemaValidator`) passed to `@Body(Schema)`, `@Query(name, Schema)`,
 * `@Param(name, Schema)`, `@Headers(name, Schema)`, or `@Cookies(name, Schema)`.
 */
export async function extractStandardSchemaConstraints(
  expr: Expression,
  checker: Checker,
): Promise<ExtractedStandardSchema | null> {
  return extractFromExpr(expr, checker, new Set());
}

/** Backwards-compatible alias for `extractStandardSchemaConstraints`. */
export const extractZodSchemaConstraints = extractStandardSchemaConstraints;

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
  "enum",
  "const",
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
        applyConstraintsInPlace(
          component,
          overlay,
          componentSchemas,
          visitedRefs,
        );
      }
    }
    return;
  }

  // Upgrade number -> integer when Standard Schema specifies integer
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

  if (overlay.additionalProperties !== undefined) {
    if (target.additionalProperties === undefined) {
      target.additionalProperties = overlay.additionalProperties;
    } else if (
      typeof target.additionalProperties === "object" &&
      typeof overlay.additionalProperties === "object"
    ) {
      applyConstraintsInPlace(
        target.additionalProperties,
        overlay.additionalProperties,
        componentSchemas,
        visitedRefs,
      );
    }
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

  if (target.prefixItems && overlay.prefixItems) {
    const count = Math.min(target.prefixItems.length, overlay.prefixItems.length);
    for (let i = 0; i < count; i++) {
      applyConstraintsInPlace(
        target.prefixItems[i]!,
        overlay.prefixItems[i]!,
        componentSchemas,
        visitedRefs,
      );
    }
  }

  if (target.allOf && overlay.allOf) {
    const count = Math.min(target.allOf.length, overlay.allOf.length);
    for (let i = 0; i < count; i++) {
      applyConstraintsInPlace(
        target.allOf[i]!,
        overlay.allOf[i]!,
        componentSchemas,
        visitedRefs,
      );
    }
  }

  const targetUnion = target.anyOf ?? target.oneOf;
  const overlayUnion = overlay.anyOf ?? overlay.oneOf;
  if (
    targetUnion &&
    overlayUnion &&
    targetUnion.length === overlayUnion.length
  ) {
    for (let i = 0; i < targetUnion.length; i++) {
      applyConstraintsInPlace(
        targetUnion[i]!,
        overlayUnion[i]!,
        componentSchemas,
        visitedRefs,
      );
    }
  }
}

/**
 * Merges extracted Standard Schema (Zod, Valibot, ArkType, TypeBox, or
 * `createJsonSchemaValidator`) constraints into a TypeScript-derived `JsonSchema`,
 * following top-level and nested `$ref`s.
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
