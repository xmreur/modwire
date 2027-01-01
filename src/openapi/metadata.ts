import type { HttpMethod } from "../core/types.ts";

/**
 * JSON Schema 2020-12 / OpenAPI 3.1 schema representation.
 */
export interface JsonSchema {
  type?: string | string[];
  format?: string;
  description?: string;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  minProperties?: number;
  maxProperties?: number;
  items?: JsonSchema;
  prefixItems?: JsonSchema[];
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  additionalProperties?: boolean | JsonSchema;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  allOf?: JsonSchema[];
  enum?: unknown[];
  const?: unknown;
  $ref?: string;
  default?: unknown;
}

export interface AnalyzerDiagnostic {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
}

export type ExtractedParamIn = "path" | "query" | "header" | "cookie";

export interface ExtractedParamMetadata {
  readonly index: number;
  readonly in: ExtractedParamIn;
  readonly name: string;
  readonly required: boolean;
  readonly schema: JsonSchema;
  readonly description?: string;
}

export interface OpenApiEncoding {
  readonly contentType?: string;
}

export interface ExtractedBodyMetadata {
  readonly required: boolean;
  readonly contentType: string;
  readonly schema: JsonSchema;
  readonly encoding?: Record<string, OpenApiEncoding>;
  readonly description?: string;
}

export interface ExtractedResponseMetadata {
  readonly status: number;
  readonly description: string;
  readonly contentType?: string;
  readonly schema?: JsonSchema;
}

export interface ExtractedErrorHint {
  readonly status: number;
  readonly code: string;
  readonly description?: string;
}

export interface OpenApiSecurityScheme {
  readonly type: "http" | "apiKey" | "oauth2" | "openIdConnect";
  readonly scheme?: string;
  readonly bearerFormat?: string;
  readonly name?: string;
  readonly in?: "header" | "query" | "cookie";
  readonly description?: string;
}

export interface ExtractedRouteMetadata {
  readonly method: HttpMethod;
  readonly path: string;
  readonly controller: string;
  readonly handler: string;
  readonly module: string;
  readonly summary?: string;
  readonly description?: string;
  readonly tags: readonly string[];
  readonly deprecated?: boolean;
  readonly params: readonly ExtractedParamMetadata[];
  readonly body?: ExtractedBodyMetadata;
  readonly responses: readonly ExtractedResponseMetadata[];
  readonly errorHints: readonly ExtractedErrorHint[];
  readonly security?: readonly Record<string, readonly string[]>[];
}

/**
 * Framework-owned internal metadata artifact format produced by the CLI
 * (e.g., `.modwire/metadata.json`) and consumed by the runtime without
 * requiring the TypeScript compiler at runtime.
 */
export interface ExtractedAppMetadata {
  readonly version: 1;
  readonly generatedAt: string;
  readonly entryFile?: string;
  readonly routes: readonly ExtractedRouteMetadata[];
  readonly schemas: Record<string, JsonSchema>;
  readonly securitySchemes?: Record<string, OpenApiSecurityScheme>;
  /**
   * Custom `RequestContext` properties written by middleware (key -> TypeScript type string),
   * used to auto-generate `.modwire/context.d.ts`.
   */
  readonly contextExtensions?: Record<string, string>;
  readonly diagnostics: readonly AnalyzerDiagnostic[];
}
