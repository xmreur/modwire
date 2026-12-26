import type { RequestContext } from "../core/context.ts";
import { InternalServerError } from "../core/errors.ts";
import type { Middleware } from "./middleware.ts";

/**
 * Executes a flat middleware chain in predictable onion order:
 * App middleware -> Module middleware (outer -> inner) -> Controller middleware -> terminalHandler.
 */
export function executePipeline(
  middlewares: readonly Middleware[],
  context: RequestContext,
  terminalHandler: () => Promise<Response>,
): Promise<Response> {
  if (middlewares.length === 0) {
    return terminalHandler();
  }

  let currentIndex = -1;

  const dispatch = async (index: number): Promise<Response> => {
    if (index <= currentIndex) {
      throw new InternalServerError(
        "Middleware called next() multiple times",
        null,
        "MIDDLEWARE_NEXT_CALLED_TWICE",
      );
    }
    currentIndex = index;

    if (index === middlewares.length) {
      return terminalHandler();
    }

    const mw = middlewares[index]!;
    return mw(context, () => dispatch(index + 1));
  };

  return dispatch(0);
}
