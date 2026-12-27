import type { Provider } from "../container/provider.ts";
import { createToken } from "../container/token.ts";
import type {
  Constructor,
  OnModuleDestroy,
  OnModuleInit,
} from "../core/types.ts";
import { WEBSOCKET_BRIDGE_TOKEN } from "../core/ws-bridge.ts";
import { Module } from "../modules/module.ts";
import type { WsGatewayLifecycle } from "./types.ts";
import { WsHub, type WsHubOptions } from "./ws.hub.ts";
import { WsServer } from "./ws.server.ts";

export interface WsModuleOptions extends WsHubOptions {
  /** WebSocket gateway classes decorated with `@WebSocketGateway(...)`. */
  readonly gateways?: readonly Constructor[];
  /** Additional modules required by the gateways (global modules work automatically). */
  readonly imports?: readonly Constructor[];
  /** Additional providers required by the gateways. */
  readonly providers?: readonly Provider[];
  /** Export `WsServer` globally across all modules (default: `true`). */
  readonly global?: boolean;
}

export interface WsRegisterOptions {
  /** Feature gateway classes decorated with `@WebSocketGateway(...)`. */
  readonly gateways: readonly Constructor[];
  /** Modules required by these gateways. */
  readonly imports?: readonly Constructor[];
  /** Additional providers required by these gateways. */
  readonly providers?: readonly Provider[];
}

class WsGatewayRegistrar implements OnModuleInit {
  constructor(
    private readonly hub: WsHub,
    private readonly entries: readonly {
      readonly ctor: Constructor;
      readonly instance: WsGatewayLifecycle & Record<string | symbol, unknown>;
    }[],
  ) {}

  onModuleInit(): void {
    for (const entry of this.entries) {
      this.hub.registerGateway(entry.ctor, entry.instance);
    }
  }
}

class WsHubLifecycle implements OnModuleDestroy {
  constructor(private readonly hub: WsHub) {}

  onModuleDestroy(): void {
    this.hub.closeAll(1001, "Server shutting down");
  }
}

const WS_HUB_TOKEN = createToken<WsHub>("MODWIRE_WS_HUB");
const WS_LIFECYCLE_TOKEN = createToken<WsHubLifecycle>("MODWIRE_WS_LIFECYCLE");

/**
 * Configures Modwire WebSocket gateways (`WsModule.forRoot()` and `WsModule.register()`).
 * Automatically attaches to `App` and works natively with Bun, Node.js, and Deno adapters.
 */
export class WsModule {
  static forRoot(options: WsModuleOptions = {}): Constructor {
    const gateways = options.gateways ?? [];
    const registrarToken = createToken<WsGatewayRegistrar>(
      "MODWIRE_WS_ROOT_REGISTRAR",
    );

    const providers: Provider[] = [
      ...(options.providers ?? []),
      WsServer,
      {
        provide: WS_HUB_TOKEN,
        inject: [WsServer],
        useFactory: (server: WsServer) =>
          new WsHub(server, {
            maxPayloadBytes: options.maxPayloadBytes,
            useGlobalPrefix: options.useGlobalPrefix,
          }),
      },
      {
        provide: WEBSOCKET_BRIDGE_TOKEN,
        useExisting: WS_HUB_TOKEN,
      },
      {
        provide: WS_LIFECYCLE_TOKEN,
        inject: [WS_HUB_TOKEN],
        useFactory: (hub: WsHub) => new WsHubLifecycle(hub),
      },
      ...gateways,
    ];

    if (gateways.length > 0) {
      providers.push({
        provide: registrarToken,
        inject: [WS_HUB_TOKEN, ...gateways],
        useFactory: (hub: WsHub, ...instances: unknown[]) =>
          new WsGatewayRegistrar(
            hub,
            gateways.map((ctor, i) => ({
              ctor,
              instance: instances[i] as WsGatewayLifecycle &
                Record<string | symbol, unknown>,
            })),
          ),
      });
    }

    @Module({
      global: options.global ?? true,
      imports: options.imports ?? [],
      providers,
      exports: [WsServer, WS_HUB_TOKEN, WEBSOCKET_BRIDGE_TOKEN],
    })
    class ConfiguredWsRootModule {}

    return ConfiguredWsRootModule;
  }

  /**
   * Registers additional feature WebSocket gateways into the shared `WsHub`
   * configured by `WsModule.forRoot()`.
   */
  static register(options: WsRegisterOptions): Constructor {
    const gateways = options.gateways;
    const registrarToken = createToken<WsGatewayRegistrar>(
      `MODWIRE_WS_REGISTRAR:${gateways.map((g) => g.name).join(",")}`,
    );

    const providers: Provider[] = [
      ...(options.providers ?? []),
      ...gateways,
      {
        provide: registrarToken,
        inject: [WS_HUB_TOKEN, ...gateways],
        useFactory: (hub: WsHub, ...instances: unknown[]) =>
          new WsGatewayRegistrar(
            hub,
            gateways.map((ctor, i) => ({
              ctor,
              instance: instances[i] as WsGatewayLifecycle &
                Record<string | symbol, unknown>,
            })),
          ),
      },
    ];

    @Module({
      imports: options.imports ?? [],
      providers,
    })
    class ConfiguredWsFeatureModule {}

    return ConfiguredWsFeatureModule;
  }
}
