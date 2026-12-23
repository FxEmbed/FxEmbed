import { test, expect } from 'vitest';
import type { APITwitterStatus } from '../src/realms/api/schemas';
import type { SocialConversation, SocialThread } from '../src/types/apiStatus';
import { app } from '../src/worker';
import { botHeaders, twitterBaseUrl } from './helpers/data';
import harness from './helpers/harness';
import replyPage from './mocks/TweetDetail/20.cursor.json';
import tweetMock from './mocks/TweetResultByRestId/1848831595014459513.json';

/** Legacy `/status/:id` JSON envelope (global `TweetAPIResponse` is not a module export). */
type TweetAPIEnvelope = {
  code: number;
  message: string;
  tweet?: APITwitterStatus;
};

test('API fetch basic Status', async () => {
  const result = await app.request(
    new Request('https://api.fxtwitter.com/status/20', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const response = (await result.json()) as TweetAPIEnvelope;
  expect(response).toBeTruthy();
  expect(response.code).toEqual(200);
  expect(response.message).toEqual('OK');

  const status = response.tweet!;
  expect(status).toBeTruthy();
  expect(status.url).toEqual(`${twitterBaseUrl}/jack/status/20`);
  expect(status.id).toEqual('20');
  expect(status.text).toEqual('just setting up my twttr');
  expect(status.author.screen_name?.toLowerCase()).toEqual('jack');
  expect(status.author.id).toEqual('12');
  expect(status.author.name).toBeTruthy();
  expect(status.author.avatar_url).toBeTruthy();
  expect(status.author.banner_url).toBeTruthy();
  // The reply count now returns 0 as of some time between Sep 17-19 2024 from guest API. No idea why.
  // expect(status.replies).toBeGreaterThan(0);
  // @ts-expect-error retweets only in legacy API
  expect(status.retweets).toBeGreaterThan(0);
  expect(status.likes).toBeGreaterThan(0);
  expect(status.bookmarks).toBeGreaterThan(0);
  expect(status.quotes).toEqual(2886);
  // @ts-expect-error twitter_card only in legacy API
  expect(status.twitter_card).toEqual('tweet');
  expect(status.created_at).toEqual('Tue Mar 21 20:50:14 +0000 2006');
  expect(status.created_timestamp).toEqual(1142974214);
  expect(status.lang).toEqual('en');
  expect(status.replying_to).toBeNull();
});

test('API fetch Status with community', async () => {
  const result = await app.request(
    new Request('https://api.fxtwitter.com/status/1964084223871971826', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const response = (await result.json()) as TweetAPIEnvelope;
  expect(response).toBeTruthy();
  expect(response.code).toEqual(200);
  expect(response.message).toEqual('OK');

  const status = response.tweet!;
  expect(status).toBeTruthy();
  expect(status.id).toEqual('1964084223871971826');
  expect(status.quotes).toEqual(33);

  expect(status.community).toBeTruthy();
  const community = status.community!;
  expect(community.id).toEqual('1506777270324764673');
  expect(community.name).toEqual('Fox Twitter');
  expect(community.description).toEqual('Fox superiority');
  expect(community.created_at).toEqual(new Date(1648078670474).toISOString());
  expect(community.search_tags).toEqual([]);
  expect(community.is_nsfw).toEqual(false);
  expect(community.topic).toEqual('Animals');
  expect(community.join_policy).toEqual('Open');
  expect(community.invites_policy).toEqual('MemberInvitesAllowed');
  expect(community.is_pinned).toEqual(false);

  expect(community.admin).toBeTruthy();
  expect(community.admin?.id).toEqual('1194627934495092736');
  expect(community.admin?.screen_name?.toLowerCase()).toEqual('shreddyfox');

  expect(community.creator).toBeTruthy();
  expect(community.creator?.id).toEqual('1194627934495092736');
  expect(community.creator?.screen_name?.toLowerCase()).toEqual('shreddyfox');
});

test('API v2 /2/status includes quote count', async () => {
  const result = await app.request(
    new Request('https://api.fxtwitter.com/2/status/20', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const body = (await result.json()) as SocialThread;
  expect(body.code).toEqual(200);
  expect(body.status?.quotes).toEqual(2886);
});

const taggedPhotoHarness = {
  TwitterProxy: {
    fetch: async (request: string) => {
      if (!new URL(request).pathname.endsWith('/TweetResultByRestId')) {
        return harness.TwitterProxy.fetch(request);
      }

      const mock = structuredClone(tweetMock);
      mock.data.tweetResult.result.rest_id = '991020';
      mock.data.tweetResult.result.legacy.id_str = '991020';
      mock.data.tweetResult.result.legacy.conversation_id_str = '991020';
      const [tagged] = mock.data.tweetResult.result.legacy.extended_entities.media;
      Object.assign(tagged.features, {
        all: {
          tags: [{ name: 'Fake Person', screen_name: 'fake_person', type: 'user', user_id: '111' }]
        }
      });

      return Response.json(mock);
    }
  }
};

test.each([
  ['v1', '/status/991020', 'tweet'],
  ['v2', '/2/status/991020', 'status']
] as const)('API %s exposes tagged_users on tagged photos only', async (_version, path, key) => {
  const result = await app.request(
    new Request(`https://api.fxtwitter.com${path}`, { headers: botHeaders }),
    undefined,
    taggedPhotoHarness
  );
  expect(result.status).toEqual(200);
  const { media } = ((await result.json()) as Record<typeof key, APITwitterStatus>)[key];

  const expected = [{ id: '111', name: 'Fake Person', screen_name: 'fake_person' }];
  for (const photos of [media.all, media.photos]) {
    expect(photos).toHaveLength(3);
    expect(photos![0]).toHaveProperty('tagged_users', expected);
    expect(photos![1]).not.toHaveProperty('tagged_users');
    expect(photos![2]).not.toHaveProperty('tagged_users');
  }
});

test('API v2 /2/status rejects non-numeric id with 400', async () => {
  const result = await app.request(
    new Request('https://api.fxtwitter.com/2/status/abc', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(400);
  const body = (await result.json()) as { code?: number; message?: string };
  expect(body.code).toEqual(400);
  expect(typeof body.message).toBe('string');
  expect(body.message?.length).toBeGreaterThan(0);
});

test('API v2 /2/thread includes quote count on focal status', async () => {
  const result = await app.request(
    new Request('https://api.fxtwitter.com/2/thread/20', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const body = (await result.json()) as SocialThread;
  expect(body.code).toEqual(200);
  expect(body.status?.quotes).toEqual(2886);
});

test('API v2 /2/conversation returns the next replies for a cursor', async () => {
  // A reply page from TweetDetail does not repeat the focal tweet (#2087)
  const result = await app.request(
    new Request('https://api.fxtwitter.com/2/conversation/20?cursor=next-page', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const body = (await result.json()) as SocialConversation;
  expect(body.code).toEqual(200);
  expect(body.status?.id).toEqual('20');
  expect(body.thread?.map(status => status.id)).toEqual(['20']);
  expect(body.replies?.map(status => status.id)).toEqual(['21']);
  expect(body.cursor?.bottom).toEqual('next-page-cursor');
});

test('API v2 /2/conversation preserves ranked order when the first reply needs article enrichment', async () => {
  const page = structuredClone(replyPage);
  const [module] = page.data.threaded_conversation_with_injections_v2.instructions[0].entries;
  const items = module.content.items!;
  const second = structuredClone(items[0]);
  const tweet = second.item.itemContent.tweet_results.result;
  second.entryId = 'conversationthread-21-tweet-22';
  tweet.rest_id = tweet.legacy.id_str = '22';
  items.push(second);
  Object.assign(items[0].item.itemContent.tweet_results.result, {
    article: { article_results: { result: { title: 'First reply' } } }
  });

  const operations: string[] = [];
  const result = await app.request(
    new Request('https://api.fxtwitter.com/2/conversation/20?cursor=ranked', {
      headers: botHeaders
    }),
    undefined,
    {
      TwitterProxy: {
        fetch: async (request: string) => {
          const url = new URL(request);
          operations.push(url.pathname.split('/').pop()!);
          if (url.pathname.endsWith('/ConversationTimeline')) {
            return Response.json(page);
          }
          if (
            url.pathname.endsWith('/TweetResultByRestId') &&
            JSON.parse(url.searchParams.get('variables')!).tweetId === '21'
          ) {
            const result = {
              ...items[0].item.itemContent.tweet_results.result,
              article: {
                article_results: {
                  result: {
                    title: 'First reply',
                    content_state: { blocks: [{ text: 'Full reply' }] }
                  }
                }
              }
            };
            return Response.json({ data: { tweetResult: { result } } });
          }
          return harness.TwitterProxy.fetch(request);
        }
      }
    }
  );
  const body = (await result.json()) as SocialConversation;
  expect(operations).toEqual([
    'ConversationTimeline',
    'TweetResultByRestId',
    'TweetResultByRestId'
  ]);
  expect(body.replies?.[0]).toMatchObject({
    article: { content: { blocks: [{ text: 'Full reply' }] } }
  });
  expect(body.replies?.map(reply => reply.id)).toEqual(['21', '22']);
});

test('API v2 /2/conversation keeps a cursor page when the focal lookup fails', async () => {
  // 991500 is suspended, so only the reply page is available
  const result = await app.request(
    new Request('https://api.fxtwitter.com/2/conversation/991500?cursor=next-page', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const body = (await result.json()) as SocialConversation;
  expect(body.code).toEqual(200);
  expect(body.status).toBeNull();
  expect(body.thread).toEqual([]);
  expect(body.replies?.map(status => status.id)).toEqual(['21']);
  expect(body.cursor?.bottom).toEqual('next-page-cursor');
});

test('API v2 /2/conversation includes quote count on focal status', async () => {
  const result = await app.request(
    new Request('https://api.fxtwitter.com/2/conversation/20', {
      method: 'GET',
      headers: botHeaders
    }),
    undefined,
    harness
  );
  expect(result.status).toEqual(200);
  const body = (await result.json()) as SocialConversation;
  expect(body.code).toEqual(200);
  expect(body.status?.quotes).toEqual(2886);
});
