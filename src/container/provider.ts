import { MetadataRegistry } from "../core/metadata.ts";
import type { Constructor } from "../core/types.ts";
import { ModuleCompilationError } from "../core/errors.ts";
import { isValidScope, type ProviderScope } from "./scopes.ts";
import { formatToken, type InjectionToken } from "./token.ts";

export interface FactoryInjectSpec {
  readonly token: InjectionToken;
  readonly optional?: boolean;
}

export interface ClassProvider<T = unknown> {
  readonly provide: InjectionToken<T>;
  readonly useClass: Constructor<T>;
  readonly scope?: ProviderScope;
}

export interface ValueProvider<T = unknown> {
  readonly provide: InjectionToken<T>;
  readonly useValue: T;
}

export interface FactoryProvider<T = unknown> {
  readonly provide: InjectionToken<T>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly useFactory: (...args: any[]) => T | Promise<T>;
  readonly inject?: readonly (InjectionToken | FactoryInjectSpec)[];
  readonly scope?: ProviderScope;
}

export interface ExistingProvider<T = unknown> {
  readonly provide: InjectionToken<T>;
  readonly useExisting: InjectionToken<T>;
}

export type Provider<T = unknown> =
  | Constructor<T>
  | ClassProvider<T>
  | ValueProvider<T>
  | FactoryProvider<T>
  | ExistingProvider<T>;

export type NormalizedProvider =
  | {
      readonly kind: "class";
      readonly token: InjectionToken;
      readonly useClass: Constructor;
      readonly scope: ProviderScope;
    }
  | {
      readonly kind: "value";
      readonly token: InjectionToken;
      readonly useValue: unknown;
      readonly scope: "singleton";
    }
  | {
      readonly kind: "factory";
      readonly token: InjectionToken;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      readonly useFactory: (...args: any[]) => unknown | Promise<unknown>;
      readonly inject: readonly FactoryInjectSpec[];
      readonly scope: ProviderScope;
    }
  | {
      readonly kind: "existing";
      readonly token: InjectionToken;
      readonly useExisting: InjectionToken;
    };

export function isFactoryInjectSpec(
  value: InjectionToken | FactoryInjectSpec,
): value is FactoryInjectSpec {
  return (
    typeof value === "object" &&
    value !== null &&
    "token" in value &&
    !("description" in value)
  );
}

export function normalizeProvider(provider: Provider): NormalizedProvider {
  if (typeof provider === "function") {
    const meta = MetadataRegistry.getInjectableMetadata(provider);
    const scope = meta?.scope ?? "singleton";
    return {
      kind: "class",
      token: provider,
      useClass: provider,
      scope,
    };
  }

  if ("useClass" in provider) {
    const meta = MetadataRegistry.getInjectableMetadata(provider.useClass);
    const scope = provider.scope ?? meta?.scope ?? "singleton";
    if (!isValidScope(scope)) {
      throw new ModuleCompilationError(
        `Invalid provider scope "${String(scope)}" for token ${formatToken(provider.provide)}`,
      );
    }
    return {
      kind: "class",
      token: provider.provide,
      useClass: provider.useClass,
      scope,
    };
  }

  if ("useValue" in provider) {
    return {
      kind: "value",
      token: provider.provide,
      useValue: provider.useValue,
      scope: "singleton",
    };
  }

  if ("useFactory" in provider) {
    const scope = provider.scope ?? "singleton";
    if (!isValidScope(scope)) {
      throw new ModuleCompilationError(
        `Invalid provider scope "${String(scope)}" for token ${formatToken(provider.provide)}`,
      );
    }
    const inject: FactoryInjectSpec[] = (provider.inject ?? []).map((item) =>
      isFactoryInjectSpec(item) ? item : { token: item, optional: false },
    );
    return {
      kind: "factory",
      token: provider.provide,
      useFactory: provider.useFactory,
      inject,
      scope,
    };
  }

  if ("useExisting" in provider) {
    return {
      kind: "existing",
      token: provider.provide,
      useExisting: provider.useExisting,
    };
  }

  throw new ModuleCompilationError("Invalid provider definition");
}

export interface InjectableOptions {
  readonly scope?: ProviderScope;
}

export function Injectable(options: InjectableOptions = {}): ClassDecorator {
  const scope = options.scope ?? "singleton";
  if (!isValidScope(scope)) {
    throw new ModuleCompilationError(`Invalid @Injectable scope "${String(scope)}"`);
  }
  return (target) => {
    MetadataRegistry.defineInjectable(target as unknown as Constructor, { scope });
  };
}

export function Inject(token: InjectionToken): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey !== undefined) {
      throw new ModuleCompilationError(
        `@Inject() can only be used on constructor parameters, not method "${String(propertyKey)}"`,
      );
    }
    MetadataRegistry.addInjectToken(
      target as unknown as Constructor,
      parameterIndex,
      token,
    );
  };
}

export function Optional(): ParameterDecorator {
  return (target, propertyKey, parameterIndex) => {
    if (propertyKey !== undefined) {
      throw new ModuleCompilationError(
        `@Optional() can only be used on constructor parameters, not method "${String(propertyKey)}"`,
      );
    }
    MetadataRegistry.addOptionalParam(
      target as unknown as Constructor,
      parameterIndex,
    );
  };
}
