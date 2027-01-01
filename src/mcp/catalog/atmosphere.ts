/**
 * MCP tool catalog for the Atmosphere API host (multi-provider).
 *
 * FxTwitter tools are rebased under `/2/twitter/…` and prefixed `twitter_`, FxBluesky tools
 * under `/2/bluesky/…` (their names already carry `bluesky`), and TikTok tools already live
 * under `/2/tiktok/…` on this host. The combined catalog stays unique.
 */

import { rebaseTools, type McpTool } from '../tools';
import { blueskyTools } from './bluesky';
import { tiktokTools } from './tiktok';
import { twitterTools } from './twitter';

export const atmosphereTools: McpTool[] = [
  ...rebaseTools(twitterTools, { pathBase: '/2/twitter', namePrefix: 'twitter_' }),
  ...rebaseTools(blueskyTools, { pathBase: '/2/bluesky' }),
  ...tiktokTools
];
