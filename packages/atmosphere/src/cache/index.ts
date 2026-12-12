/**
 * Data cache for upstream API results, shared by every provider.
 *
 * Providers wrap their upstream calls in {@link cached}. The host picks a backend once at startup
 * with {@link setAtmosphereCacheStore}. Until it does, nothing is cached.
 *
 * Backends:
 * - {@link createCacheApiStore}: the Web Cache API. On Cloudflare Workers that's `caches.default`
 *   (per data center). On Deno it's `caches.open(...)`.
 * - {@link createMemoryCacheStore}: an in-process LRU for Node/Bun, or anywhere without a Cache API.
 * - {@link createDefaultCacheStore}: picks one of the above for the current runtime.
 *
 * Values are stored as JSON text, so each hit returns a fresh copy. Processors mutate the objects
 * they receive, so handing out shared references would leak one request's changes into another.
 */

/** A key/value backend with per-entry expiry. Values are JSON text. */
export interface CacheStore {
  /** Returns the stored text, or `undefined` if it's missing or expired. */
  get(key: string): Promise<string | undefined>;
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Per-request hooks. Writes go through `waitUntil` so they don't hold up the response. */
export type CacheContext = {
  waitUntil?: (p: Promise<unknown>) => void;
};

export type CachePolicy<T> = {
  key: string;
  /** Lifetime in seconds. `0` or less skips the cache entirely. */
  ttl: number;
  /** Return `false` to keep a result out of the cache, such as an error or an empty result. */
  shouldCache?: (value: T) => boolean;
};

/**
 * Bump this to drop every existing entry, for example after changing the shape of cached values.
 * Entries under the old version just expire.
 */
const CACHE_KEY_VERSION = 'v1';

let store: CacheStore | null = null;

/** Sets the backend used by {@link cached}. Pass `null` to turn caching off. */
export function setAtmosphereCacheStore(next: CacheStore | null): void {
  store = next;
}

export function getAtmosphereCacheStore(): CacheStore | null {
  return store;
}

/**
 * Builds a cache key from parts. Each part is URI-encoded, so a part that contains `:` can't
 * produce the same key as two separate parts.
 */
export function cacheKey(...parts: (string | number | boolean | null | undefined)[]): string {
  return parts
    .map(part => encodeURIComponent(part === null || part === undefined ? '' : String(part)))
    .join(':');
}

/** `JSON.stringify` with object keys sorted, so equal values always give the same string. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0
        )
      );
    }
    return v;
  });
}

const versioned = (key: string) => `${CACHE_KEY_VERSION}:${key}`;

/** Reads and parses one entry. Returns `undefined` on a miss or on any backend error. */
export async function cacheGet<T>(key: string): Promise<T | undefined> {
  if (!store) return undefined;
  try {
    const text = await store.get(versioned(key));
    if (text === undefined) return undefined;
    return JSON.parse(text) as T;
  } catch (e) {
    console.error('Cache read failed', key, e);
    return undefined;
  }
}

/** Writes one entry. A backend error is logged, never thrown. */
export function cachePut(
  ctx: CacheContext | undefined,
  key: string,
  value: unknown,
  ttl: number
): void {
  if (!store || ttl <= 0 || value === undefined) return;
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch (e) {
    console.error('Cache value not serializable', key, e);
    return;
  }
  const write = store.put(versioned(key), text, ttl).catch(e => {
    console.error('Cache write failed', key, e);
  });
  keepAlive(ctx, write);
}

/** Deletes one entry, for example a mapping found to be out of date. Errors are logged. */
export function cacheDelete(ctx: CacheContext | undefined, key: string): void {
  if (!store) return;
  const del = store.delete(versioned(key)).catch(e => {
    console.error('Cache delete failed', key, e);
  });
  keepAlive(ctx, del);
}

/**
 * Hands a background write to `waitUntil`. Some hosts' `waitUntil` throws when there's no
 * execution context (Hono's `c.executionCtx` getter does, outside Workers), so a failure here just
 * leaves the write running unattended.
 */
const keepAlive = (ctx: CacheContext | undefined, p: Promise<unknown>) => {
  try {
    ctx?.waitUntil?.(p);
  } catch {
    /* No execution context: the promise still runs, it just isn't kept alive past the response */
  }
};

/**
 * Returns the cached value for `policy.key`, or runs `loader` and caches what it returns.
 *
 * `null` and `undefined` results are never cached, since loaders use them for failures.
 * The cache never makes a request fail: a backend error just falls through to `loader`.
 */
export async function cached<T>(
  ctx: CacheContext | undefined,
  policy: CachePolicy<T>,
  loader: () => Promise<T>
): Promise<T> {
  if (!store || policy.ttl <= 0) {
    return loader();
  }

  const hit = await cacheGet<T>(policy.key);
  if (hit !== undefined) {
    console.log(`💾 Cache hit ${policy.key.slice(0, 120)}`);
    return hit;
  }

  const value = await loader();
  if (value !== null && value !== undefined && (policy.shouldCache?.(value) ?? true)) {
    cachePut(ctx, policy.key, value, policy.ttl);
  }
  return value;
}

/* ───────────────────────── Backends ───────────────────────── */

export type MemoryCacheStoreOptions = {
  /** Maximum number of entries. Default 2,000. */
  maxEntries?: number;
  /** Maximum total stored text, in characters. Default 32M (about 64 MB of UTF-16). */
  maxChars?: number;
};

/**
 * In-process LRU with per-entry expiry. Each process has its own copy, which suits a single
 * Node/Bun instance. Also used in tests.
 */
export function createMemoryCacheStore(options: MemoryCacheStoreOptions = {}): CacheStore & {
  readonly size: number;
  clear(): void;
} {
  const maxEntries = options.maxEntries ?? 2_000;
  const maxChars = options.maxChars ?? 32_000_000;
  const entries = new Map<string, { value: string; expiresAt: number }>();
  let totalChars = 0;

  const remove = (key: string) => {
    const existing = entries.get(key);
    if (existing) {
      totalChars -= existing.value.length;
      entries.delete(key);
    }
  };

  return {
    get size() {
      return entries.size;
    },
    clear() {
      entries.clear();
      totalChars = 0;
    },
    async get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        remove(key);
        return undefined;
      }
      /* Re-insert to mark as most recently used */
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    async put(key, value, ttlSeconds) {
      if (value.length > maxChars) return;
      remove(key);
      entries.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
      totalChars += value.length;
      /* Map iteration order is insertion order, so the first key is the least recently used */
      while (entries.size > maxEntries || totalChars > maxChars) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        remove(oldest);
      }
    },
    async delete(key) {
      remove(key);
    }
  };
}

export type CacheApiStoreOptions = {
  /**
   * Origin for the synthetic request URLs used as keys. It doesn't need to resolve. Change it to
   * keep two deployments that share a zone from reading each other's entries.
   */
  origin?: string;
};

/** Keys longer than this (after encoding) are replaced with a SHA-256 hash. */
const MAX_URL_KEY_LENGTH = 1024;
const EXPIRES_HEADER = 'x-atmosphere-expires';

const textEncoder = new TextEncoder();

const sha256Hex = async (input: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
};

/**
 * Backend for the Web Cache API. `getCache` runs on first use, not at construction, because
 * Workers only allow cache access inside a request.
 *
 * Expiry is enforced twice. `Cache-Control: max-age` lets Cloudflare evict entries on its own, and
 * an expiry header is checked on every read, because some Cache API implementations (Deno) ignore
 * `max-age`.
 */
export function createCacheApiStore(
  getCache: () => Cache | Promise<Cache>,
  options: CacheApiStoreOptions = {}
): CacheStore {
  const origin = (options.origin ?? 'https://atmosphere-cache.invalid').replace(/\/+$/, '');
  let cachePromise: Promise<Cache> | null = null;
  const resolveCache = () => {
    cachePromise ??= Promise.resolve(getCache()).catch(e => {
      cachePromise = null;
      throw e;
    });
    return cachePromise;
  };

  const toUrl = async (key: string): Promise<string> => {
    const encoded = encodeURIComponent(key);
    if (encoded.length <= MAX_URL_KEY_LENGTH) {
      return `${origin}/k/${encoded}`;
    }
    /* Keep the readable start of the key so entries are still easy to find when debugging */
    return `${origin}/h/${encodeURIComponent(key.slice(0, 64))}/${await sha256Hex(key)}`;
  };

  return {
    async get(key) {
      const cache = await resolveCache();
      const url = await toUrl(key);
      const response = await cache.match(url);
      if (!response) return undefined;
      const expires = Number(response.headers.get(EXPIRES_HEADER));
      if (Number.isFinite(expires) && expires > 0 && expires <= Date.now()) {
        await cache.delete(url);
        return undefined;
      }
      return response.text();
    },
    async put(key, value, ttlSeconds) {
      const cache = await resolveCache();
      const ttl = Math.max(1, Math.floor(ttlSeconds));
      await cache.put(
        await toUrl(key),
        new Response(value, {
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': `public, max-age=${ttl}`,
            [EXPIRES_HEADER]: String(Date.now() + ttl * 1000)
          }
        })
      );
    },
    async delete(key) {
      const cache = await resolveCache();
      await cache.delete(await toUrl(key));
    }
  };
}

type CacheStorageLike = CacheStorage & { default?: Cache };

/**
 * Picks a backend for the current runtime:
 * - `caches.default` exists (Cloudflare Workers, including `wrangler dev` and Miniflare): the Cache API
 * - `caches.open` exists (Deno, browsers): a named Cache API cache
 * - neither (Node, Bun): {@link createMemoryCacheStore}
 */
export function createDefaultCacheStore(
  options: CacheApiStoreOptions & MemoryCacheStoreOptions & { cacheName?: string } = {}
): CacheStore {
  const storage = (globalThis as { caches?: CacheStorageLike }).caches;
  if (storage?.default) {
    return createCacheApiStore(
      () => (globalThis as unknown as { caches: CacheStorageLike }).caches.default!,
      options
    );
  }
  if (typeof storage?.open === 'function') {
    return createCacheApiStore(() => storage.open(options.cacheName ?? 'atmosphere'), options);
  }
  return createMemoryCacheStore(options);
}
