/**
 * x-client-transaction-id handling in the in-process Twitter account proxy: it is sent
 * on every request, generation failures fail open on most paths, and paths that
 * require it (SearchTimeline) are never sent without it.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  proxyTwitterRequest,
  resetTwitterAccountCooldowns
} from '../packages/atmosphere/src/providers/twitter/proxy/handler.js';
import { twitterFetch } from '../packages/atmosphere/src/providers/twitter/fetch.js';
import * as twitterRuntime from '../packages/atmosphere/src/providers/twitter-runtime.js';
import {
  getClientTransaction,
  resetClientTransactionCache
} from '../packages/atmosphere/src/providers/twitter/proxy/transaction/transaction.js';
import { HOME_URL, SYNTHETIC_XWEB_FIXTURES } from './helpers/syntheticXWeb';

const TWEET_PATH = '/graphql/abc/TweetResultByRestId?variables=%7B%7D';
const SEARCH_PATH = '/graphql/abc/SearchTimeline?variables=%7B%7D';
const GROK_PATH = '/2/grok/translation.json';

type ApiCall = { url: string; transactionId: string | null };

function serve(options: { xWeb: boolean; respond?: (request: Request) => Response }) {
  const apiCalls: ApiCall[] = [];
  let homeFetches = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const request = input instanceof Request ? input : new Request(input);
    const url = request.url;
    if (url.startsWith('https://api.x.com/')) {
      apiCalls.push({ url, transactionId: request.headers.get('x-client-transaction-id') });
      return options.respond?.(request) ?? Response.json({ data: { ok: true } });
    }
    // ClientTransaction.create(true) appends a cache-busting query to the home page URL
    const key = url.startsWith(HOME_URL) ? HOME_URL : url;
    if (key === HOME_URL) homeFetches++;
    const body = options.xWeb ? SYNTHETIC_XWEB_FIXTURES[key] : undefined;
    return body === undefined ? new Response('', { status: 404 }) : new Response(body);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { apiCalls, homeFetches: () => homeFetches };
}

const proxy = (path: string) =>
  proxyTwitterRequest(new Request(`https://proxy.invalid${path}`), {});

describe('proxy x-client-transaction-id', () => {
  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(twitterRuntime, 'getTwitterProxyRuntime').mockReturnValue({
      initCredentials: async () => {},
      hasBundledEncryptedCredentials: () => true,
      hasDecryptedCredentials: () => true,
      getRandomTwitterAccount: () => ({
        username: 'proxyaccount',
        authToken: 'auth',
        csrfToken: 'csrf'
      })
    });
    resetTwitterAccountCooldowns();
    resetClientTransactionCache();
    await caches.default.delete(HOME_URL);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test('generates complete transaction headers matching ClientTransaction across a second boundary', async () => {
    // Pin both inputs that vary per request so the entire header, including the hash, is deterministic.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_793_836_800_123);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const { apiCalls } = serve({ xWeb: true });
    const response = await proxy(TWEET_PATH);
    expect(response.status).toBe(200);
    clock.mockReturnValue(1_793_836_800_999);
    random.mockReturnValue(127 / 256);
    await proxy(SEARCH_PATH);
    clock.mockReturnValue(1_793_836_801_000);
    random.mockReturnValue(255 / 256);
    await proxy(SEARCH_PATH);

    const tx = await getClientTransaction();
    clock.mockReturnValue(1_793_836_800_123);
    random.mockReturnValue(0);
    const expected1 = await tx.generateTransactionId('GET', '/graphql/abc/TweetResultByRestId');
    clock.mockReturnValue(1_793_836_800_999);
    random.mockReturnValue(127 / 256);
    const expected2 = await tx.generateTransactionId('GET', '/graphql/abc/SearchTimeline');
    clock.mockReturnValue(1_793_836_801_000);
    random.mockReturnValue(255 / 256);
    const expected3 = await tx.generateTransactionId('GET', '/graphql/abc/SearchTimeline');

    const ids = apiCalls.map(call => call.transactionId);
    expect(ids).toEqual([expected1, expected2, expected3]);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) {
      expect(atob(id!).length).toBe(70);
    }
  });

  test('reuses the generator across requests instead of re-reading x.com/home', async () => {
    const { apiCalls, homeFetches } = serve({ xWeb: true });
    await proxy(TWEET_PATH);
    await proxy(TWEET_PATH);
    expect(homeFetches()).toBe(1);
    expect(apiCalls.every(c => c.transactionId)).toBe(true);
  });

  test('fails open on ordinary paths when the id cannot be generated', async () => {
    const { apiCalls, homeFetches } = serve({ xWeb: false });
    const response = await proxy(TWEET_PATH);
    expect(response.status).toBe(200);
    expect(apiCalls).toEqual([expect.objectContaining({ transactionId: null })]);

    // the failure is remembered briefly, so the next request doesn't retry x.com/home
    await proxy(TWEET_PATH);
    expect(homeFetches()).toBe(1);
    expect(apiCalls).toHaveLength(2);
  });

  test('never sends SearchTimeline without a transaction id', async () => {
    const { apiCalls, homeFetches } = serve({ xWeb: false });
    const response = await proxy(SEARCH_PATH);
    expect(response.status).toBe(502);
    expect(apiCalls).toHaveLength(0);
    // retries refresh the home page rather than honoring the failure backoff
    expect(homeFetches()).toBeGreaterThan(1);
  });

  test('sends SearchTimeline with a transaction id when generation works', async () => {
    const { apiCalls } = serve({ xWeb: true });
    const response = await proxy(SEARCH_PATH);
    expect(response.status).toBe(200);
    expect(apiCalls).toHaveLength(1);
    expect(apiCalls[0].transactionId).toBeTruthy();
  });

  test('a shared state hit for a required request preserves the failure backoff', async () => {
    serve({ xWeb: true });
    const tx = await getClientTransaction();
    serve({ xWeb: false });
    await expect(getClientTransaction({ refresh: true })).rejects.toThrow();
    const cached = await getClientTransaction({ ignoreBackoff: true });
    expect(cached.exportState()).toEqual(tx.exportState());
    await expect(getClientTransaction()).rejects.toThrow('recent failure');
  });

  const accounts = ['first', 'second'].map(username => ({
    username,
    authToken: username,
    csrfToken: 'csrf'
  }));
  const suspended = {
    username: 'suspended',
    authToken: 'suspended',
    csrfToken: 'csrf',
    suspended: true
  };

  function serveAccountQueue(...responses: Response[]) {
    twitterRuntime.getTwitterProxyRuntime().getShuffledTwitterAccounts = () => accounts;
    const order: string[] = [];
    serve({
      xWeb: false,
      respond(request) {
        order.push(request.headers.get('cookie')!.match(/auth_token=([^;]+)/)![1]);
        return responses.shift() ?? Response.json({ data: true });
      }
    });
    return order;
  }

  test('skips suspended accounts for Grok retries but keeps them available for reads', async () => {
    const order = serveAccountQueue(Response.json({}));
    twitterRuntime.getTwitterProxyRuntime().getShuffledTwitterAccounts = () => [
      suspended,
      accounts[0]!,
      suspended,
      { ...accounts[1]!, suspended: false }
    ];

    expect((await proxy(GROK_PATH)).status).toBe(200);
    expect((await proxy(TWEET_PATH)).status).toBe(200);
    expect(order).toEqual(['first', 'second', 'suspended']);
  });

  test('skips Grok without a random fallback when the entire queue is suspended', async () => {
    const rt = twitterRuntime.getTwitterProxyRuntime();
    rt.getShuffledTwitterAccounts = () => [suspended];
    const random = vi.spyOn(rt, 'getRandomTwitterAccount');
    const { apiCalls, homeFetches } = serve({ xWeb: false });

    expect((await proxy(GROK_PATH)).status).toBe(503);
    expect(random).not.toHaveBeenCalled();
    expect(apiCalls).toHaveLength(0);
    expect(homeFetches()).toBe(0);
  });

  test('also excludes suspended accounts when only random selection is available', async () => {
    const rt = twitterRuntime.getTwitterProxyRuntime();
    const random = vi.spyOn(rt, 'getRandomTwitterAccount').mockReturnValue(suspended);
    const { apiCalls } = serve({ xWeb: false });

    expect((await proxy(GROK_PATH)).status).toBe(503);
    expect(apiCalls).toHaveLength(0);
    expect((await proxy(TWEET_PATH)).status).toBe(200);

    random.mockReturnValueOnce(suspended).mockReturnValueOnce(accounts[0]!);
    expect((await proxy(GROK_PATH)).status).toBe(200);
    expect(apiCalls).toHaveLength(2);
  });

  test.each([{}, { errors: [{ code: 29 }] }])(
    'retries content failures without cooling down the account (%j)',
    async body => {
      const order = serveAccountQueue(Response.json(body));
      await proxy(TWEET_PATH);
      await proxy(TWEET_PATH);
      expect(order).toEqual(['first', 'second', 'first']);
    }
  );

  function tempSuspensionResponse(): Response {
    return Response.json({
      data: {},
      errors: [
        {
          code: 64,
          message: 'Your account is suspended and is not permitted to access this feature.'
        }
      ]
    });
  }

  function servePool(
    pool: { username: string; authToken: string; csrfToken: string; suspended?: boolean }[],
    ...responses: Response[]
  ) {
    twitterRuntime.getTwitterProxyRuntime().getShuffledTwitterAccounts = () => pool;
    const order: string[] = [];
    serve({
      xWeb: false,
      respond(request) {
        order.push(request.headers.get('cookie')!.match(/auth_token=([^;]+)/)![1]!);
        return responses.shift() ?? Response.json({ data: true });
      }
    });
    return order;
  }

  test.each([
    'TweetResultsByRestIds',
    'TweetDetail',
    'TweetResultByRestId',
    'TweetResultsByIdsQuery',
    'ConversationTimeline'
  ])(
    'embed %s tries active accounts first and can still fall back to suspended accounts',
    async operation => {
      const order = servePool([suspended, ...accounts], Response.json({}), Response.json({}));
      const url = 'https://api.x.com/graphql/abc/' + operation;
      const host = { credentialKey: 'key', t: (key: string) => key };
      await twitterFetch({ ...host, isStatusEmbed: true }, { url });
      expect(order).toEqual(['first', 'second', 'suspended']);
      await twitterFetch(host, { url });
      expect(order.at(-1)).toBe('suspended');
    }
  );

  test('random selection prefers active accounts for embeds and falls back when none are found', async () => {
    const order = servePool([]);
    const rt = twitterRuntime.getTwitterProxyRuntime();
    delete rt.getShuffledTwitterAccounts;
    vi.spyOn(rt, 'getRandomTwitterAccount')
      .mockReturnValueOnce(suspended)
      .mockReturnValueOnce(accounts[0]!)
      .mockReturnValue(suspended);
    const request = new Request('https://proxy.invalid' + TWEET_PATH);
    await proxyTwitterRequest(request, {}, { isStatusEmbed: true });
    await proxyTwitterRequest(request, {}, { isStatusEmbed: true });
    expect(order).toEqual(['first', 'suspended']);
  });

  test('embed priority leaves unrelated operations in shuffled order', async () => {
    const order = servePool([suspended, ...accounts]);
    await proxyTwitterRequest(
      new Request('https://proxy.invalid/graphql/abc/UserByScreenName'),
      {},
      { isStatusEmbed: true }
    );
    expect(order).toEqual(['suspended']);
  });

  test('rotates past a temporary suspension without alerting Discord when account is marked suspended', async () => {
    const webhook = 'https://discord.test/api/webhooks/temp-suspend';
    // `data` is present, so this must rotate because of the error rule rather than the
    // empty-body fallback, and the suspended account stays cooled down afterward.
    const order = servePool(
      [suspended, accounts[1]!],
      tempSuspensionResponse(),
      Response.json({ data: { ok: true } })
    );

    const response = await proxyTwitterRequest(new Request(`https://proxy.invalid${TWEET_PATH}`), {
      EXCEPTION_DISCORD_WEBHOOK: webhook
    });
    await proxy(TWEET_PATH);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { ok: true } });
    expect(order).toEqual(['suspended', 'second', 'second']);
    const webhookCalls = vi.mocked(fetch).mock.calls.filter(call => {
      const input = call[0];
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith(webhook);
    });
    expect(webhookCalls).toHaveLength(0);
  });

  test('alerts Discord on a temporary suspension when account is not marked suspended', async () => {
    const webhook = 'https://discord.test/api/webhooks/temp-suspend-unmarked';
    const order = serveAccountQueue(
      tempSuspensionResponse(),
      Response.json({ data: { ok: true } })
    );

    const response = await proxyTwitterRequest(new Request(`https://proxy.invalid${TWEET_PATH}`), {
      EXCEPTION_DISCORD_WEBHOOK: webhook
    });
    await proxy(TWEET_PATH);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { ok: true } });
    expect(order).toEqual(['first', 'second', 'second']);
    const webhookCalls = vi.mocked(fetch).mock.calls.filter(call => {
      const input = call[0];
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith(webhook);
    });
    expect(webhookCalls).toHaveLength(1);
  });

  test('still alerts Discord when rotating for other account errors', async () => {
    const webhook = 'https://discord.test/api/webhooks/account-error';
    const order = serveAccountQueue(
      Response.json({ errors: [{ code: 89, message: 'Invalid or expired token.' }] }),
      Response.json({ data: { ok: true } })
    );

    const response = await proxyTwitterRequest(new Request(`https://proxy.invalid${TWEET_PATH}`), {
      EXCEPTION_DISCORD_WEBHOOK: webhook
    });

    expect(response.status).toBe(200);
    expect(order).toEqual(['first', 'second']);
    const webhookCalls = vi.mocked(fetch).mock.calls.filter(call => {
      const input = call[0];
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith(webhook);
    });
    expect(webhookCalls).toHaveLength(1);
  });

  test.each([
    [401, 0],
    [403, 0],
    [429, 0],
    [200, 88],
    [200, 89]
  ])('deprioritizes account failures (HTTP %i, code %i)', async (status, code) => {
    const order = serveAccountQueue(Response.json({ errors: [{ code }] }, { status }));
    await proxy(TWEET_PATH);
    await proxy(TWEET_PATH);
    expect(order).toEqual(['first', 'second', 'second']);
  });

  test('tries the earliest reset first when all accounts are on cooldown', async () => {
    const order = serveAccountQueue(
      new Response('', {
        status: 429,
        headers: { 'x-rate-limit-reset': String(Math.floor(Date.now() / 1000) + 900) }
      }),
      new Response('', { status: 401 })
    );
    await proxy(TWEET_PATH);
    await proxy(TWEET_PATH);
    expect(order).toEqual(['first', 'second', 'first', 'second']);
  });
});
