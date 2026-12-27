import {
  DependencyResolutionError,
  ScopeCompatibilityError,
} from "../core/errors.ts";
import { MetadataRegistry } from "../core/metadata.ts";
import type {
  Constructor,
  OnApplicationShutdown,
  OnModuleDestroy,
  OnModuleInit,
} from "../core/types.ts";
import type {
  CompiledModule,
  CompiledModuleGraph,
  ScopedMiddlewareEntry,
  VisibleProviderEntry,
} from "../modules/compiler.ts";
import {
  isMiddlewareClass,
  type MiddlewareClass,
  type ModwireMiddleware,
} from "../middleware/middleware.ts";
import type { NormalizedProvider } from "./provider.ts";
import type { ProviderScope } from "./scopes.ts";
import { formatToken, type InjectionToken } from "./token.ts";

interface DependencySpec {
  readonly index: number;
  readonly token: InjectionToken;
  readonly optional: boolean;
}

const ERASED_CONSTRUCTORS = new Set<unknown>([
  Object,
  Function,
  String,
  Number,
  Boolean,
  Symbol,
  BigInt,
  Array,
]);

function hasOnModuleInit(value: unknown): value is OnModuleInit {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as OnModuleInit).onModuleInit === "function"
  );
}

function hasOnModuleDestroy(value: unknown): value is OnModuleDestroy {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as OnModuleDestroy).onModuleDestroy === "function"
  );
}

function hasOnApplicationShutdown(value: unknown): value is OnApplicationShutdown {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as OnApplicationShutdown).onApplicationShutdown === "function"
  );
}

/**
 * Per-request DI cache holding request-scoped provider instances for a single HTTP request.
 */
export class RequestContainer {
  private readonly instances = new Map<Constructor, Map<InjectionToken, unknown>>();
  private readonly pending = new Map<Constructor, Map<InjectionToken, Promise<unknown>>>();
  private readonly created: unknown[] = [];
  private readonly createdSet = new Set<unknown>();
  private destroyed = false;

  get(ownerModule: Constructor, token: InjectionToken): { found: boolean; value: unknown } {
    const modMap = this.instances.get(ownerModule);
    if (modMap && modMap.has(token)) {
      return { found: true, value: modMap.get(token) };
    }
    return { found: false, value: undefined };
  }

  set(ownerModule: Constructor, token: InjectionToken, value: unknown): void {
    let modMap = this.instances.get(ownerModule);
    if (!modMap) {
      modMap = new Map();
      this.instances.set(ownerModule, modMap);
    }
    modMap.set(token, value);
    if (
      typeof value === "object" &&
      value !== null &&
      !this.createdSet.has(value)
    ) {
      this.createdSet.add(value);
      this.created.push(value);
    }
  }

  getPending(ownerModule: Constructor, token: InjectionToken): Promise<unknown> | undefined {
    return this.pending.get(ownerModule)?.get(token);
  }

  setPending(
    ownerModule: Constructor,
    token: InjectionToken,
    promise: Promise<unknown>,
  ): void {
    let modMap = this.pending.get(ownerModule);
    if (!modMap) {
      modMap = new Map();
      this.pending.set(ownerModule, modMap);
    }
    modMap.set(token, promise);
  }

  deletePending(ownerModule: Constructor, token: InjectionToken): void {
    this.pending.get(ownerModule)?.delete(token);
  }

  /**
   * Runs `onModuleDestroy()` in reverse creation order for all request-scoped
   * instances (providers, controllers, middleware) created during this request.
   */
  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;

    const toDestroy = this.created.slice().reverse();
    this.created.length = 0;
    this.createdSet.clear();
    this.instances.clear();
    this.pending.clear();

    for (const instance of toDestroy) {
      if (hasOnModuleDestroy(instance)) {
        try {
          await instance.onModuleDestroy();
        } catch {
          // Ensure remaining request-scoped instances still get cleaned up
        }
      }
    }
  }
}

export class Container {
  private readonly graph: CompiledModuleGraph;
  private readonly singletonInstances = new Map<
    Constructor,
    Map<InjectionToken, unknown>
  >();
  private readonly singletonPending = new Map<
    Constructor,
    Map<InjectionToken, Promise<unknown>>
  >();
  private readonly singletonControllers = new Map<string, object>();
  private readonly controllerScopes = new Map<string, ProviderScope>();
  private readonly singletonMiddleware = new Map<string, ModwireMiddleware>();
  private readonly middlewareScopes = new Map<string, ProviderScope>();
  private readonly middlewareTargets = new Map<
    string,
    { mwClass: MiddlewareClass; ownerModule: Constructor }
  >();
  private readonly createdSingletons: unknown[] = [];
  private readonly requestScopeMemo = new Map<
    Constructor,
    Map<InjectionToken, boolean>
  >();

  constructor(graph: CompiledModuleGraph) {
    this.graph = graph;
  }

  getControllerScopes(): ReadonlyMap<string, ProviderScope> {
    return this.controllerScopes;
  }

  isMiddlewareRequestScoped(
    mwClass: MiddlewareClass,
    ownerModule: Constructor,
  ): boolean {
    const key = `${ownerModule.name}::${mwClass.name}`;
    const scope = this.middlewareScopes.get(key) ?? "singleton";
    return scope !== "singleton";
  }

  /**
   * Validates class-based middleware constructor dependencies and scope compatibility.
   */
  validateMiddleware(entries: readonly ScopedMiddlewareEntry[]): void {
    for (const entry of entries) {
      if (!isMiddlewareClass(entry.input)) continue;
      const mwClass = entry.input;
      const key = `${entry.ownerModule.name}::${mwClass.name}`;
      if (this.middlewareScopes.has(key)) continue;

      const mod = this.requireModule(entry.ownerModule);
      const existingProvider = mod.visibleProviders.get(mwClass);
      if (existingProvider) {
        const isReq = this.dependsOnRequestScope(
          existingProvider.ownerModule,
          existingProvider.provider.token,
        );
        const providerScope =
          existingProvider.provider.kind === "existing"
            ? isReq
              ? "request"
              : "singleton"
            : existingProvider.provider.scope;
        this.middlewareScopes.set(key, providerScope);
        this.middlewareTargets.set(key, {
          mwClass,
          ownerModule: entry.ownerModule,
        });
        continue;
      }

      const meta = MetadataRegistry.getInjectableMetadata(mwClass);
      const deps = this.extractClassDependencies(mwClass);
      let hasRequestDep = false;

      for (const dep of deps) {
        const resolved = mod.visibleProviders.get(dep.token);
        if (!resolved) {
          if (dep.optional) continue;
          throw this.buildMissingDependencyError(
            mwClass.name || "<anonymous middleware>",
            dep.index,
            dep.token,
            mod,
          );
        }
        if (
          this.dependsOnRequestScope(
            resolved.ownerModule,
            resolved.provider.token,
          )
        ) {
          hasRequestDep = true;
        }
      }

      const explicitScope = meta?.scope;
      if (explicitScope === "singleton" && hasRequestDep) {
        throw new ScopeCompatibilityError(
          `Middleware "${mwClass.name}" is singleton-scoped but depends on a request-scoped provider`,
        );
      }

      const effectiveScope: ProviderScope =
        explicitScope ?? (hasRequestDep ? "request" : "singleton");
      this.middlewareScopes.set(key, effectiveScope);
      this.middlewareTargets.set(key, {
        mwClass,
        ownerModule: entry.ownerModule,
      });
    }
  }

  /**
   * Validates the entire dependency graph:
   * - Missing dependencies (with cross-module export hints)
   * - Circular dependencies (with full cycle trace)
   * - Scope compatibility (singleton cannot depend on request, including transitively)
   * - Controller effective scope resolution
   */
  validate(): void {
    // 1. Validate all providers in all modules
    for (const mod of this.graph.modules.values()) {
      for (const [token, provider] of mod.ownProviders) {
        const visiting: string[] = [];
        this.validateProviderNode(mod, token, provider, visiting);
      }
    }

    // 2. Validate all mounted controllers and compute their effective scopes
    for (const mounted of this.graph.mountedControllers) {
      const mod = this.requireModule(mounted.ownerModule);
      const ctrlMeta = MetadataRegistry.getControllerMetadata(
        mounted.controllerClass,
      );
      const deps = this.extractClassDependencies(mounted.controllerClass);
      let hasRequestDep = false;

      for (const dep of deps) {
        const resolved = mod.visibleProviders.get(dep.token);
        if (!resolved) {
          if (dep.optional) continue;
          throw this.buildMissingDependencyError(
            mounted.controllerClass.name || "<anonymous controller>",
            dep.index,
            dep.token,
            mod,
          );
        }

        if (this.dependsOnRequestScope(resolved.ownerModule, resolved.provider.token)) {
          hasRequestDep = true;
        }
      }

      const explicitScope = ctrlMeta?.scope;
      if (explicitScope === "singleton" && hasRequestDep) {
        throw new ScopeCompatibilityError(
          `Controller "${mounted.controllerClass.name}" is explicitly singleton-scoped but depends on a request-scoped provider`,
        );
      }

      const effectiveScope: ProviderScope =
        explicitScope ?? (hasRequestDep ? "request" : "singleton");
      const key = `${mounted.ownerModule.name}::${mounted.controllerClass.name}`;
      this.controllerScopes.set(key, effectiveScope);
    }
  }

  /**
   * Eagerly instantiates all singleton providers and singleton controllers,
   * and invokes `onModuleInit()` lifecycle hooks.
   */
  async initSingletons(): Promise<void> {
    for (const mod of this.graph.modules.values()) {
      for (const provider of mod.ownProviders.values()) {
        if (provider.kind === "existing") continue;
        if (provider.scope === "singleton") {
          await this.resolveEntry({ provider, ownerModule: mod.moduleClass });
        }
      }
    }

    for (const mounted of this.graph.mountedControllers) {
      const key = `${mounted.ownerModule.name}::${mounted.controllerClass.name}`;
      const scope = this.controllerScopes.get(key) ?? "singleton";
      if (scope === "singleton" && !this.singletonControllers.has(key)) {
        const instance = await this.instantiateClass(
          mounted.controllerClass,
          mounted.ownerModule,
        );
        this.singletonControllers.set(key, instance);
        this.createdSingletons.push(instance);
      }
    }

    for (const [key, target] of this.middlewareTargets) {
      const scope = this.middlewareScopes.get(key) ?? "singleton";
      if (scope === "singleton" && !this.singletonMiddleware.has(key)) {
        const mod = this.requireModule(target.ownerModule);
        if (mod.visibleProviders.has(target.mwClass)) {
          const instance = (await this.resolve(
            target.mwClass,
            target.ownerModule,
          )) as ModwireMiddleware;
          this.singletonMiddleware.set(key, instance);
        } else {
          const instance = (await this.instantiateClass(
            target.mwClass,
            target.ownerModule,
          )) as ModwireMiddleware;
          this.singletonMiddleware.set(key, instance);
          this.createdSingletons.push(instance);
        }
      }
    }

    for (const instance of this.createdSingletons) {
      if (hasOnModuleInit(instance)) {
        await instance.onModuleInit();
      }
    }
  }

  /**
   * Invokes `onModuleDestroy()` and `onApplicationShutdown()` in reverse
   * creation order.
   */
  async destroy(): Promise<void> {
    for (let i = this.createdSingletons.length - 1; i >= 0; i--) {
      const instance = this.createdSingletons[i];
      if (hasOnModuleDestroy(instance)) {
        await instance.onModuleDestroy();
      }
    }
    for (let i = this.createdSingletons.length - 1; i >= 0; i--) {
      const instance = this.createdSingletons[i];
      if (hasOnApplicationShutdown(instance)) {
        await instance.onApplicationShutdown();
      }
    }
  }

  /**
   * Resolves a provider token within the visibility scope of `moduleClass`.
   */
  async resolve<T>(
    token: InjectionToken<T>,
    moduleClass: Constructor,
    requestContainer?: RequestContainer,
  ): Promise<T> {
    const mod = this.requireModule(moduleClass);
    const entry = mod.visibleProviders.get(token);
    if (!entry) {
      throw this.buildMissingDependencyError(
        `module "${moduleClass.name}"`,
        undefined,
        token,
        mod,
      );
    }
    return (await this.resolveEntry(entry, requestContainer)) as T;
  }

  /**
   * Synchronous lookup for an already-initialized singleton provider.
   */
  getSingleton<T>(token: InjectionToken<T>, moduleClass?: Constructor): T {
    const targetMod = moduleClass
      ? this.requireModule(moduleClass)
      : this.graph.root;
    const entry = targetMod.visibleProviders.get(token);
    if (!entry) {
      throw this.buildMissingDependencyError(
        `module "${targetMod.moduleClass.name}"`,
        undefined,
        token,
        targetMod,
      );
    }

    const resolvedEntry = this.followExistingAlias(entry);
    const modMap = this.singletonInstances.get(resolvedEntry.ownerModule);
    if (!modMap || !modMap.has(resolvedEntry.provider.token)) {
      throw new DependencyResolutionError(
        `Token ${formatToken(token)} is not an initialized singleton in module "${targetMod.moduleClass.name}"`,
      );
    }
    return modMap.get(resolvedEntry.provider.token) as T;
  }

  /**
   * Resolves a controller instance according to its effective scope.
   */
  async resolveController(
    controllerClass: Constructor,
    ownerModule: Constructor,
    requestContainer?: RequestContainer,
  ): Promise<object> {
    const key = `${ownerModule.name}::${controllerClass.name}`;
    const scope = this.controllerScopes.get(key) ?? "singleton";

    if (scope === "singleton") {
      const cached = this.singletonControllers.get(key);
      if (cached) return cached;
      const instance = await this.instantiateClass(controllerClass, ownerModule);
      this.singletonControllers.set(key, instance);
      return instance;
    }

    if (scope === "request") {
      if (!requestContainer) {
        throw new ScopeCompatibilityError(
          `Cannot resolve request-scoped controller "${controllerClass.name}" outside of an HTTP request`,
        );
      }
      const existing = requestContainer.get(ownerModule, controllerClass);
      if (existing.found) {
        return existing.value as object;
      }
      const instance = await this.instantiateClass(
        controllerClass,
        ownerModule,
        requestContainer,
      );
      requestContainer.set(ownerModule, controllerClass, instance);
      return instance;
    }

    // Transient controller
    return this.instantiateClass(controllerClass, ownerModule, requestContainer);
  }

  /**
   * Resolves a class-based middleware instance according to its effective scope.
   */
  async resolveMiddleware(
    mwClass: MiddlewareClass,
    ownerModule: Constructor,
    requestContainer?: RequestContainer,
  ): Promise<ModwireMiddleware> {
    const mod = this.requireModule(ownerModule);
    if (mod.visibleProviders.has(mwClass)) {
      return this.resolve(mwClass, ownerModule, requestContainer);
    }

    const key = `${ownerModule.name}::${mwClass.name}`;
    const scope = this.middlewareScopes.get(key) ?? "singleton";

    if (scope === "singleton") {
      const cached = this.singletonMiddleware.get(key);
      if (cached) return cached;
      const instance = (await this.instantiateClass(
        mwClass,
        ownerModule,
      )) as ModwireMiddleware;
      this.singletonMiddleware.set(key, instance);
      return instance;
    }

    if (scope === "request") {
      if (!requestContainer) {
        throw new ScopeCompatibilityError(
          `Cannot resolve request-scoped middleware "${mwClass.name}" outside of an HTTP request`,
        );
      }
      const existing = requestContainer.get(ownerModule, mwClass);
      if (existing.found) {
        return existing.value as ModwireMiddleware;
      }
      const instance = (await this.instantiateClass(
        mwClass,
        ownerModule,
        requestContainer,
      )) as ModwireMiddleware;
      requestContainer.set(ownerModule, mwClass, instance);
      return instance;
    }

    return (await this.instantiateClass(
      mwClass,
      ownerModule,
      requestContainer,
    )) as ModwireMiddleware;
  }

  // --- Internal Resolution Helpers ---

  private async resolveEntry(
    entry: VisibleProviderEntry,
    requestContainer?: RequestContainer,
  ): Promise<unknown> {
    const { provider, ownerModule } = entry;

    if (provider.kind === "existing") {
      const ownerMod = this.requireModule(ownerModule);
      const targetEntry = ownerMod.visibleProviders.get(provider.useExisting);
      if (!targetEntry) {
        throw new DependencyResolutionError(
          `Alias provider ${formatToken(provider.token)} points to unknown token ${formatToken(provider.useExisting)} in module "${ownerModule.name}"`,
        );
      }
      return this.resolveEntry(targetEntry, requestContainer);
    }

    if (provider.kind === "value") {
      this.cacheSingleton(ownerModule, provider.token, provider.useValue);
      return provider.useValue;
    }

    if (provider.scope === "singleton") {
      const cached = this.getCachedSingleton(ownerModule, provider.token);
      if (cached.found) return cached.value;

      const inFlight = this.singletonPending.get(ownerModule)?.get(provider.token);
      if (inFlight) return inFlight;

      const promise = this.createProviderInstance(provider, ownerModule).then(
        (instance) => {
          this.cacheSingleton(ownerModule, provider.token, instance);
          this.createdSingletons.push(instance);
          this.singletonPending.get(ownerModule)?.delete(provider.token);
          return instance;
        },
        (err) => {
          this.singletonPending.get(ownerModule)?.delete(provider.token);
          throw err;
        },
      );

      let pendingMap = this.singletonPending.get(ownerModule);
      if (!pendingMap) {
        pendingMap = new Map();
        this.singletonPending.set(ownerModule, pendingMap);
      }
      pendingMap.set(provider.token, promise);
      return promise;
    }

    if (provider.scope === "request") {
      if (!requestContainer) {
        throw new ScopeCompatibilityError(
          `Cannot resolve request-scoped provider ${formatToken(provider.token)} outside of an HTTP request`,
        );
      }
      const cached = requestContainer.get(ownerModule, provider.token);
      if (cached.found) return cached.value;

      const inFlight = requestContainer.getPending(ownerModule, provider.token);
      if (inFlight) return inFlight;

      const promise = this.createProviderInstance(
        provider,
        ownerModule,
        requestContainer,
      ).then(
        (instance) => {
          requestContainer.set(ownerModule, provider.token, instance);
          requestContainer.deletePending(ownerModule, provider.token);
          return instance;
        },
        (err) => {
          requestContainer.deletePending(ownerModule, provider.token);
          throw err;
        },
      );

      requestContainer.setPending(ownerModule, provider.token, promise);
      return promise;
    }

    // Transient scope: create fresh instance every time
    return this.createProviderInstance(provider, ownerModule, requestContainer);
  }

  private async createProviderInstance(
    provider: Exclude<NormalizedProvider, { kind: "existing" | "value" }>,
    ownerModule: Constructor,
    requestContainer?: RequestContainer,
  ): Promise<unknown> {
    if (provider.kind === "class") {
      return this.instantiateClass(
        provider.useClass,
        ownerModule,
        requestContainer,
      );
    }

    // Factory provider
    const mod = this.requireModule(ownerModule);
    const args: unknown[] = [];
    for (const spec of provider.inject) {
      const targetEntry = mod.visibleProviders.get(spec.token);
      if (!targetEntry) {
        if (spec.optional) {
          args.push(undefined);
          continue;
        }
        throw this.buildMissingDependencyError(
          `factory ${formatToken(provider.token)}`,
          undefined,
          spec.token,
          mod,
        );
      }
      args.push(await this.resolveEntry(targetEntry, requestContainer));
    }
    return provider.useFactory(...args);
  }

  private async instantiateClass(
    targetClass: Constructor,
    ownerModule: Constructor,
    requestContainer?: RequestContainer,
  ): Promise<object> {
    const mod = this.requireModule(ownerModule);
    const deps = this.extractClassDependencies(targetClass);
    const args: unknown[] = new Array(deps.length);

    for (const dep of deps) {
      const entry = mod.visibleProviders.get(dep.token);
      if (!entry) {
        if (dep.optional) {
          args[dep.index] = undefined;
          continue;
        }
        throw this.buildMissingDependencyError(
          targetClass.name || "<anonymous>",
          dep.index,
          dep.token,
          mod,
        );
      }
      args[dep.index] = await this.resolveEntry(entry, requestContainer);
    }

    return new targetClass(...args);
  }

  // --- Validation Helpers ---

  private validateProviderNode(
    ownerMod: CompiledModule,
    token: InjectionToken,
    provider: NormalizedProvider,
    visiting: string[],
  ): void {
    const nodeKey = `${ownerMod.moduleClass.name}::${formatToken(token)}`;
    const cycleIdx = visiting.indexOf(nodeKey);
    if (cycleIdx !== -1) {
      const cycle = [...visiting.slice(cycleIdx), nodeKey];
      throw new DependencyResolutionError(
        `Circular dependency detected: ${cycle.join(" -> ")}`,
        { cycle },
      );
    }

    if (provider.kind === "value") {
      this.setRequestScopeMemo(ownerMod.moduleClass, token, false);
      return;
    }

    visiting.push(nodeKey);

    if (provider.kind === "existing") {
      const target = ownerMod.visibleProviders.get(provider.useExisting);
      if (!target) {
        throw this.buildMissingDependencyError(
          `alias ${formatToken(token)}`,
          undefined,
          provider.useExisting,
          ownerMod,
        );
      }
      const targetMod = this.requireModule(target.ownerModule);
      this.validateProviderNode(
        targetMod,
        target.provider.token,
        target.provider,
        visiting,
      );
      const isReq = this.dependsOnRequestScope(
        target.ownerModule,
        target.provider.token,
      );
      this.setRequestScopeMemo(ownerMod.moduleClass, token, isReq);
      visiting.pop();
      return;
    }

    const deps: DependencySpec[] =
      provider.kind === "class"
        ? this.extractClassDependencies(provider.useClass)
        : provider.inject.map((spec, index) => ({
            index,
            token: spec.token,
            optional: spec.optional ?? false,
          }));

    let depNeedsRequest = false;
    for (const dep of deps) {
      const target = ownerMod.visibleProviders.get(dep.token);
      if (!target) {
        if (dep.optional) continue;
        throw this.buildMissingDependencyError(
          formatToken(token),
          dep.index,
          dep.token,
          ownerMod,
        );
      }

      const targetMod = this.requireModule(target.ownerModule);
      this.validateProviderNode(
        targetMod,
        target.provider.token,
        target.provider,
        visiting,
      );

      if (this.dependsOnRequestScope(target.ownerModule, target.provider.token)) {
        depNeedsRequest = true;
        if (provider.scope === "singleton") {
          throw new ScopeCompatibilityError(
            `Singleton provider ${formatToken(token)} in module "${ownerMod.moduleClass.name}" cannot depend on request-scoped provider ${formatToken(dep.token)}`,
          );
        }
      }
    }

    this.setRequestScopeMemo(
      ownerMod.moduleClass,
      token,
      provider.scope === "request" || depNeedsRequest,
    );
    visiting.pop();
  }

  private dependsOnRequestScope(
    ownerModule: Constructor,
    token: InjectionToken,
  ): boolean {
    return this.requestScopeMemo.get(ownerModule)?.get(token) ?? false;
  }

  private setRequestScopeMemo(
    ownerModule: Constructor,
    token: InjectionToken,
    value: boolean,
  ): void {
    let map = this.requestScopeMemo.get(ownerModule);
    if (!map) {
      map = new Map();
      this.requestScopeMemo.set(ownerModule, map);
    }
    map.set(token, value);
  }

  private extractClassDependencies(target: Constructor): DependencySpec[] {
    const designTypes = MetadataRegistry.getDesignParamTypes(target);
    const injectTokens = MetadataRegistry.getInjectTokens(target);
    const optionalParams = MetadataRegistry.getOptionalParams(target);

    let maxIndex = (designTypes?.length ?? 0) - 1;
    for (const idx of injectTokens.keys()) {
      if (idx > maxIndex) maxIndex = idx;
    }
    for (const idx of optionalParams) {
      if (idx > maxIndex) maxIndex = idx;
    }

    // If neither design:paramtypes nor @Inject() was recorded, check constructor arity
    if (maxIndex < 0 && target.length > 0) {
      throw new DependencyResolutionError(
        `Class "${target.name}" has ${target.length} constructor parameter(s) with no metadata. Decorate it with @Injectable()/@Controller() or annotate parameters with @Inject(TOKEN).`,
      );
    }

    const specs: DependencySpec[] = [];
    for (let i = 0; i <= maxIndex; i++) {
      const explicitToken = injectTokens.get(i);
      const optional = optionalParams.has(i);

      if (explicitToken !== undefined) {
        specs.push({ index: i, token: explicitToken, optional });
        continue;
      }

      const reflected = designTypes?.[i];
      if (
        reflected === undefined ||
        typeof reflected !== "function" ||
        ERASED_CONSTRUCTORS.has(reflected)
      ) {
        if (optional) {
          // Optional parameter with primitive/erased type resolves to undefined
          continue;
        }
        const typeName =
          typeof reflected === "function" ? reflected.name : String(reflected);
        throw new DependencyResolutionError(
          `Cannot resolve parameter #${i} of "${target.name}": reflected type "${typeName}" is not injectable. Use @Inject(TOKEN) to specify an explicit injection token.`,
        );
      }

      specs.push({
        index: i,
        token: reflected as Constructor,
        optional,
      });
    }

    return specs;
  }

  private followExistingAlias(entry: VisibleProviderEntry): VisibleProviderEntry {
    let current = entry;
    const seen = new Set<InjectionToken>();
    while (current.provider.kind === "existing") {
      if (seen.has(current.provider.token)) {
        throw new DependencyResolutionError(
          `Circular alias detected for token ${formatToken(current.provider.token)}`,
        );
      }
      seen.add(current.provider.token);
      const mod = this.requireModule(current.ownerModule);
      const next = mod.visibleProviders.get(current.provider.useExisting);
      if (!next) {
        throw new DependencyResolutionError(
          `Alias ${formatToken(current.provider.token)} targets missing token ${formatToken(current.provider.useExisting)}`,
        );
      }
      current = next;
    }
    return current;
  }

  private getCachedSingleton(
    ownerModule: Constructor,
    token: InjectionToken,
  ): { found: boolean; value: unknown } {
    const modMap = this.singletonInstances.get(ownerModule);
    if (modMap && modMap.has(token)) {
      return { found: true, value: modMap.get(token) };
    }
    return { found: false, value: undefined };
  }

  private cacheSingleton(
    ownerModule: Constructor,
    token: InjectionToken,
    value: unknown,
  ): void {
    let modMap = this.singletonInstances.get(ownerModule);
    if (!modMap) {
      modMap = new Map();
      this.singletonInstances.set(ownerModule, modMap);
    }
    modMap.set(token, value);
  }

  private requireModule(moduleClass: Constructor): CompiledModule {
    const mod = this.graph.modules.get(moduleClass);
    if (!mod) {
      throw new DependencyResolutionError(
        `Module "${moduleClass.name}" is not part of the compiled application graph`,
      );
    }
    return mod;
  }

  private buildMissingDependencyError(
    consumerName: string,
    paramIndex: number | undefined,
    token: InjectionToken,
    currentMod: CompiledModule,
  ): DependencyResolutionError {
    const where =
      paramIndex !== undefined
        ? `parameter #${paramIndex} of "${consumerName}"`
        : consumerName;

    // Check if the token exists in another module to provide an actionable hint
    const declaringModules: string[] = [];
    for (const mod of this.graph.modules.values()) {
      if (mod.moduleClass !== currentMod.moduleClass && mod.ownProviders.has(token)) {
        declaringModules.push(mod.moduleClass.name || "<anonymous>");
      }
    }

    const hint =
      declaringModules.length > 0
        ? ` Hint: ${formatToken(token)} is declared in [${declaringModules.join(", ")}]. Export it there and import that module into "${currentMod.moduleClass.name}".`
        : "";

    return new DependencyResolutionError(
      `Cannot resolve ${formatToken(token)} required by ${where} in module "${currentMod.moduleClass.name}".${hint}`,
    );
  }
}
