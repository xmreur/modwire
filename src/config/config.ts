import { Injectable } from "../container/provider.ts";
import { createToken } from "../container/token.ts";
import { ModwireError } from "../core/errors.ts";
import type { Constructor, StandardSchemaV1 } from "../core/types.ts";
import { Module } from "../modules/module.ts";
import { validateWithSchema } from "../validation/validator.ts";

export const CONFIG_DATA_TOKEN = createToken<Readonly<Record<string, unknown>>>(
  "MODWIRE_CONFIG_DATA",
);

@Injectable()
export class ConfigService<
  TConfig extends Record<string, unknown> = Record<string, unknown>,
> {
  private readonly values: Readonly<TConfig>;

  constructor(values: TConfig) {
    this.values = Object.freeze({ ...values });
  }

  get<K extends keyof TConfig>(key: K): TConfig[K];
  get<K extends keyof TConfig>(
    key: K,
    defaultValue: NonNullable<TConfig[K]>,
  ): NonNullable<TConfig[K]>;
  get<K extends keyof TConfig>(
    key: K,
    defaultValue?: NonNullable<TConfig[K]>,
  ): TConfig[K] | NonNullable<TConfig[K]> {
    const val = this.values[key];
    return val === undefined ? (defaultValue as NonNullable<TConfig[K]>) : val;
  }

  getOrThrow<K extends keyof TConfig>(key: K): NonNullable<TConfig[K]> {
    const val = this.values[key];
    if (val === undefined || val === null) {
      throw new ModwireError(
        "CONFIG_KEY_MISSING",
        `Required configuration key "${String(key)}" is missing`,
      );
    }
    return val as NonNullable<TConfig[K]>;
  }

  all(): Readonly<TConfig> {
    return this.values;
  }
}

export interface ConfigModuleOptions<TConfig extends Record<string, unknown>> {
  readonly load?: () => TConfig | Promise<TConfig>;
  readonly values?: TConfig;
  readonly schema?: StandardSchemaV1<unknown, TConfig>;
}

/**
 * Creates a reusable module exporting a validated `ConfigService<TConfig>`.
 */
export function createConfigModule<
  TConfig extends Record<string, unknown> = Record<string, unknown>,
>(options: ConfigModuleOptions<TConfig>): Constructor {
  @Module({
    providers: [
      {
        provide: ConfigService,
        useFactory: async () => {
          const raw = options.load
            ? await options.load()
            : (options.values ?? ({} as TConfig));
          const validated = options.schema
            ? await validateWithSchema(options.schema, raw, "config")
            : raw;
          return new ConfigService(validated);
        },
      },
    ],
    exports: [ConfigService],
  })
  class ModwireConfigModule {}

  return ModwireConfigModule;
}
