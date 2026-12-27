import type { App } from "../../core/application.ts";
import type { WsPreparedUpgrade, WsRawSocket } from "../../core/ws-bridge.ts";
import { formatStartupBanner, isDevMode } from "../../logging/dev-logger.ts";

export interface BunServeOptions {
  readonly port?: number;
  readonly hostname?: string;
  readonly development?: boolean;
  readonly idleTimeout?: number;
  readonly gracefulShutdown?: boolean;
  readonly banner?: boolean;
}

export interface BunServerHandle {
  readonly server: ReturnType<typeof Bun.serve<WsPreparedUpgrade>>;
  readonly url: string;
  readonly port: number;
  readonly hostname: string;
  stop(closeActiveConnections?: boolean): Promise<void>;
}

/**
 * Starts a Bun HTTP server backed by a portable Modwire `App`.
 * Initializes the app if needed, wires native `Bun.serve` WebSockets when
 * `modwire/ws` is loaded, and optionally wires SIGINT/SIGTERM graceful shutdown.
 */
export async function serve(
  app: App,
  options: BunServeOptions = {},
): Promise<BunServerHandle> {
  const bootStart = performance.now();
  await app.init();

  const wsBridge = app.getWebSocketBridge();

  const server = Bun.serve<WsPreparedUpgrade>({
    port: options.port ?? 3000,
    hostname: options.hostname ?? "127.0.0.1",
    development: options.development ?? isDevMode(),
    idleTimeout: options.idleTimeout,
    async fetch(request, srv) {
      const remoteAddress = srv.requestIP(request)?.address;
      if (
        wsBridge &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ) {
        const decision = await wsBridge.prepareUpgrade(request, {
          remoteAddress,
        });
        if (decision.kind === "reject") {
          return decision.response;
        }
        if (decision.kind === "upgrade") {
          const upgraded = srv.upgrade(request, { data: decision.prepared });
          if (upgraded) {
            return undefined as unknown as Response;
          }
          return new Response("WebSocket upgrade failed", { status: 400 });
        }
      }
      return app.fetch(request, { remoteAddress });
    },
    websocket: {
      open(ws) {
        const rawSocket: WsRawSocket = {
          send(data) {
            ws.send(data);
          },
          close(code, reason) {
            ws.close(code, reason);
          },
        };
        void ws.data.onOpen(rawSocket);
      },
      message(ws, message) {
        const payload =
          typeof message === "string"
            ? message
            : new Uint8Array(
                message.buffer,
                message.byteOffset,
                message.byteLength,
              );
        void ws.data.onMessage(payload);
      },
      close(ws, code, reason) {
        void ws.data.onClose(code, reason);
      },
    },
  });

  const showBanner =
    options.banner !== undefined
      ? options.banner
      : isDevMode() || app.isLoggingEnabled();
  if (showBanner) {
    console.log(
      formatStartupBanner({
        url: server.url.toString(),
        routes: app.getRoutes(),
        openApiPath: app.getOpenApiPath(),
        docsPath: app.getDocsPath(),
        bootMs: performance.now() - bootStart,
      }),
    );
  }

  let stopped = false;
  let signalHandler: (() => void) | undefined;

  const stop = async (closeActiveConnections = false): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (signalHandler) {
      process.off("SIGINT", signalHandler);
      process.off("SIGTERM", signalHandler);
    }
    await server.stop(closeActiveConnections);
    await app.close();
  };

  if (options.gracefulShutdown !== false) {
    signalHandler = () => {
      void stop(false);
    };
    process.on("SIGINT", signalHandler);
    process.on("SIGTERM", signalHandler);
  }

  return {
    server,
    url: server.url.toString(),
    port: server.port ?? options.port ?? 3000,
    hostname: server.hostname ?? options.hostname ?? "127.0.0.1",
    stop,
  };
}
