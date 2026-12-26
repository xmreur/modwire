import type { FactoryInjectSpec, Provider } from "../container/provider.ts";
import type { ProviderScope } from "../container/scopes.ts";
import type { InjectionToken } from "../container/token.ts";
import { App } from "../core/application.ts";
import type { AppOptions, Constructor } from "../core/types.ts";
import { Module, type ModuleOptions } from "../modules/module.ts";

export interface OverrideProviderBuilder<T> {
  useValue(value: T): TestingModuleBuilder;
  useClass(
    cls: Constructor<T>,
    scope?: ProviderScope,
  ): TestingModuleBuilder;
  useFactory(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    factory: (...args: any[]) => T | Promise<T>,
    inject?: readonly (InjectionToken | FactoryInjectSpec)[],
    scope?: ProviderScope,
  ): TestingModuleBuilder;
}

export class TestingModule {
  private readonly app: App;
  private readonly rootModule: Constructor;
  private readonly overrides: readonly Provider[];

  constructor(
    app: App,
    rootModule: Constructor,
    overrides: readonly Provider[],
  ) {
    this.app = app;
    this.rootModule = rootModule;
    this.overrides = overrides;
  }

  /**
   * Resolves an initialized singleton provider from the testing module graph.
   */
  get<T>(token: InjectionToken<T>, moduleClass?: Constructor): T {
    return this.app.get(token, moduleClass);
  }

  /**
   * Convenience Fetch API call directly against the compiled testing module.
   */
  fetch(request: Request): Promise<Response> {
    return this.app.fetch(request);
  }

  /**
   * Creates a new `App` configured with this testing module and its provider overrides.
   */
  createApp(options: Omit<AppOptions, "module"> = {}): App {
    return new App({
      ...options,
      module: this.rootModule,
      providerOverrides: [
        ...this.overrides,
        ...(options.providerOverrides ?? []),
      ],
    });
  }

  async close(): Promise<void> {
    await this.app.close();
  }
}

export class TestingModuleBuilder {
  private readonly metadata: ModuleOptions;
  private readonly overrides: Provider[] = [];

  constructor(metadata: ModuleOptions) {
    this.metadata = metadata;
  }

  overrideProvider<T>(token: InjectionToken<T>): OverrideProviderBuilder<T> {
    return {
      useValue: (value: T) => {
        this.overrides.push({ provide: token, useValue: value });
        return this;
      },
      useClass: (cls: Constructor<T>, scope?: ProviderScope) => {
        this.overrides.push({ provide: token, useClass: cls, scope });
        return this;
      },
      useFactory: (factory, inject, scope) => {
        this.overrides.push({
          provide: token,
          useFactory: factory,
          inject,
          scope,
        });
        return this;
      },
    };
  }

  async compile(options: Omit<AppOptions, "module"> = {}): Promise<TestingModule> {
    @Module(this.metadata)
    class GeneratedTestingModule {}

    const app = new App({
      ...options,
      module: GeneratedTestingModule,
      metadata: options.metadata ?? false,
      logging: options.logging ?? false,
      providerOverrides: [
        ...this.overrides,
        ...(options.providerOverrides ?? []),
      ],
    });
    await app.init();
    return new TestingModule(app, GeneratedTestingModule, this.overrides);
  }
}

/**
 * NestJS-style testing utility for composing isolated modules and overriding
 * providers anywhere in the module graph.
 */
export const Test = {
  createTestingModule(metadata: ModuleOptions): TestingModuleBuilder {
    return new TestingModuleBuilder(metadata);
  },
} as const;
