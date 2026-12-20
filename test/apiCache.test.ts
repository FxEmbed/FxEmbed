import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  cached,
  cacheGet,
  cacheKey,
  cachePut,
  createCacheApiStore,
  createMemoryCacheStore,
  setAtmosphereCacheStore,
  stableStringify
} from '@fxembed/atmosphere/cache';
import { invalidateStaleScreenNameMapping } from '@fxembed/atmosphere/providers/twitter/profile';
import type { TwitterBuildHost } from '@fxembed/atmosphere/providers/twitter/build-host';
import { app } from '../src/worker';
import { botHeaders } from './helpers/data';
import harness from './helpers/harness';

/* The worker starts with caching off in tests (API_CACHE_ENABLED=false in test/helpers/env.ts).
   These tests swap in a fresh in-memory store each time. */
let store: ReturnType<typeof createMemoryCacheStore>;

beforeEach(() => {
  store = createMemoryCacheStore();
  setAtmosphereCacheStore(store);
});

afterEach(() => {
  setAtmosphereCacheStore(null);
});

/** Wraps the mocked X API and records which GraphQL operations reached it. */
const countingHarness = () => {
  const calls: string[] = [];
  const env = {
    ...harness,
    TwitterProxy: {
      fetch: async (request: string) => {
        const op = new URL(request).pathname.split('/').filter(Boolean).pop() ?? '';
        calls.push(op);
        return harness.TwitterProxy.fetch(request);
      }
    }
  };
  return { env, calls };
};

const apiGet = (path: string, env: object) =>
  app.request(
    new Request(`https://api.fxtwitter.com${path}`, { method: 'GET', headers: botHeaders }),
    undefined,
    env
  );

/* Cache writes are fire-and-forget; let them land before the next request */
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('cache primitives', () => {
  test('cacheKey encodes parts so separators cannot collide', () => {
    expect(cacheKey('a:b', 'c')).not.toEqual(cacheKey('a', 'b:c'));
    expect(cacheKey('x', undefined, null, 1, true)).toEqual('x:::1:true');
  });

  test('stableStringify ignores key order', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toEqual(
      stableStringify({ a: { c: 3, d: 2 }, b: 1 })
    );
  });

  test('cached runs the loader once, then serves copies from the cache', async () => {
    let loads = 0;
    const loader = async () => {
      loads++;
      return { value: 42 };
    };
    const first = await cached(undefined, { key: 'k', ttl: 60 }, loader);
    await flush();
    const second = await cached(undefined, { key: 'k', ttl: 60 }, loader);
    expect(loads).toBe(1);
    expect(second).toEqual(first);
    /* Each hit is a fresh parse, so mutating one result can't affect the next */
    second.value = 0;
    expect((await cached(undefined, { key: 'k', ttl: 60 }, loader)).value).toBe(42);
  });

  test('cached never stores null, or values rejected by shouldCache', async () => {
    let loads = 0;
    await cached(undefined, { key: 'n', ttl: 60 }, async () => {
      loads++;
      return null;
    });
    await cached(undefined, { key: 'n', ttl: 60 }, async () => {
      loads++;
      return null;
    });
    await cached(undefined, { key: 'e', ttl: 60, shouldCache: v => !v.error }, async () => {
      loads++;
      return { error: true };
    });
    await flush();
    expect(await cacheGet('e')).toBeUndefined();
    expect(loads).toBe(3);
  });

  test('cached goes straight to the loader when no store is set', async () => {
    setAtmosphereCacheStore(null);
    let loads = 0;
    await cached(undefined, { key: 'k', ttl: 60 }, async () => ++loads);
    await cached(undefined, { key: 'k', ttl: 60 }, async () => ++loads);
    expect(loads).toBe(2);
  });

  test('a failing store never fails the request', async () => {
    setAtmosphereCacheStore({
      get: async () => {
        throw new Error('boom');
      },
      put: async () => {
        throw new Error('boom');
      },
      delete: async () => {
        throw new Error('boom');
      }
    });
    expect(await cached(undefined, { key: 'k', ttl: 60 }, async () => 'ok')).toBe('ok');
  });

  test('memory store expires entries and evicts the least recently used', async () => {
    const mem = createMemoryCacheStore({ maxEntries: 2 });
    await mem.put('a', '1', 60);
    await mem.put('b', '2', 60);
    await mem.get('a'); // touch a, so b is now the oldest
    await mem.put('c', '3', 60);
    expect(await mem.get('b')).toBeUndefined();
    expect(await mem.get('a')).toBe('1');
    expect(await mem.get('c')).toBe('3');

    await mem.put('short', 'x', -1);
    expect(await mem.get('short')).toBeUndefined();
  });

  test('Cache API store round-trips through caches.default and honours its expiry header', async () => {
    const cache = (caches as unknown as { default: Cache }).default;
    const apiStore = createCacheApiStore(() => cache, {
      origin: 'https://atmosphere-test.invalid'
    });
    await apiStore.put('twitter:status:1', '{"ok":true}', 60);
    expect(await apiStore.get('twitter:status:1')).toBe('{"ok":true}');

    /* Long keys are hashed but still work */
    const longKey = 'twitter:gql:timeline:' + 'x'.repeat(2000);
    await apiStore.put(longKey, '"long"', 60);
    expect(await apiStore.get(longKey)).toBe('"long"');

    await apiStore.delete('twitter:status:1');
    expect(await apiStore.get('twitter:status:1')).toBeUndefined();

    /* An entry whose expiry header has passed is treated as a miss, even if the cache kept it */
    await cache.put(
      'https://atmosphere-test.invalid/k/expired',
      new Response('"stale"', {
        headers: { 'cache-control': 'max-age=60', 'x-atmosphere-expires': String(Date.now() - 1) }
      })
    );
    expect(await apiStore.get('expired')).toBeUndefined();
  });
});

describe('X/Twitter API caching', () => {
  test('status lookups are served from the cache on repeat', async () => {
    const { env, calls } = countingHarness();
    const first = await apiGet('/2/status/20', env);
    expect(first.status).toBe(200);
    const upstreamAfterFirst = calls.length;
    expect(upstreamAfterFirst).toBeGreaterThan(0);
    await flush();

    const second = await apiGet('/2/status/20', env);
    expect(second.status).toBe(200);
    expect(calls.length).toBe(upstreamAfterFirst);
    expect(await second.json()).toEqual(await first.json());
  });

  test('the API reuses a cached embed without another upstream lookup', async () => {
    const { env, calls } = countingHarness();
    const embed = await app.request(
      new Request('https://fxtwitter.com/jack/status/20', { headers: botHeaders }),
      undefined,
      env
    );
    expect(embed.status).toBe(200);
    expect(calls).toEqual(['TweetResultsByRestIds']);
    await flush();

    const response = await apiGet('/2/status/20', env);
    expect(await response.json()).toMatchObject({ status: { id: '20' } });
    expect(calls).toEqual(['TweetResultsByRestIds']);
  });

  test.each([
    ['the first recency page', '?ranking_mode=recency', 5],
    ['later recency pages', '?ranking_mode=recency&cursor=next-page', 60],
    ['the default ranking', '', 60]
  ])('conversations cache %s for the expected time', async (_name, query, ttl) => {
    const { env, calls } = countingHarness();
    const conversationLookups = () =>
      calls.filter(op => op === 'TweetDetail' || op === 'ConversationTimeline').length;
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      expect((await apiGet(`/2/conversation/20${query}`, env)).status).toBe(200);
      expect(conversationLookups()).toBe(1);
      await flush();

      clock.mockReturnValue(start + ttl * 1000 - 1);
      expect((await apiGet(`/2/conversation/20${query}`, env)).status).toBe(200);
      expect(conversationLookups()).toBe(1);

      clock.mockReturnValue(start + ttl * 1000);
      expect((await apiGet(`/2/conversation/20${query}`, env)).status).toBe(200);
      expect(conversationLookups()).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  test('profile timelines reuse the screen name → id mapping and the timeline page', async () => {
    const { env, calls } = countingHarness();
    const userLookups = () =>
      calls.filter(op => op === 'UserByScreenName' || op === 'UserResultByScreenName').length;

    expect((await apiGet('/2/profile/x/statuses', env)).status).toBe(200);
    expect(userLookups()).toBe(1);
    await flush();
    const upstreamAfterFirst = calls.length;

    /* Same page again: nothing reaches X */
    expect((await apiGet('/2/profile/x/statuses', env)).status).toBe(200);
    expect(calls.length).toBe(upstreamAfterFirst);

    /* A different page needs a new timeline request, but the handle (any case) is still resolved
       from the cache */
    expect((await apiGet('/2/profile/X/statuses?count=5', env)).status).toBe(200);
    expect(userLookups()).toBe(1);
    expect(calls.length).toBeGreaterThan(upstreamAfterFirst);
  });

  test('a profile lookup also stores the screen name → id mapping', async () => {
    const { env, calls } = countingHarness();
    expect((await apiGet('/2/profile/x', env)).status).toBe(200);
    await flush();
    const before = calls.length;
    expect((await apiGet('/2/profile/x/statuses', env)).status).toBe(200);
    const after = calls.slice(before);
    expect(after).not.toContain('UserByScreenName');
    expect(after).not.toContain('UserResultByScreenName');
  });

  test('missing accounts are not cached', async () => {
    const { env, calls } = countingHarness();
    await apiGet('/2/profile/nonexistentuser12345', env);
    await flush();
    const before = calls.length;
    await apiGet('/2/profile/nonexistentuser12345', env);
    expect(calls.length).toBeGreaterThan(before);
  });

  test('a stale screen name mapping is dropped when the account now has another handle', async () => {
    const host = { waitUntil: () => {} } as unknown as TwitterBuildHost;
    const key = cacheKey('twitter', 'userIdByScreenName', 'oldname');
    cachePut(undefined, key, '123', 60);
    await flush();

    /* Posts by a different account don't say anything about the mapping */
    invalidateStaleScreenNameMapping(host, 'OldName', '123', [{ id: '999', screen_name: 'other' }]);
    await flush();
    expect(await cacheGet(key)).toBe('123');

    /* Same id, same handle: still valid */
    invalidateStaleScreenNameMapping(host, 'OldName', '123', [
      { id: '123', screen_name: 'oldname' }
    ]);
    await flush();
    expect(await cacheGet(key)).toBe('123');

    /* Same id, different handle: renamed, so drop it */
    invalidateStaleScreenNameMapping(host, 'OldName', '123', [
      { id: '123', screen_name: 'newname' }
    ]);
    await flush();
    expect(await cacheGet(key)).toBeUndefined();
  });
});
