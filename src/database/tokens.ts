import { Inject } from "../container/provider.ts";
import {
  createToken,
  type InjectionToken,
  type Token,
} from "../container/token.ts";
import type { Database } from "./database.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const namedDbTokens = new Map<string, Token<Database<any>>>();
const clientDbTokens = new Map<string, Token<unknown>>();
const DEFAULT_CLIENT_KEY = "__default__";

/**
 * Returns the canonical DI token for a named `Database<TClient>` handle
 * (registered via `DatabaseModule.forRoot(name, ...)`).
 * Useful with `Test.createTestingModule().overrideProvider(getDatabaseToken("analytics"))`.
 */
export function getDatabaseToken<TClient = unknown>(
  name: string,
): Token<Database<TClient>> {
  let token = namedDbTokens.get(name);
  if (!token) {
    token = createToken<Database<TClient>>(`MODWIRE_DB:${name}`);
    namedDbTokens.set(name, token);
  }
  return token as Token<Database<TClient>>;
}

/**
 * Returns the canonical DI token for the raw underlying database/ORM client
 * (default connection when `name` is omitted, or named connection otherwise).
 */
export function getDatabaseClientToken<TClient = unknown>(
  name?: string,
): Token<TClient> {
  const key = name ?? DEFAULT_CLIENT_KEY;
  let token = clientDbTokens.get(key);
  if (!token) {
    token = createToken<TClient>(
      name ? `MODWIRE_DB_CLIENT:${name}` : "MODWIRE_DB_CLIENT:default",
    );
    clientDbTokens.set(key, token);
  }
  return token as Token<TClient>;
}

export interface InjectDbOptions {
  /**
   * When `true`, injects the `Database<TClient>` handle (with `ping()`, `isConnected`,
   * `client`) instead of the raw underlying client.
   */
  readonly handle?: boolean;
}

/**
 * Injects a database connection registered with `DatabaseModule.forRoot()` or `forRootAsync()`.
 *
 * - `@InjectDb()` — injects the raw default client directly (e.g. `NeoOrmClient`, no `.client` hop).
 * - `@InjectDb("analytics")` — injects the raw named client directly.
 * - `@InjectDb("analytics", { handle: true })` — injects the named `Database<TClient>` handle.
 *
 * For the default `Database` handle (e.g. `ping()`, `query()`, `transaction()`),
 * no decorator is needed — inject `Database` directly.
 */
export function InjectDb(
  name?: string,
  options?: InjectDbOptions,
): ParameterDecorator {
  if (options?.handle) {
    if (!name) {
      throw new Error(
        `InjectDb(undefined, { handle: true }) is unnecessary — inject \`Database\` directly without @InjectDb().`,
      );
    }
    return Inject(getDatabaseToken(name));
  }
  const token: InjectionToken = getDatabaseClientToken(name);
  return Inject(token);
}
