import type { FactoryInjectSpec, Provider } from "../container/provider.ts";
import { createToken, type InjectionToken } from "../container/token.ts";
import type {
  Constructor,
  OnModuleDestroy,
  OnModuleInit,
} from "../core/types.ts";
import { Module } from "../modules/module.ts";
import { getEventListenerMetadata } from "./decorators.ts";
import { EventBus, type EventBusOptions } from "./event-bus.ts";
import type { EventMeta } from "./types.ts";

export interface EventsModuleOptions extends EventBusOptions {
  /** Listener classes with `@OnEvent(...)` methods to bind automatically. */
  readonly listeners?: readonly Constructor[];
  /** Additional modules required by the listeners (global modules work automatically). */
  readonly imports?: readonly Constructor[];
  /** Additional providers required by the listeners. */
  readonly providers?: readonly Provider[];
  /** Export `EventBus` globally across all modules (default: `true`). */
  readonly global?: boolean;
}

export interface EventsAsyncOptions {
  readonly global?: boolean;
  readonly imports?: readonly Constructor[];
  readonly inject?: readonly (InjectionToken | FactoryInjectSpec)[];
  readonly listeners?: readonly Constructor[];
  readonly providers?: readonly Provider[];
  readonly useFactory: (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...args: any[]
  ) => EventBusOptions | Promise<EventBusOptions>;
}

export interface EventsRegisterOptions {
  /** Feature listener classes with `@OnEvent(...)` methods. */
  readonly listeners: readonly Constructor[];
  /** Modules required by these listeners. */
  readonly imports?: readonly Constructor[];
  /** Additional providers required by these listeners. */
  readonly providers?: readonly Provider[];
}

class EventListenerRegistrar implements OnModuleInit, OnModuleDestroy {
  private readonly unsubscribers: (() => void)[] = [];

  constructor(
    private readonly bus: EventBus,
    private readonly entries: readonly {
      readonly ctor: Constructor;
      readonly instance: Record<string | symbol, unknown>;
    }[],
  ) {}

  onModuleInit(): void {
    for (const entry of this.entries) {
      const metadata = getEventListenerMetadata(entry.ctor);
      for (const meta of metadata) {
        const fn = entry.instance[meta.methodName];
        if (typeof fn !== "function") continue;
        const bound = (payload: unknown, eventMeta: EventMeta) =>
          (fn as (p: unknown, m: EventMeta) => void | Promise<void>).call(
            entry.instance,
            payload,
            eventMeta,
          );
        const unsub = meta.once
          ? this.bus.once(meta.pattern, bound)
          : this.bus.on(meta.pattern, bound);
        this.unsubscribers.push(unsub);
      }
    }
  }

  onModuleDestroy(): void {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
  }
}

/**
 * Configures Modwire's typed in-process & distributed event bus:
 * - `EventsModule.forRoot()` / `forRootAsync()` — configures `EventBus` & transport
 * - `EventsModule.register({ listeners })` — binds feature `@OnEvent(...)` listeners
 */
export class EventsModule {
  static forRoot(options: EventsModuleOptions = {}): Constructor {
    const listeners = options.listeners ?? [];
    const registrarToken = createToken<EventListenerRegistrar>(
      "MODWIRE_EVENTS_ROOT_REGISTRAR",
    );

    const providers: Provider[] = [
      ...(options.providers ?? []),
      {
        provide: EventBus,
        useFactory: () =>
          new EventBus({
            transport: options.transport,
            wildcard: options.wildcard,
            errorStrategy: options.errorStrategy,
            onError: options.onError,
            connectOnInit: options.connectOnInit,
            closeOnDestroy: options.closeOnDestroy,
            retry: options.retry,
          }),
      },
      ...listeners,
    ];

    if (listeners.length > 0) {
      providers.push({
        provide: registrarToken,
        inject: [EventBus, ...listeners],
        useFactory: (bus: EventBus, ...instances: unknown[]) =>
          new EventListenerRegistrar(
            bus,
            listeners.map((ctor, i) => ({
              ctor,
              instance: instances[i] as Record<string | symbol, unknown>,
            })),
          ),
      });
    }

    @Module({
      global: options.global ?? true,
      imports: options.imports ?? [],
      providers,
      exports: [EventBus],
    })
    class ConfiguredEventsRootModule {}

    return ConfiguredEventsRootModule;
  }

  static forRootAsync(options: EventsAsyncOptions): Constructor {
    const listeners = options.listeners ?? [];
    const registrarToken = createToken<EventListenerRegistrar>(
      "MODWIRE_EVENTS_ASYNC_REGISTRAR",
    );

    const providers: Provider[] = [
      ...(options.providers ?? []),
      {
        provide: EventBus,
        inject: options.inject ?? [],
        useFactory: async (...args: unknown[]) => {
          const resolved = await options.useFactory(...args);
          return new EventBus(resolved);
        },
      },
      ...listeners,
    ];

    if (listeners.length > 0) {
      providers.push({
        provide: registrarToken,
        inject: [EventBus, ...listeners],
        useFactory: (bus: EventBus, ...instances: unknown[]) =>
          new EventListenerRegistrar(
            bus,
            listeners.map((ctor, i) => ({
              ctor,
              instance: instances[i] as Record<string | symbol, unknown>,
            })),
          ),
      });
    }

    @Module({
      global: options.global ?? true,
      imports: options.imports ?? [],
      providers,
      exports: [EventBus],
    })
    class ConfiguredAsyncEventsRootModule {}

    return ConfiguredAsyncEventsRootModule;
  }

  /**
   * Registers feature `@OnEvent(...)` listener classes into the shared `EventBus`
   * configured by `EventsModule.forRoot()`.
   */
  static register(options: EventsRegisterOptions): Constructor {
    const listeners = options.listeners;
    const registrarToken = createToken<EventListenerRegistrar>(
      `MODWIRE_EVENTS_REGISTRAR:${listeners.map((l) => l.name).join(",")}`,
    );

    const providers: Provider[] = [
      ...(options.providers ?? []),
      ...listeners,
      {
        provide: registrarToken,
        inject: [EventBus, ...listeners],
        useFactory: (bus: EventBus, ...instances: unknown[]) =>
          new EventListenerRegistrar(
            bus,
            listeners.map((ctor, i) => ({
              ctor,
              instance: instances[i] as Record<string | symbol, unknown>,
            })),
          ),
      },
    ];

    @Module({
      imports: options.imports ?? [],
      providers,
    })
    class ConfiguredEventsFeatureModule {}

    return ConfiguredEventsFeatureModule;
  }
}
