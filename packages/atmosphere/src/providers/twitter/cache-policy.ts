import { cacheKey, stableStringify } from '../../cache/index.js';

/**
 * How long each kind of X/Twitter upstream result is cached, in seconds.
 *
 * The cache holds raw GraphQL responses, before any per-request processing (translation, gif
 * transcoding, host-specific URLs). So one entry serves both the embed realms and the API realm.
 *
 * Only validated, non-empty results are stored. Failures, rate-limit errors and missing/suspended
 * accounts always go upstream again.
 */
export const TwitterCacheTTL = {
  /**
   * Screen name → user id. Ids never change, and handles change rarely. If a handle does move to
   * a different account, the profile timeline routes notice that the returned author doesn't
   * match the handle and drop the mapping (see `invalidateStaleScreenNameMapping`).
   */
  userIdByScreenName: 24 * 60 * 60,
  /** A full user profile. Follower and post counts drift, but slowly enough. */
  user: 5 * 60,
  /** "About this account" (country, username change history). Changes very rarely. */
  aboutAccount: 6 * 60 * 60,
  /** A single post. Matches the 60 s poll embed cache, and covers edits and engagement counts. */
  status: 60,
  /** A conversation or thread page (TweetDetail / ConversationTimeline). */
  conversation: 60,
  /**
   * First page of a conversation ranked by recency. Kept short so new replies to an active post
   * show up quickly, while concurrent readers still share one upstream request.
   */
  conversationLatest: 5,
  /** Profile timelines: posts, replies, media, articles. Kept short for bots polling with `since`. */
  timeline: 30,
  /** Followers / following pages. */
  relationships: 5 * 60,
  /** Reposters of a post. */
  reposts: 2 * 60,
  /** Search-backed results: keyword search and quotes. */
  search: 30,
  /** User search. */
  searchUsers: 5 * 60,
  /** Trends are the same for every caller, which makes them ideal to cache. */
  trends: 5 * 60,
  /** Typeahead suggestions. */
  typeahead: 5 * 60
} as const;

/**
 * Default check before a GraphQL response is stored: it must have a non-empty `data` object.
 * This filters out bare `{ errors: [...] }` payloads (rate limits, auth failures) that some
 * validators accept as "valid" so the caller can show an error.
 */
export const hasGraphQLData = (response: unknown): boolean => {
  if (!response || typeof response !== 'object') return false;
  const data = (response as { data?: unknown }).data;
  return Boolean(data && typeof data === 'object' && Object.keys(data).length > 0);
};

/**
 * Caching for one GraphQL call. Only successful, validated results are stored.
 *
 * Unless `identity` is given, the key is built from every input that reaches X: variables, query
 * or method names, and headers (such as the client language). Two calls that would send the same
 * upstream request share an entry. For a multi-method orchestrator request, the entry holds
 * whichever method's response came back, and callers already handle every method's shape.
 */
export interface GraphQLCachePolicy {
  /** Short name for the kind of data, such as `user` or `timeline`. Used in the key. */
  namespace: string;
  /** Lifetime in seconds. See {@link TwitterCacheTTL}. */
  ttl: number;
  /**
   * Replaces the automatic identity, for example to lower-case a screen name. Must cover
   * everything that changes the response.
   */
  identity?: unknown;
  /** Extra check before storing. Runs only after {@link hasGraphQLData} has passed. */
  shouldCache?: (data: unknown) => boolean;
}

export const graphqlCacheKey = (namespace: string, identity: unknown): string =>
  cacheKey('twitter', 'gql', namespace, stableStringify(identity));

export const shouldStoreGraphQL = (policy: GraphQLCachePolicy, data: unknown): boolean => {
  try {
    return hasGraphQLData(data) && (policy.shouldCache?.(data) ?? true);
  } catch (e) {
    console.error('Cache shouldCache check threw; not caching', e);
    return false;
  }
};
