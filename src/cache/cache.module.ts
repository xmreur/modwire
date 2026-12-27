import type { FactoryInjectSpec } from "../container/provider.ts";
import type { InjectionToken } from "../container/token.ts";
import type { Constructor } from "../core/types.ts";
import { Module } from "../modules/module.ts";
import { CacheService, type CacheServiceOptions } from "./cache.service.ts";
import {
  MemoryCacheStore,
  type MemoryCacheStoreOptions,
} from "./stores/memory.store.ts";
import { getCacheToken } from "./tokens.ts";
import type { CacheStore } from "./types.ts";

export interface CacheModuleOptions<TStore extends CacheStore = CacheStore>
  extends CacheServiceOptions,
    MemoryCacheStoreOptions {
  /**
   * Custom `CacheStore` implementation (e.g. `new RedisCacheStore(client)`).
   * When omitted, defaults to a bounded `MemoryCacheStore({ maxEntries, clone })`.
   */
  readonly store?: TStore | (() => TStore | Promise<TStore>);
  /**
   * When `true`, exports the `CacheService` globally across all modules in the
   * application graph (so you only import `CacheModule.forRoot(...)` once in `AppModule`).
   */
  readonly global?: boolean;
}

export interface CacheAsyncOptions<TStore extends CacheStore = CacheStore> {
  readonly global?: boolean;
  readonly imports?: readonly Constructor[];
  readonly inject?: readonly (InjectionToken | FactoryInjectSpec)[];
  readonly useFactory: (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...args: any[]
  ) => CacheModuleOptions<TStore> | Promise<CacheModuleOptions<TStore>>;
}

async function createCacheService<TStore extends CacheStore>(
  options: CacheModuleOptions<TStore>,
): Promise<CacheService<TStore>> {
  const store =
    options.store !== undefined
      ? typeof options.store === "function"
        ? await options.store()
        : options.store
      : (new MemoryCacheStore({
          maxEntries: options.maxEntries,
          clone: options.clone,
        }) as unknown as TStore);

  return new CacheService(store, {
    ttlMs: options.ttlMs,
    keyPrefix: options.keyPrefix,
    connectOnInit: options.connectOnInit,
    closeOnDestroy: options.closeOnDestroy,
    retry: options.retry,
  });
}

/**
 * Configures a Modwire caching module exporting `CacheService` (default) or
 * `getCacheToken(name)` (named). Defaults to a bounded in-memory LRU store when
 * no custom `store` is provided.
 */
export class CacheModule {
  static forRoot<TStore extends CacheStore = CacheStore>(
    options?: CacheModuleOptions<TStore>,
  ): Constructor;
  static forRoot<TStore extends CacheStore = CacheStore>(
    name: string,
    options?: CacheModuleOptions<TStore>,
  ): Constructor;
  static forRoot<TStore extends CacheStore = CacheStore>(
    nameOrOptions?: string | CacheModuleOptions<TStore>,
    maybeOptions?: CacheModuleOptions<TStore>,
  ): Constructor {
    const isNamed = typeof nameOrOptions === "string";
    const name = isNamed ? nameOrOptions : undefined;
    const options =
      (isNamed
        ? maybeOptions
        : (nameOrOptions as CacheModuleOptions<TStore> | undefined)) ?? {};

    const token: InjectionToken = name ? getCacheToken<TStore>(name) : CacheService;

    @Module({
      global: options.global,
      providers: [
        {
          provide: token,
          useFactory: () => createCacheService(options),
        },
      ],
      exports: [token],
    })
    class ConfiguredCacheModule {}

    return ConfiguredCacheModule;
  }

  static forRootAsync<TStore extends CacheStore = CacheStore>(
    options: CacheAsyncOptions<TStore>,
  ): Constructor;
  static forRootAsync<TStore extends CacheStore = CacheStore>(
    name: string,
    options: CacheAsyncOptions<TStore>,
  ): Constructor;
  static forRootAsync<TStore extends CacheStore = CacheStore>(
    nameOrOptions: string | CacheAsyncOptions<TStore>,
    maybeOptions?: CacheAsyncOptions<TStore>,
  ): Constructor {
    const isNamed = typeof nameOrOptions === "string";
    const name = isNamed ? nameOrOptions : undefined;
    const options = (
      isNamed ? maybeOptions : nameOrOptions
    ) as CacheAsyncOptions<TStore>;

    const token: InjectionToken = name ? getCacheToken<TStore>(name) : CacheService;

    @Module({
      global: options.global,
      imports: options.imports ?? [],
      providers: [
        {
          provide: token,
          inject: options.inject ?? [],
          useFactory: async (...args: unknown[]) => {
            const resolved = await options.useFactory(...args);
            return createCacheService(resolved);
          },
        },
      ],
      exports: [token],
    })
    class ConfiguredAsyncCacheModule {}

    return ConfiguredAsyncCacheModule;
  }
}
