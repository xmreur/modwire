import type { HttpMethod } from "./types.ts";

export interface FrameworkErrorBody {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly details: unknown;
}

export class ModwireError extends Error {
  readonly code: string;
  readonly details: unknown;

  constructor(code: string, message: string, details: unknown = null) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

// --- Startup / Compile-time Errors ---

export class ModuleCompilationError extends ModwireError {
  constructor(message: string, details: unknown = null) {
    super("MODULE_COMPILATION_ERROR", message, details);
  }
}

export class DependencyResolutionError extends ModwireError {
  constructor(message: string, details: unknown = null) {
    super("DEPENDENCY_RESOLUTION_ERROR", message, details);
  }
}

export class ScopeCompatibilityError extends ModwireError {
  constructor(message: string, details: unknown = null) {
    super("SCOPE_COMPATIBILITY_ERROR", message, details);
  }
}

export class RouteConflictError extends ModwireError {
  constructor(message: string, details: unknown = null) {
    super("ROUTE_CONFLICT_ERROR", message, details);
  }
}

// --- HTTP Runtime Errors ---

export class HttpError extends ModwireError {
  readonly status: number;
  readonly isFrameworkError: boolean;
  readonly headers?: Readonly<Record<string, string>>;

  constructor(
    status: number,
    code: string,
    message: string,
    options?: {
      details?: unknown;
      isFrameworkError?: boolean;
      headers?: Readonly<Record<string, string>>;
    },
  ) {
    super(code, message, options?.details ?? null);
    this.status = status;
    this.isFrameworkError = options?.isFrameworkError ?? true;
    this.headers = options?.headers;
  }

  toJSON(): FrameworkErrorBody {
    return {
      status: this.status,
      code: this.code,
      message: this.message,
      details: this.details ?? null,
    };
  }

  toResponse(): Response {
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
    });
    if (this.headers) {
      for (const [k, v] of Object.entries(this.headers)) {
        headers.set(k, v);
      }
    }
    return new Response(JSON.stringify(this.toJSON()), {
      status: this.status,
      headers,
    });
  }
}

/**
 * Base class for application-defined domain errors that integrate with
 * Modwire's standardized error format and OpenAPI error documentation.
 */
export class AppError extends HttpError {
  static readonly defaultStatus: number = 400;
  static readonly defaultCode: string = "APP_ERROR";

  constructor(
    message: string,
    options?: {
      status?: number;
      code?: string;
      details?: unknown;
      headers?: Readonly<Record<string, string>>;
    },
  ) {
    const ctor = new.target as typeof AppError;
    super(
      options?.status ?? ctor.defaultStatus,
      options?.code ?? ctor.defaultCode,
      message,
      {
        details: options?.details ?? null,
        isFrameworkError: false,
        headers: options?.headers,
      },
    );
  }
}

export class BadRequestError extends HttpError {
  constructor(message = "Bad request", details: unknown = null, code = "BAD_REQUEST") {
    super(400, code, message, { details });
  }
}

export class UnauthorizedError extends HttpError {
  constructor(message = "Unauthorized", details: unknown = null, code = "UNAUTHORIZED") {
    super(401, code, message, { details });
  }
}

export class ForbiddenError extends HttpError {
  constructor(message = "Forbidden", details: unknown = null, code = "FORBIDDEN") {
    super(403, code, message, { details });
  }
}

export class NotFoundError extends HttpError {
  constructor(message = "Resource not found", details: unknown = null, code = "NOT_FOUND") {
    super(404, code, message, { details });
  }
}

export class MethodNotAllowedError extends HttpError {
  readonly allowedMethods: readonly HttpMethod[];

  constructor(allowedMethods: readonly HttpMethod[], message = "Method not allowed") {
    super(405, "METHOD_NOT_ALLOWED", message, {
      details: { allowedMethods },
      headers: { allow: allowedMethods.join(", ") },
    });
    this.allowedMethods = allowedMethods;
  }
}

export class ConflictError extends HttpError {
  constructor(message = "Conflict", details: unknown = null, code = "CONFLICT") {
    super(409, code, message, { details });
  }
}

export class PayloadTooLargeError extends HttpError {
  constructor(
    message = "Payload too large",
    details: unknown = null,
    code = "PAYLOAD_TOO_LARGE",
  ) {
    super(413, code, message, { details });
  }
}

export class UnsupportedMediaTypeError extends HttpError {
  constructor(
    message = "Unsupported media type",
    details: unknown = null,
    code = "UNSUPPORTED_MEDIA_TYPE",
  ) {
    super(415, code, message, { details });
  }
}

export class UnprocessableEntityError extends HttpError {
  constructor(
    message = "Unprocessable entity",
    details: unknown = null,
    code = "UNPROCESSABLE_ENTITY",
  ) {
    super(422, code, message, { details });
  }
}

export class TooManyRequestsError extends HttpError {
  constructor(
    message = "Too many requests",
    details: unknown = null,
    code = "TOO_MANY_REQUESTS",
    headers?: Readonly<Record<string, string>>,
  ) {
    super(429, code, message, { details, headers });
  }
}

export class InternalServerError extends HttpError {
  constructor(
    message = "Internal server error",
    details: unknown = null,
    code = "INTERNAL_SERVER_ERROR",
  ) {
    super(500, code, message, { details });
  }
}

export function formatErrorResponse(
  error: unknown,
  includeErrorDetails = false,
): Response {
  if (error instanceof HttpError) {
    return error.toResponse();
  }

  const details =
    includeErrorDetails && error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack }
      : includeErrorDetails && error !== undefined
        ? { error: String(error) }
        : null;

  const body: FrameworkErrorBody = {
    status: 500,
    code: "INTERNAL_SERVER_ERROR",
    message: "Internal server error",
    details,
  };

  return new Response(JSON.stringify(body), {
    status: 500,
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
  });
}
