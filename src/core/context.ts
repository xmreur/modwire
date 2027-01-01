import type { Container, RequestContainer } from "../container/container.ts";
import type { InjectionToken } from "../container/token.ts";
import { parseRequestBody, type ParseBodyOptions } from "../http/body.ts";
import {
  parseCookies,
  serializeCookie,
  type CookieOptions,
} from "../http/cookies.ts";
import {
  createSseResponse,
  type SseEvent,
  type SseOptions,
  type SseProducer,
} from "../http/sse.ts";
import type { RateLimitRouteConfig } from "../security/rate-limit.ts";
import { ModwireError } from "./errors.ts";
import type { Constructor, HttpMethod } from "./types.ts";

export interface MatchedRouteInfo {
  readonly method: HttpMethod;
  readonly path: string;
  readonly rateLimit?: RateLimitRouteConfig;
}

export type ProtectedContextKey =
  | "request"
  | "method"
  | "ip"
  | "route"
  | "params"
  | "config"
  | "state"
  | "url"
  | "query"
  | "headers"
  | "cookies"
  | "body"
  | "bodyStream"
  | "getQuery"
  | "queryObject"
  | "getOrCreateRequestContainer"
  | "getRequestContainer"
  | "resolve"
  | "set"
  | "get"
  | "status"
  | "getStatusCode"
  | "setHeader"
  | "appendHeader"
  | "setCookie"
  | "getResponseHeaders"
  | "json"
  | "text"
  | "empty"
  | "sse"
  | "__proto__"
  | "constructor"
  | "prototype";

export const PROTECTED_CONTEXT_KEYS: ReadonlySet<string> = new Set<string>([
  "request",
  "method",
  "ip",
  "route",
  "params",
  "config",
  "state",
  "url",
  "query",
  "headers",
  "cookies",
  "body",
  "bodyStream",
  "getQuery",
  "queryObject",
  "getOrCreateRequestContainer",
  "getRequestContainer",
  "resolve",
  "set",
  "get",
  "status",
  "getStatusCode",
  "setHeader",
  "appendHeader",
  "setCookie",
  "getResponseHeaders",
  "json",
  "text",
  "empty",
  "sse",
  "container",
  "ownerModule",
  "maxBodyBytes",
  "requestContainer",
  "createRequestContainer",
  "_url",
  "_cookies",
  "_bodyParsed",
  "_bodyValue",
  "_statusCode",
  "_responseHeaders",
  "__proto__",
  "constructor",
  "prototype",
]);

declare global {
  /**
   * Augment this interface (manually or via auto-generated `.modwire/context.d.ts`)
   * to type custom properties attached to `RequestContext` by middleware.
   *
   * Declared globally so augmentation merges reliably across both `src/` and
   * compiled `dist/` re-exports in TypeScript.
   */
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface ModwireContextExtensions {}
}

export type RequestContextExtensions = ModwireContextExtensions;

// eslint-disable-next-line @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unsafe-declaration-merging
export interface RequestContext extends ModwireContextExtensions {}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class RequestContext {
  readonly request: Request;
  readonly method: HttpMethod;
  readonly ip: string | undefined;
  readonly route: MatchedRouteInfo | undefined;
  readonly params: Record<string, string>;
  readonly config: Readonly<Record<string, unknown>>;
  readonly state: Map<string | symbol, unknown> = new Map();

  private readonly container: Container;
  private readonly ownerModule: Constructor;
  private readonly maxBodyBytes: number | undefined;
  private requestContainer: RequestContainer | undefined;
  private readonly createRequestContainer: () => RequestContainer;

  private _url: URL | undefined;
  private _cookies: Record<string, string> | undefined;
  private _bodyParsed = false;
  private _bodyValue: unknown = undefined;
  private _statusCode: number | undefined;
  private _responseHeaders: Headers | undefined;

  constructor(options: {
    request: Request;
    method: HttpMethod;
    ip?: string;
    route?: MatchedRouteInfo;
    url?: URL;
    params: Record<string, string>;
    config: Readonly<Record<string, unknown>>;
    container: Container;
    ownerModule: Constructor;
    maxBodyBytes?: number;
    requestContainer?: RequestContainer;
    createRequestContainer: () => RequestContainer;
  }) {
    this.request = options.request;
    this.method = options.method;
    this.ip = options.ip;
    this.route = options.route;
    this._url = options.url;
    this.params = options.params;
    this.config = options.config;
    this.container = options.container;
    this.ownerModule = options.ownerModule;
    this.maxBodyBytes = options.maxBodyBytes;
    this.requestContainer = options.requestContainer;
    this.createRequestContainer = options.createRequestContainer;
  }

  get url(): URL {
    if (!this._url) {
      this._url = new URL(this.request.url);
    }
    return this._url;
  }

  get query(): URLSearchParams {
    return this.url.searchParams;
  }

  get headers(): Headers {
    return this.request.headers;
  }

  get cookies(): Record<string, string> {
    if (!this._cookies) {
      this._cookies = parseCookies(this.request.headers.get("cookie"));
    }
    return this._cookies;
  }

  async body<T = unknown>(options?: ParseBodyOptions): Promise<T> {
    if (!this._bodyParsed) {
      this._bodyValue = await parseRequestBody(this.request, {
        maxBodyBytes: options?.maxBodyBytes ?? this.maxBodyBytes,
      });
      this._bodyParsed = true;
    }
    return this._bodyValue as T;
  }

  /**
   * Returns the raw request body `ReadableStream` without buffering into memory.
   * Useful for large streaming uploads where `@Body()` / `ctx.body()` is not desired.
   */
  bodyStream(): ReadableStream<Uint8Array> | null {
    return this.request.body;
  }

  getQuery(key: string): string | string[] | undefined {
    const all = this.url.searchParams.getAll(key);
    if (all.length === 0) return undefined;
    return all.length === 1 ? all[0] : all;
  }

  queryObject(): Record<string, string | string[]> {
    const obj: Record<string, string | string[]> = {};
    for (const key of this.url.searchParams.keys()) {
      const val = this.getQuery(key);
      if (val !== undefined) {
        obj[key] = val;
      }
    }
    return obj;
  }

  /**
   * Returns the per-request DI container if one has been created for this request.
   */
  getRequestContainer(): RequestContainer | undefined {
    return this.requestContainer;
  }

  /**
   * Returns the per-request DI container, creating it lazily if needed.
   */
  getOrCreateRequestContainer(): RequestContainer {
    if (!this.requestContainer) {
      this.requestContainer = this.createRequestContainer();
    }
    return this.requestContainer;
  }

  /**
   * Resolves a singleton, request-scoped, or transient dependency from the DI container.
   */
  async resolve<T>(
    token: InjectionToken<T>,
    moduleClass: Constructor = this.ownerModule,
  ): Promise<T> {
    return this.container.resolve(
      token,
      moduleClass,
      this.getOrCreateRequestContainer(),
    );
  }

  // --- Custom Context Property Helpers ---

  /**
   * Attaches a custom property directly onto `ctx` (e.g. `ctx.set("user", user)` -> `ctx.user`).
   * Rejects protected framework properties (`request`, `headers`, `params`, etc.) at both
   * compile time and runtime.
   */
  set<K extends keyof ModwireContextExtensions>(
    key: K,
    value: ModwireContextExtensions[K],
  ): this;
  set<K extends string>(
    key: K extends ProtectedContextKey ? never : K,
    value: unknown,
  ): this;
  set(key: string, value: unknown): this {
    if (PROTECTED_CONTEXT_KEYS.has(key)) {
      throw new ModwireError(
        "PROTECTED_CONTEXT_PROPERTY",
        `Cannot overwrite protected RequestContext property "${key}".`,
      );
    }
    (this as unknown as Record<string, unknown>)[key] = value;
    this.state.set(key, value);
    return this;
  }

  /**
   * Reads a custom property previously attached via `ctx.set()` or direct assignment.
   */
  get<K extends keyof ModwireContextExtensions>(
    key: K,
  ): ModwireContextExtensions[K];
  get<T = unknown>(key: string & {}): T | undefined;
  get(key: string): unknown {
    if (this.state.has(key)) {
      return this.state.get(key);
    }
    if (!PROTECTED_CONTEXT_KEYS.has(key)) {
      return (this as unknown as Record<string, unknown>)[key];
    }
    return undefined;
  }

  // --- Response Mutation Helpers ---

  status(code: number): this {
    this._statusCode = code;
    return this;
  }

  getStatusCode(): number | undefined {
    return this._statusCode;
  }

  setHeader(name: string, value: string): this {
    if (!this._responseHeaders) {
      this._responseHeaders = new Headers();
    }
    this._responseHeaders.set(name, value);
    return this;
  }

  appendHeader(name: string, value: string): this {
    if (!this._responseHeaders) {
      this._responseHeaders = new Headers();
    }
    this._responseHeaders.append(name, value);
    return this;
  }

  setCookie(name: string, value: string, options?: CookieOptions): this {
    return this.appendHeader("set-cookie", serializeCookie(name, value, options));
  }

  getResponseHeaders(): Headers | undefined {
    return this._responseHeaders;
  }

  // --- Explicit Response Builders ---

  json(data: unknown, init?: ResponseInit): Response {
    const headers = new Headers(
      init?.headers as ConstructorParameters<typeof Headers>[0],
    );
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json; charset=utf-8");
    }
    return new Response(JSON.stringify(data), {
      ...init,
      status: init?.status ?? this._statusCode ?? 200,
      headers,
    });
  }

  text(data: string, init?: ResponseInit): Response {
    const headers = new Headers(
      init?.headers as ConstructorParameters<typeof Headers>[0],
    );
    if (!headers.has("content-type")) {
      headers.set("content-type", "text/plain; charset=utf-8");
    }
    return new Response(data, {
      ...init,
      status: init?.status ?? this._statusCode ?? 200,
      headers,
    });
  }

  empty(status = 204): Response {
    return new Response(null, { status });
  }

  /**
   * Creates a typed Server-Sent Events (`text/event-stream`) streaming `Response`
   * with heartbeat keep-alive and automatic abort-signal cleanup.
   */
  sse<T = unknown>(
    source: SseProducer<T> | AsyncIterable<SseEvent<T> | T>,
    options?: SseOptions,
  ): Response {
    return createSseResponse(source, {
      ...options,
      status: options?.status ?? this._statusCode ?? 200,
      request: this.request,
    });
  }
}
