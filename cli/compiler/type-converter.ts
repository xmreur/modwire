import {
  IndexKind,
  SymbolFlags,
  TypeFlags,
  type Checker,
  type Type,
  type TypeReference,
  type UnionType,
} from "typescript/async";
import type { AnalyzerDiagnostic, JsonSchema } from "modwire";

export interface ConvertContext {
  readonly file?: string;
  readonly locationLabel: string;
}

const SKIP_COMPONENT_NAMES = new Set([
  "__type",
  "__object",
  "Array",
  "ReadonlyArray",
  "Promise",
  "Record",
  "Partial",
  "Required",
  "Pick",
  "Omit",
  "Readonly",
]);

/**
 * Converts TypeScript 7 `Type` objects into JSON Schema 2020-12 / OpenAPI 3.1
 * schemas, collecting named reusable definitions in `schemas` and reporting
 * structured diagnostics for unanalyzable or dynamic types.
 */
export class TypeToSchemaConverter {
  readonly schemas: Record<string, JsonSchema> = {};
  readonly diagnostics: AnalyzerDiagnostic[] = [];

  private readonly checker: Checker;
  private readonly typeIdToComponent = new Map<number, string>();
  private readonly visiting = new Set<number>();

  constructor(checker: Checker) {
    this.checker = checker;
  }

  async convert(type: Type, ctx: ConvertContext): Promise<JsonSchema> {
    if (type.isErrorType()) {
      this.diagnostics.push({
        severity: "error",
        code: "MODWIRE_UNRESOLVED_TYPE",
        message: `Unresolved TypeScript type at ${ctx.locationLabel}`,
        file: ctx.file,
      });
      return {};
    }

    const flags = type.flags;

    // 1. Primitives & special intrinsics
    if (flags & TypeFlags.Any) {
      this.diagnostics.push({
        severity: "warning",
        code: "MODWIRE_ANY_TYPE",
        message: `Type "any" at ${ctx.locationLabel} cannot be accurately represented in OpenAPI; annotate with a concrete type.`,
        file: ctx.file,
      });
      return {};
    }

    if (flags & TypeFlags.Unknown) {
      return {};
    }

    if (flags & TypeFlags.String) {
      return { type: "string" };
    }

    if (flags & TypeFlags.Number) {
      return { type: "number" };
    }

    if (flags & TypeFlags.BigInt) {
      return { type: "integer", format: "int64" };
    }

    if (flags & TypeFlags.Boolean) {
      return { type: "boolean" };
    }

    if (flags & TypeFlags.Null) {
      return { type: "null" };
    }

    if (flags & (TypeFlags.Undefined | TypeFlags.Void | TypeFlags.Never)) {
      return { type: "null" };
    }

    // 2. Literal types
    if (type.isStringLiteralType()) {
      return { type: "string", const: type.value };
    }
    if (type.isNumberLiteralType()) {
      return { type: "number", const: type.value };
    }
    if (type.isBooleanLiteralType()) {
      return { type: "boolean", const: type.value };
    }

    // 3. Union types (including T | null, T | undefined, string enums, discriminated unions)
    if (type.isUnionType()) {
      return this.convertUnion(type, ctx);
    }

    // 4. Intersection types
    if (type.isIntersectionType()) {
      const members = await type.getTypes();
      const converted = await Promise.all(
        members.map((m) => this.convert(m, ctx)),
      );
      return { allOf: converted };
    }

    // 5. Well-known built-in objects (Date, Response, ReadableStream, Uint8Array, ArrayBuffer)
    const symbol = await type.getSymbol();
    const symName = symbol?.name;
    if (symName === "Date") {
      return { type: "string", format: "date-time" };
    }
    if (symName === "Response") {
      this.diagnostics.push({
        severity: "warning",
        code: "MODWIRE_DYNAMIC_RESPONSE",
        message: `Handler at ${ctx.locationLabel} returns raw Fetch Response; OpenAPI cannot infer its body schema automatically. Use a typed return value or @ApiResponse() override.`,
        file: ctx.file,
      });
      return {};
    }
    if (
      symName === "ReadableStream" ||
      symName === "Uint8Array" ||
      symName === "ArrayBuffer" ||
      symName === "Blob" ||
      symName === "File"
    ) {
      return { type: "string", format: "binary" };
    }

    // 6. Arrays & Tuples
    if (await this.checker.isTupleType(type)) {
      const typeArgs = await this.checker.getTypeArguments(type as TypeReference);
      const prefixItems = await Promise.all(
        typeArgs.map((arg) => this.convert(arg, ctx)),
      );
      return {
        type: "array",
        prefixItems,
        minItems: prefixItems.length,
        maxItems: prefixItems.length,
      };
    }

    if (await this.checker.isArrayType(type)) {
      const typeArgs = await this.checker.getTypeArguments(type as TypeReference);
      const itemType = typeArgs[0];
      const items = itemType ? await this.convert(itemType, ctx) : {};
      return { type: "array", items };
    }

    // 7. Object / Interface / Class / Type Alias
    if (type.isObjectType()) {
      return this.convertObject(type, ctx);
    }

    // Fallback for exotic types (template literals, conditional types, etc.)
    const typeStr = await this.checker.typeToString(type);
    this.diagnostics.push({
      severity: "warning",
      code: "MODWIRE_UNSUPPORTED_TYPE",
      message: `Cannot statically convert type "${typeStr}" at ${ctx.locationLabel} to JSON Schema.`,
      file: ctx.file,
    });
    return {};
  }

  private async convertUnion(
    unionType: UnionType,
    ctx: ConvertContext,
  ): Promise<JsonSchema> {
    const members = await unionType.getTypes();
    let hasNull = false;
    const nonNullMembers: Type[] = [];

    for (const member of members) {
      if (member.flags & TypeFlags.Undefined) {
        // Optionality is modeled on the parent property/parameter, not as a schema branch
        continue;
      }
      if (member.flags & TypeFlags.Null) {
        hasNull = true;
        continue;
      }
      nonNullMembers.push(member);
    }

    if (nonNullMembers.length === 0) {
      return { type: "null" };
    }

    // Collapse boolean true | false (TS represents `boolean` as union of true | false in many positions)
    if (
      nonNullMembers.length === 2 &&
      nonNullMembers.every((m) => m.isBooleanLiteralType())
    ) {
      return hasNull ? { type: ["boolean", "null"] } : { type: "boolean" };
    }

    // Collapse homogeneous string literal union into enum
    if (nonNullMembers.every((m) => m.isStringLiteralType())) {
      const values = nonNullMembers.map((m) => m.value);
      if (hasNull) {
        return { type: ["string", "null"], enum: [...values, null] };
      }
      return { type: "string", enum: values };
    }

    // Collapse homogeneous number literal union into enum
    if (nonNullMembers.every((m) => m.isNumberLiteralType())) {
      const values = nonNullMembers.map((m) => m.value);
      if (hasNull) {
        return { type: ["number", "null"], enum: [...values, null] };
      }
      return { type: "number", enum: values };
    }

    // Single non-null branch + null -> OpenAPI 3.1 nullable representation
    if (nonNullMembers.length === 1) {
      const base = await this.convert(nonNullMembers[0]!, ctx);
      if (!hasNull) return base;
      if (typeof base.type === "string" && !base.$ref) {
        return { ...base, type: [base.type, "null"] };
      }
      return { anyOf: [base, { type: "null" }] };
    }

    const branches = await Promise.all(
      nonNullMembers.map((m) => this.convert(m, ctx)),
    );
    if (hasNull) {
      branches.push({ type: "null" });
    }
    return { anyOf: branches };
  }

  private async convertObject(
    type: Type,
    ctx: ConvertContext,
  ): Promise<JsonSchema> {
    // Check if we already registered a named component for this type id
    const existingName = this.typeIdToComponent.get(type.id);
    if (existingName) {
      return { $ref: `#/components/schemas/${existingName}` };
    }

    const componentName = await this.resolveComponentName(type);

    // Cycle guard for recursive object types
    if (this.visiting.has(type.id)) {
      if (componentName) {
        return { $ref: `#/components/schemas/${componentName}` };
      }
      return { type: "object" };
    }

    if (componentName) {
      this.typeIdToComponent.set(type.id, componentName);
    }

    this.visiting.add(type.id);
    try {
      const props = await this.checker.getPropertiesOfType(type);
      const stringIndexType = await this.checker.getIndexTypeOfType(
        type,
        IndexKind.String,
      );

      const schema: JsonSchema = { type: "object" };
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];

      for (const prop of props) {
        const propType = await this.checker.getTypeOfSymbol(prop);
        // Skip methods/functions on classes
        const callSigs = await propType.getCallSignatures();
        if (callSigs.length > 0 && !(propType.flags & TypeFlags.Union)) {
          continue;
        }

        const isOptional = Boolean(prop.flags & SymbolFlags.Optional);
        const propSchema = await this.convert(propType, {
          file: ctx.file,
          locationLabel: `${ctx.locationLabel}.${prop.name}`,
        });

        const doc = await this.checker.getDocumentationCommentOfSymbol(prop);
        if (doc && !propSchema.$ref) {
          propSchema.description = doc;
        }

        properties[prop.name] = propSchema;
        if (!isOptional) {
          required.push(prop.name);
        }
      }

      if (Object.keys(properties).length > 0) {
        schema.properties = properties;
      }
      if (required.length > 0) {
        schema.required = required;
      }

      if (stringIndexType) {
        schema.additionalProperties = await this.convert(stringIndexType, {
          file: ctx.file,
          locationLabel: `${ctx.locationLabel}[string]`,
        });
      }

      if (componentName) {
        this.schemas[componentName] = schema;
        return { $ref: `#/components/schemas/${componentName}` };
      }

      return schema;
    } finally {
      this.visiting.delete(type.id);
    }
  }

  private async resolveComponentName(type: Type): Promise<string | undefined> {
    const aliasSym = await type.getAliasSymbol();
    if (aliasSym && !SKIP_COMPONENT_NAMES.has(aliasSym.name)) {
      const typeArgs = await type.getAliasTypeArguments();
      if (typeArgs.length === 0) {
        return this.allocateUniqueName(aliasSym.name, type.id);
      }
    }

    const sym = await type.getSymbol();
    if (sym && !SKIP_COMPONENT_NAMES.has(sym.name)) {
      // Avoid naming anonymous object literals or generic instantiations with collisions
      if (type.isTypeReference()) {
        const args = await this.checker.getTypeArguments(type);
        if (args.length > 0) return undefined;
      }
      return this.allocateUniqueName(sym.name, type.id);
    }

    return undefined;
  }

  private allocateUniqueName(baseName: string, typeId: number): string {
    if (!(baseName in this.schemas)) {
      return baseName;
    }
    const existing = this.typeIdToComponent.get(typeId);
    if (existing) return existing;

    let i = 2;
    while (`${baseName}_${i}` in this.schemas) {
      i++;
    }
    return `${baseName}_${i}`;
  }
}
