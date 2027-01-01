import type { OpenApiOptions } from "../core/types.ts";
import {
  collectAutomaticErrorResponses,
  FRAMEWORK_ERROR_SCHEMA,
  FRAMEWORK_ERROR_SCHEMA_NAME,
} from "./errors.ts";
import type {
  ExtractedAppMetadata,
  JsonSchema,
  OpenApiEncoding,
  OpenApiSecurityScheme,
} from "./metadata.ts";

export interface OpenApiParameter {
  readonly name: string;
  readonly in: "path" | "query" | "header" | "cookie";
  readonly required: boolean;
  readonly schema: JsonSchema;
  readonly description?: string;
}

export interface OpenApiMediaType {
  readonly schema: JsonSchema;
  readonly encoding?: Record<string, OpenApiEncoding>;
}

export interface OpenApiRequestBody {
  readonly required: boolean;
  readonly description?: string;
  readonly content: Record<string, OpenApiMediaType>;
}

export interface OpenApiResponse {
  readonly description: string;
  readonly content?: Record<string, OpenApiMediaType>;
}

export interface OpenApiOperation {
  readonly operationId: string;
  readonly summary?: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly deprecated?: boolean;
  readonly security?: readonly Record<string, readonly string[]>[];
  readonly parameters?: readonly OpenApiParameter[];
  readonly requestBody?: OpenApiRequestBody;
  readonly responses: Record<string, OpenApiResponse>;
}

export interface OpenApiDocument {
  readonly openapi: "3.1.0";
  readonly info: {
    readonly title: string;
    readonly version: string;
    readonly description?: string;
  };
  readonly paths: Record<string, Record<string, OpenApiOperation>>;
  readonly components: {
    readonly schemas: Record<string, JsonSchema>;
    readonly securitySchemes?: Record<string, OpenApiSecurityScheme>;
  };
}

/**
 * Converts Modwire `:id` / `*path` route syntax into OpenAPI `{id}` / `{path}` syntax.
 */
function toOpenApiPath(modwirePath: string): string {
  return modwirePath
    .split("/")
    .map((seg) => {
      if (seg.startsWith(":")) return `{${seg.slice(1)}}`;
      if (seg.startsWith("*")) return `{${seg.slice(1) || "path"}}`;
      return seg;
    })
    .join("/");
}

/**
 * Generates an OpenAPI 3.1.0 specification from extracted Modwire metadata.
 * Runs purely on framework-owned metadata without requiring the TS compiler.
 */
export function generateOpenApiDocument(
  metadata: ExtractedAppMetadata,
  options: OpenApiOptions = {},
): OpenApiDocument {
  const paths: Record<string, Record<string, OpenApiOperation>> = {};

  for (const route of metadata.routes) {
    const oaPath = toOpenApiPath(route.path);
    const methodKey = route.method.toLowerCase();

    let pathItem = paths[oaPath];
    if (!pathItem) {
      pathItem = {};
      paths[oaPath] = pathItem;
    }

    const parameters: OpenApiParameter[] = route.params.map((p) => ({
      name: p.name,
      in: p.in,
      required: p.required,
      schema: p.schema,
      ...(p.description ? { description: p.description } : {}),
    }));

    const requestBody: OpenApiRequestBody | undefined = route.body
      ? {
          required: route.body.required,
          ...(route.body.description
            ? { description: route.body.description }
            : {}),
          content: {
            [route.body.contentType]: {
              schema: route.body.schema,
              ...(route.body.encoding &&
              Object.keys(route.body.encoding).length > 0
                ? { encoding: route.body.encoding }
                : {}),
            },
          },
        }
      : undefined;

    const responses: Record<string, OpenApiResponse> = {};

    // 1. Success / explicit responses
    for (const resp of route.responses) {
      responses[String(resp.status)] = {
        description: resp.description,
        ...(resp.contentType && resp.schema
          ? {
              content: {
                [resp.contentType]: {
                  schema: resp.schema,
                },
              },
            }
          : {}),
      };
    }

    // 2. Standardized automatic framework & detected error responses
    for (const errResp of collectAutomaticErrorResponses(route)) {
      const key = String(errResp.status);
      if (!(key in responses)) {
        responses[key] = {
          description: errResp.description,
          content: {
            "application/json": {
              schema: {
                $ref: `#/components/schemas/${FRAMEWORK_ERROR_SCHEMA_NAME}`,
              },
            },
          },
        };
      }
    }

    const operation: OpenApiOperation = {
      operationId: `${route.controller}_${route.handler}`,
      ...(route.summary ? { summary: route.summary } : {}),
      ...(route.description ? { description: route.description } : {}),
      ...(route.tags.length > 0 ? { tags: [...route.tags] } : {}),
      ...(route.deprecated ? { deprecated: true } : {}),
      ...(route.security && route.security.length > 0
        ? { security: route.security }
        : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(requestBody ? { requestBody } : {}),
      responses,
    };

    pathItem[methodKey] = operation;
  }

  const hasSecuritySchemes =
    metadata.securitySchemes && Object.keys(metadata.securitySchemes).length > 0;

  return {
    openapi: "3.1.0",
    info: {
      title: options.title ?? "Modwire API",
      version: options.version ?? "1.0.0",
      ...(options.description ? { description: options.description } : {}),
    },
    paths,
    components: {
      schemas: {
        ...metadata.schemas,
        [FRAMEWORK_ERROR_SCHEMA_NAME]: FRAMEWORK_ERROR_SCHEMA,
      },
      ...(hasSecuritySchemes
        ? { securitySchemes: metadata.securitySchemes }
        : {}),
    },
  };
}
