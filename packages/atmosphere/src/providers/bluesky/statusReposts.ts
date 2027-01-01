import type { APIUserListResults } from '../../types/api-schemas.js';
import { fetchDidPostUri, fetchProfilesDetailedBatched, fetchRepostedBy } from './client.js';
import { blueskyProfileToApiUser } from './profile.js';
import { blueskyProfileViewToApiUser } from './profileFollowers.js';

const userListNotFound = (): APIUserListResults => ({
  code: 404,
  results: [],
  cursor: { top: null, bottom: null }
});

const userListUpstreamError = (): APIUserListResults => ({
  code: 500,
  results: [],
  cursor: { top: null, bottom: null }
});

export const blueskyStatusRepostsAPI = async (
  handle: string,
  rkey: string,
  options: { count: number; cursor: string | null },
  opts?: { credentialKey?: string }
): Promise<APIUserListResults> => {
  const fetchOpts = { credentialKey: opts?.credentialKey };
  const post = await fetchDidPostUri(handle, rkey, fetchOpts);
  if (!post.ok) {
    if (post.status === 400 || post.status === 404) {
      return userListNotFound();
    }
    return userListUpstreamError();
  }
  const result = await fetchRepostedBy(
    {
      uri: post.uri,
      limit: options.count,
      cursor: options.cursor ?? undefined
    },
    fetchOpts
  );

  if (!result.ok) {
    if (result.status === 400 || result.status === 404) {
      return userListNotFound();
    }
    return userListUpstreamError();
  }

  const repostedBy = result.data.repostedBy ?? [];
  const nextCursor = result.data.cursor ?? null;

  const dids = repostedBy.map(p => p.did);
  const detailedByDid = await fetchProfilesDetailedBatched(dids, fetchOpts);

  const results = repostedBy.map(p => {
    const detailed = detailedByDid.get(p.did);
    if (detailed?.handle) {
      return blueskyProfileToApiUser(detailed);
    }
    return blueskyProfileViewToApiUser(p);
  });

  return {
    code: 200,
    results,
    cursor: { top: null, bottom: nextCursor }
  };
};
