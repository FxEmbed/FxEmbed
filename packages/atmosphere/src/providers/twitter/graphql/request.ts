import { getTwitterProviderEnv } from '../../twitter-runtime.js';
import { twitterFetch } from '../fetch.js';
import { pickTwitterGqlFeatures, type TwitterGqlFeatureKey } from './features.js';
import type { TwitterBuildHost } from '../build-host.js';
import { cacheGet, cachePut } from '../../../cache/index.js';
import { graphqlCacheKey, shouldStoreGraphQL, type GraphQLCachePolicy } from '../cache-policy.js';

export interface GraphQLQuery {
  httpMethod: string;
  queryId: string;
  queryName: string;
  requiresAccount: boolean;
  variables: Record<string, unknown>;
  featureKeys?: readonly TwitterGqlFeatureKey[];
  fieldToggles?: Record<string, boolean>;
}

interface GraphQLRequest {
  query: GraphQLQuery;
  validator: (response: unknown) => boolean;
  variables: Record<string, unknown>;
  useElongator?: boolean;
  /** Merged last into twitterFetch headers (e.g. `x-twitter-client-language`). */
  headers?: Record<string, string>;
  /** Cache validated results. See {@link GraphQLCachePolicy}. */
  cache?: GraphQLCachePolicy;
}

const staticQuerySuffixCache = new WeakMap<GraphQLQuery, string>();

function getStaticQuerySuffix(query: GraphQLQuery): string {
  const cached = staticQuerySuffixCache.get(query);
  if (cached !== undefined) return cached;
  let suffix = '';
  if (query.featureKeys && query.featureKeys.length > 0) {
    const features = pickTwitterGqlFeatures(query.featureKeys);
    suffix += `&features=${encodeURIComponent(JSON.stringify(features))}`;
  }
  if (query.fieldToggles) {
    suffix += `&fieldToggles=${encodeURIComponent(JSON.stringify(query.fieldToggles))}`;
  }
  staticQuerySuffixCache.set(query, suffix);
  return suffix;
}

export const graphqlRequest = async (
  host: TwitterBuildHost,
  request: GraphQLRequest
): Promise<unknown> => {
  const { query, validator, variables, headers: requestHeaders, cache } = request;
  const key = cache
    ? graphqlCacheKey(
        cache.namespace,
        cache.identity !== undefined
          ? cache.identity
          : { q: query.queryName, v: variables ?? {}, h: requestHeaders ?? null }
      )
    : null;
  if (key) {
    const hit = await cacheGet<unknown>(key);
    if (hit !== undefined) {
      console.log(`💾 Cache hit ${query.queryName} (${cache!.namespace})`);
      return hit;
    }
  }
  const allVariables = { ...query.variables, ...(variables ?? {}) };
  const { apiRoot } = getTwitterProviderEnv();

  console.log(`📤 ${query.queryName} (${JSON.stringify(variables)})`);

  const url =
    `${apiRoot}/graphql/${query.queryId}/${query.queryName}` +
    `?variables=${encodeURIComponent(JSON.stringify(allVariables))}` +
    getStaticQuerySuffix(query);
  const response = await twitterFetch(host, {
    url,
    method: 'GET',
    headers: requestHeaders,
    validateFunction: validator,
    elongatorRequired: query.requiresAccount
  });
  /* twitterFetch can give up and return null or {}, so check the validator again before storing */
  if (key && shouldStoreGraphQL(cache!, response) && validator(response)) {
    cachePut(host, key, response, cache!.ttl);
  }
  return response;
};
