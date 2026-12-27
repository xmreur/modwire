import type { FactoryInjectSpec } from "../container/provider.ts";
import type { InjectionToken } from "../container/token.ts";
import type { Constructor } from "../core/types.ts";
import { Module } from "../modules/module.ts";
import { Database, type DatabaseHooks } from "./database.ts";
import { getDatabaseClientToken, getDatabaseToken } from "./tokens.ts";
import type { DatabaseAdapter } from "./types.ts";

export type DatabaseSource<TClient> =
  | TClient
  | (() => TClient | Promise<TClient>);

export interface DatabaseModuleOptions<TClient = unknown>
  extends DatabaseHooks<TClient> {
  /**
   * When `true`, exports the database globally across all modules in the
   * application graph (so you only import `DatabaseModule.forRoot(...)` once in `AppModule`).
   */
  readonly global?: boolean;
}

export interface DatabaseAsyncOptions<TClient>
  extends DatabaseModuleOptions<TClient> {
  readonly imports?: readonly Constructor[];
  readonly inject?: readonly (InjectionToken | FactoryInjectSpec)[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly useFactory: (...args: any[]) => TClient | Promise<TClient>;
}

/**
 * Configures a Modwire database module exporting both:
 * - the `Database<TClient>` handle (`Database` for default, `getDatabaseToken(name)` for named)
 * - the raw client (`@InjectDb()` for default, `@InjectDb(name)` for named)
 */
export class DatabaseModule {
  static forRoot<TClient = DatabaseAdapter>(
    source: DatabaseSource<TClient>,
    options?: DatabaseModuleOptions<TClient>,
  ): Constructor;
  static forRoot<TClient = DatabaseAdapter>(
    name: string,
    source: DatabaseSource<TClient>,
    options?: DatabaseModuleOptions<TClient>,
  ): Constructor;
  static forRoot<TClient = DatabaseAdapter>(
    nameOrSource: string | DatabaseSource<TClient>,
    sourceOrOptions?: DatabaseSource<TClient> | DatabaseModuleOptions<TClient>,
    maybeOptions?: DatabaseModuleOptions<TClient>,
  ): Constructor {
    const isNamed = typeof nameOrSource === "string";
    const name = isNamed ? nameOrSource : undefined;
    const source = (
      isNamed ? sourceOrOptions : nameOrSource
    ) as DatabaseSource<TClient>;
    const options =
      (isNamed
        ? maybeOptions
        : (sourceOrOptions as DatabaseModuleOptions<TClient> | undefined)) ??
      {};

    const handleToken: InjectionToken = name
      ? getDatabaseToken<TClient>(name)
      : Database;
    const clientToken = getDatabaseClientToken<TClient>(name);
    const hooks: DatabaseHooks<TClient> = {
      connectOnInit: options.connectOnInit,
      closeOnDestroy: options.closeOnDestroy,
      retry: options.retry,
      onConnect: options.onConnect,
      onClose: options.onClose,
      healthCheck: options.healthCheck,
    };

    @Module({
      global: options.global,
      providers: [
        {
          provide: handleToken,
          useFactory: async () => {
            const client =
              typeof source === "function"
                ? await (source as () => TClient | Promise<TClient>)()
                : source;
            return new Database(client, hooks);
          },
        },
        {
          provide: clientToken,
          inject: [handleToken],
          useFactory: (db: Database<TClient>) => db.client,
        },
      ],
      exports: [handleToken, clientToken],
    })
    class ConfiguredDatabaseModule {}

    return ConfiguredDatabaseModule;
  }

  static forRootAsync<TClient = DatabaseAdapter>(
    options: DatabaseAsyncOptions<TClient>,
  ): Constructor;
  static forRootAsync<TClient = DatabaseAdapter>(
    name: string,
    options: DatabaseAsyncOptions<TClient>,
  ): Constructor;
  static forRootAsync<TClient = DatabaseAdapter>(
    nameOrOptions: string | DatabaseAsyncOptions<TClient>,
    maybeOptions?: DatabaseAsyncOptions<TClient>,
  ): Constructor {
    const isNamed = typeof nameOrOptions === "string";
    const name = isNamed ? nameOrOptions : undefined;
    const options = (
      isNamed ? maybeOptions : nameOrOptions
    ) as DatabaseAsyncOptions<TClient>;

    const handleToken: InjectionToken = name
      ? getDatabaseToken<TClient>(name)
      : Database;
    const clientToken = getDatabaseClientToken<TClient>(name);
    const hooks: DatabaseHooks<TClient> = {
      connectOnInit: options.connectOnInit,
      closeOnDestroy: options.closeOnDestroy,
      retry: options.retry,
      onConnect: options.onConnect,
      onClose: options.onClose,
      healthCheck: options.healthCheck,
    };

    @Module({
      global: options.global,
      imports: options.imports ?? [],
      providers: [
        {
          provide: handleToken,
          inject: options.inject ?? [],
          useFactory: async (...args: unknown[]) => {
            const client = await options.useFactory(...args);
            return new Database(client, hooks);
          },
        },
        {
          provide: clientToken,
          inject: [handleToken],
          useFactory: (db: Database<TClient>) => db.client,
        },
      ],
      exports: [handleToken, clientToken],
    })
    class ConfiguredAsyncDatabaseModule {}

    return ConfiguredAsyncDatabaseModule;
  }
}
