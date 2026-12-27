import type { RequestContext } from "../core/context.ts";
import type { HttpMethod } from "../core/types.ts";
import type { Middleware } from "../middleware/middleware.ts";
import { CacheService } from "./cache.service.ts";
import { getCacheToken } from "./tokens.ts";

export interface CacheMiddlewareOptions {
  /** Entry TTL in milliseconds (falls back to `CacheService`'s default TTL if omitted). */
  readonly ttlMs?: number;
  /** Named cache to resolve (defaults to the default `CacheService`). */
  readonly cacheName?: string;
  /** Prefix added to generated HTTP cache keys (default: `"http:"`). */
  readonly keyPrefix?: string;
  /**
   * Custom cache key generator. Returning `null` or `undefined` skips caching for the request.
   * When omitted, keys are derived from `${ctx.method}:${ctx.url.pathname}${ctx.url.search}`
   * and requests containing `Authorization` or `Cookie` headers are skipped automatically.
   */
  readonly key?: (ctx: RequestContext) => string | null | undefined;
  /** HTTP methods eligible for caching (default: `["GET", "HEAD"]`). */
  readonly methods?: readonly HttpMethod[];
  /** Custom predicate to decide whether a response should be cached (default: 2xx without `Set-Cookie` or `no-store`). */
  readonly shouldCache?: (ctx: RequestContext, response: Response) => boolean;
  /** Maximum response body size in bytes to cache (default: `1_048_576` = 1 MiB). */
  readonly maxBodyBytes?: number;
  /** Response header name for `HIT` / `MISS` indicator (default: `"x-cache"`, set `false` to omit). */
  readonly headerName?: string | false;
}

interface CachedHttpResponse {
  readonly status: number;
  readonly headers: readonly [string, string][];
  readonly bodyBase64: string;
}

const DEFAULT_MAX_CACHE_BODY_BYTES = 1_048_576; // 1 MiB
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function hasNoStore(headers: Headers): boolean {
  const cc = headers.get("cache-control");
  return cc !== null && /\bno-store\b/i.test(cc);
}

/**
 * Unified HTTP response caching middleware backed by `CacheService`.
 * Use with `@UseMiddleware(cacheMiddleware({ ttlMs: 30_000 }))`,
 * `@Controller({ middleware })`, `@Module({ middleware })`, or `app.use(...)`.
 */
export function cacheMiddleware(
  options: CacheMiddlewareOptions = {},
): Middleware {
  const allowedMethods = new Set<string>(
    (options.methods ?? ["GET", "HEAD"]).map((m) => m.toUpperCase()),
  );
  const keyPrefix = options.keyPrefix ?? "http:";
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_CACHE_BODY_BYTES;
  const headerName =
    options.headerName === false ? undefined : (options.headerName ?? "x-cache");
  const cacheToken = options.cacheName
    ? getCacheToken(options.cacheName)
    : CacheService;

  return async (ctx, next) => {
    if (!allowedMethods.has(ctx.method) || hasNoStore(ctx.headers)) {
      return next();
    }

    // Safe default: skip caching authenticated/cookie-bearing requests unless caller supplies a custom key(ctx)
    if (
      !options.key &&
      (ctx.headers.has("authorization") || ctx.headers.has("cookie"))
    ) {
      return next();
    }

    const rawKey = options.key
      ? options.key(ctx)
      : `${ctx.method}:${ctx.url.pathname}${ctx.url.search}`;

    if (!rawKey) {
      return next();
    }

    const cacheKey = `${keyPrefix}${rawKey}`;
    const cache = await ctx.resolve(cacheToken);

    const hit = await cache.get<CachedHttpResponse>(cacheKey);
    if (hit) {
      const headers = new Headers();
      for (const [k, v] of hit.headers) {
        headers.append(k, v);
      }
      if (headerName) {
        headers.set(headerName, "HIT");
      }
      const body =
        ctx.method === "HEAD" ? null : base64ToBytes(hit.bodyBase64);
      return new Response(body, { status: hit.status, headers });
    }

    const response = await next();

    const cacheable = options.shouldCache
      ? options.shouldCache(ctx, response)
      : response.status >= 200 &&
        response.status < 300 &&
        !hasNoStore(response.headers) &&
        !response.headers.has("set-cookie");

    if (!cacheable) {
      return response;
    }

    // Respect declared content-length before buffering
    const declaredLen = response.headers.get("content-length");
    if (declaredLen !== null && Number(declaredLen) > maxBodyBytes) {
      return response;
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    const outHeaders = new Headers();
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() === "set-cookie") return;
      outHeaders.append(key, value);
    });
    const setCookies = response.headers.getSetCookie?.() ?? [];
    for (const cookie of setCookies) {
      outHeaders.append("set-cookie", cookie);
    }

    if (bytes.byteLength <= maxBodyBytes) {
      const storedHeaders: [string, string][] = [];
      outHeaders.forEach((value, key) => {
        if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
          storedHeaders.push([key, value]);
        }
      });

      const entry: CachedHttpResponse = {
        status: response.status,
        headers: storedHeaders,
        bodyBase64: bytesToBase64(bytes),
      };
      await cache.set(cacheKey, entry, options.ttlMs);

      if (headerName) {
        outHeaders.set(headerName, "MISS");
      }
    }

    return new Response(ctx.method === "HEAD" ? null : bytes, {
      status: response.status,
      headers: outHeaders,
    });
  };
}
