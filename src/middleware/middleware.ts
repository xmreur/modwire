import type { RequestContext } from "../core/context.ts";
import type { Constructor } from "../core/types.ts";

export type NextFunction = () => Promise<Response>;

export type Middleware = (
  context: RequestContext,
  next: NextFunction,
) => Response | Promise<Response>;

/**
 * Interface for class-based, DI-injectable middleware.
 */
export interface ModwireMiddleware {
  use(
    context: RequestContext,
    next: NextFunction,
  ): Response | Promise<Response>;
}

export type MiddlewareClass = Constructor<ModwireMiddleware>;

export type MiddlewareInput = Middleware | MiddlewareClass;

export function isMiddlewareClass(
  value: MiddlewareInput,
): value is MiddlewareClass {
  return (
    typeof value === "function" &&
    typeof (value.prototype as Partial<ModwireMiddleware> | undefined)?.use ===
      "function"
  );
}
