import { isValidScope, type ProviderScope } from "../container/scopes.ts";
import { ModuleCompilationError } from "../core/errors.ts";
import { MetadataRegistry } from "../core/metadata.ts";
import type { Constructor } from "../core/types.ts";
import type { MiddlewareInput } from "../middleware/middleware.ts";

export interface ControllerOptions {
  readonly path?: string;
  readonly middleware?: readonly MiddlewareInput[];
  readonly scope?: ProviderScope;
}

export function Controller(
  pathOrOptions?: string | ControllerOptions,
): ClassDecorator {
  const options: ControllerOptions =
    typeof pathOrOptions === "string"
      ? { path: pathOrOptions }
      : (pathOrOptions ?? {});

  if (options.scope !== undefined && !isValidScope(options.scope)) {
    throw new ModuleCompilationError(
      `Invalid @Controller scope "${String(options.scope)}"`,
    );
  }

  return (target) => {
    MetadataRegistry.defineController(target as unknown as Constructor, {
      path: options.path ?? "/",
      middleware: options.middleware ?? [],
      scope: options.scope,
    });
  };
}

export function UseMiddleware(
  ...middleware: MiddlewareInput[]
): ClassDecorator & MethodDecorator {
  return (target: object, propertyKey?: string | symbol) => {
    if (propertyKey !== undefined) {
      MetadataRegistry.addRouteMiddleware(
        target.constructor as Constructor,
        propertyKey,
        middleware,
      );
      return;
    }
    MetadataRegistry.addControllerMiddleware(
      target as Constructor,
      middleware,
    );
  };
}
