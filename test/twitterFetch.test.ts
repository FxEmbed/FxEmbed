import { afterEach, expect, test, vi } from 'vitest';
import { twitterFetch } from '../packages/atmosphere/src/providers/twitter/fetch.js';
import * as twitterRuntime from '../packages/atmosphere/src/providers/twitter-runtime.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each([false, true])(
  'uses guest authentication when the bundle has no Twitter accounts (cached token: %s)',
  async cached => {
    vi.spyOn(twitterRuntime, 'getTwitterProxyRuntime').mockReturnValue({
      initCredentials: async () => {},
      hasBundledEncryptedCredentials: () => true,
      hasDecryptedCredentials: () => false,
      getRandomTwitterAccount: () => {
        throw new Error('No Twitter accounts');
      }
    });

    const activation = () => Response.json({ guest_token: '12345' });
    vi.stubGlobal('caches', cached ? { default: { match: activation } } : undefined);
    const requests: Request[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.url.endsWith('/guest/activate.json')) return activation();
      return Response.json({ data: true });
    });

    const url = 'https://api.x.com/graphql/abc/TweetResultByRestId';
    await twitterFetch({ credentialKey: 'key', t: key => key }, { url });

    expect(requests).toHaveLength(cached ? 1 : 2);
    const lookup = requests[requests.length - 1]!;
    expect(lookup.url).toBe(url);
    expect(lookup.headers.get('x-guest-token')).toBe('12345');
    expect(lookup.headers.get('cookie')).toContain('guest_id=v1%3A12345');
    const csrf = lookup.headers.get('x-csrf-token');
    expect(csrf).toBeTruthy();
    expect(lookup.headers.get('cookie')).toContain(`ct0=${csrf}`);
    expect(lookup.headers.has('x-twitter-auth-type')).toBe(false);
  }
);

test('looks up the guest token in the real Workers cache', async () => {
  const requests: Request[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    return Response.json(
      request.url.endsWith('/guest/activate.json') ? { guest_token: '12345' } : { data: true }
    );
  });

  const url = 'https://api.x.com/graphql/abc/TweetResultByRestId';
  await expect(twitterFetch({ t: key => key }, { url })).resolves.toEqual({ data: true });

  expect(requests).toHaveLength(2);
  expect(requests[1]!.headers.get('x-guest-token')).toBe('12345');
});
