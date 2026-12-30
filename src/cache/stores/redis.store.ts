import {
  defaultJsonSerializer,
  type CacheEntryInput,
  type CacheSerializer,
  type CacheStore,
} from "../types.ts";

export type RedisDialect = "auto" | "bun" | "ioredis" | "node-redis" | "upstash";

/**
 * Duck-typed Redis client contract compatible with:
 * - Bun native `Bun.RedisClient` (`import { RedisClient } from "bun"`)
 * - `ioredis`
 * - `node-redis` (`redis` v4+)
 * - Upstash HTTP Redis (`@upstash/redis`)
 */
export interface RedisClientLike {
  get(key: string): Promise<unknown> | unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  set(...args: any[]): Promise<unknown> | unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  del(...keys: any[]): Promise<number | unknown> | number | unknown;
  exists?(key: string): Promise<number | boolean> | number | boolean;
  pexpire?(key: string, ms: number): Promise<unknown> | unknown;
  pExpire?(key: string, ms: number): Promise<unknown> | unknown;
  pttl?(key: string): Promise<number | unknown> | number | unknown;
  pTTL?(key: string): Promise<number | unknown> | number | unknown;
  incr?(key: string): Promise<number | unknown> | number | unknown;
  incrby?(key: string, increment: number): Promise<number | unknown> | number | unknown;
  incrBy?(key: string, increment: number): Promise<number | unknown> | number | unknown;
  decr?(key: string): Promise<number | unknown> | number | unknown;
  decrby?(key: string, decrement: number): Promise<number | unknown> | number | unknown;
  decrBy?(key: string, decrement: number): Promise<number | unknown> | number | unknown;
  getdel?(key: string): Promise<unknown> | unknown;
  getDel?(key: string): Promise<unknown> | unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mget?(...keys: any[]): Promise<unknown[]> | unknown[];
  mGet?(keys: readonly string[]): Promise<unknown[]> | unknown[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  scan?(...args: any[]): Promise<unknown> | unknown;
  send?(command: string, args: readonly string[]): Promise<unknown> | unknown;
  ping?(): Promise<unknown> | unknown;
  connect?(): Promise<unknown> | unknown;
  quit?(): Promise<unknown> | unknown;
  close?(): Promise<unknown> | unknown;
  disconnect?(): Promise<unknown> | unknown;
  readonly isOpen?: boolean;
  readonly status?: string;
}

export interface RedisCacheStoreOptions {
  /**
   * Calling convention for TTL/SCAN commands.
   * `"auto"` (default) inspects the client shape to detect `node-redis`, `bun`, `upstash`, or `ioredis`.
   */
  readonly dialect?: RedisDialect;
  /** Optional prefix prepended to all keys stored in Redis (e.g. `"app:cache:"`). */
  readonly keyPrefix?: string;
  /** Custom serializer/deserializer (defaults to JSON). */
  readonly serializer?: CacheSerializer;
  /** Batch size hint for `SCAN` during `clear(prefix)` (default: `100`). */
  readonly scanCount?: number;
}

function detectDialect(client: RedisClientLike): Exclude<RedisDialect, "auto"> {
  // node-redis v4+ exposes camelCase `mGet` and `isOpen`
  if (typeof client.mGet === "function" || "isOpen" in client) {
    return "node-redis";
  }
  // Bun.RedisClient exposes `send(command, args)` without `status`
  if (typeof client.send === "function" && !("status" in client)) {
    return "bun";
  }
  // ioredis exposes `status` ("wait" | "connecting" | "ready" | ...)
  if ("status" in client) {
    return "ioredis";
  }
  // Upstash HTTP client has no `connect` / `quit` / `disconnect`
  if (
    typeof client.connect !== "function" &&
    typeof client.quit !== "function" &&
    typeof client.disconnect !== "function"
  ) {
    return "upstash";
  }
  return "ioredis";
}

/**
 * Zero-dependency Redis `CacheStore` wrapping any compatible Redis client
 * (`Bun.RedisClient`, `ioredis`, `node-redis` v4+, or `@upstash/redis`).
 */
export class RedisCacheStore<TClient extends RedisClientLike = RedisClientLike>
  implements CacheStore
{
  readonly client: TClient;
  private readonly dialect: Exclude<RedisDialect, "auto">;
  private readonly keyPrefix: string;
  private readonly serializer: CacheSerializer;
  private readonly scanCount: number;

  constructor(
    client: TClient,
    options: RedisCacheStoreOptions = {},
  ) {
    this.client = client;
    this.dialect =
      options.dialect && options.dialect !== "auto"
        ? options.dialect
        : detectDialect(client);
    this.keyPrefix = options.keyPrefix ?? "";
    this.serializer = options.serializer ?? defaultJsonSerializer;
    this.scanCount = Math.max(1, Math.floor(options.scanCount ?? 100));
  }

  private fullKey(key: string): string {
    return this.keyPrefix ? `${this.keyPrefix}${key}` : key;
  }

  private decode<T>(raw: unknown): T | undefined {
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw === "string") {
      return this.serializer.deserialize<T>(raw);
    }
    // Upstash auto-deserializes JSON values on get()
    return raw as T;
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const raw = await this.client.get(this.fullKey(key));
    return this.decode<T>(raw);
  }

  async set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void> {
    const k = this.fullKey(key);
    if (ttlMs !== undefined && ttlMs <= 0) {
      await this.client.del(k);
      return;
    }

    const encoded = this.serializer.serialize(value);
    const hasTtl = ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0;
    const ms = hasTtl ? Math.max(1, Math.round(ttlMs)) : undefined;

    if (!ms) {
      await this.client.set(k, encoded);
      return;
    }

    switch (this.dialect) {
      case "node-redis":
        await this.client.set(k, encoded, { PX: ms });
        break;
      case "upstash":
        await this.client.set(k, encoded, { px: ms });
        break;
      case "bun":
        if (typeof this.client.send === "function") {
          await this.client.send("SET", [k, encoded, "PX", String(ms)]);
        } else {
          await this.client.set(k, encoded);
          if (typeof this.client.pexpire === "function") {
            await this.client.pexpire(k, ms);
          }
        }
        break;
      case "ioredis":
      default:
        await this.client.set(k, encoded, "PX", ms);
        break;
    }
  }

  async del(key: string): Promise<boolean> {
    const count = await this.client.del(this.fullKey(key));
    return Number(count) > 0;
  }

  async has(key: string): Promise<boolean> {
    const k = this.fullKey(key);
    if (typeof this.client.exists === "function") {
      const res = await this.client.exists(k);
      return Boolean(res);
    }
    const val = await this.client.get(k);
    return val !== null && val !== undefined;
  }

  async mget<T = unknown>(keys: readonly string[]): Promise<(T | undefined)[]> {
    if (keys.length === 0) return [];
    const fullKeys = keys.map((k) => this.fullKey(k));

    if (typeof this.client.mGet === "function") {
      const raw = await this.client.mGet(fullKeys);
      return raw.map((item) => this.decode<T>(item));
    }
    if (typeof this.client.mget === "function") {
      const raw = await this.client.mget(...fullKeys);
      return raw.map((item) => this.decode<T>(item));
    }
    if (typeof this.client.send === "function") {
      const raw = (await this.client.send("MGET", fullKeys)) as unknown[];
      return raw.map((item) => this.decode<T>(item));
    }
    return Promise.all(keys.map((k) => this.get<T>(k)));
  }

  async mset<T = unknown>(entries: readonly CacheEntryInput<T>[]): Promise<void> {
    await Promise.all(
      entries.map((entry) => this.set(entry.key, entry.value, entry.ttlMs)),
    );
  }

  async mdel(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const fullKeys = keys.map((k) => this.fullKey(k));
    if (this.dialect === "node-redis") {
      const res = await this.client.del(fullKeys);
      return Number(res) || 0;
    }
    const res = await this.client.del(...fullKeys);
    return Number(res) || 0;
  }

  async incr(key: string, by = 1, ttlMs?: number): Promise<number> {
    if (!Number.isSafeInteger(by)) {
      throw new RangeError(
        `Cache incr() delta must be a safe integer, received: ${by}`,
      );
    }
    const k = this.fullKey(key);
    let next: number;

    if (this.dialect === "bun" && typeof this.client.send === "function") {
      const res = await this.client.send("INCRBY", [k, String(by)]);
      next = Number(res);
    } else if (this.dialect === "node-redis" && typeof this.client.incrBy === "function") {
      next = Number(await this.client.incrBy(k, by));
    } else if (typeof this.client.incrby === "function") {
      next = Number(await this.client.incrby(k, by));
    } else if (typeof this.client.incrBy === "function") {
      next = Number(await this.client.incrBy(k, by));
    } else if (by === 1 && typeof this.client.incr === "function") {
      next = Number(await this.client.incr(k));
    } else if (typeof this.client.send === "function") {
      next = Number(await this.client.send("INCRBY", [k, String(by)]));
    } else {
      throw new Error(
        "Redis client does not expose incrby(), incrBy(), incr(), or send()",
      );
    }

    if (ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0 && next === by) {
      await this.expireRaw(k, Math.max(1, Math.round(ttlMs)));
    }
    return next;
  }

  async decr(key: string, by = 1, ttlMs?: number): Promise<number> {
    if (!Number.isSafeInteger(by)) {
      throw new RangeError(
        `Cache decr() delta must be a safe integer, received: ${by}`,
      );
    }
    const k = this.fullKey(key);
    let next: number;

    if (this.dialect === "bun" && typeof this.client.send === "function") {
      const res = await this.client.send("DECRBY", [k, String(by)]);
      next = Number(res);
    } else if (this.dialect === "node-redis" && typeof this.client.decrBy === "function") {
      next = Number(await this.client.decrBy(k, by));
    } else if (typeof this.client.decrby === "function") {
      next = Number(await this.client.decrby(k, by));
    } else if (typeof this.client.decrBy === "function") {
      next = Number(await this.client.decrBy(k, by));
    } else if (by === 1 && typeof this.client.decr === "function") {
      next = Number(await this.client.decr(k));
    } else if (typeof this.client.send === "function") {
      next = Number(await this.client.send("DECRBY", [k, String(by)]));
    } else {
      return this.incr(key, -by, ttlMs);
    }

    if (ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0 && next === -by) {
      await this.expireRaw(k, Math.max(1, Math.round(ttlMs)));
    }
    return next;
  }

  async ttl(key: string): Promise<number | undefined> {
    const k = this.fullKey(key);
    let raw: unknown;

    if (this.dialect === "bun" && typeof this.client.send === "function") {
      raw = await this.client.send("PTTL", [k]);
    } else if (this.dialect === "node-redis" && typeof this.client.pTTL === "function") {
      raw = await this.client.pTTL(k);
    } else if (typeof this.client.pttl === "function") {
      raw = await this.client.pttl(k);
    } else if (typeof this.client.pTTL === "function") {
      raw = await this.client.pTTL(k);
    } else if (typeof this.client.send === "function") {
      raw = await this.client.send("PTTL", [k]);
    } else {
      throw new Error("Redis client does not expose pttl(), pTTL(), or send()");
    }

    if (raw === null || raw === undefined) return undefined;
    const ms = Number(raw);
    if (ms === -2) return undefined;
    if (ms === -1) return -1;
    return ms;
  }

  async expire(key: string, ttlMs: number): Promise<boolean> {
    if (!Number.isFinite(ttlMs)) return false;
    if (ttlMs <= 0) {
      return this.del(key);
    }
    return this.expireRaw(this.fullKey(key), Math.max(1, Math.round(ttlMs)));
  }

  async setIfAbsent<T = unknown>(
    key: string,
    value: T,
    ttlMs?: number,
  ): Promise<boolean> {
    if (ttlMs !== undefined && ttlMs <= 0) {
      return false;
    }

    const k = this.fullKey(key);
    const encoded = this.serializer.serialize(value);
    const hasTtl = ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0;
    const ms = hasTtl ? Math.max(1, Math.round(ttlMs)) : undefined;

    let res: unknown;
    switch (this.dialect) {
      case "node-redis":
        res = await this.client.set(
          k,
          encoded,
          ms ? { NX: true, PX: ms } : { NX: true },
        );
        break;
      case "upstash":
        res = await this.client.set(
          k,
          encoded,
          ms ? { nx: true, px: ms } : { nx: true },
        );
        break;
      case "bun":
        if (typeof this.client.send === "function") {
          res = await this.client.send(
            "SET",
            ms ? [k, encoded, "PX", String(ms), "NX"] : [k, encoded, "NX"],
          );
        } else {
          res = ms
            ? await this.client.set(k, encoded, "PX", ms, "NX")
            : await this.client.set(k, encoded, "NX");
        }
        break;
      case "ioredis":
      default:
        res = ms
          ? await this.client.set(k, encoded, "PX", ms, "NX")
          : await this.client.set(k, encoded, "NX");
        break;
    }

    return res === "OK" || res === true;
  }

  async getDel<T = unknown>(key: string): Promise<T | undefined> {
    const k = this.fullKey(key);
    let raw: unknown;

    if (this.dialect === "bun" && typeof this.client.send === "function") {
      raw = await this.client.send("GETDEL", [k]);
    } else if (this.dialect === "node-redis" && typeof this.client.getDel === "function") {
      raw = await this.client.getDel(k);
    } else if (typeof this.client.getdel === "function") {
      raw = await this.client.getdel(k);
    } else if (typeof this.client.getDel === "function") {
      raw = await this.client.getDel(k);
    } else if (typeof this.client.send === "function") {
      raw = await this.client.send("GETDEL", [k]);
    } else {
      raw = await this.client.get(k);
      if (raw !== null && raw !== undefined) {
        await this.client.del(k);
      }
    }

    return this.decode<T>(raw);
  }

  private async expireRaw(fullKey: string, ms: number): Promise<boolean> {
    let res: unknown;
    if (this.dialect === "bun" && typeof this.client.send === "function") {
      res = await this.client.send("PEXPIRE", [fullKey, String(ms)]);
    } else if (this.dialect === "node-redis" && typeof this.client.pExpire === "function") {
      res = await this.client.pExpire(fullKey, ms);
    } else if (typeof this.client.pexpire === "function") {
      res = await this.client.pexpire(fullKey, ms);
    } else if (typeof this.client.pExpire === "function") {
      res = await this.client.pExpire(fullKey, ms);
    } else if (typeof this.client.send === "function") {
      res = await this.client.send("PEXPIRE", [fullKey, String(ms)]);
    } else {
      throw new Error(
        "Redis client does not expose pexpire(), pExpire(), or send()",
      );
    }
    return res === true || Number(res) > 0;
  }

  async clear(prefix?: string): Promise<void> {
    const matchPattern = `${this.keyPrefix}${prefix ?? ""}*`;
    let cursor = "0";

    do {
      const page = await this.scanStep(cursor, matchPattern);
      cursor = page.cursor;
      if (page.keys.length > 0) {
        if (this.dialect === "node-redis") {
          await this.client.del(page.keys);
        } else {
          await this.client.del(...page.keys);
        }
      }
    } while (cursor !== "0");
  }

  private async scanStep(
    cursor: string,
    pattern: string,
  ): Promise<{ cursor: string; keys: string[] }> {
    if (this.dialect === "node-redis" && typeof this.client.scan === "function") {
      const res = (await this.client.scan(cursor, {
        MATCH: pattern,
        COUNT: this.scanCount,
      })) as { cursor: string | number; keys: string[] };
      return {
        cursor: String(res.cursor),
        keys: res.keys ?? [],
      };
    }
    if (this.dialect === "upstash" && typeof this.client.scan === "function") {
      const res = (await this.client.scan(cursor, {
        match: pattern,
        count: this.scanCount,
      })) as [string | number, string[]];
      return {
        cursor: String(res[0]),
        keys: res[1] ?? [],
      };
    }
    if (this.dialect === "bun" && typeof this.client.send === "function") {
      const res = (await this.client.send("SCAN", [
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        String(this.scanCount),
      ])) as [string | number, string[]];
      return {
        cursor: String(res[0]),
        keys: res[1] ?? [],
      };
    }
    if (typeof this.client.scan === "function") {
      const res = (await this.client.scan(
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        this.scanCount,
      )) as [string | number, string[]];
      return {
        cursor: String(res[0]),
        keys: res[1] ?? [],
      };
    }
    return { cursor: "0", keys: [] };
  }

  async connect(): Promise<void> {
    if (typeof this.client.connect !== "function") return;
    if (this.client.isOpen === true) return;
    if (
      this.client.status === "ready" ||
      this.client.status === "connecting" ||
      this.client.status === "connect"
    ) {
      return;
    }
    await this.client.connect();
  }

  async close(): Promise<void> {
    if (typeof this.client.quit === "function") {
      await this.client.quit();
    } else if (typeof this.client.close === "function") {
      await this.client.close();
    } else if (typeof this.client.disconnect === "function") {
      await this.client.disconnect();
    }
  }

  async ping(): Promise<boolean> {
    if (typeof this.client.ping === "function") {
      const res = await this.client.ping();
      return res === "PONG" || res === true || res === "OK";
    }
    if (typeof this.client.send === "function") {
      const res = await this.client.send("PING", []);
      return res === "PONG" || res === true;
    }
    return true;
  }
}
