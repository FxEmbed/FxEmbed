/**
 * MCP tool catalog for the FxBluesky API (Bluesky).
 *
 * Each tool maps onto one FxBluesky API v2 route; the result is the API's JSON response. Paths
 * start with `/2/…` because they are resolved against the in-process `blueskyApi` app.
 */

import { z } from 'zod';
import {
  BLUESKY_TRENDS_FEED_KINDS,
  type BlueskyTrendsFeedKind
} from '@fxembed/atmosphere/providers/bluesky/trends';
import { defineTool, type McpTool } from '../tools';

const bskyHandle = z
  .string()
  .min(1)
  .describe('Bluesky handle (e.g. "bsky.app") or DID (e.g. "did:plc:…")');

const rkey = z.string().min(1).describe('Bluesky post record key (rkey), e.g. "3l6xyz"');

const pageCount = (max: number, fallback: number) =>
  z.number().int().min(1).max(max).optional().describe(`Page size (1-${max}, default ${fallback})`);

const cursor = z
  .string()
  .optional()
  .describe('Opaque pagination cursor from the previous response (pass `cursor.bottom`)');

const lang = z
  .string()
  .optional()
  .describe('Target language (ISO 639-1, e.g. "en") for inline translations when available');

export const blueskyTools: McpTool[] = [
  defineTool({
    name: 'get_bluesky_post',
    title: 'Get Bluesky post',
    description:
      'Fetch one Bluesky post by author handle (or DID) and record key: author, text, embeds, media, and metrics.',
    path: '/2/status/{handle}/{rkey}',
    input: z.object({
      handle: bskyHandle,
      rkey,
      lang
    })
  }),
  defineTool({
    name: 'get_bluesky_post_reposts',
    title: 'List Bluesky post reposts',
    description: 'List the accounts that reposted a Bluesky post (paginated).',
    path: '/2/status/{handle}/{rkey}/reposts',
    input: z.object({
      handle: bskyHandle,
      rkey,
      count: pageCount(100, 20),
      cursor
    })
  }),
  defineTool({
    name: 'get_bluesky_post_likes',
    title: 'List Bluesky post likes',
    description: 'List the accounts that liked a Bluesky post (paginated).',
    path: '/2/status/{handle}/{rkey}/likes',
    input: z.object({
      handle: bskyHandle,
      rkey,
      count: pageCount(100, 20),
      cursor
    })
  }),
  defineTool({
    name: 'get_bluesky_thread',
    title: 'Get Bluesky thread',
    description:
      'Get a Bluesky thread: the focal post, its ancestors, and the author’s self-thread.',
    path: '/2/thread/{handle}/{rkey}',
    input: z.object({
      handle: bskyHandle,
      rkey,
      lang
    })
  }),
  defineTool({
    name: 'get_bluesky_conversation',
    title: 'Get Bluesky conversation',
    description:
      'Get a Bluesky post with its thread and direct replies from other participants (paginated).',
    path: '/2/conversation/{handle}/{rkey}',
    input: z.object({
      handle: bskyHandle,
      rkey,
      ranking_mode: z
        .enum(['likes', 'recency'])
        .optional()
        .describe('How direct replies are ranked (default "likes")'),
      cursor,
      count: pageCount(100, 20)
    })
  }),
  defineTool({
    name: 'get_bluesky_profile',
    title: 'Get Bluesky profile',
    description:
      'Fetch a Bluesky user profile: display name, description, follower/following counts, avatar and banner.',
    path: '/2/profile/{handle}',
    input: z.object({
      handle: bskyHandle
    })
  }),
  defineTool({
    name: 'get_bluesky_profile_followers',
    title: 'List Bluesky followers',
    description: 'List followers of a Bluesky user (paginated).',
    path: '/2/profile/{handle}/followers',
    input: z.object({
      handle: bskyHandle,
      count: pageCount(100, 20),
      cursor
    })
  }),
  defineTool({
    name: 'get_bluesky_profile_following',
    title: 'List Bluesky following',
    description: 'List the accounts a Bluesky user follows (paginated).',
    path: '/2/profile/{handle}/following',
    input: z.object({
      handle: bskyHandle,
      count: pageCount(100, 20),
      cursor
    })
  }),
  defineTool({
    name: 'get_bluesky_profile_media',
    title: 'List Bluesky media posts',
    description: 'List Bluesky posts by a user that include media (paginated).',
    path: '/2/profile/{handle}/media',
    input: z.object({
      handle: bskyHandle,
      count: pageCount(100, 20),
      cursor,
      lang
    })
  }),
  defineTool({
    name: 'get_bluesky_profile_likes',
    title: 'List Bluesky likes',
    description:
      'List posts liked by a Bluesky user (paginated). The public AppView may answer 401 for unauthenticated or cross-actor access.',
    path: '/2/profile/{handle}/likes',
    input: z.object({
      handle: bskyHandle,
      count: pageCount(100, 20),
      cursor,
      lang
    })
  }),
  defineTool({
    name: 'get_bluesky_profile_posts',
    title: 'List Bluesky user posts',
    description:
      'List posts by a Bluesky user (paginated). Optionally include replies or group thread chains.',
    path: '/2/profile/{handle}/statuses',
    input: z.object({
      handle: bskyHandle,
      count: pageCount(100, 20),
      cursor,
      since: z
        .number()
        .min(0)
        .optional()
        .describe(
          'Unix timestamp in seconds (or milliseconds when ≥ 1e12). Without `cursor`, the API answers 204 when nothing is newer.'
        ),
      with_replies: z.boolean().optional().describe('Include replies'),
      groupthreads: z
        .boolean()
        .optional()
        .describe('Group consecutive self-replies into thread entries'),
      lang
    })
  }),
  defineTool({
    name: 'search_bluesky_posts',
    title: 'Search Bluesky posts',
    description: 'Search Bluesky posts (paginated; `feed` maps to Bluesky sort).',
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
    name: 'search_bluesky_users',
    title: 'Search Bluesky users',
    description: 'Search Bluesky accounts (paginated).',
    path: '/2/search/users',
    input: z.object({
      q: z.string().min(1).describe('Search query (non-empty)'),
      count: pageCount(100, 30),
      cursor
    })
  }),
  defineTool({
    name: 'get_bluesky_typeahead',
    title: 'Bluesky account suggestions',
    description: 'Account autocomplete suggestions for a prefix from the Bluesky AppView.',
    path: '/2/typeahead',
    input: z.object({
      q: z.string().min(1).describe('Prefix or query string'),
      count: pageCount(50, 8)
    })
  }),
  defineTool({
    name: 'get_bluesky_trends',
    title: 'Get Bluesky trending topics',
    description:
      'Get trending topic labels and suggested topic feeds from the Bluesky public AppView.',
    path: '/2/trends',
    input: z.object({
      type: z
        .enum(BLUESKY_TRENDS_FEED_KINDS as [BlueskyTrendsFeedKind, ...BlueskyTrendsFeedKind[]])
        .optional()
        .describe(
          `Trend list kind (default "trending"). Supported: ${BLUESKY_TRENDS_FEED_KINDS.join(', ')}`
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
