import type { App } from "../../core/application.ts";
import { ModwireError } from "../../core/errors.ts";
import type { ListenOptions, ServerHandle } from "../../core/types.ts";
import { formatStartupBanner, isDevMode } from "../../logging/dev-logger.ts";

export type DenoServeOptions = ListenOptions;

interface DenoHttpServer {
  readonly addr: { readonly hostname: string; readonly port: number };
  shutdown(): Promise<void>;
}

interface DenoGlobal {
  serve(
    options: { port?: number; hostname?: string; signal?: AbortSignal },
    handler: (
      request: Request,
      info?: { readonly remoteAddr?: { readonly hostname?: string } },
    ) => Response | Promise<Response>,
  ): DenoHttpServer;
  addSignalListener?(signal: string, handler: () => void): void;
  removeSignalListener?(signal: string, handler: () => void): void;
}

/**
 * Starts a Deno HTTP server (`Deno.serve`) backed by a portable Modwire `App`.
 */
export async function serve(
  app: App,
  options: DenoServeOptions = {},
): Promise<ServerHandle> {
  const deno = (globalThis as { Deno?: DenoGlobal }).Deno;
  if (!deno || typeof deno.serve !== "function") {
    throw new ModwireError(
      "DENO_RUNTIME_REQUIRED",
      "The Deno adapter requires running inside the Deno runtime.",
    );
  }

  const bootStart = performance.now();
  await app.init();

  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? 3000;
  const controller = new AbortController();

  const server = deno.serve(
    { port, hostname, signal: controller.signal },
    (request, info) =>
      app.fetch(request, { remoteAddress: info?.remoteAddr?.hostname }),
  );

  const actualPort = server.addr.port;
  const actualHost = server.addr.hostname;
  const url = `http://${actualHost}:${actualPort}/`;

  const showBanner =
    options.banner !== undefined
      ? options.banner
      : isDevMode() || app.isLoggingEnabled();
  if (showBanner) {
    console.log(
      formatStartupBanner({
        url,
        routes: app.getRoutes(),
        openApiPath: app.getOpenApiPath(),
        docsPath: app.getDocsPath(),
        bootMs: performance.now() - bootStart,
      }),
    );
  }

  let stopped = false;
  let signalHandler: (() => void) | undefined;

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (signalHandler && deno.removeSignalListener) {
      deno.removeSignalListener("SIGINT", signalHandler);
      deno.removeSignalListener("SIGTERM", signalHandler);
    }
    controller.abort();
    await server.shutdown();
    await app.close();
  };

  if (options.gracefulShutdown !== false && deno.addSignalListener) {
    signalHandler = () => {
      void stop();
    };
    deno.addSignalListener("SIGINT", signalHandler);
    deno.addSignalListener("SIGTERM", signalHandler);
  }

  return {
    url,
    port: actualPort,
    hostname: actualHost,
    stop,
  };
}
