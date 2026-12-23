import { beforeAll, expect, test } from 'vitest';
import { load } from 'cheerio/slim';
import i18next from 'i18next';
import icu from 'i18next-icu';
import translationResources from '../i18n/resources';
import { renderInstantView } from '../src/render/instantview';
import { resolveStatusOgTitle } from '../src/embed/status';
import type { APITwitterStatus } from '../src/realms/api/schemas';
import '../src/strings';

beforeAll(async () => {
  await i18next.use(icu).init({
    lng: 'en',
    resources: translationResources,
    fallbackLng: 'en'
  });
});

const status = {
  type: 'status',
  provider: 'twitter',
  id: '2125852583998742662',
  url: 'https://x.com/yifanxu_ephai/status/2125852583998742662',
  text: 'Agent 大部分时间在思考。文章链接 https://x.com/i/article/2125849692084797440',
  created_at: '2026-11-27T01:12:00.000Z',
  created_timestamp: 1795741920,
  likes: 173,
  reposts: 18,
  quotes: 0,
  replies: 25,
  author: {
    id: '1',
    name: 'Yifan Xu',
    screen_name: 'yifanxu_ephai',
    url: 'https://x.com/yifanxu_ephai',
    avatar_url: 'https://pbs.twimg.com/profile_images/1/avatar.jpg',
    description: 'bio',
    location: 'Toronto',
    website: { url: 'https://github.com/Ephemeral-AI-Lab/layerfs', display_url: 'github.com/...' },
    joined: '2020-01-01T00:00:00.000Z',
    following: 3353,
    followers: 7640,
    statuses: 5235
  },
  media: { all: [] },
  raw_text: { text: '', display_text_range: [0, 0], facets: [] },
  lang: 'zh',
  possibly_sensitive: false,
  replying_to: null,
  source: null,
  embed_card: 'summary_large_image',
  is_note_tweet: false,
  community_note: null,
  reposted_by: null,
  article: {
    id: '2125849692084797440',
    title: 'Sandbox 的未来是 Serverless，而卡住它的是文件系统',
    preview_text: 'preview',
    created_at: '2026-11-27T00:00:00.000Z',
    cover_media: {
      media_info: {
        __typename: 'ApiImage',
        original_img_url: 'https://pbs.twimg.com/media/cover.png'
      }
    },
    content: {
      blocks: [
        {
          key: 'article-body',
          data: {},
          entityRanges: [],
          inlineStyleRanges: [],
          text: 'article body',
          type: 'unstyled'
        }
      ],
      entityMap: []
    },
    media_entities: []
  }
} as unknown as APITwitterStatus;

test('article Instant View uses the article title and omits the author heading and tweet chrome', () => {
  const { text } = renderInstantView({
    context: new Request('https://fxtwitter.com/yifanxu_ephai/status/2125852583998742662') as never,
    status,
    thread: { thread: [status], author: status.author } as never,
    userAgent: 'TelegramBot (like TwitterBot)',
    targetLanguage: 'en'
  });

  expect(text).toContain('<h1>Sandbox 的未来是 Serverless，而卡住它的是文件系统</h1>');
  expect(text).not.toContain('<h2>Yifan Xu (@yifanxu_ephai)</h2>');
  expect(text).toContain('<p>article body</p>');
  expect(text).not.toContain('Agent 大部分时间在思考');
  expect(text).not.toContain('About author');
  expect(text).not.toContain('<sub>');
});

test('article statuses use the article title for Telegram OG metadata', () => {
  expect(resolveStatusOgTitle(status, true, 'Yifan Xu (@yifanxu_ephai)')).toBe(
    'Sandbox 的未来是 Serverless，而卡住它的是文件系统'
  );
  expect(resolveStatusOgTitle(status, false, 'Yifan Xu (@yifanxu_ephai)')).toBe(
    'Yifan Xu (@yifanxu_ephai)'
  );
});

test('an empty article title falls back to the author heading and OG label', () => {
  const emptyTitle = {
    ...status,
    article: { ...status.article!, title: '' }
  } as APITwitterStatus;

  expect(resolveStatusOgTitle(emptyTitle, true, 'Yifan Xu (@yifanxu_ephai)')).toBe(
    'Yifan Xu (@yifanxu_ephai)'
  );

  const { text } = renderInstantView({
    context: new Request('https://fxtwitter.com/yifanxu_ephai/status/2125852583998742662') as never,
    status: emptyTitle,
    thread: { thread: [emptyTitle], author: emptyTitle.author } as never,
    userAgent: 'TelegramBot (like TwitterBot)',
    targetLanguage: 'en'
  });

  expect(text).toContain('<h1>Yifan Xu (@yifanxu_ephai)</h1>');
  expect(text).not.toContain('<h2>Yifan Xu (@yifanxu_ephai)</h2>');
});

test('article Instant View links point at their destinations, adding https to bare domains', () => {
  const text = 'Visit LateCheckout.Agency or https://example.org/a?b=1 or not a link';
  const linked = {
    ...status,
    article: {
      ...status.article!,
      content: {
        blocks: [
          {
            key: 'links',
            data: {
              urls: [
                { fromIndex: 6, toIndex: 25, text: 'LateCheckout.Agency' },
                { fromIndex: 29, toIndex: 53, text: 'https://example.org/a?b=1' }
              ]
            },
            entityRanges: [],
            inlineStyleRanges: [],
            text,
            type: 'unstyled'
          }
        ],
        entityMap: []
      }
    }
  } as APITwitterStatus;

  const { text: html } = renderInstantView({
    context: new Request('https://fxtwitter.com/yifanxu_ephai/status/2125852583998742662') as never,
    status: linked,
    thread: { thread: [linked], author: linked.author } as never,
    userAgent: 'TelegramBot (like TwitterBot)',
    targetLanguage: 'en'
  });

  expect(html).toContain('href="https://LateCheckout.Agency"');
  expect(html).toContain('href="https://example.org/a?b=1"');
  expect(html).not.toContain('/2/hit');
});

test('Instant View preserves the author website URL when its HTML is parsed', () => {
  const websiteUrl = 'https://example.org/?label=R&amp;D';
  const post: APITwitterStatus = {
    ...status,
    article: undefined,
    author: {
      ...status.author,
      website: { url: websiteUrl, display_url: 'Author website' }
    }
  };
  const { text } = renderInstantView({
    context: new Request('https://fxtwitter.com/yifanxu_ephai/status/2125852583998742662') as never,
    status: post,
    thread: { thread: [post], author: post.author } as never,
    userAgent: 'TelegramBot (like TwitterBot)',
    targetLanguage: 'en'
  });

  const page = load(text);
  expect(page('a[rel="nofollow"]').attr('href')).toBe(websiteUrl);
});
