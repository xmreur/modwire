import type { App } from "../../core/application.ts";
import { ModwireError } from "../../core/errors.ts";
import type { ListenOptions, ServerHandle } from "../../core/types.ts";
import type { WsRawSocket } from "../../core/ws-bridge.ts";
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
  upgradeWebSocket?(request: Request): {
    readonly socket: WebSocket;
    readonly response: Response;
  };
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

  const wsBridge = app.getWebSocketBridge();

  const server = deno.serve(
    { port, hostname, signal: controller.signal },
    async (request, info) => {
      const remoteAddress = info?.remoteAddr?.hostname;
      if (
        wsBridge &&
        typeof deno.upgradeWebSocket === "function" &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ) {
        const decision = await wsBridge.prepareUpgrade(request, {
          remoteAddress,
        });
        if (decision.kind === "reject") {
          return decision.response;
        }
        if (decision.kind === "upgrade") {
          const { socket, response } = deno.upgradeWebSocket(request);
          const rawSocket: WsRawSocket = {
            send(data) {
              socket.send(data as string | Uint8Array<ArrayBuffer>);
            },
            close(code, reason) {
              socket.close(code, reason);
            },
          };
          socket.onopen = () => {
            void decision.prepared.onOpen(rawSocket);
          };
          socket.onmessage = (ev) => {
            const payload =
              typeof ev.data === "string"
                ? ev.data
                : ev.data instanceof ArrayBuffer
                  ? new Uint8Array(ev.data)
                  : new Uint8Array();
            void decision.prepared.onMessage(payload);
          };
          socket.onclose = (ev) => {
            void decision.prepared.onClose(ev.code, ev.reason);
          };
          socket.onerror = () => {
            void decision.prepared.onError(new Error("WebSocket error"));
          };
          return response;
        }
      }
      return app.fetch(request, { remoteAddress });
    },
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
