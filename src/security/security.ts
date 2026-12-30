import { ModwireError } from "../core/errors.ts";
import type { Middleware } from "../middleware/middleware.ts";

export {
  CacheRateLimitStore,
  MemoryRateLimitStore,
  rateLimitMiddleware,
  type CacheRateLimitStoreOptions,
  type MemoryRateLimitStoreOptions,
  type RateLimitAlgorithm,
  type RateLimitCacheLike,
  type RateLimitHeadersMode,
  type RateLimitHit,
  type RateLimitOptions,
  type RateLimitOverrideOptions,
  type RateLimitRouteConfig,
  type RateLimitStore,
  type RateLimitStoreOption,
} from "./rate-limit.ts";

export interface CorsOptions {
  readonly origin?: string | readonly string[] | ((origin: string) => boolean);
  readonly methods?: readonly string[];
  readonly allowedHeaders?: readonly string[];
  readonly exposedHeaders?: readonly string[];
  readonly credentials?: boolean;
  readonly maxAge?: number;
}

export function corsMiddleware(options: CorsOptions = {}): Middleware {
  if (options.credentials) {
    const isWildcardOrEmpty =
      !options.origin ||
      options.origin === "*" ||
      (Array.isArray(options.origin) &&
        (options.origin.length === 0 || options.origin.includes("*")));
    if (isWildcardOrEmpty) {
      throw new ModwireError(
        "INVALID_CORS_CONFIG",
        'CORS "credentials: true" requires an explicit "origin" (string, non-wildcard string[], or validator function) and cannot be combined with wildcard "*".',
      );
    }
  }

  const allowedMethods = (
    options.methods ?? ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]
  ).join(", ");
  const allowedHeaders = options.allowedHeaders?.join(", ");
  const exposedHeaders = options.exposedHeaders?.join(", ");

  const resolveOrigin = (reqOrigin: string | null): string | null => {
    if (!options.origin || options.origin === "*") {
      return "*";
    }
    if (!reqOrigin) return null;
    if (typeof options.origin === "string") {
      return options.origin === reqOrigin ? reqOrigin : null;
    }
    if (typeof options.origin === "function") {
      return options.origin(reqOrigin) ? reqOrigin : null;
    }
    return options.origin.includes(reqOrigin) ? reqOrigin : null;
  };

  return async (ctx, next) => {
    const reqOrigin = ctx.headers.get("origin");
    const allowOrigin = resolveOrigin(reqOrigin);

    const applyCors = (headers: Headers): void => {
      if (allowOrigin) {
        headers.set("access-control-allow-origin", allowOrigin);
        if (allowOrigin !== "*") {
          headers.append("vary", "Origin");
        }
        if (options.credentials) {
          headers.set("access-control-allow-credentials", "true");
        }
      }
      if (exposedHeaders) {
        headers.set("access-control-expose-headers", exposedHeaders);
      }
    };

    // Preflight OPTIONS request
    if (
      ctx.method === "OPTIONS" &&
      ctx.headers.has("access-control-request-method")
    ) {
      const headers = new Headers();
      applyCors(headers);
      headers.set("access-control-allow-methods", allowedMethods);
      const reqHeaders =
        allowedHeaders ?? ctx.headers.get("access-control-request-headers");
      if (reqHeaders) {
        headers.set("access-control-allow-headers", reqHeaders);
      }
      if (options.maxAge !== undefined) {
        headers.set("access-control-max-age", String(options.maxAge));
      }
      return new Response(null, { status: 204, headers });
    }

    const res = await next();
    const headers = new Headers(res.headers);
    applyCors(headers);
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  };
}

export interface SecurityHeadersOptions {
  readonly frameOptions?: "DENY" | "SAMEORIGIN" | false;
  readonly referrerPolicy?: string | false;
  readonly hstsMaxAge?: number;
  readonly contentSecurityPolicy?: string;
}

export function securityHeadersMiddleware(
  options: SecurityHeadersOptions = {},
): Middleware {
  return async (_ctx, next) => {
    const res = await next();
    const headers = new Headers(res.headers);

    headers.set("x-content-type-options", "nosniff");
    if (options.frameOptions !== false) {
      headers.set("x-frame-options", options.frameOptions ?? "DENY");
    }
    if (options.referrerPolicy !== false) {
      headers.set(
        "referrer-policy",
        options.referrerPolicy ?? "no-referrer",
      );
    }
    headers.set("cross-origin-opener-policy", "same-origin");
    if (options.hstsMaxAge !== undefined) {
      headers.set(
        "strict-transport-security",
        `max-age=${Math.floor(options.hstsMaxAge)}; includeSubDomains`,
      );
    }
    if (options.contentSecurityPolicy) {
      headers.set("content-security-policy", options.contentSecurityPolicy);
    }

    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  };
}
