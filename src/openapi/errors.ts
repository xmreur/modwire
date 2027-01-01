import type { ExtractedRouteMetadata, JsonSchema } from "./metadata.ts";

export const FRAMEWORK_ERROR_SCHEMA_NAME = "FrameworkError";

export const FRAMEWORK_ERROR_SCHEMA: JsonSchema = {
  type: "object",
  description: "Standardized Modwire error response",
  properties: {
    status: {
      type: "integer",
      description: "HTTP status code",
    },
    code: {
      type: "string",
      description: "Machine-readable error code",
    },
    message: {
      type: "string",
      description: "Human-readable error description",
    },
    details: {
      description: "Optional structured error details",
    },
  },
  required: ["status", "code", "message", "details"],
};

export interface OpenApiErrorEntry {
  readonly status: number;
  readonly description: string;
}

/**
 * Computes the automatic framework & domain error responses for a route
 * without requiring manual `@ApiResponse()` declarations on ordinary endpoints.
 */
export function collectAutomaticErrorResponses(
  route: ExtractedRouteMetadata,
): OpenApiErrorEntry[] {
  const byStatus = new Map<number, string>();

  // 1. Any statically detected or declared error hints (e.g. AppError / HttpError throws)
  for (const hint of route.errorHints) {
    byStatus.set(
      hint.status,
      hint.description ?? `Application error (${hint.code})`,
    );
  }

  // 2. Automatic 400 Bad Request when endpoint parses body, query, or path params
  const hasPathParams = route.params.some((p) => p.in === "path");
  const hasQueryParams = route.params.some((p) => p.in === "query");
  if ((route.body || hasQueryParams || hasPathParams) && !byStatus.has(400)) {
    byStatus.set(400, "Bad request (invalid parameters or malformed body)");
  }

  // 3. Automatic 404 Not Found when endpoint addresses a parameterized resource
  if (hasPathParams && !byStatus.has(404)) {
    byStatus.set(404, "Resource not found");
  }

  // 4. Automatic 413 & 415 for multipart/form-data file upload endpoints
  if (route.body?.contentType === "multipart/form-data") {
    if (!byStatus.has(413)) {
      byStatus.set(413, "Payload or uploaded file exceeds size limit");
    }
    if (!byStatus.has(415)) {
      byStatus.set(
        415,
        "Unsupported media type (expected multipart/form-data or disallowed file MIME type)",
      );
    }
  }

  // 5. Always document 500 Internal Server Error fallback
  if (!byStatus.has(500)) {
    byStatus.set(500, "Internal server error");
  }

  return [...byStatus.entries()]
    .sort(([a], [b]) => a - b)
    .map(([status, description]) => ({ status, description }));
}
