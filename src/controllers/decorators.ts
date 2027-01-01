import { MetadataRegistry, type ParamKind } from "../core/metadata.ts";
import type { Constructor, HttpMethod, StandardSchemaV1 } from "../core/types.ts";
import type { SseOptions } from "../http/sse.ts";
import {
  DEFAULT_UPLOAD_FIELD,
  type UploadedFileOptions,
  type UploadedFilesOptions,
} from "../http/upload.ts";
import type { RateLimitOverrideOptions } from "../security/rate-limit.ts";

function createRouteDecorator(method: HttpMethod) {
  return (path = "/"): MethodDecorator => {
    return (target, propertyKey) => {
      MetadataRegistry.addRoute(
        target.constructor as Constructor,
        propertyKey,
        method,
        path,
      );
    };
  };
}

export const Get = createRouteDecorator("GET");
export const Post = createRouteDecorator("POST");
export const Put = createRouteDecorator("PUT");
export const Patch = createRouteDecorator("PATCH");
export const Delete = createRouteDecorator("DELETE");
export const Options = createRouteDecorator("OPTIONS");
export const Head = createRouteDecorator("HEAD");

/**
 * Declares a `GET` Server-Sent Events (`text/event-stream`) route.
 * Automatically streams returned `AsyncGenerator` / `AsyncIterable` values
 * with heartbeat keep-alive and abort-signal cleanup.
 */
export function Sse(options?: SseOptions): MethodDecorator;
export function Sse(path: string, options?: SseOptions): MethodDecorator;
export function Sse(
  pathOrOptions?: string | SseOptions,
  options?: SseOptions,
): MethodDecorator {
  const path = typeof pathOrOptions === "string" ? pathOrOptions : "/";
  const sseOptions: SseOptions =
    typeof pathOrOptions === "string"
      ? (options ?? {})
      : (pathOrOptions ?? {});
  return (target, propertyKey) => {
    const ctor = target.constructor as Constructor;
    MetadataRegistry.addRoute(ctor, propertyKey, "GET", path);
    MetadataRegistry.setRouteSse(ctor, propertyKey, sseOptions);
  };
}

export function HttpCode(statusCode: number): MethodDecorator {
  return (target, propertyKey) => {
    MetadataRegistry.setRouteHttpCode(
      target.constructor as Constructor,
      propertyKey,
      statusCode,
    );
  };
}

export function Header(name: string, value: string): MethodDecorator {
  return (target, propertyKey) => {
    MetadataRegistry.addRouteHeader(
      target.constructor as Constructor,
      propertyKey,
      name,
      value,
    );
  };
}

/**
 * Overrides the app-level `maxBodyBytes` limit for a specific route handler.
 * Pass `Infinity` to disable the limit for this route.
 */
export function BodyLimit(maxBodyBytes: number): MethodDecorator {
  return (target, propertyKey) => {
    MetadataRegistry.setRouteBodyLimit(
      target.constructor as Constructor,
      propertyKey,
      maxBodyBytes,
    );
  };
}

/**
 * Overrides `rateLimitMiddleware` settings for a specific controller or route handler.
 * Routes with `@RateLimit(...)` automatically use a route-scoped bucket so stricter
 * limits (e.g. login) do not collide with global traffic.
 */
export function RateLimit(
  options: RateLimitOverrideOptions,
): ClassDecorator & MethodDecorator {
  return (target: object, propertyKey?: string | symbol) => {
    if (propertyKey !== undefined) {
      MetadataRegistry.setRouteRateLimit(
        target.constructor as Constructor,
        propertyKey,
        options,
      );
      return;
    }
    MetadataRegistry.setControllerRateLimit(target as Constructor, options);
  };
}

/**
 * Skips `rateLimitMiddleware` for a controller or specific route handler.
 * Pass `@SkipRateLimit(false)` on a method to re-enable rate limiting inside
 * a `@SkipRateLimit()` controller.
 */
export function SkipRateLimit(
  skip = true,
): ClassDecorator & MethodDecorator {
  return (target: object, propertyKey?: string | symbol) => {
    if (propertyKey !== undefined) {
      MetadataRegistry.setRouteSkipRateLimit(
        target.constructor as Constructor,
        propertyKey,
        skip,
      );
      return;
    }
    MetadataRegistry.setControllerSkipRateLimit(target as Constructor, skip);
  };
}

function createParamDecorator(
  kind: ParamKind,
  key?: string,
  schema?: StandardSchemaV1,
  uploadOptions?: UploadedFileOptions | UploadedFilesOptions,
): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey === undefined) {
      throw new Error(`@${kind}() can only be applied to controller method parameters`);
    }
    MetadataRegistry.addParam(target.constructor as Constructor, propertyKey, {
      index: parameterIndex,
      kind,
      key,
      schema,
      ...(uploadOptions ? { uploadOptions } : {}),
    });
  };
}

function resolveKeyAndSchema(
  nameOrSchema?: string | StandardSchemaV1,
  maybeSchema?: StandardSchemaV1,
  lowercaseKey = false,
): { key?: string; schema?: StandardSchemaV1 } {
  if (typeof nameOrSchema === "string") {
    return {
      key: lowercaseKey ? nameOrSchema.toLowerCase() : nameOrSchema,
      schema: maybeSchema,
    };
  }
  return {
    key: undefined,
    schema: nameOrSchema ?? maybeSchema,
  };
}

export function Param(schema: StandardSchemaV1): ParameterDecorator;
export function Param(name?: string, schema?: StandardSchemaV1): ParameterDecorator;
export function Param(
  nameOrSchema?: string | StandardSchemaV1,
  schema?: StandardSchemaV1,
): ParameterDecorator {
  const resolved = resolveKeyAndSchema(nameOrSchema, schema);
  return createParamDecorator("param", resolved.key, resolved.schema);
}

export function Query(schema: StandardSchemaV1): ParameterDecorator;
export function Query(name?: string, schema?: StandardSchemaV1): ParameterDecorator;
export function Query(
  nameOrSchema?: string | StandardSchemaV1,
  schema?: StandardSchemaV1,
): ParameterDecorator {
  const resolved = resolveKeyAndSchema(nameOrSchema, schema);
  return createParamDecorator("query", resolved.key, resolved.schema);
}

export function Body(schema?: StandardSchemaV1): ParameterDecorator {
  return createParamDecorator("body", undefined, schema);
}

export function Headers(schema: StandardSchemaV1): ParameterDecorator;
export function Headers(name?: string, schema?: StandardSchemaV1): ParameterDecorator;
export function Headers(
  nameOrSchema?: string | StandardSchemaV1,
  schema?: StandardSchemaV1,
): ParameterDecorator {
  const resolved = resolveKeyAndSchema(nameOrSchema, schema, true);
  return createParamDecorator("headers", resolved.key, resolved.schema);
}

export function Cookies(schema: StandardSchemaV1): ParameterDecorator;
export function Cookies(name?: string, schema?: StandardSchemaV1): ParameterDecorator;
export function Cookies(
  nameOrSchema?: string | StandardSchemaV1,
  schema?: StandardSchemaV1,
): ParameterDecorator {
  const resolved = resolveKeyAndSchema(nameOrSchema, schema);
  return createParamDecorator("cookies", resolved.key, resolved.schema);
}

export function Ctx(): ParameterDecorator {
  return createParamDecorator("context");
}

export function Req(): ParameterDecorator {
  return createParamDecorator("request");
}

/**
 * Extracts and validates a single uploaded Web `File` from a `multipart/form-data` request.
 */
export function UploadedFile(options?: UploadedFileOptions): ParameterDecorator;
export function UploadedFile(
  field: string,
  options?: Omit<UploadedFileOptions, "field">,
): ParameterDecorator;
export function UploadedFile(
  fieldOrOptions?: string | UploadedFileOptions,
  options?: Omit<UploadedFileOptions, "field">,
): ParameterDecorator {
  const resolved: UploadedFileOptions =
    typeof fieldOrOptions === "string"
      ? { ...options, field: fieldOrOptions }
      : { ...fieldOrOptions };
  const field = resolved.field ?? DEFAULT_UPLOAD_FIELD;
  return createParamDecorator("uploadedFile", field, undefined, {
    ...resolved,
    field,
  });
}

/**
 * Extracts and validates multiple uploaded Web `File` instances from a `multipart/form-data` request.
 * Omit `field` to collect uploaded files across all multipart fields.
 */
export function UploadedFiles(
  options?: UploadedFilesOptions,
): ParameterDecorator;
export function UploadedFiles(
  field: string,
  options?: Omit<UploadedFilesOptions, "field">,
): ParameterDecorator;
export function UploadedFiles(
  fieldOrOptions?: string | UploadedFilesOptions,
  options?: Omit<UploadedFilesOptions, "field">,
): ParameterDecorator {
  const resolved: UploadedFilesOptions =
    typeof fieldOrOptions === "string"
      ? { ...options, field: fieldOrOptions }
      : { ...fieldOrOptions };
  return createParamDecorator("uploadedFiles", resolved.field, undefined, resolved);
}
