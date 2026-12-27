import { MetadataRegistry } from "../core/metadata.ts";
import type { Constructor, InjectionToken, Provider } from "../core/types.ts";
import type { MiddlewareInput } from "../middleware/middleware.ts";

export interface ModuleOptions {
  readonly imports?: readonly Constructor[];
  readonly controllers?: readonly Constructor[];
  readonly providers?: readonly Provider[];
  readonly exports?: readonly (InjectionToken | Constructor)[];
  readonly prefix?: string;
  readonly middleware?: readonly MiddlewareInput[];
  /**
   * When `true`, this module's exported providers become visible to all
   * modules in the application graph without needing to be re-imported
   * (similar to NestJS `@Global()`).
   */
  readonly global?: boolean;
}

export function Module(options: ModuleOptions = {}): ClassDecorator {
  return (target) => {
    MetadataRegistry.defineModule(target as unknown as Constructor, {
      imports: options.imports ?? [],
      controllers: options.controllers ?? [],
      providers: options.providers ?? [],
      exports: options.exports ?? [],
      prefix: options.prefix,
      middleware: options.middleware ?? [],
      global: options.global,
    });
  };
}
