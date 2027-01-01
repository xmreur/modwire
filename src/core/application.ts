import { Container, RequestContainer } from "../container/container.ts";
import type { InjectionToken } from "../container/token.ts";
import { DEFAULT_MAX_BODY_BYTES } from "../http/body.ts";
import { normalizeResponse } from "../http/response.ts";
import {
  extractMultipartFields,
  extractUploadedFile,
  extractUploadedFiles,
  isMultipartContentType,
  type UploadedFileOptions,
  type UploadedFilesOptions,
} from "../http/upload.ts";
import {
  formatRequestLog,
  isDevMode,
  type LoggingOptions,
} from "../logging/dev-logger.ts";
import type { Middleware, MiddlewareInput } from "../middleware/middleware.ts";
import { executePipeline } from "../middleware/pipeline.ts";
import {
  ModuleCompiler,
  type CompiledModuleGraph,
  type ScopedMiddlewareEntry,
} from "../modules/compiler.ts";
import {
  generateOpenApiDocument,
  type OpenApiDocument,
} from "../openapi/generator.ts";
import type {
  ExtractedAppMetadata,
  ExtractedRouteMetadata,
  JsonSchema,
} from "../openapi/metadata.ts";
import {
  resolveDocsConfig,
  type ResolvedDocsConfig,
} from "../openapi/scalar.ts";
import {
  bindMiddlewareEntry,
  RouteCompiler,
  type CompiledRoute,
  type CompiledRouteTable,
} from "../routing/compiler.ts";
import {
  corsMiddleware,
  rateLimitMiddleware,
  securityHeadersMiddleware,
  type CorsOptions,
  type RateLimitOptions,
  type SecurityHeadersOptions,
} from "../security/security.ts";
import {
  coerceParamValue,
  createJsonSchemaValidator,
  validateWithSchema,
} from "../validation/validator.ts";
import { RequestContext } from "./context.ts";
import {
  BadRequestError,
  formatErrorResponse,
  MethodNotAllowedError,
  ModwireError,
  NotFoundError,
  UnsupportedMediaTypeError,
} from "./errors.ts";
import { autoLoadMetadata } from "./metadata-loader.ts";
import { MetadataRegistry, type ParamMetadata } from "./metadata.ts";
import type {
  AppOptions,
  Constructor,
  ErrorHandler,
  HttpMethod,
  ListenOptions,
  ModwirePlugin,
  OpenApiOptions,
  Provider,
  RouteInfo,
  ServerAdapter,
  ServerHandle,
} from "./types.ts";
import {
  WEBSOCKET_BRIDGE_TOKEN,
  type WebSocketBridge,
} from "./ws-bridge.ts";

async function extractHandlerArgs(
  params: readonly ParamMetadata[],
  ctx: RequestContext,
  options?: {
    routeMeta?: ExtractedRouteMetadata;
    schemas?: Readonly<Record<string, JsonSchema>>;
    autoCoerce?: boolean;
    autoValidate?: boolean;
  },
): Promise<unknown[]> {
  if (params.length === 0) return [];
  const maxIndex = params[params.length - 1]!.index;
  const args: unknown[] = new Array(maxIndex + 1);
  const routeMeta = options?.routeMeta;

  const hasUploadParams = params.some(
    (p) => p.kind === "uploadedFile" || p.kind === "uploadedFiles",
  );
  const hasRequiredUpload = params.some((p) => {
    if (p.kind === "uploadedFile") {
      const opts = p.uploadOptions as UploadedFileOptions | undefined;
      return opts?.required ?? true;
    }
    if (p.kind === "uploadedFiles") {
      const opts = p.uploadOptions as UploadedFilesOptions | undefined;
      if (opts?.required !== undefined) return opts.required;
      return opts?.minCount !== undefined ? opts.minCount > 0 : true;
    }
    return false;
  });

  let cachedFormData: FormData | undefined;
  let formDataResolved = false;

  const resolveMultipartFormData = async (): Promise<FormData | undefined> => {
    if (formDataResolved) return cachedFormData;
    formDataResolved = true;

    const contentType = ctx.headers.get("content-type");
    if (!isMultipartContentType(contentType)) {
      if (hasRequiredUpload || (contentType !== null && contentType.trim() !== "")) {
        throw new UnsupportedMediaTypeError(
          'Expected "multipart/form-data" request for file upload endpoint',
          { contentType: contentType ?? null },
          "UNSUPPORTED_MEDIA_TYPE",
        );
      }
      cachedFormData = undefined;
      return undefined;
    }

    const parsed = await ctx.body();
    cachedFormData = parsed instanceof FormData ? parsed : undefined;
    return cachedFormData;
  };

  const uploadFieldNames = hasUploadParams
    ? new Set(
        params
          .filter(
            (p) =>
              (p.kind === "uploadedFile" || p.kind === "uploadedFiles") &&
              p.key !== undefined,
          )
          .map((p) => p.key!),
      )
    : undefined;

  for (const param of params) {
    let value: unknown;
    switch (param.kind) {
      case "param":
        value = param.key ? ctx.params[param.key] : { ...ctx.params };
        break;
      case "query":
        value = param.key ? ctx.getQuery(param.key) : ctx.queryObject();
        break;
      case "body": {
        if (hasUploadParams) {
          const formData = await resolveMultipartFormData();
          value = formData ? extractMultipartFields(formData) : undefined;
        } else {
          value = await ctx.body();
        }
        break;
      }
      case "uploadedFile": {
        const formData = await resolveMultipartFormData();
        value = extractUploadedFile(
          formData,
          param.uploadOptions as UploadedFileOptions | undefined,
        );
        break;
      }
      case "uploadedFiles": {
        const formData = await resolveMultipartFormData();
        value = extractUploadedFiles(
          formData,
          param.uploadOptions as UploadedFilesOptions | undefined,
        );
        break;
      }
      case "headers":
        if (param.key) {
          value = ctx.headers.get(param.key) ?? undefined;
        } else {
          const all: Record<string, string> = {};
          ctx.headers.forEach((v, k) => {
            all[k] = v;
          });
          value = all;
        }
        break;
      case "cookies":
        value = param.key ? ctx.cookies[param.key] : { ...ctx.cookies };
        break;
      case "context":
        value = ctx;
        break;
      case "request":
        value = ctx.request;
        break;
    }

    const label = param.key ? `${param.kind} "${param.key}"` : param.kind;

    if (param.schema) {
      value = await validateWithSchema(param.schema, value, label);
    } else if (routeMeta) {
      if (param.kind === "body" && options?.autoValidate && routeMeta.body) {
        if (
          hasUploadParams &&
          routeMeta.body.contentType === "multipart/form-data" &&
          routeMeta.body.schema.properties
        ) {
          const fieldProps: Record<string, JsonSchema> = {};
          for (const [k, propSchema] of Object.entries(
            routeMeta.body.schema.properties,
          )) {
            if (uploadFieldNames?.has(k)) continue;
            if (
              propSchema.format === "binary" ||
              (propSchema.type === "array" &&
                propSchema.items?.format === "binary")
            ) {
              continue;
            }
            fieldProps[k] = propSchema;
          }
          const fieldRequired = (routeMeta.body.schema.required ?? []).filter(
            (k) => k in fieldProps,
          );
          const fieldsSchema: JsonSchema = {
            type: "object",
            properties: fieldProps,
            ...(fieldRequired.length > 0 ? { required: fieldRequired } : {}),
          };
          if (value === undefined && fieldRequired.length > 0) {
            throw new BadRequestError(
              "Request body is required",
              { source: "body" },
              "MISSING_BODY",
            );
          }
          if (value !== undefined && typeof value === "object") {
            const obj = value as Record<string, unknown>;
            if (options?.autoCoerce) {
              for (const [k, propSchema] of Object.entries(fieldProps)) {
                if (obj[k] !== undefined) {
                  obj[k] = coerceParamValue(obj[k], propSchema, `body "${k}"`);
                }
              }
            }
            const validator = createJsonSchemaValidator(
              fieldsSchema,
              options.schemas,
            );
            value = await validateWithSchema(validator, obj, "body");
          }
        } else {
          if (value === undefined && routeMeta.body.required) {
            throw new BadRequestError(
              "Request body is required",
              { source: "body" },
              "MISSING_BODY",
            );
          }
          if (value !== undefined) {
            const validator = createJsonSchemaValidator(
              routeMeta.body.schema,
              options.schemas,
            );
            value = await validateWithSchema(validator, value, "body");
          }
        }
      } else if (
        param.kind === "param" ||
        param.kind === "query" ||
        param.kind === "headers" ||
        param.kind === "cookies"
      ) {
        const metaParams = routeMeta.params.filter(
          (p) => p.index === param.index,
        );
        if (!param.key && metaParams.length > 0 && value && typeof value === "object") {
          const obj = value as Record<string, unknown>;
          for (const metaParam of metaParams) {
            const propLabel = `${param.kind} "${metaParam.name}"`;
            let propVal = obj[metaParam.name];
            if (options?.autoValidate && metaParam.required && propVal === undefined) {
              throw new BadRequestError(
                `Missing required ${propLabel}`,
                { parameter: metaParam.name, in: metaParam.in },
                "MISSING_PARAMETER",
              );
            }
            if (options?.autoCoerce && propVal !== undefined) {
              propVal = coerceParamValue(propVal, metaParam.schema, propLabel);
              obj[metaParam.name] = propVal;
            }
            if (options?.autoValidate && propVal !== undefined) {
              const validator = createJsonSchemaValidator(
                metaParam.schema,
                options.schemas,
              );
              obj[metaParam.name] = await validateWithSchema(
                validator,
                propVal,
                propLabel,
              );
            }
          }
        } else {
          const metaParam = metaParams[0];
          if (metaParam) {
            if (options?.autoValidate && metaParam.required && value === undefined) {
              throw new BadRequestError(
                `Missing required ${label}`,
                { parameter: metaParam.name, in: metaParam.in },
                "MISSING_PARAMETER",
              );
            }
            if (options?.autoCoerce && value !== undefined) {
              value = coerceParamValue(value, metaParam.schema, label);
            }
            if (options?.autoValidate && value !== undefined) {
              const validator = createJsonSchemaValidator(
                metaParam.schema,
                options.schemas,
              );
              value = await validateWithSchema(validator, value, label);
            }
          }
        }
      }
    }

    args[param.index] = value;
  }

  return args;
}

export class App {
  private readonly rootModule: Constructor;
  private readonly appMiddleware: MiddlewareInput[];
  private readonly errorHandler: ErrorHandler;
  private readonly config: Readonly<Record<string, unknown>>;
  private readonly plugins: readonly ModwirePlugin[];
  private readonly includeErrorDetails: boolean;
  private readonly metadataOption: ExtractedAppMetadata | false | undefined;
  private metadata: ExtractedAppMetadata | undefined;
  private readonly openApiOptions: OpenApiOptions | undefined;
  private readonly openApiEnabled: boolean;
  private readonly docsConfig: ResolvedDocsConfig | undefined;
  private readonly adapter: ServerAdapter | undefined;
  private readonly autoCoerce: boolean;
  private readonly autoValidate: boolean;
  private readonly maxBodyBytes: number | undefined;
  private readonly providerOverrides: readonly Provider[];
  private globalPrefix: string;
  private pluginProviders: Provider[] = [];
  private routeMetaMap = new Map<string, ExtractedRouteMetadata>();
  private readonly loggingConfig: {
    readonly enabled: boolean;
    readonly format: "pretty" | "json";
    readonly includeStack: boolean;
    readonly ignorePaths: ReadonlySet<string>;
    readonly sink: (line: string) => void;
  };

  private initialized = false;
  private closed = false;
  private activeServer: ServerHandle | undefined;
  private moduleGraph: CompiledModuleGraph | undefined;
  private container: Container | undefined;
  private routeTable: CompiledRouteTable | undefined;
  private boundAppMiddleware: Middleware[] = [];
  private wsBridge: WebSocketBridge | undefined;
  private openApiDocument: OpenApiDocument | undefined;
  private openApiJson: string | undefined;

  static async create(
    rootModule: Constructor,
    options: Omit<AppOptions, "module"> = {},
  ): Promise<App> {
    const metadata =
      options.metadata === false
        ? undefined
        : (options.metadata ?? (await autoLoadMetadata()));
    const app = new App({
      ...options,
      module: rootModule,
      metadata: metadata ?? false,
    });
    await app.init();
    return app;
  }

  constructor(options: AppOptions) {
    this.rootModule = options.module;
    this.globalPrefix = options.prefix ?? "";
    this.appMiddleware = [...(options.middleware ?? [])];
    this.config = Object.freeze({ ...(options.config ?? {}) });
    this.plugins = options.plugins ?? [];
    this.includeErrorDetails = options.includeErrorDetails ?? isDevMode();
    this.metadataOption = options.metadata;
    this.metadata =
      options.metadata && typeof options.metadata === "object"
        ? options.metadata
        : undefined;
    this.openApiEnabled = Boolean(options.openapi);
    this.openApiOptions =
      typeof options.openapi === "object" ? options.openapi : undefined;
    const specPath = this.openApiOptions?.path ?? "/openapi.json";
    this.docsConfig = this.openApiEnabled
      ? resolveDocsConfig(
          this.openApiOptions?.docs,
          specPath,
          this.openApiOptions?.title,
        )
      : undefined;
    this.adapter = options.adapter;
    this.autoCoerce = options.autoCoerce ?? true;
    this.autoValidate = options.autoValidate ?? false;
    this.maxBodyBytes = options.maxBodyBytes;
    this.providerOverrides = options.providerOverrides ?? [];
    this.errorHandler =
      options.errorHandler ??
      ((err) => formatErrorResponse(err, this.includeErrorDetails));

    const logOpt: LoggingOptions | undefined =
      typeof options.logging === "object" ? options.logging : undefined;
    const loggingEnabled =
      typeof options.logging === "boolean"
        ? options.logging
        : (logOpt?.enabled ?? isDevMode());

    this.loggingConfig = {
      enabled: loggingEnabled,
      format: logOpt?.format ?? "pretty",
      includeStack: logOpt?.includeStack ?? isDevMode(),
      ignorePaths: new Set(logOpt?.ignorePaths ?? []),
      sink: logOpt?.sink ?? ((line) => console.log(line)),
    };
  }

  use(...middleware: MiddlewareInput[]): this {
    this.assertNotListening("register middleware");
    this.appMiddleware.push(...middleware);
    if (this.initialized) {
      this.recompileRoutes();
    }
    return this;
  }

  enableCors(options?: CorsOptions): this {
    return this.use(corsMiddleware(options));
  }

  enableSecurityHeaders(options?: SecurityHeadersOptions): this {
    return this.use(securityHeadersMiddleware(options));
  }

  enableRateLimit(options: RateLimitOptions): this {
    return this.use(rateLimitMiddleware(options));
  }

  setGlobalPrefix(prefix: string): this {
    this.assertNotListening("set global prefix");
    this.globalPrefix = prefix;
    this.wsBridge?.setGlobalPrefix?.(prefix);
    if (this.initialized) {
      const moduleCompiler = new ModuleCompiler();
      this.moduleGraph = moduleCompiler.compile(
        this.rootModule,
        this.pluginProviders,
        this.globalPrefix,
        this.providerOverrides,
      );
      this.recompileRoutes();
    }
    return this;
  }

  setWebSocketBridge(bridge: WebSocketBridge | undefined): this {
    this.wsBridge = bridge;
    if (this.globalPrefix) {
      this.wsBridge?.setGlobalPrefix?.(this.globalPrefix);
    }
    return this;
  }

  getWebSocketBridge(): WebSocketBridge | undefined {
    return this.wsBridge;
  }

  isLoggingEnabled(): boolean {
    return this.loggingConfig.enabled;
  }

  getOpenApiPath(): string | undefined {
    if (!this.openApiEnabled || !this.openApiJson) return undefined;
    return this.openApiOptions?.path ?? "/openapi.json";
  }

  getDocsPath(): string | undefined {
    return this.docsConfig?.enabled ? this.docsConfig.path : undefined;
  }

  /**
   * Starts an HTTP server using the configured runtime adapter (auto-selecting
   * the Bun adapter when running on Bun).
   */
  async listen(
    portOrOptions?: number | ListenOptions,
    hostname?: string,
  ): Promise<ServerHandle> {
    if (!this.initialized) {
      await this.init();
    }

    const listenOptions: ListenOptions =
      typeof portOrOptions === "number"
        ? { port: portOrOptions, hostname }
        : {
            port:
              portOrOptions?.port ??
              (typeof process !== "undefined" && process.env.PORT
                ? Number(process.env.PORT)
                : 3000),
            ...portOrOptions,
            hostname: hostname ?? portOrOptions?.hostname,
          };

    const adapter = this.adapter ?? (await this.loadDefaultAdapter());
    const handle = await adapter(this, listenOptions);
    this.activeServer = handle;
    return handle;
  }

  private assertNotListening(action: string): void {
    if (this.activeServer) {
      throw new ModwireError(
        "APP_ALREADY_LISTENING",
        `Cannot ${action} after app.listen() has started`,
      );
    }
  }

  private async loadDefaultAdapter(): Promise<ServerAdapter> {
    if (typeof Bun !== "undefined") {
      const mod = await import("../adapters/bun/adapter.ts");
      return mod.serve;
    }
    if (typeof (globalThis as { Deno?: unknown }).Deno !== "undefined") {
      const mod = await import("../adapters/deno/adapter.ts");
      return mod.serve;
    }
    if (typeof process !== "undefined" && process.versions?.node) {
      const mod = await import("../adapters/node/adapter.ts");
      return mod.serve;
    }
    throw new ModwireError(
      "ADAPTER_NOT_FOUND",
      "No runtime server adapter is configured for this runtime. Pass `adapter` in AppOptions or use `app.fetch()` directly.",
    );
  }

  private recompileRoutes(): void {
    if (!this.moduleGraph || !this.container) return;
    const appMiddlewareEntries: ScopedMiddlewareEntry[] =
      this.appMiddleware.map((input) => ({
        input,
        ownerModule: this.rootModule,
      }));
    this.container.validateMiddleware(appMiddlewareEntries);
    this.boundAppMiddleware = appMiddlewareEntries.map((entry) =>
      bindMiddlewareEntry(entry, this.container!),
    );
    const routeCompiler = new RouteCompiler();
    this.routeTable = routeCompiler.compile(
      this.moduleGraph,
      appMiddlewareEntries,
      this.container,
    );
  }

  async init(): Promise<this> {
    if (this.initialized) return this;

    // 1. Register plugin middleware, collect plugin providers & run plugin init hooks
    const pluginProviders: Provider[] = [];
    for (const plugin of this.plugins) {
      if (plugin.providers) {
        pluginProviders.push(...plugin.providers);
      }
      if (plugin.middleware) {
        this.appMiddleware.push(...plugin.middleware);
      }
      if (plugin.onInit) {
        await plugin.onInit({
          addMiddleware: (...mw) => {
            this.appMiddleware.push(...mw);
          },
          config: this.config,
        });
      }
    }
    this.pluginProviders = pluginProviders;

    // 2. Compile module graph (imports, visibility, exports, prefixes, middleware)
    const moduleCompiler = new ModuleCompiler();
    this.moduleGraph = moduleCompiler.compile(
      this.rootModule,
      pluginProviders,
      this.globalPrefix,
      this.providerOverrides,
    );

    // 3. Collect all middleware entries (app + module + controller + route) for DI validation
    const appMiddlewareEntries: ScopedMiddlewareEntry[] =
      this.appMiddleware.map((input) => ({
        input,
        ownerModule: this.rootModule,
      }));

    const allMiddlewareEntries: ScopedMiddlewareEntry[] = [
      ...appMiddlewareEntries,
    ];
    for (const mounted of this.moduleGraph.mountedControllers) {
      allMiddlewareEntries.push(...mounted.middleware);
      const ctrlMeta = MetadataRegistry.getControllerMetadata(
        mounted.controllerClass,
      );
      if (ctrlMeta) {
        for (const input of ctrlMeta.middleware) {
          allMiddlewareEntries.push({
            input,
            ownerModule: mounted.ownerModule,
          });
        }
      }
      for (const route of MetadataRegistry.getRoutesMetadata(
        mounted.controllerClass,
      )) {
        for (const input of MetadataRegistry.getRouteMiddleware(
          mounted.controllerClass,
          route.handlerName,
        )) {
          allMiddlewareEntries.push({
            input,
            ownerModule: mounted.ownerModule,
          });
        }
      }
    }

    // 4. Validate DI graph & class middleware, then initialize singletons
    this.container = new Container(this.moduleGraph);
    this.container.validate();
    this.container.validateMiddleware(allMiddlewareEntries);
    await this.container.initSingletons();

    // Auto-discover WebSocketBridge if `modwire/ws` was imported in the module graph
    if (!this.wsBridge) {
      for (const mod of this.moduleGraph.modules.values()) {
        if (mod.ownProviders.has(WEBSOCKET_BRIDGE_TOKEN)) {
          this.wsBridge = await this.container.resolve(
            WEBSOCKET_BRIDGE_TOKEN,
            mod.moduleClass,
          );
          if (this.globalPrefix) {
            this.wsBridge.setGlobalPrefix?.(this.globalPrefix);
          }
          break;
        }
      }
    }

    this.boundAppMiddleware = appMiddlewareEntries.map((entry) =>
      bindMiddlewareEntry(entry, this.container!),
    );

    // 5. Compile internal route trees with precomputed middleware chains
    const routeCompiler = new RouteCompiler();
    this.routeTable = routeCompiler.compile(
      this.moduleGraph,
      appMiddlewareEntries,
      this.container,
    );

    this.initialized = true;
    this.closed = false;

    // 6. Auto-load precompiled metadata if OpenAPI or autoValidate is enabled and none was passed
    if (
      (this.openApiEnabled || this.autoValidate) &&
      !this.metadata &&
      this.metadataOption !== false
    ) {
      this.metadata = await autoLoadMetadata();
    }

    // Index extracted route metadata for fast runtime coercion/validation lookup
    if (this.metadata) {
      this.routeMetaMap.clear();
      for (const r of this.metadata.routes) {
        this.routeMetaMap.set(`${r.method} ${r.path}`, r);
      }
    }

    // 7. Pre-generate OpenAPI 3.1 document outside the request lifecycle when enabled
    if (this.openApiEnabled && this.metadata) {
      this.buildOpenApiDocument();
    }

    return this;
  }

  private buildOpenApiDocument(): OpenApiDocument {
    if (!this.metadata) {
      throw new ModwireError(
        "OPENAPI_METADATA_MISSING",
        "No compiled metadata was provided to App. Run `modwire openapi` or pass `metadata` in AppOptions.",
      );
    }
    let doc = generateOpenApiDocument(this.metadata, this.openApiOptions);
    for (const plugin of this.plugins) {
      if (plugin.extendOpenApi) {
        const modified = plugin.extendOpenApi(doc);
        if (modified) doc = modified;
      }
    }
    this.openApiDocument = doc;
    this.openApiJson = JSON.stringify(doc);
    return doc;
  }

  async close(): Promise<void> {
    if (!this.initialized || this.closed) return;
    this.closed = true;

    this.wsBridge?.closeAll(1001, "Server shutting down");

    const server = this.activeServer;
    this.activeServer = undefined;
    if (server) {
      await server.stop(true);
    }

    if (this.container) {
      await this.container.destroy();
    }

    for (let i = this.plugins.length - 1; i >= 0; i--) {
      await this.plugins[i]?.onClose?.();
    }
  }

  /**
   * Resolves an initialized singleton provider (useful in tests and scripts).
   */
  get<T>(token: InjectionToken<T>, moduleClass?: Constructor): T {
    if (!this.container) {
      throw new ModwireError(
        "APP_NOT_INITIALIZED",
        "App must be initialized with await app.init() before resolving providers",
      );
    }
    return this.container.getSingleton(token, moduleClass);
  }

  getRoutes(): readonly RouteInfo[] {
    if (!this.routeTable) {
      throw new ModwireError(
        "APP_NOT_INITIALIZED",
        "App must be initialized with await app.init() before inspecting routes",
      );
    }
    return this.routeTable.toRouteInfoList();
  }

  /**
   * Returns the generated OpenAPI 3.1 specification when metadata is available.
   */
  getOpenApiDocument(): OpenApiDocument {
    if (this.openApiDocument) {
      return this.openApiDocument;
    }
    return this.buildOpenApiDocument();
  }

  /**
   * Portable Web Fetch API entry point.
   */
  async fetch(
    request: Request,
    info?: { readonly remoteAddress?: string },
  ): Promise<Response> {
    if (!this.initialized || !this.routeTable || !this.container) {
      throw new ModwireError(
        "APP_NOT_INITIALIZED",
        "App must be initialized with await app.init() before handling requests",
      );
    }

    const container = this.container;
    const routeTable = this.routeTable;
    const url = new URL(request.url);
    const method = request.method.toUpperCase() as HttpMethod;
    const shouldLog =
      this.loggingConfig.enabled &&
      !this.loggingConfig.ignorePaths.has(url.pathname);
    const startTime = shouldLog ? performance.now() : 0;

    const finish = (response: Response, error?: unknown): Response => {
      if (shouldLog) {
        const line = formatRequestLog(
          {
            method,
            path: url.search ? `${url.pathname}${url.search}` : url.pathname,
            status: response.status,
            durationMs: performance.now() - startTime,
            error,
          },
          {
            format: this.loggingConfig.format,
            includeStack: this.loggingConfig.includeStack,
          },
        );
        this.loggingConfig.sink(line);
      }
      return response;
    };

    const finalizeErrorResponse = (
      response: Response,
      ctx: RequestContext,
      err: unknown,
    ): Response => {
      const ctxHeaders = ctx.getResponseHeaders();
      if (!ctxHeaders) return finish(response, err);
      const merged = new Headers(response.headers);
      ctxHeaders.forEach((value, name) => {
        if (name.toLowerCase() === "set-cookie") return;
        if (!merged.has(name)) merged.set(name, value);
      });
      if (typeof ctxHeaders.getSetCookie === "function") {
        for (const cookie of ctxHeaders.getSetCookie()) {
          merged.append("set-cookie", cookie);
        }
      }
      return finish(
        new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: merged,
        }),
        err,
      );
    };

    // Serve pre-generated OpenAPI 3.1 spec & built-in Scalar UI when enabled
    // (wrapped in app-level middleware so CORS / headers apply cleanly)
    if (this.openApiEnabled && method === "GET") {
      const specPath = this.openApiOptions?.path ?? "/openapi.json";
      const isSpec = Boolean(this.openApiJson && url.pathname === specPath);
      const isDocs = Boolean(
        this.docsConfig?.enabled && url.pathname === this.docsConfig.path,
      );

      if (isSpec || isDocs) {
        const ctx = new RequestContext({
          request,
          method,
          ip: info?.remoteAddress,
          url,
          params: {},
          config: this.config,
          container,
          ownerModule: this.rootModule,
          maxBodyBytes: this.maxBodyBytes,
          createRequestContainer: () => new RequestContainer(),
        });
        try {
          const res = await executePipeline(
            this.boundAppMiddleware,
            ctx,
            async () =>
              isSpec
                ? new Response(this.openApiJson!, {
                    status: 200,
                    headers: {
                      "content-type": "application/json; charset=utf-8",
                    },
                  })
                : new Response(this.docsConfig!.html, {
                    status: 200,
                    headers: { "content-type": "text/html; charset=utf-8" },
                  }),
          );
          return finish(res);
        } catch (err) {
          const res = await this.errorHandler(err, ctx);
          return finalizeErrorResponse(res, ctx, err);
        } finally {
          await ctx.getRequestContainer()?.destroy();
        }
      }
    }

    // Attempt route match (with automatic HEAD -> GET fallback)
    let isHeadFallback = false;
    let match: ReturnType<CompiledRouteTable["match"]> = null;
    let matchError: unknown = null;

    try {
      match = routeTable.match(method, url.pathname);
      if (!match && method === "HEAD") {
        match = routeTable.matchHeadFallback(url.pathname);
        if (match) {
          isHeadFallback = true;
        }
      }
    } catch (err) {
      matchError = err;
    }

    if (!match) {
      const ctx = new RequestContext({
        request,
        method,
        ip: info?.remoteAddress,
        url,
        params: {},
        config: this.config,
        container,
        ownerModule: this.rootModule,
        maxBodyBytes: this.maxBodyBytes,
        createRequestContainer: () => new RequestContainer(),
      });

      try {
        const res = await executePipeline(
          this.boundAppMiddleware,
          ctx,
          async () => {
            if (matchError) throw matchError;
            const allowed = routeTable.getAllowedMethods(url.pathname);
            if (allowed.length > 0) {
              throw new MethodNotAllowedError(allowed);
            }
            throw new NotFoundError(`Route ${method} ${url.pathname} not found`);
          },
        );
        return finish(res);
      } catch (err) {
        const res = await this.errorHandler(err, ctx);
        return finalizeErrorResponse(res, ctx, err);
      } finally {
        await ctx.getRequestContainer()?.destroy();
      }
    }

    const route: CompiledRoute = match.value;
    const requestContainer = route.needsRequestScope
      ? new RequestContainer()
      : undefined;

    const ctx = new RequestContext({
      request,
      method,
      ip: info?.remoteAddress,
      route: {
        method: route.method,
        path: route.path,
        rateLimit: route.rateLimit,
      },
      url,
      params: match.params,
      config: this.config,
      container,
      ownerModule: route.ownerModule,
      maxBodyBytes:
        route.maxBodyBytes !== undefined
          ? route.maxBodyBytes
          : route.uploadMaxBodyBytes !== undefined
            ? Math.max(
                this.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
                route.uploadMaxBodyBytes,
              )
            : this.maxBodyBytes,
      requestContainer,
      createRequestContainer: () => new RequestContainer(),
    });

    try {
      const res = await executePipeline(route.middleware, ctx, async () => {
        const controllerInstance = await container.resolveController(
          route.controllerClass,
          route.ownerModule,
          requestContainer,
        );
        const handler = (
          controllerInstance as Record<
            string | symbol,
            (...args: unknown[]) => unknown
          >
        )[route.handlerName];

        if (typeof handler !== "function") {
          throw new ModwireError(
            "HANDLER_NOT_FOUND",
            `Handler "${String(route.handlerName)}" is not a function on "${route.controllerClass.name}"`,
          );
        }

        const routeMeta = this.routeMetaMap.get(`${route.method} ${route.path}`);
        const args = await extractHandlerArgs(route.params, ctx, {
          routeMeta,
          schemas: this.metadata?.schemas,
          autoCoerce: this.autoCoerce,
          autoValidate: this.autoValidate,
        });
        const result = await handler.apply(controllerInstance, args);
        return normalizeResponse(
          result,
          ctx,
          route,
          method === "HEAD" || isHeadFallback,
        );
      });
      return finish(res);
    } catch (err) {
      const res = await this.errorHandler(err, ctx);
      return finalizeErrorResponse(res, ctx, err);
    } finally {
      await ctx.getRequestContainer()?.destroy();
    }
  }
}
