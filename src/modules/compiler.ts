import {
  normalizeProvider,
  type NormalizedProvider,
  type Provider,
} from "../container/provider.ts";
import { formatToken, type InjectionToken } from "../container/token.ts";
import { ModuleCompilationError } from "../core/errors.ts";
import { MetadataRegistry } from "../core/metadata.ts";
import type { Constructor } from "../core/types.ts";
import type { MiddlewareInput } from "../middleware/middleware.ts";
import { normalizePath } from "../routing/path.ts";

export interface ScopedMiddlewareEntry {
  readonly input: MiddlewareInput;
  readonly ownerModule: Constructor;
}

export interface VisibleProviderEntry {
  readonly provider: NormalizedProvider;
  readonly ownerModule: Constructor;
}

export interface CompiledModule {
  readonly moduleClass: Constructor;
  readonly ownProviders: ReadonlyMap<InjectionToken, NormalizedProvider>;
  readonly exportedTokens: ReadonlyMap<InjectionToken, VisibleProviderEntry>;
  readonly visibleProviders: ReadonlyMap<InjectionToken, VisibleProviderEntry>;
  readonly imports: readonly CompiledModule[];
  readonly controllers: readonly Constructor[];
  readonly prefix: string | undefined;
  readonly middleware: readonly MiddlewareInput[];
}

export interface MountedController {
  readonly controllerClass: Constructor;
  readonly ownerModule: Constructor;
  readonly fullPrefix: string;
  readonly middleware: readonly ScopedMiddlewareEntry[];
}

export interface CompiledModuleGraph {
  readonly root: CompiledModule;
  readonly modules: ReadonlyMap<Constructor, CompiledModule>;
  readonly mountedControllers: readonly MountedController[];
}

export class ModuleCompiler {
  compile(
    rootModule: Constructor,
    globalProviders: readonly Provider[] = [],
    globalPrefix = "",
    providerOverrides: readonly Provider[] = [],
  ): CompiledModuleGraph {
    const compiled = new Map<Constructor, CompiledModule>();
    const mutableVisible = new Map<
      Constructor,
      Map<InjectionToken, VisibleProviderEntry>
    >();
    const globalModules: CompiledModule[] = [];
    const visiting: Constructor[] = [];

    const overrideMap = new Map<InjectionToken, NormalizedProvider>();
    for (const raw of providerOverrides) {
      const normalized = normalizeProvider(raw);
      overrideMap.set(normalized.token, normalized);
    }

    const normalizedGlobalProviders = new Map<InjectionToken, NormalizedProvider>();
    for (const raw of globalProviders) {
      const normalized = normalizeProvider(raw);
      normalizedGlobalProviders.set(
        normalized.token,
        overrideMap.get(normalized.token) ?? normalized,
      );
    }

    const compileModule = (moduleClass: Constructor): CompiledModule => {
      const existing = compiled.get(moduleClass);
      if (existing) {
        return existing;
      }

      const cycleIdx = visiting.indexOf(moduleClass);
      if (cycleIdx !== -1) {
        const cycle = [
          ...visiting.slice(cycleIdx).map((m) => m.name || "<anonymous>"),
          moduleClass.name || "<anonymous>",
        ];
        throw new ModuleCompilationError(
          `Circular module dependency detected: ${cycle.join(" -> ")}`,
          { cycle },
        );
      }

      const meta = MetadataRegistry.getModuleMetadata(moduleClass);
      if (!meta) {
        throw new ModuleCompilationError(
          `Class "${moduleClass.name || "<anonymous>"}" is not decorated with @Module()`,
        );
      }

      visiting.push(moduleClass);

      // 1. Recursively compile imported modules first
      const importedModules: CompiledModule[] = [];
      for (const importedClass of meta.imports) {
        importedModules.push(compileModule(importedClass));
      }

      // 2. Validate declared controllers
      for (const controllerClass of meta.controllers) {
        const ctrlMeta = MetadataRegistry.getControllerMetadata(controllerClass);
        if (!ctrlMeta) {
          throw new ModuleCompilationError(
            `Controller "${controllerClass.name || "<anonymous>"}" registered in module "${moduleClass.name}" is not decorated with @Controller()`,
          );
        }
      }

      // 3. Normalize own providers (plus global plugin providers on root module)
      const ownProviders = new Map<InjectionToken, NormalizedProvider>();
      if (moduleClass === rootModule) {
        for (const [token, normalized] of normalizedGlobalProviders) {
          ownProviders.set(token, normalized);
        }
      }
      for (const rawProvider of meta.providers) {
        const normalized = normalizeProvider(rawProvider);
        if (ownProviders.has(normalized.token)) {
          throw new ModuleCompilationError(
            `Duplicate provider token ${formatToken(normalized.token)} in module "${moduleClass.name}"`,
          );
        }
        ownProviders.set(
          normalized.token,
          overrideMap.get(normalized.token) ?? normalized,
        );
      }

      // 4. Build visible provider map (global plugin providers + exported providers of direct imports + own providers)
      const visibleProviders = new Map<InjectionToken, VisibleProviderEntry>();
      for (const [token, provider] of normalizedGlobalProviders) {
        visibleProviders.set(token, { provider, ownerModule: rootModule });
      }
      for (const imported of importedModules) {
        for (const [token, entry] of imported.exportedTokens) {
          const prev = visibleProviders.get(token);
          if (prev && prev.ownerModule !== entry.ownerModule) {
            throw new ModuleCompilationError(
              `Ambiguous provider token ${formatToken(token)} in module "${moduleClass.name}": exported by both "${prev.ownerModule.name}" and "${entry.ownerModule.name}"`,
            );
          }
          visibleProviders.set(token, entry);
        }
      }
      // Own providers take precedence over imported providers of the same token.
      for (const [token, provider] of ownProviders) {
        visibleProviders.set(token, { provider, ownerModule: moduleClass });
      }

      // 5. Resolve module exports (own providers, re-exported imported tokens, or re-exported modules)
      const importedMap = new Map<Constructor, CompiledModule>();
      for (const imp of importedModules) {
        importedMap.set(imp.moduleClass, imp);
      }

      const exportedTokens = new Map<InjectionToken, VisibleProviderEntry>();
      for (const exp of meta.exports) {
        // Case A: Re-exporting an imported module forwards all of its exports
        if (typeof exp === "function" && importedMap.has(exp as Constructor)) {
          const reExportedMod = importedMap.get(exp as Constructor)!;
          for (const [token, entry] of reExportedMod.exportedTokens) {
            exportedTokens.set(token, entry);
          }
          continue;
        }

        // Case B: Exporting an own provider or a visible imported provider token
        const visible = visibleProviders.get(exp);
        if (!visible) {
          throw new ModuleCompilationError(
            `Module "${moduleClass.name}" cannot export ${formatToken(exp)}: it is neither declared in providers nor exported by any imported module`,
          );
        }
        exportedTokens.set(exp, visible);
      }

      visiting.pop();

      const result: CompiledModule = {
        moduleClass,
        ownProviders,
        exportedTokens,
        visibleProviders,
        imports: importedModules,
        controllers: meta.controllers,
        prefix: meta.prefix,
        middleware: meta.middleware,
      };
      compiled.set(moduleClass, result);
      mutableVisible.set(moduleClass, visibleProviders);
      if (meta.global) {
        globalModules.push(result);
      }
      return result;
    };

    const root = compileModule(rootModule);

    // Propagate exports of `@Module({ global: true })` modules to all modules
    // in the graph (own providers and direct imports take precedence).
    if (globalModules.length > 0) {
      const globalExports = new Map<InjectionToken, VisibleProviderEntry>();
      for (const gMod of globalModules) {
        for (const [token, entry] of gMod.exportedTokens) {
          const prev = globalExports.get(token);
          if (prev && prev.ownerModule !== entry.ownerModule) {
            throw new ModuleCompilationError(
              `Ambiguous global provider token ${formatToken(token)}: exported by both "${prev.ownerModule.name}" and "${entry.ownerModule.name}"`,
            );
          }
          globalExports.set(token, entry);
        }
      }
      for (const visibleMap of mutableVisible.values()) {
        for (const [token, entry] of globalExports) {
          if (!visibleMap.has(token)) {
            visibleMap.set(token, entry);
          }
        }
      }
    }

    // Collect mounted controllers with cascaded prefixes and middleware.
    // Deduplicate (controllerClass, fullPrefix) so diamond imports of shared modules
    // without prefix differences don't mount the same controller twice.
    const mountedControllers: MountedController[] = [];
    const seenMounts = new Set<string>();

    const mountWalk = (
      mod: CompiledModule,
      inheritedPrefix: string,
      inheritedMiddleware: readonly ScopedMiddlewareEntry[],
    ): void => {
      const currentPrefix = mod.prefix
        ? normalizePath(inheritedPrefix, mod.prefix)
        : inheritedPrefix;
      const ownEntries: ScopedMiddlewareEntry[] = mod.middleware.map(
        (input) => ({ input, ownerModule: mod.moduleClass }),
      );
      const currentMiddleware =
        ownEntries.length > 0
          ? [...inheritedMiddleware, ...ownEntries]
          : inheritedMiddleware;

      for (const controllerClass of mod.controllers) {
        const key = `${mod.moduleClass.name}::${controllerClass.name}::${currentPrefix}`;
        if (!seenMounts.has(key)) {
          seenMounts.add(key);
          mountedControllers.push({
            controllerClass,
            ownerModule: mod.moduleClass,
            fullPrefix: currentPrefix,
            middleware: currentMiddleware,
          });
        }
      }

      for (const imported of mod.imports) {
        mountWalk(imported, currentPrefix, currentMiddleware);
      }
    };

    mountWalk(root, globalPrefix ? normalizePath(globalPrefix) : "", []);

    return {
      root,
      modules: compiled,
      mountedControllers,
    };
  }
}
