import type { Container, RequestContainer } from "../container/container.ts";
import type { InjectionToken } from "../container/token.ts";
import { parseRequestBody } from "../http/body.ts";
import {
  parseCookies,
  serializeCookie,
  type CookieOptions,
} from "../http/cookies.ts";
import type { Constructor, HttpMethod } from "./types.ts";

export class RequestContext {
  readonly request: Request;
  readonly method: HttpMethod;
  readonly params: Record<string, string>;
  readonly config: Readonly<Record<string, unknown>>;
  readonly state: Map<string | symbol, unknown> = new Map();
  user: unknown = undefined;

  private readonly container: Container;
  private readonly ownerModule: Constructor;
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
    url?: URL;
    params: Record<string, string>;
    config: Readonly<Record<string, unknown>>;
    container: Container;
    ownerModule: Constructor;
    requestContainer?: RequestContainer;
    createRequestContainer: () => RequestContainer;
  }) {
    this.request = options.request;
    this.method = options.method;
    this._url = options.url;
    this.params = options.params;
    this.config = options.config;
    this.container = options.container;
    this.ownerModule = options.ownerModule;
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

  async body<T = unknown>(): Promise<T> {
    if (!this._bodyParsed) {
      this._bodyValue = await parseRequestBody(this.request);
      this._bodyParsed = true;
    }
    return this._bodyValue as T;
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
}
