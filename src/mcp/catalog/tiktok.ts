/**
 * MCP tool catalog for TikTok on the Atmosphere API host.
 *
 * TikTok routes live under `/2/tiktok/…` and are served from TikTok's public server-rendered
 * pages (no logged-in account needed). All tools return the API's JSON response.
 */

import { z } from 'zod';
import { TIKTOK_EMBED_PAGE_SIZE } from '@fxembed/atmosphere/providers/tiktok/constants';
import { defineTool, type McpTool } from '../tools';

const pageCount = z
  .number()
  .int()
  .min(1)
  .max(TIKTOK_EMBED_PAGE_SIZE)
  .optional()
  .describe(
    `Number of recent posts (1-${TIKTOK_EMBED_PAGE_SIZE}, default ${TIKTOK_EMBED_PAGE_SIZE})`
  );

export const tiktokTools: McpTool[] = [
  defineTool({
    name: 'get_tiktok_post',
    title: 'Get TikTok post',
    description:
      'Fetch a TikTok post (video or photo) by numeric id, short code (/t/…, vm.tiktok.com/…), or full post URL.',
    path: '/2/tiktok/status/{id}',
    input: z.object({
      id: z.string().min(1).describe('Numeric video id, short code, or full TikTok post URL')
    })
  }),
  defineTool({
    name: 'get_tiktok_profile',
    title: 'Get TikTok profile',
    description: 'Fetch a TikTok profile: follower / like / video counts, bio, and avatar.',
    path: '/2/tiktok/profile/{handle}',
    input: z.object({
      handle: z.string().min(1).describe('TikTok handle, with or without the leading "@"')
    })
  }),
  defineTool({
    name: 'get_tiktok_profile_posts',
    title: 'List TikTok user posts',
    description: 'List recent posts from a TikTok profile.',
    path: '/2/tiktok/profile/{handle}/statuses',
    input: z.object({
      handle: z.string().min(1).describe('TikTok handle, with or without the leading "@"'),
      count: pageCount
    })
  }),
  defineTool({
    name: 'get_tiktok_hashtag',
    title: 'Get TikTok hashtag',
    description: 'Fetch a TikTok hashtag header (total views and post count) and its recent posts.',
    path: '/2/tiktok/hashtag/{hashtag}',
    input: z.object({
      hashtag: z.string().min(1).describe('Hashtag, with or without the leading "#"'),
      count: pageCount
    })
  }),
  defineTool({
    name: 'get_tiktok_music',
    title: 'Get TikTok sound',
    description: 'Fetch a TikTok sound header and recent posts that use it.',
    path: '/2/tiktok/music/{id}',
    input: z.object({
      id: z
        .string()
        .min(1)
        .describe('Music id, or the "slug-id" fragment of a tiktok.com/music/… URL'),
      count: pageCount
    })
  })
];
