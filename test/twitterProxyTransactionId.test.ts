/**
 * x-client-transaction-id handling in the in-process Twitter account proxy: it is sent
 * on every request, generation failures fail open on most paths, and paths that
 * require it (SearchTimeline) are never sent without it.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { proxyTwitterRequest } from '../packages/atmosphere/src/providers/twitter/proxy/handler.js';
import { setTwitterProxyRuntime } from '../packages/atmosphere/src/providers/twitter-runtime.js';
import { resetClientTransactionCache } from '../packages/atmosphere/src/providers/twitter/proxy/transaction/transaction.js';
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

type ApiCall = { url: string; transactionId: string | null };

function serve(options: { xWeb: boolean }) {
  const apiCalls: ApiCall[] = [];
  let homeFetches = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const request = input instanceof Request ? input : new Request(input);
    const url = request.url;
    if (url.startsWith('https://api.x.com/')) {
      apiCalls.push({ url, transactionId: request.headers.get('x-client-transaction-id') });
      return Response.json({ data: { ok: true } });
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
    setTwitterProxyRuntime({
      initCredentials: async () => {},
      hasBundledEncryptedCredentials: () => true,
      hasDecryptedCredentials: () => true,
      getRandomTwitterAccount: () => ({
        username: 'proxyaccount',
        authToken: 'auth',
        csrfToken: 'csrf'
      })
    });
    resetClientTransactionCache();
    await caches.default.delete(HOME_URL);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test('sends a transaction id on ordinary paths', async () => {
    const { apiCalls } = serve({ xWeb: true });
    const response = await proxy(TWEET_PATH);
    expect(response.status).toBe(200);
    expect(apiCalls).toHaveLength(1);
    expect(atob(apiCalls[0].transactionId ?? '').length).toBe(70);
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
});
