import type { ProviderScope } from "../container/scopes.ts";
import type { InjectionToken } from "../container/token.ts";
import type { Provider } from "../container/provider.ts";
import type { UploadedFileOptions, UploadedFilesOptions } from "../http/upload.ts";
import type { SseOptions } from "../http/sse.ts";
import type { MiddlewareInput } from "../middleware/middleware.ts";
import type {
  RateLimitOverrideOptions,
  RateLimitRouteConfig,
} from "../security/rate-limit.ts";
import type { Constructor, HttpMethod, StandardSchemaV1 } from "./types.ts";

export interface ModuleMetadata {
  readonly imports: readonly Constructor[];
  readonly controllers: readonly Constructor[];
  readonly providers: readonly Provider[];
  readonly exports: readonly (InjectionToken | Constructor)[];
  readonly prefix?: string;
  readonly middleware: readonly MiddlewareInput[];
  readonly global?: boolean;
}

export interface ControllerMetadata {
  readonly path: string;
  readonly middleware: readonly MiddlewareInput[];
  readonly scope?: ProviderScope;
}

export interface RouteMetadata {
  readonly method: HttpMethod;
  readonly path: string;
  readonly handlerName: string | symbol;
  readonly statusCode?: number;
  readonly headers: readonly [string, string][];
  readonly maxBodyBytes?: number;
  readonly rateLimit?: RateLimitRouteConfig;
  readonly sse?: SseOptions;
}

export type ParamKind =
  | "param"
  | "query"
  | "body"
  | "headers"
  | "cookies"
  | "context"
  | "request"
  | "uploadedFile"
  | "uploadedFiles";

export interface ParamMetadata {
  readonly index: number;
  readonly kind: ParamKind;
  readonly key?: string;
  readonly schema?: StandardSchemaV1;
  readonly uploadOptions?: UploadedFileOptions | UploadedFilesOptions;
}

export interface InjectableMetadata {
  readonly scope: ProviderScope;
}

const designParamTypesStore = new WeakMap<object, readonly unknown[]>();
let shimInstalled = false;

/**
 * Installs a lightweight internal `Reflect.metadata` receiver that captures
 * TypeScript's emitted `design:paramtypes` into Modwire's own WeakMap without
 * requiring the external `reflect-metadata` package.
 *
 * Chains transparently with any pre-existing `Reflect.metadata` function.
 */
export function installParamTypesShim(): void {
  if (shimInstalled) return;
  shimInstalled = true;

  const reflectObj = Reflect as Record<string | symbol, unknown>;
  const previous = reflectObj.metadata as
    | ((
        key: unknown,
        value: unknown,
      ) => (target: object, propertyKey?: string | symbol) => unknown)
    | undefined;

  reflectObj.metadata = function modwireMetadata(key: unknown, value: unknown) {
    return function (target: object, propertyKey?: string | symbol) {
      if (
        key === "design:paramtypes" &&
        propertyKey === undefined &&
        Array.isArray(value)
      ) {
        designParamTypesStore.set(target, value);
      }
      if (typeof previous === "function") {
        return previous(key, value)(target, propertyKey);
      }
      return undefined;
    };
  };
}

// Install immediately when Modwire metadata module is loaded.
installParamTypesShim();

const moduleStore = new WeakMap<Constructor, ModuleMetadata>();
const controllerStore = new WeakMap<Constructor, ControllerMetadata>();
const controllerExtraMiddlewareStore = new WeakMap<
  Constructor,
  MiddlewareInput[]
>();
const routeMiddlewareStore = new WeakMap<
  Constructor,
  Map<string | symbol, MiddlewareInput[]>
>();
const routesStore = new WeakMap<
  Constructor,
  Map<string | symbol, { method: HttpMethod; path: string; handlerName: string | symbol }>
>();
const routeHttpCodeStore = new WeakMap<Constructor, Map<string | symbol, number>>();
const routeBodyLimitStore = new WeakMap<Constructor, Map<string | symbol, number>>();
const routeSseStore = new WeakMap<Constructor, Map<string | symbol, SseOptions>>();
const controllerRateLimitStore = new WeakMap<Constructor, RateLimitOverrideOptions>();
const controllerSkipRateLimitStore = new WeakMap<Constructor, boolean>();
const routeRateLimitStore = new WeakMap<
  Constructor,
  Map<string | symbol, RateLimitOverrideOptions>
>();
const routeSkipRateLimitStore = new WeakMap<
  Constructor,
  Map<string | symbol, boolean>
>();
const routeHeadersStore = new WeakMap<
  Constructor,
  Map<string | symbol, Array<[string, string]>>
>();
const paramsStore = new WeakMap<Constructor, Map<string | symbol, ParamMetadata[]>>();
const injectableStore = new WeakMap<Constructor, InjectableMetadata>();
const injectTokensStore = new WeakMap<Constructor, Map<number, InjectionToken>>();
const optionalParamsStore = new WeakMap<Constructor, Set<number>>();

export const MetadataRegistry = {
  // --- Modules ---
  defineModule(target: Constructor, metadata: ModuleMetadata): void {
    moduleStore.set(target, metadata);
  },

  getModuleMetadata(target: Constructor): ModuleMetadata | undefined {
    return moduleStore.get(target);
  },

  // --- Controllers ---
  defineController(target: Constructor, metadata: ControllerMetadata): void {
    controllerStore.set(target, metadata);
  },

  getControllerMetadata(target: Constructor): ControllerMetadata | undefined {
    const base = controllerStore.get(target);
    if (!base) return undefined;
    const extra = controllerExtraMiddlewareStore.get(target);
    if (!extra || extra.length === 0) return base;
    return {
      ...base,
      middleware: [...base.middleware, ...extra],
    };
  },

  addControllerMiddleware(
    target: Constructor,
    middleware: readonly MiddlewareInput[],
  ): void {
    let list = controllerExtraMiddlewareStore.get(target);
    if (!list) {
      list = [];
      controllerExtraMiddlewareStore.set(target, list);
    }
    // Decorators evaluate bottom-up, so prepend to preserve top-down declaration order.
    list.unshift(...middleware);
  },

  addRouteMiddleware(
    target: Constructor,
    handlerName: string | symbol,
    middleware: readonly MiddlewareInput[],
  ): void {
    let map = routeMiddlewareStore.get(target);
    if (!map) {
      map = new Map();
      routeMiddlewareStore.set(target, map);
    }
    let list = map.get(handlerName);
    if (!list) {
      list = [];
      map.set(handlerName, list);
    }
    // Prepend to preserve top-down declaration order.
    list.unshift(...middleware);
  },

  getRouteMiddleware(
    target: Constructor,
    handlerName: string | symbol,
  ): readonly MiddlewareInput[] {
    return routeMiddlewareStore.get(target)?.get(handlerName) ?? [];
  },

  // --- Routes ---
  addRoute(
    target: Constructor,
    handlerName: string | symbol,
    method: HttpMethod,
    path: string,
  ): void {
    let map = routesStore.get(target);
    if (!map) {
      map = new Map();
      routesStore.set(target, map);
    }
    map.set(handlerName, { method, path, handlerName });
  },

  setRouteHttpCode(
    target: Constructor,
    handlerName: string | symbol,
    statusCode: number,
  ): void {
    let map = routeHttpCodeStore.get(target);
    if (!map) {
      map = new Map();
      routeHttpCodeStore.set(target, map);
    }
    map.set(handlerName, statusCode);
  },

  setRouteBodyLimit(
    target: Constructor,
    handlerName: string | symbol,
    maxBodyBytes: number,
  ): void {
    let map = routeBodyLimitStore.get(target);
    if (!map) {
      map = new Map();
      routeBodyLimitStore.set(target, map);
    }
    map.set(handlerName, maxBodyBytes);
  },

  setRouteSse(
    target: Constructor,
    handlerName: string | symbol,
    options: SseOptions,
  ): void {
    let map = routeSseStore.get(target);
    if (!map) {
      map = new Map();
      routeSseStore.set(target, map);
    }
    map.set(handlerName, options);
  },

  setControllerRateLimit(
    target: Constructor,
    options: RateLimitOverrideOptions,
  ): void {
    controllerRateLimitStore.set(target, options);
  },

  setControllerSkipRateLimit(target: Constructor, skip: boolean): void {
    controllerSkipRateLimitStore.set(target, skip);
  },

  setRouteRateLimit(
    target: Constructor,
    handlerName: string | symbol,
    options: RateLimitOverrideOptions,
  ): void {
    let map = routeRateLimitStore.get(target);
    if (!map) {
      map = new Map();
      routeRateLimitStore.set(target, map);
    }
    map.set(handlerName, options);
  },

  setRouteSkipRateLimit(
    target: Constructor,
    handlerName: string | symbol,
    skip: boolean,
  ): void {
    let map = routeSkipRateLimitStore.get(target);
    if (!map) {
      map = new Map();
      routeSkipRateLimitStore.set(target, map);
    }
    map.set(handlerName, skip);
  },

  getEffectiveRateLimit(
    target: Constructor,
    handlerName: string | symbol,
  ): RateLimitRouteConfig | undefined {
    const ctrlSkip = controllerSkipRateLimitStore.get(target);
    const routeSkip = routeSkipRateLimitStore.get(target)?.get(handlerName);
    const ctrlOverride = controllerRateLimitStore.get(target);
    const routeOverride = routeRateLimitStore.get(target)?.get(handlerName);

    if (
      ctrlSkip === undefined &&
      routeSkip === undefined &&
      ctrlOverride === undefined &&
      routeOverride === undefined
    ) {
      return undefined;
    }

    // Route-level @SkipRateLimit takes precedence; otherwise route-level @RateLimit
    // re-enables rate limiting even inside a @SkipRateLimit() controller.
    const skip =
      routeSkip !== undefined
        ? routeSkip
        : routeOverride !== undefined
          ? false
          : ctrlSkip;

    const override =
      ctrlOverride || routeOverride
        ? { ...ctrlOverride, ...routeOverride }
        : undefined;

    return { skip, override };
  },

  addRouteHeader(
    target: Constructor,
    handlerName: string | symbol,
    name: string,
    value: string,
  ): void {
    let map = routeHeadersStore.get(target);
    if (!map) {
      map = new Map();
      routeHeadersStore.set(target, map);
    }
    let list = map.get(handlerName);
    if (!list) {
      list = [];
      map.set(handlerName, list);
    }
    // Prepend to preserve top-down declaration order.
    list.unshift([name, value]);
  },

  getRoutesMetadata(target: Constructor): RouteMetadata[] {
    const map = routesStore.get(target);
    if (!map) return [];
    const statusMap = routeHttpCodeStore.get(target);
    const headersMap = routeHeadersStore.get(target);
    const bodyLimitMap = routeBodyLimitStore.get(target);
    const sseMap = routeSseStore.get(target);
    const result: RouteMetadata[] = [];
    for (const route of map.values()) {
      result.push({
        method: route.method,
        path: route.path,
        handlerName: route.handlerName,
        statusCode: statusMap?.get(route.handlerName),
        headers: headersMap?.get(route.handlerName) ?? [],
        maxBodyBytes: bodyLimitMap?.get(route.handlerName),
        rateLimit: this.getEffectiveRateLimit(target, route.handlerName),
        sse: sseMap?.get(route.handlerName),
      });
    }
    return result;
  },

  // --- Route Parameters ---
  addParam(
    target: Constructor,
    handlerName: string | symbol,
    param: ParamMetadata,
  ): void {
    let map = paramsStore.get(target);
    if (!map) {
      map = new Map();
      paramsStore.set(target, map);
    }
    let list = map.get(handlerName);
    if (!list) {
      list = [];
      map.set(handlerName, list);
    }
    list.push(param);
  },

  getParamsMetadata(
    target: Constructor,
    handlerName: string | symbol,
  ): ParamMetadata[] {
    const list = paramsStore.get(target)?.get(handlerName);
    if (!list) return [];
    return [...list].sort((a, b) => a.index - b.index);
  },

  // --- Dependency Injection ---
  defineInjectable(target: Constructor, metadata: InjectableMetadata): void {
    injectableStore.set(target, metadata);
  },

  getInjectableMetadata(target: Constructor): InjectableMetadata | undefined {
    return injectableStore.get(target);
  },

  addInjectToken(target: Constructor, index: number, token: InjectionToken): void {
    let map = injectTokensStore.get(target);
    if (!map) {
      map = new Map();
      injectTokensStore.set(target, map);
    }
    map.set(index, token);
  },

  getInjectTokens(target: Constructor): ReadonlyMap<number, InjectionToken> {
    return injectTokensStore.get(target) ?? new Map();
  },

  addOptionalParam(target: Constructor, index: number): void {
    let set = optionalParamsStore.get(target);
    if (!set) {
      set = new Set();
      optionalParamsStore.set(target, set);
    }
    set.add(index);
  },

  getOptionalParams(target: Constructor): ReadonlySet<number> {
    return optionalParamsStore.get(target) ?? new Set();
  },

  getDesignParamTypes(target: Constructor): readonly unknown[] | undefined {
    return designParamTypesStore.get(target);
  },
} as const;
