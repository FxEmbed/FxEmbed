import { createExecutionContext } from 'cloudflare:test';
import { afterEach, expect, test, vi } from 'vitest';
import { fetchTweetDetail } from '@fxembed/atmosphere/providers/twitter/conversation';
import { encodeSnowcode } from '../src/helpers/snowcode';
import { app } from '../src/worker';
import { atmosphere } from '../src/realms/atmosphere/router';
import { botHeaders } from './helpers/data';
import harness from './helpers/harness';

const telegram = { 'User-Agent': 'TelegramBot (like TwitterBot)' };
const post = 'https://fxtwitter.com/jack/status/20';
const activity = 'https://fxtwitter.com/api/v1/statuses/' + encodeSnowcode({ i: '20' });

afterEach(() => vi.unstubAllGlobals());

function recordLookups(fail: string[] = []) {
  const calls: string[] = [];
  const TwitterProxy = {
    fetch: async (request: string) => {
      const operation = new URL(request).pathname.split('/').pop()!;
      calls.push(operation);
      if (fail.includes(operation)) return Response.json({ errors: [{ code: 88 }] });
      return harness.TwitterProxy.fetch(request);
    }
  };
  return { calls, TwitterProxy };
}

test.each([
  [post, botHeaders, 'TweetResultsByRestIds'],
  [activity, botHeaders, 'TweetResultsByRestIds'],
  [post, telegram, 'TweetDetail']
] as const)('embed %s with %j starts with %s', async (url, headers, method) => {
  const { calls, TwitterProxy } = recordLookups();
  const response = await app.request(new Request(url, { headers }), undefined, { TwitterProxy });
  expect(response.status).toBe(200);
  expect(calls).toEqual([method]);
});

test.each([
  [botHeaders, 'TweetResultsByRestIds', 'TweetResultByRestId'],
  [telegram, 'TweetDetail', 'ConversationTimeline']
] as const)('embed with %j falls back from %s to %s', async (headers, method, fallback) => {
  const { calls, TwitterProxy } = recordLookups([method]);
  const response = await app.request(new Request(post, { headers }), undefined, { TwitterProxy });
  expect(response.status).toBe(200);
  expect(calls).toEqual([method, fallback]);
});

test('embed thread pagination also falls back on an error-only response', async () => {
  const { calls, TwitterProxy } = recordLookups(['TweetDetail']);
  const page = await fetchTweetDetail(
    { isStatusEmbed: true, twitterProxy: TwitterProxy, t: key => key },
    '20',
    'next-page'
  );
  expect(calls).toEqual(['TweetDetail', 'ConversationTimeline']);
  expect(page.data?.threaded_conversation_with_injections_v2?.instructions.length).toBeGreaterThan(
    0
  );
});

const single = ['TweetResultByRestId', 'TweetResultsByIdsQuery', 'ConversationTimeline'];
const thread = ['ConversationTimeline', 'TweetResultByRestId', 'TweetResultsByIdsQuery'];

test.each([
  ['api.fxtwitter.com/status/20', single],
  ['localhost/api/status/20', single],
  ['api.fxtwitter.com/2/status/20', single],
  ['api.atmosphere.tools/2/twitter/status/20', single],
  ['api.fxtwitter.com/2/thread/20', thread],
  ['api.fxtwitter.com/2/conversation/20?cursor=next-page', ['ConversationTimeline']]
] as const)('API %s exhausts only shared methods', async (path, expected) => {
  // The singular query can also retry as a guest.
  vi.stubGlobal('caches', undefined);
  vi.stubGlobal('fetch', async () => Response.json({ errors: [{ code: 88 }] }));
  const { calls, TwitterProxy } = recordLookups(single);
  const router = path.startsWith('api.atmosphere.tools/') ? atmosphere : app;
  await router.request(
    new Request('https://' + path, { headers: botHeaders }),
    undefined,
    { TwitterProxy },
    createExecutionContext()
  );
  expect(calls).toEqual(expected);
});
