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
import * as twitterRuntime from '../packages/atmosphere/src/providers/twitter-runtime.js';
import {
  getClientTransaction,
  resetClientTransactionCache
} from '../packages/atmosphere/src/providers/twitter/proxy/transaction/transaction.js';
import homeHtml from './fixtures/xweb/home.html?raw';
import currentEntryJs from './fixtures/xweb/entry-client-logged-out-DoPLEsOO.js?raw';
import middlewareChunk from './fixtures/xweb/DY5yQU7B.trimmed.js?raw';
import registryChunk from './fixtures/xweb/DFhr1Vbc.trimmed.js?raw';
import generatorChunk from './fixtures/xweb/BmFofgsP.js?raw';

const HOME_URL = 'https://x.com/home';
const XWEB_BASE = 'https://abs.twimg.com/x-web/x-web/';
const ASSET = (name: string) => `${XWEB_BASE}assets/${name}`;

const X_WEB_FIXTURES: Record<string, string> = {
  [HOME_URL]: homeHtml,
  [`${XWEB_BASE}entry-client-logged-out-DoPLEsOO.js`]: currentEntryJs,
  [ASSET('DY5yQU7B.js')]: middlewareChunk,
  [ASSET('DFhr1Vbc.js')]: registryChunk,
  [ASSET('BmFofgsP.js')]: generatorChunk
};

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
    const body = options.xWeb ? X_WEB_FIXTURES[key] : undefined;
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

  test('matches main’s complete transaction headers across a second boundary', async () => {
    // Recorded from main (624ddb93) with the saved x-web fixtures. Pin both inputs
    // that vary per request so the entire header, including the hash, is comparable.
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

    expect(apiCalls.map(call => call.transactionId)).toEqual([
      'AEu3507Ik7YcOIK603uDlrlXOtyeSbRjB2uAnx/1Fjcr+pi0i9aVC1zSGcC4rtxZkJBjnAZ+bkjwecVK23r1W5V0oQoYAw',
      'fzTImDG37MljR/3FrAT86cYoRaPhNssceBT/4GCKaUhUhefL9KnqdCOtZr/H0aMm7+8c43k3WmdgalXMPtWJe3G6ttDrfA',
      '/7RIGLE3bEnjx31FLIR8aUaoxSNhtkuc+JR/YOAK6cjUBWdLdClq9KMt5j9HUSOmb26cY/n1Fp0b4dJ12Cb65uXfFTzg/A'
    ]);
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

  test('still uses a suspended account before five temporary suspensions', async () => {
    const order = servePool(
      [
        { username: 'a', authToken: 'a', csrfToken: 'csrf' },
        { username: 'b', authToken: 'b', csrfToken: 'csrf' },
        { username: 'c', authToken: 'c', csrfToken: 'csrf' },
        { username: 'd', authToken: 'd', csrfToken: 'csrf' },
        { username: 's', authToken: 's', csrfToken: 'csrf', suspended: true }
      ],
      tempSuspensionResponse(),
      tempSuspensionResponse(),
      tempSuspensionResponse(),
      tempSuspensionResponse(),
      Response.json({ data: { ok: true } })
    );

    expect((await proxy(TWEET_PATH)).status).toBe(200);
    expect(order).toEqual(['a', 'b', 'c', 'd', 's']);
  });

  test('after five temporary suspensions, skips accounts marked suspended', async () => {
    const order = servePool(
      [
        { username: 's1', authToken: 's1', csrfToken: 'csrf', suspended: true },
        { username: 's2', authToken: 's2', csrfToken: 'csrf', suspended: true },
        { username: 'ok1', authToken: 'ok1', csrfToken: 'csrf' },
        { username: 's3', authToken: 's3', csrfToken: 'csrf', suspended: true },
        { username: 'ok2', authToken: 'ok2', csrfToken: 'csrf' },
        { username: 's4', authToken: 's4', csrfToken: 'csrf', suspended: true },
        { username: 'good', authToken: 'good', csrfToken: 'csrf' }
      ],
      tempSuspensionResponse(),
      tempSuspensionResponse(),
      tempSuspensionResponse(),
      tempSuspensionResponse(),
      tempSuspensionResponse()
    );

    expect((await proxy(TWEET_PATH)).status).toBe(200);
    expect(order).toEqual(['s1', 's2', 'ok1', 's3', 'ok2', 'good']);
  });

  test('returns 503 when five temporary suspensions leave only suspended accounts', async () => {
    const order = servePool(
      ['s1', 's2', 's3', 's4', 's5', 's6'].map(username => ({
        username,
        authToken: username,
        csrfToken: 'csrf',
        suspended: true
      })),
      tempSuspensionResponse(),
      tempSuspensionResponse(),
      tempSuspensionResponse(),
      tempSuspensionResponse(),
      tempSuspensionResponse(),
      tempSuspensionResponse()
    );

    expect((await proxy(TWEET_PATH)).status).toBe(503);
    expect(order).toEqual(['s1', 's2', 's3', 's4', 's5']);
  });

  test('after five temporary suspensions, random selection skips suspended accounts', async () => {
    const rt = twitterRuntime.getTwitterProxyRuntime();
    const suspendedAccount = {
      username: 's',
      authToken: 's',
      csrfToken: 'csrf',
      suspended: true
    };
    const good = { username: 'good', authToken: 'good', csrfToken: 'csrf' };
    const picks = [
      { ...suspendedAccount, username: 's1', authToken: 's1' },
      { ...suspendedAccount, username: 's2', authToken: 's2' },
      { ...suspendedAccount, username: 's3', authToken: 's3' },
      { ...suspendedAccount, username: 's4', authToken: 's4' },
      { ...suspendedAccount, username: 's5', authToken: 's5' },
      suspendedAccount,
      good
    ];
    rt.getRandomTwitterAccount = () => picks.shift() ?? good;
    const order: string[] = [];
    serve({
      xWeb: false,
      respond(request) {
        const token = request.headers.get('cookie')!.match(/auth_token=([^;]+)/)![1]!;
        order.push(token);
        return token === 'good' ? Response.json({ data: { ok: true } }) : tempSuspensionResponse();
      }
    });

    expect((await proxy(TWEET_PATH)).status).toBe(200);
    expect(order).toEqual(['s1', 's2', 's3', 's4', 's5', 'good']);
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
