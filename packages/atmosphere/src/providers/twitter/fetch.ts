import { generateUserAgent } from '../../helpers/user-agent.js';
import { generateSnowflake } from '../../helpers/snowflake.js';
import { withTimeout } from '../../helpers/with-timeout.js';
import { detokenize } from '../../helpers/detokenize.js';
import { hasTwitterAccountProxy } from './accountProxy.js';
import { getTwitterProviderEnv, getTwitterProxyRuntime } from '../twitter-runtime.js';
import { proxyTwitterJson } from './proxy/handler.js';
import type { TwitterBuildHost } from './build-host.js';

const API_ATTEMPTS = 3;

interface TwitterFetchOptions {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  useElongator?: boolean;
  validateFunction?: (response: unknown) => boolean;
  elongatorRequired?: boolean;
}

type TwitterAccountProxyEnv = {
  TwitterProxy?: { fetch: typeof fetch };
  CREDENTIAL_KEY?: string;
};

function accountProxyEnvFromHost(host: TwitterBuildHost): TwitterAccountProxyEnv {
  return {
    TwitterProxy: host.twitterProxy,
    CREDENTIAL_KEY: host.credentialKey
  };
}

export const twitterFetch = async (
  host: TwitterBuildHost,
  options: TwitterFetchOptions
): Promise<unknown> => {
  const env = getTwitterProviderEnv();
  const { url, method, headers: _headers, body, validateFunction, elongatorRequired } = options;
  let useElongator = options.useElongator ?? hasTwitterAccountProxy(accountProxyEnvFromHost(host));
  let apiAttempts = 0;
  let newTokenGenerated = false;
  let wasAccountProxyDisabled = false;
  const [userAgent, secChUa] = generateUserAgent();

  type GuestTokenState = {
    tokenHeaders: Record<string, string>;
    guestTokenRequest: Request;
    guestTokenRequestCacheDummy: Request;
  };
  let guestTokenState: GuestTokenState | null = null;

  const getGuestTokenState = (): GuestTokenState => {
    if (guestTokenState) return guestTokenState;
    const tokenHeaders: Record<string, string> = {
      'Authorization': env.guestBearerToken,
      'User-Agent': userAgent,
      'sec-ch-ua': secChUa,
      ...env.baseHeaders
    };
    const guestTokenRequest = new Request(`${env.apiRoot}/1.1/guest/activate.json`, {
      method: 'POST',
      headers: tokenHeaders,
      cf: {
        cacheEverything: true,
        cacheTtl: env.guestTokenMaxAge
      },
      body: ''
    } as RequestInit);
    const guestTokenRequestCacheDummy = new Request(`${env.apiRoot}/1.1/guest/activate.json`, {
      method: 'GET',
      cf: {
        cacheEverything: true,
        cacheTtl: env.guestTokenMaxAge
      }
    } as RequestInit);
    guestTokenState = { tokenHeaders, guestTokenRequest, guestTokenRequestCacheDummy };
    return guestTokenState;
  };

  const cache =
    typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;

  while (apiAttempts < API_ATTEMPTS) {
    const headers: Record<string, string> = {
      'Authorization': env.guestBearerToken,
      'User-Agent': userAgent,
      'sec-ch-ua': secChUa,
      ...env.baseHeaders,
      ...(_headers ?? {})
    };

    apiAttempts++;

    let activate: Response | null = null;
    let activeGuestState: GuestTokenState | null = null;

    // An encrypted bundle may contain accounts only for other providers.
    if (useElongator && host.twitterProxy === undefined) {
      try {
        if (host.credentialKey) {
          const rt = getTwitterProxyRuntime();
          await rt.initCredentials(host.credentialKey);
          useElongator = rt.hasDecryptedCredentials();
        } else {
          useElongator = false;
        }
      } catch (error) {
        console.error('Failed to initialize Twitter credentials', error);
        if (elongatorRequired) return {};
        useElongator = false;
      }
      if (!useElongator) wasAccountProxyDisabled = true;
    }

    if (!useElongator) {
      activeGuestState = getGuestTokenState();
      const csrfToken = crypto.randomUUID().replace(/-/g, '');

      if (cache === null) {
        console.log('Caching unavailable, requesting new token');
        newTokenGenerated = true;
      }

      if (!newTokenGenerated && cache) {
        const timeBefore = performance.now();
        const cachedResponse = await cache.match(
          activeGuestState.guestTokenRequestCacheDummy.clone()
        );
        const timeAfter = performance.now();

        console.log(`Searched cache for token, took ${timeAfter - timeBefore}ms`);

        if (cachedResponse) {
          console.log('Token cache hit');
          activate = cachedResponse;
        } else {
          console.log('Token cache miss');
          newTokenGenerated = true;
        }
      }

      if (newTokenGenerated || activate === null) {
        const timeBefore = performance.now();
        activate = await fetch(activeGuestState.guestTokenRequest.clone());
        const timeAfter = performance.now();

        console.log(`Guest token request after ${timeAfter - timeBefore}ms`);
      }

      let activateJson: { guest_token: string };

      try {
        activateJson = (await activate?.clone().json()) as { guest_token: string };
      } catch (_e) {
        continue;
      }

      const guestToken = activateJson?.guest_token || generateSnowflake();

      if (activateJson) {
        console.log(newTokenGenerated ? 'Activated guest:' : 'Using guest:', activateJson);
      }

      headers['Cookie'] = [
        `guest_id_ads=v1%3A${guestToken}`,
        `guest_id_marketing=v1%3A${guestToken}`,
        `guest_id=v1%3A${guestToken}`,
        `ct0=${csrfToken};`
      ].join('; ');

      headers['x-csrf-token'] = csrfToken;
      headers['x-twitter-active-user'] = 'yes';
      headers['x-guest-token'] = guestToken;
    } else {
      headers['x-twitter-active-user'] = 'yes';
    }

    let response: unknown;
    let apiRequest: Response | null = null;
    let responseHeaders: Headers | undefined;

    try {
      if (useElongator && typeof host.twitterProxy !== 'undefined') {
        const performanceStart = performance.now();
        const headers2 = headers;
        headers2['x-twitter-auth-type'] = 'OAuth2Session';
        apiRequest = await withTimeout((signal: AbortSignal) =>
          host.twitterProxy!.fetch(url, {
            method: method,
            headers: headers2,
            signal: signal,
            body: body
          })
        );
        const performanceEnd = performance.now();
        console.log(`Account proxy request finished after ${performanceEnd - performanceStart}ms`);
        responseHeaders = apiRequest.headers;
      } else if (useElongator && host.credentialKey) {
        const performanceStart = performance.now();
        const headers2 = { ...headers };
        headers2['x-twitter-auth-type'] = 'OAuth2Session';
        const proxyResult = await withTimeout((signal: AbortSignal) =>
          proxyTwitterJson(
            new Request(url, {
              method: method ?? 'GET',
              headers: headers2,
              signal,
              body
            }),
            {
              CREDENTIAL_KEY: host.credentialKey,
              EXCEPTION_DISCORD_WEBHOOK: host.exceptionWebhookUrl
            },
            { waitUntil: host.waitUntil, isStatusEmbed: host.isStatusEmbed }
          )
        );
        const performanceEnd = performance.now();
        console.log(`Account proxy request finished after ${performanceEnd - performanceStart}ms`);
        if (proxyResult.ok) {
          responseHeaders = proxyResult.headers;
          if (proxyResult.rawText !== undefined) {
            try {
              response = JSON.parse(proxyResult.rawText);
            } catch (_e) {
              if (proxyResult.rawText.split('\n').length > 1) {
                response = detokenize(proxyResult.rawText);
              } else {
                throw new Error(`Failed to parse response as JSON ${_e}`, { cause: _e });
              }
            }
          } else {
            response = proxyResult.json;
          }
        } else {
          apiRequest = proxyResult.response;
          responseHeaders = apiRequest.headers;
        }
      } else {
        const performanceStart = performance.now();
        apiRequest = await withTimeout((signal: AbortSignal) =>
          fetch(url, {
            method: method,
            headers: headers,
            signal: signal,
            body: body
          })
        );
        const performanceEnd = performance.now();
        console.log(`Guest API request successful after ${performanceEnd - performanceStart}ms`);
        responseHeaders = apiRequest.headers;
      }

      if (apiRequest !== null) {
        const _response = (await apiRequest.text()) ?? '';
        try {
          response = JSON.parse(_response);
        } catch (_e) {
          if (_response.split('\n').length > 1) {
            response = detokenize(_response);
          } else {
            throw new Error(`Failed to parse response as JSON ${_e}`, { cause: _e });
          }
        }
      }
    } catch (e: unknown) {
      console.error('Unknown error while fetching from API', e);
      if (String(e).indexOf('Status not found') !== -1) {
        console.log('Tweet was not found');
        return null;
      }
      try {
        if (!useElongator && cache && host.waitUntil && activeGuestState) {
          host.waitUntil(
            cache.delete(activeGuestState.guestTokenRequestCacheDummy.clone(), {
              ignoreMethod: true
            })
          );
        }
      } catch (error) {
        console.error((error as Error).stack);
      }
      if (useElongator) {
        if (elongatorRequired) {
          console.log('Account proxy was required, but we failed to fetch a valid response');
          return {};
        }
        console.log('Account proxy request failed, trying again without it');
        wasAccountProxyDisabled = true;
      }
      newTokenGenerated = true;
      useElongator = false;
      continue;
    }

    if (
      !wasAccountProxyDisabled &&
      !useElongator &&
      hasTwitterAccountProxy(accountProxyEnvFromHost(host)) &&
      (response as TweetResultByRestIdResponse)?.data?.tweetResult?.result?.reason ===
        'NsfwLoggedOut'
    ) {
      console.log(`nsfw tweet detected, retrying with account proxy`);
      useElongator = true;
      continue;
    }

    const remainingRateLimit = parseInt(responseHeaders?.get('x-rate-limit-remaining') || '0');
    const rateLimit = parseInt(responseHeaders?.get('x-rate-limit-limit') || '0');
    console.log(`Remaining rate limit: ${remainingRateLimit} / ${rateLimit}`);
    if (!useElongator && remainingRateLimit < 10) {
      console.log(`Purging token on this edge due to low rate limit remaining`);
      try {
        if (host.waitUntil && cache && activeGuestState) {
          host.waitUntil(
            cache.delete(activeGuestState.guestTokenRequestCacheDummy.clone(), {
              ignoreMethod: true
            })
          );
        }
      } catch (error) {
        console.error((error as Error).stack);
      }
    }

    if (validateFunction && !validateFunction(response)) {
      console.log('Failed to fetch response, got', JSON.stringify(response));
      if (elongatorRequired) {
        console.log('Account proxy was required, but we failed to fetch a valid response');
        return {};
      }
      if (useElongator) {
        console.log('Account proxy request failed to validate, trying again without it');
        wasAccountProxyDisabled = true;
      }
      useElongator = false;
      newTokenGenerated = true;
      continue;
    }
    try {
      if (host.waitUntil && newTokenGenerated && activate && cache && activeGuestState) {
        console.log('Caching guest token');
        const cachingResponse = new Response(await activate.clone().text(), {
          headers: {
            ...activeGuestState.tokenHeaders,
            'cache-control': `max-age=${env.guestTokenMaxAge}`
          }
        });
        host.waitUntil(
          cache.put(activeGuestState.guestTokenRequestCacheDummy.clone(), cachingResponse)
        );
      }
    } catch (error) {
      console.error((error as Error).stack);
    }
    console.log('twitterFetch is all done here, see you soon!');
    return response;
  }

  console.log('Twitter has repeatedly denied our requests, so we give up now');

  return null;
};
