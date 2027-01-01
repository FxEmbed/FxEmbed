/**
 * MCP tool catalog for the FxTwitter API (X/Twitter).
 *
 * Each tool maps onto one FxTwitter API v2 route: arguments mirror the route's path and query
 * parameters, and the result is the API's JSON response. Paths start with `/2/…` because they are
 * resolved against the in-process `api` app.
 */

import { z } from 'zod';
import {
  PUBLIC_EXPLORE_TIMELINE_KINDS,
  type PublicExploreTimelineKind
} from '@fxembed/atmosphere/providers/twitter/trends';
import { defineTool, type McpTool } from '../tools';

const postId = z
  .string()
  .regex(/^\d+$/, 'must be a numeric X/Twitter post ID')
  .describe('Numeric X/Twitter post (tweet) ID, e.g. "20"');

const handle = z
  .string()
  .min(1)
  .describe('X/Twitter username without "@" (e.g. "X"), or numeric user id as "id:783214"');

const pageCount = (max: number, fallback: number) =>
  z.number().int().min(1).max(max).optional().describe(`Page size (1-${max}, default ${fallback})`);

const cursor = z
  .string()
  .optional()
  .describe('Opaque pagination cursor returned by the previous response');

const lang = z
  .string()
  .optional()
  .describe('Target language (ISO 639-1, e.g. "en" or "zh-cn") for inline X translations');

const aboutAccount = z
  .boolean()
  .optional()
  .describe('Include account metadata (about_account) on the author when available');

const captions = z
  .boolean()
  .optional()
  .describe('Include video caption tracks (WebVTT, uploaded or automatic) when available');

export const twitterTools: McpTool[] = [
  defineTool({
    name: 'get_post',
    title: 'Get X/Twitter post',
    description:
      'Fetch one X/Twitter post by its numeric ID: author, text, media, poll, quote/reply context, and metrics.',
    path: '/2/status/{id}',
    input: z.object({
      id: postId,
      lang,
      captions,
      about_account: aboutAccount
    })
  }),
  defineTool({
    name: 'get_post_reposts',
    title: 'List post reposts',
    description: 'List the accounts that reposted an X/Twitter post (paginated).',
    path: '/2/status/{id}/reposts',
    input: z.object({
      id: postId,
      count: pageCount(100, 20),
      cursor
    })
  }),
  defineTool({
    name: 'get_post_quotes',
    title: 'List post quote posts',
    description:
      'List quote posts of an X/Twitter post (paginated). Requires X search to be available on the deployment.',
    path: '/2/status/{id}/quotes',
    input: z.object({
      id: postId,
      count: pageCount(100, 20),
      cursor,
      lang
    })
  }),
  defineTool({
    name: 'get_thread',
    title: 'Get post thread',
    description: 'Unroll the thread an X/Twitter post belongs to (the author’s self-thread).',
    path: '/2/thread/{id}',
    input: z.object({
      id: postId,
      lang,
      captions,
      about_account: aboutAccount
    })
  }),
  defineTool({
    name: 'get_conversation',
    title: 'Get conversation',
    description:
      'Get an X/Twitter post together with its thread and replies (replies ranked by likes or recency, paginated).',
    path: '/2/conversation/{id}',
    input: z.object({
      id: postId,
      ranking_mode: z
        .enum(['likes', 'recency'])
        .optional()
        .describe('How replies are ranked (default "likes")'),
      cursor
    })
  }),
  defineTool({
    name: 'get_profile',
    title: 'Get X/Twitter profile',
    description:
      'Fetch an X/Twitter user profile: display name, bio, follower/following counts, avatar and banner.',
    path: '/2/profile/{handle}',
    input: z.object({
      handle,
      about_account: aboutAccount
    })
  }),
  defineTool({
    name: 'get_profile_about',
    title: 'Get profile about metadata',
    description:
      'Fetch the "About this account" metadata for an X/Twitter user (country, join date, etc.).',
    path: '/2/profile/{handle}/about',
    input: z.object({
      handle
    })
  }),
  defineTool({
    name: 'get_profile_posts',
    title: 'List user posts',
    description:
      'List posts by an X/Twitter user (paginated). Optionally include replies or group self-thread chains.',
    path: '/2/profile/{handle}/statuses',
    input: z.object({
      handle,
      count: pageCount(100, 20),
      cursor,
      since: z
        .number()
        .min(0)
        .optional()
        .describe(
          'Unix timestamp in seconds (or milliseconds when ≥ 1e12). Without `cursor`, the API answers 204 when nothing is newer.'
        ),
      with_replies: z.boolean().optional().describe('Include replies (uses alternate timelines)'),
      groupthreads: z
        .boolean()
        .optional()
        .describe('Group consecutive self-replies into `type: "thread"` entries'),
      lang
    })
  }),
  defineTool({
    name: 'get_profile_articles',
    title: 'List user articles',
    description: 'List long-form articles published by an X/Twitter user (paginated).',
    path: '/2/profile/{handle}/articles',
    input: z.object({
      handle,
      count: pageCount(100, 20),
      cursor,
      lang
    })
  }),
  defineTool({
    name: 'get_profile_media',
    title: 'List user media posts',
    description: 'List posts with media (photos, videos, GIFs) by an X/Twitter user (paginated).',
    path: '/2/profile/{handle}/media',
    input: z.object({
      handle,
      count: pageCount(100, 20),
      cursor,
      lang
    })
  }),
  defineTool({
    name: 'get_profile_followers',
    title: 'List followers',
    description: 'List followers of an X/Twitter user (paginated).',
    path: '/2/profile/{handle}/followers',
    input: z.object({
      handle,
      count: pageCount(100, 20),
      cursor
    })
  }),
  defineTool({
    name: 'get_profile_following',
    title: 'List following',
    description: 'List the accounts an X/Twitter user follows (paginated).',
    path: '/2/profile/{handle}/following',
    input: z.object({
      handle,
      count: pageCount(100, 20),
      cursor
    })
  }),
  defineTool({
    name: 'search_posts',
    title: 'Search X/Twitter posts',
    description:
      'Search X/Twitter posts (paginated). Requires X search to be available on the deployment (otherwise 503).',
    path: '/2/search',
    input: z.object({
      q: z.string().min(1).describe('Search query (non-empty)'),
      feed: z.enum(['latest', 'top', 'media']).optional().describe('Search tab (default "latest")'),
      count: pageCount(100, 30),
      cursor,
      lang
    })
  }),
  defineTool({
    name: 'search_users',
    title: 'Search X/Twitter users',
    description: 'Search X/Twitter accounts through the People tab of X search (paginated).',
    path: '/2/search/users',
    input: z.object({
      q: z.string().min(1).describe('Search query (non-empty)'),
      count: pageCount(100, 30),
      cursor,
      lang
    })
  }),
  defineTool({
    name: 'get_typeahead',
    title: 'Search suggestions',
    description:
      'Autocomplete suggestions (events, users, topics/hashtags) for a prefix or query from X search.',
    path: '/2/typeahead',
    input: z.object({
      q: z.string().min(1).describe('Prefix or query string'),
      result_type: z
        .string()
        .optional()
        .describe('Comma-separated suggestion kinds: events, users, topics (default: all three)'),
      src: z.string().optional().describe('Upstream `src` hint (default "search_box")')
    })
  }),
  defineTool({
    name: 'get_trends',
    title: 'Get trending topics',
    description: 'Get X/Twitter trending topics for the Explore timeline.',
    path: '/2/trends',
    input: z.object({
      type: z
        .enum(
          PUBLIC_EXPLORE_TIMELINE_KINDS as [
            PublicExploreTimelineKind,
            ...PublicExploreTimelineKind[]
          ]
        )
        .optional()
        .describe(
          `Explore timeline kind (default "trending"). Supported: ${PUBLIC_EXPLORE_TIMELINE_KINDS.join(', ')}`
        ),
      count: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe('Number of trends (1-50, default 20)')
    })
  })
];
