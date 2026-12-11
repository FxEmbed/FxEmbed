import { filterObject } from './filter.js';
import { getClientTransaction } from './transaction/transaction.js';
import { getTwitterProxyRuntime } from '../../twitter-runtime.js';
import { mergeCookies } from './cookies.js';
import { requiresTransactionId } from './allowlist.js';
import {
  classifyAPIErrors,
  isSearchTimelineClientErrorResponse,
  jsonError,
  jsonHasTruthyErrorsProperty,
  twitterResponseLooksEmpty
} from './errors.js';
import { sendDiscordAlert } from './discord.js';
import type { ProxyEnv } from '../../../types/proxy-credentials.js';

const redactUsername = false;
const maxAttempts = 9;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object') {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Generates an x-client-transaction-id, or returns null if it can't. Never throws.
 */
async function generateTransactionId(
  method: string,
  path: string,
  options: { refresh: boolean; required: boolean }
): Promise<string | null> {
  try {
    const transaction = await getClientTransaction({
      refresh: options.refresh,
      ignoreBackoff: options.required
    });
    return await transaction.generateTransactionId(method, path);
  } catch (e) {
    console.log('Error generating transaction ID:', e);
    return null;
  }
}

/**
 * Proxies an incoming request to api.x.com using session credentials, applying cookies, optional CSRF and x-client-transaction-id headers (best-effort except on paths that require it), and retrying with different accounts when upstream errors occur.
 *
 * May send a Discord alert if configured, strip leaked usernames from responses, and return a synthetic error response after repeated failures.
 *
 * @param request - The original incoming Request to forward
 * @param env - Environment/configuration values used by the proxy (for example webhook and feature flags)
 * @returns The response returned to the caller reflecting the proxied api.x.com response (status, headers, and possibly transformed body) or an error response when retries are exhausted
 */
export async function proxyTwitterRequest(request: Request, env: ProxyEnv): Promise<Response> {
  const url = new URL(request.url);
  const apiUrl = `https://api.x.com${url.pathname}${url.search}`;
  const requestPath = url.pathname.split('?')[0];

  const headers = new Headers(request.headers);
  headers.delete('x-guest-token');

  let existingCookies = request.headers.get('Cookie');

  const newRequestInit: RequestInit = {
    method: request.method,
    headers,
    body: request.body,
    redirect: request.redirect,
    integrity: request.integrity,
    signal: request.signal
  };

  const textDecoder = new TextDecoder('utf-8');

  let response!: Response;
  let json: unknown;
  let errors: boolean;
  let decodedBody!: string;
  let attempts = 0;
  const transactionIdRequired = requiresTransactionId(apiUrl);
  let transactionIdFailed = false;

  do {
    errors = false;

    // Sent on every request. Most paths fail open and go out without it; paths that
    // require it count a generation failure as a failed attempt and retry with a
    // freshly fetched x.com home page.
    headers.delete('x-client-transaction-id');
    const transactionId = await generateTransactionId(request.method, requestPath, {
      refresh: transactionIdRequired && (attempts > 1 || transactionIdFailed),
      required: transactionIdRequired
    });
    transactionIdFailed = transactionId === null;
    if (transactionId) {
      headers.set('x-client-transaction-id', transactionId);
    }

    const { authToken, csrfToken, username } = getTwitterProxyRuntime().getRandomTwitterAccount();
    const graphql = apiUrl.includes('graphql');
    const authValid = typeof authToken === 'string' && authToken.trim().length > 0;
    const csrfValid = !graphql || (typeof csrfToken === 'string' && csrfToken.trim().length > 0);

    if (transactionIdFailed && transactionIdRequired) {
      console.warn(`No transaction ID for ${requestPath}, which requires one; not sending`);
      errors = true;
    } else if (!authValid || !csrfValid) {
      console.warn(
        `Skipping malformed Twitter credential (${redactUsername ? '[REDACTED]' : username}): ${
          !authValid ? 'authToken missing or empty' : 'csrfToken missing or empty for graphql'
        }`
      );
      errors = true;
    } else {
      let newCookies = `auth_token=${authToken}`;
      if (graphql) {
        existingCookies = existingCookies?.replace(/ct0=(.+?);/, '') || '';
        newCookies = `auth_token=${authToken}; ct0=${csrfToken}; `;
        headers.set('x-csrf-token', csrfToken);
      }
      const cookies = mergeCookies(existingCookies?.toString(), newCookies);

      headers.set('Cookie', cookies);
      headers.delete('Accept-Encoding');

      newRequestInit.headers = headers;

      const newRequest = new Request(apiUrl, newRequestInit);
      const startTime = performance.now();
      response = await fetch(newRequest);
      const endTime = performance.now();
      console.log(`Fetch completed in ${endTime - startTime}ms`);

      const rawBody = textDecoder.decode(await response.arrayBuffer());
      decodedBody = rawBody.match(/\{[\s\S]+\}/gm)?.[0] || '{}';

      const rateLimitRemaining = response.headers.get('x-rate-limit-remaining') ?? 'N/A';
      console.log(`Rate limit remaining for account: ${rateLimitRemaining}`);
      const rateLimitReset = response.headers.get('x-rate-limit-reset') ?? '0';
      const rateLimitResetDate = new Date(Number(rateLimitReset) * 1000);
      console.log(`Rate limit reset for account: ${rateLimitResetDate}`);

      try {
        console.log('---------------------------------------------');
        console.log(
          `Attempt #${attempts + 1} with account ${redactUsername ? '[REDACTED]' : username}`
        );
        json = JSON.parse(decodedBody) as unknown;

        if (
          jsonHasTruthyErrorsProperty(json) ||
          decodedBody.includes('"reason":"NsfwViewerIsUnderage"')
        ) {
          const outcome = classifyAPIErrors(json, decodedBody, response.status);
          if (outcome.action === 'respond') {
            return outcome.response;
          }
          if (outcome.action === 'ignore') {
            errors = false;
          } else {
            errors = true;
          }
        }

        let variablesDisplay = url.searchParams.get('variables') ?? '';
        try {
          if (variablesDisplay) {
            variablesDisplay = JSON.stringify(JSON.parse(variablesDisplay), null, 2);
          }
        } catch {
          variablesDisplay = url.search;
        }
        if (!variablesDisplay) {
          variablesDisplay = url.search;
        }

        if (env.EXCEPTION_DISCORD_WEBHOOK && errors) {
          try {
            await sendDiscordAlert(
              env,
              username,
              requestPath,
              asRecord(json)?.['errors'],
              variablesDisplay
            );
          } catch (alertErr) {
            console.error('Discord exception alert failed', {
              username: redactUsername ? '[REDACTED]' : username,
              requestPath,
              error: alertErr
            });
          }
        }

        if (twitterResponseLooksEmpty(json) && !isSearchTimelineClientErrorResponse(json)) {
          console.log(
            `No data was sent. Response code ${response.status}. Data sent`,
            rawBody ?? '[empty]'
          );
          errors = true;
        }

        if (rawBody.includes(username)) {
          console.log('Username is leaking, vaporizing object...');
          decodedBody = JSON.stringify(filterObject(json, username));
        }
      } catch (e) {
        console.log('Error parsing JSON:', e);
        errors = true;
      }

      if (apiUrl.includes('translation.json') || apiUrl.includes('live_video_stream')) {
        decodedBody = rawBody;
      }
    }

    if (errors) {
      console.log(`Account is not working, trying another one...`);
      attempts++;
      if (attempts > maxAttempts) {
        console.log('Maximum failed attempts reached');
        return jsonError('Maximum failed attempts reached', 502);
      }
    }
  } while (errors);

  const decodedResponse = new Response(decodedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });

  console.log(`Got our response with code ${response.status}, we're done here!`);

  return decodedResponse;
}
