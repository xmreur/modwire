import type { Container } from "../container/container.ts";
import type { ProviderScope } from "../container/scopes.ts";
import { MetadataRegistry, type ParamMetadata } from "../core/metadata.ts";
import type {
  Constructor,
  HttpMethod,
  Middleware,
  RouteInfo,
} from "../core/types.ts";
import type { SseOptions } from "../http/sse.ts";
import { computeUploadBodyLimit } from "../http/upload.ts";
import { isMiddlewareClass } from "../middleware/middleware.ts";
import type {
  CompiledModuleGraph,
  ScopedMiddlewareEntry,
} from "../modules/compiler.ts";
import type { RateLimitRouteConfig } from "../security/rate-limit.ts";
import { RouteTree, type RouteMatch } from "./matcher.ts";
import { normalizePath } from "./path.ts";

export function bindMiddlewareEntry(
  entry: ScopedMiddlewareEntry,
  container: Container,
): Middleware {
  if (!isMiddlewareClass(entry.input)) {
    return entry.input;
  }
  const mwClass = entry.input;
  const ownerModule = entry.ownerModule;
  const isReqScoped = container.isMiddlewareRequestScoped(mwClass, ownerModule);

  return async (ctx, next) => {
    const reqContainer = isReqScoped
      ? ctx.getOrCreateRequestContainer()
      : undefined;
    const instance = await container.resolveMiddleware(
      mwClass,
      ownerModule,
      reqContainer,
    );
    return instance.use(ctx, next);
  };
}

export interface CompiledRoute {
  readonly method: HttpMethod;
  readonly path: string;
  readonly controllerClass: Constructor;
  readonly ownerModule: Constructor;
  readonly handlerName: string | symbol;
  readonly controllerScope: ProviderScope;
  readonly needsRequestScope: boolean;
  readonly params: readonly ParamMetadata[];
  readonly middleware: readonly Middleware[];
  readonly defaultStatus?: number;
  readonly defaultHeaders: readonly [string, string][];
  readonly maxBodyBytes?: number;
  readonly uploadMaxBodyBytes?: number;
  readonly rateLimit?: RateLimitRouteConfig;
  readonly sse?: SseOptions;
}

export interface CompiledRouteTable {
  readonly routes: readonly CompiledRoute[];
  match(method: HttpMethod, pathname: string): RouteMatch<CompiledRoute> | null;
  matchHeadFallback(pathname: string): RouteMatch<CompiledRoute> | null;
  getAllowedMethods(pathname: string): HttpMethod[];
  toRouteInfoList(): RouteInfo[];
}

export class RouteCompiler {
  compile(
    graph: CompiledModuleGraph,
    appMiddleware: readonly ScopedMiddlewareEntry[],
    container: Container,
  ): CompiledRouteTable {
    const controllerScopes = container.getControllerScopes();
    const trees = new Map<HttpMethod, RouteTree<CompiledRoute>>();
    const routes: CompiledRoute[] = [];

    for (const mounted of graph.mountedControllers) {
      const ctrlMeta = MetadataRegistry.getControllerMetadata(
        mounted.controllerClass,
      );
      if (!ctrlMeta) continue;

      const scopeKey = `${mounted.ownerModule.name}::${mounted.controllerClass.name}`;
      const controllerScope =
        controllerScopes.get(scopeKey) ?? ctrlMeta.scope ?? "singleton";
      const ctrlRoutes = MetadataRegistry.getRoutesMetadata(
        mounted.controllerClass,
      );
      const ctrlEntries: ScopedMiddlewareEntry[] = ctrlMeta.middleware.map(
        (input) => ({ input, ownerModule: mounted.ownerModule }),
      );

      for (const routeMeta of ctrlRoutes) {
        const fullPath = normalizePath(
          mounted.fullPrefix,
          ctrlMeta.path,
          routeMeta.path,
        );
        const params = MetadataRegistry.getParamsMetadata(
          mounted.controllerClass,
          routeMeta.handlerName,
        );
        const routeEntries: ScopedMiddlewareEntry[] =
          MetadataRegistry.getRouteMiddleware(
            mounted.controllerClass,
            routeMeta.handlerName,
          ).map((input) => ({ input, ownerModule: mounted.ownerModule }));

        const allEntries: ScopedMiddlewareEntry[] = [
          ...appMiddleware,
          ...mounted.middleware,
          ...ctrlEntries,
          ...routeEntries,
        ];

        const hasRequestMiddleware = allEntries.some(
          (e) =>
            isMiddlewareClass(e.input) &&
            container.isMiddlewareRequestScoped(e.input, e.ownerModule),
        );

        const combinedMiddleware: Middleware[] = allEntries.map((entry) =>
          bindMiddlewareEntry(entry, container),
        );

        const compiled: CompiledRoute = {
          method: routeMeta.method,
          path: fullPath,
          controllerClass: mounted.controllerClass,
          ownerModule: mounted.ownerModule,
          handlerName: routeMeta.handlerName,
          controllerScope,
          needsRequestScope:
            controllerScope !== "singleton" || hasRequestMiddleware,
          params,
          middleware: combinedMiddleware,
          defaultStatus: routeMeta.statusCode,
          defaultHeaders: routeMeta.headers,
          maxBodyBytes: routeMeta.maxBodyBytes,
          uploadMaxBodyBytes: computeUploadBodyLimit(params),
          rateLimit: routeMeta.rateLimit,
          sse: routeMeta.sse,
        };

        let tree = trees.get(routeMeta.method);
        if (!tree) {
          tree = new RouteTree<CompiledRoute>();
          trees.set(routeMeta.method, tree);
        }
        tree.insert(fullPath, compiled, `${routeMeta.method} ${fullPath}`);
        routes.push(compiled);
      }
    }

    return {
      routes,
      match(method: HttpMethod, pathname: string) {
        const tree = trees.get(method);
        return tree ? tree.match(pathname) : null;
      },
      matchHeadFallback(pathname: string) {
        const getTree = trees.get("GET");
        return getTree ? getTree.match(pathname) : null;
      },
      getAllowedMethods(pathname: string): HttpMethod[] {
        const allowed: HttpMethod[] = [];
        for (const [method, tree] of trees) {
          if (tree.match(pathname)) {
            allowed.push(method);
          }
        }
        if (allowed.includes("GET") && !allowed.includes("HEAD")) {
          allowed.push("HEAD");
        }
        return allowed;
      },
      toRouteInfoList(): RouteInfo[] {
        return routes.map((r) => ({
          method: r.method,
          path: r.path,
          controller: r.controllerClass.name || "<anonymous>",
          handler: String(r.handlerName),
          scope: r.controllerScope,
          module: r.ownerModule.name || "<anonymous>",
        }));
      },
    };
  }
}
