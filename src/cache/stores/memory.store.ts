import type { CacheEntryInput, CacheStore } from "../types.ts";

export interface MemoryCacheStoreOptions {
  /** Maximum number of entries retained in memory before LRU eviction (default: `1000`). */
  readonly maxEntries?: number;
  /**
   * When `true`, deep-clones values via `structuredClone` on `set()` and `get()`
   * to prevent accidental shared-reference mutations (default: `false` for speed).
   */
  readonly clone?: boolean;
}

interface StoredEntry {
  value: unknown;
  expiresAt: number | undefined;
}

const DEFAULT_MAX_ENTRIES = 1000;

/**
 * Bounded O(1) in-memory LRU cache store with per-key TTL and lazy expiration.
 * Uses zero background timers so it never leaks handles in tests or serverless runtimes.
 */
export class MemoryCacheStore implements CacheStore {
  private readonly entries = new Map<string, StoredEntry>();
  private readonly maxEntries: number;
  private readonly clone: boolean;

  constructor(options: MemoryCacheStoreOptions = {}) {
    const cap = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxEntries = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : DEFAULT_MAX_ENTRIES;
    this.clone = options.clone ?? false;
  }

  get<T = unknown>(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;

    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }

    // Refresh recency for LRU ordering
    this.entries.delete(key);
    this.entries.set(key, entry);

    const val = entry.value as T;
    return this.clone ? structuredClone(val) : val;
  }

  set<T = unknown>(key: string, value: T, ttlMs?: number): void {
    const expiresAt =
      ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0
        ? Date.now() + ttlMs
        : undefined;

    if (ttlMs !== undefined && ttlMs <= 0) {
      this.entries.delete(key);
      return;
    }

    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      this.evictExpired();
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }

    const stored = this.clone ? structuredClone(value) : value;
    this.entries.set(key, { value: stored, expiresAt });
  }

  del(key: string): boolean {
    return this.entries.delete(key);
  }

  has(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  mget<T = unknown>(keys: readonly string[]): (T | undefined)[] {
    return keys.map((k) => this.get<T>(k));
  }

  mset<T = unknown>(entries: readonly CacheEntryInput<T>[]): void {
    for (const entry of entries) {
      this.set(entry.key, entry.value, entry.ttlMs);
    }
  }

  mdel(keys: readonly string[]): number {
    let removed = 0;
    for (const key of keys) {
      if (this.entries.delete(key)) removed++;
    }
    return removed;
  }

  incr(key: string, by = 1, ttlMs?: number): number {
    if (!Number.isSafeInteger(by)) {
      throw new RangeError(
        `Cache incr() delta must be a safe integer, received: ${by}`,
      );
    }
    return this.adjustCounter(key, by, ttlMs);
  }

  decr(key: string, by = 1, ttlMs?: number): number {
    if (!Number.isSafeInteger(by)) {
      throw new RangeError(
        `Cache decr() delta must be a safe integer, received: ${by}`,
      );
    }
    return this.adjustCounter(key, -by, ttlMs);
  }

  ttl(key: string): number | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined) {
      const remaining = entry.expiresAt - Date.now();
      if (remaining <= 0) {
        this.entries.delete(key);
        return undefined;
      }
      return remaining;
    }
    return -1;
  }

  expire(key: string, ttlMs: number): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return false;
    }
    if (!Number.isFinite(ttlMs)) return false;
    if (ttlMs <= 0) {
      this.entries.delete(key);
      return true;
    }
    entry.expiresAt = Date.now() + ttlMs;
    return true;
  }

  setIfAbsent<T = unknown>(key: string, value: T, ttlMs?: number): boolean {
    if (this.has(key)) return false;
    if (ttlMs !== undefined && ttlMs <= 0) return false;
    this.set(key, value, ttlMs);
    return true;
  }

  getDel<T = unknown>(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      return undefined;
    }
    const val = entry.value as T;
    return this.clone ? structuredClone(val) : val;
  }

  clear(prefix?: string): void {
    if (!prefix) {
      this.entries.clear();
      return;
    }
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }

  /**
   * Returns the current number of non-expired entries in the store.
   */
  size(): number {
    this.evictExpired();
    return this.entries.size;
  }

  ping(): boolean {
    return true;
  }

  close(): void {
    this.entries.clear();
  }

  private adjustCounter(key: string, delta: number, ttlMs?: number): number {
    const now = Date.now();
    const existing = this.entries.get(key);

    if (existing && (existing.expiresAt === undefined || now < existing.expiresAt)) {
      if (typeof existing.value !== "number" || !Number.isFinite(existing.value)) {
        throw new TypeError(
          `Cache key "${key}" does not hold a numeric value and cannot be incremented`,
        );
      }
      const next = existing.value + delta;
      const expiresAt =
        existing.expiresAt !== undefined
          ? existing.expiresAt
          : ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0
            ? now + ttlMs
            : undefined;
      this.entries.delete(key);
      this.entries.set(key, { value: next, expiresAt });
      return next;
    }

    if (existing) {
      this.entries.delete(key);
    }

    if (ttlMs !== undefined && ttlMs <= 0) {
      return delta;
    }

    if (this.entries.size >= this.maxEntries) {
      this.evictExpired();
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }

    const expiresAt =
      ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0
        ? now + ttlMs
        : undefined;
    this.entries.set(key, { value: delta, expiresAt });
    return delta;
  }

  private evictExpired(): void {
    const now = Date.now();
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt !== undefined && now >= entry.expiresAt) {
        this.entries.delete(k);
      }
    }
  }
}
