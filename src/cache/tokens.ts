import { Inject } from "../container/provider.ts";
import { createToken, type Token } from "../container/token.ts";
import { CacheService } from "./cache.service.ts";
import type { CacheStore } from "./types.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const namedCacheTokens = new Map<string, Token<CacheService<any>>>();

/**
 * Returns the canonical DI token for a named `CacheService` registered via
 * `CacheModule.forRoot(name, ...)` or `CacheModule.forRootAsync(name, ...)`.
 * Useful with `Test.createTestingModule().overrideProvider(getCacheToken("sessions"))`.
 */
export function getCacheToken<TStore extends CacheStore = CacheStore>(
  name: string,
): Token<CacheService<TStore>> {
  let token = namedCacheTokens.get(name);
  if (!token) {
    token = createToken<CacheService<TStore>>(`MODWIRE_CACHE:${name}`);
    namedCacheTokens.set(name, token);
  }
  return token as Token<CacheService<TStore>>;
}

/**
 * Injects a `CacheService` registered with `CacheModule.forRoot()` or `forRootAsync()`.
 *
 * - `@InjectCache()` — injects the default `CacheService` (also injectable directly without decorator).
 * - `@InjectCache("sessions")` — injects the named `CacheService`.
 */
export function InjectCache(name?: string): ParameterDecorator {
  return Inject(name ? getCacheToken(name) : CacheService);
}
