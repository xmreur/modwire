import type { RequestContext } from "../core/context.ts";
import type { CompiledRoute } from "../routing/compiler.ts";

function applyHeaders(
  target: Headers,
  routeHeaders: readonly [string, string][],
  ctx: RequestContext,
  overwrite: boolean,
): void {
  for (const [name, value] of routeHeaders) {
    if (overwrite || !target.has(name)) {
      target.set(name, value);
    }
  }
  const ctxHeaders = ctx.getResponseHeaders();
  if (ctxHeaders) {
    ctxHeaders.forEach((value, name) => {
      if (name.toLowerCase() === "set-cookie") return;
      if (overwrite || !target.has(name)) {
        target.set(name, value);
      }
    });
    if (typeof ctxHeaders.getSetCookie === "function") {
      for (const cookie of ctxHeaders.getSetCookie()) {
        target.append("set-cookie", cookie);
      }
    } else {
      const single = ctxHeaders.get("set-cookie");
      if (single) target.append("set-cookie", single);
    }
  }
}

export function normalizeResponse(
  result: unknown,
  ctx: RequestContext,
  route: CompiledRoute,
  isHeadRequest: boolean,
): Response {
  const explicitStatus = ctx.getStatusCode() ?? route.defaultStatus;

  // 1. Explicit Web Fetch Response passthrough
  if (result instanceof Response) {
    const hasExtraHeaders =
      route.defaultHeaders.length > 0 || ctx.getResponseHeaders() !== undefined;
    if (!hasExtraHeaders && !isHeadRequest) {
      return result;
    }

    const mergedHeaders = new Headers(result.headers);
    applyHeaders(mergedHeaders, route.defaultHeaders, ctx, false);
    return new Response(isHeadRequest ? null : result.body, {
      status: result.status,
      statusText: result.statusText,
      headers: mergedHeaders,
    });
  }

  const headers = new Headers();
  applyHeaders(headers, route.defaultHeaders, ctx, true);

  // 2. Empty response (undefined / null)
  if (result === undefined || result === null) {
    const status = explicitStatus ?? 204;
    return new Response(null, { status, headers });
  }

  const status = explicitStatus ?? 200;

  // 3. Plain string
  if (typeof result === "string") {
    if (!headers.has("content-type")) {
      headers.set("content-type", "text/plain; charset=utf-8");
    }
    return new Response(isHeadRequest ? null : result, { status, headers });
  }

  // 4. Streaming response
  if (result instanceof ReadableStream) {
    return new Response(isHeadRequest ? null : result, { status, headers });
  }

  // 5. Binary data
  if (result instanceof Uint8Array || result instanceof ArrayBuffer) {
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/octet-stream");
    }
    return new Response(
      isHeadRequest ? null : (result as ConstructorParameters<typeof Response>[0]),
      { status, headers },
    );
  }

  // 6. JSON values (objects, arrays, numbers, booleans)
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json; charset=utf-8");
  }
  const serialized = JSON.stringify(result);
  return new Response(isHeadRequest ? null : serialized, { status, headers });
}
