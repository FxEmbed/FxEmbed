import { filterObject } from './filter.js';
import { getClientTransaction } from './transaction/transaction.js';
import { getTwitterProxyRuntime } from '../../twitter-runtime.js';
import { mergeCookies } from './cookies.js';
import { requiresTransactionId } from './allowlist.js';
import {
  classifyAPIErrors,
  isSearchTimelineClientErrorResponse,
  isTemporaryAccountSuspension,
  isTwitterAccountError,
  jsonError,
  jsonHasTruthyErrorsProperty,
  twitterResponseLooksEmpty
} from './errors.js';
import { sendDiscordAlert } from './discord.js';
import type { ProxyEnv, TwitterCredentials } from '../../../types/proxy-credentials.js';

const redactUsername = false;
const maxAttempts = 16;
/** After this many temporary suspensions in one request, only use accounts not marked suspended. */
const TEMP_SUSPENSIONS_BEFORE_ACTIVE_ACCOUNT = 5;
const MAX_RATE_LIMIT_COOLDOWN_MS = 15 * 60_000;
const ERROR_COOLDOWN_MS = 60_000;

/** REST paths or GraphQL operation names, as returned by endpointBucketForPath. */
const ACTIVE_ACCOUNT_REQUIRED = new Set(['/2/grok/translation.json']);

/** Only status lookups (including their fallbacks) get embed account priority. */
const STATUS_ENDPOINTS = new Set([
  'TweetResultsByRestIds',
  'TweetResultByRestId',
  'TweetResultsByIdsQuery',
  'TweetDetail',
  'ConversationTimeline'
]);

/** Isolate-local cooldowns keyed by `${username}:${endpointBucket}` -> expiresAtMs. */
const accountCooldowns = new Map<string, number>();

/** Test hook for the isolate-local account queue. */
export function resetTwitterAccountCooldowns(): void {
  accountCooldowns.clear();
}

export type ProxyTwitterOptions = {
  isStatusEmbed?: boolean;
  waitUntil?: (p: Promise<unknown>) => void;
};

export type ProxyTwitterJsonResult =
  | {
      ok: true;
      status: number;
      statusText: string;
      headers: Headers;
      json: unknown;
      /** Populated when raw text differs from JSON (e.g. translation.json / live_video_stream). */
      rawText?: string;
    }
  | {
      ok: false;
      response: Response;
    };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object') {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/** Extract the outermost `{...}` JSON object in linear time without regex backtracking. */
function extractJsonObject(rawBody: string): string {
  const len = rawBody.length;
  if (len >= 2 && rawBody.charCodeAt(0) === 123 && rawBody.charCodeAt(len - 1) === 125) {
    return rawBody;
  }
  const first = rawBody.indexOf('{');
  if (first === -1) return '{}';
  const last = rawBody.lastIndexOf('}');
  if (last <= first) return '{}';
  return rawBody.slice(first, last + 1);
}

function endpointBucketForPath(requestPath: string): string {
  if (requestPath.includes('/graphql/')) {
    const lastSlash = requestPath.lastIndexOf('/');
    if (lastSlash !== -1) return requestPath.slice(lastSlash + 1);
  }
  return requestPath;
}

function setAccountCooldown(username: string, bucket: string, expiresAtMs: number): void {
  if (!username) return;
  if (accountCooldowns.size > 2000) {
    const now = Date.now();
    for (const [k, exp] of accountCooldowns) {
      if (exp <= now) accountCooldowns.delete(k);
    }
  }
  const key = `${username}:${bucket}`;
  const prev = accountCooldowns.get(key) ?? 0;
  if (expiresAtMs > prev) {
    accountCooldowns.set(key, expiresAtMs);
  }
}

function buildAccountQueue(
  bucket: string,
  activeOnly: boolean,
  preferActive: boolean
): TwitterCredentials[] | null {
  const rt = getTwitterProxyRuntime();
  if (!rt.getShuffledTwitterAccounts) return null;
  const accounts = rt.getShuffledTwitterAccounts();
  if (!activeOnly && accounts.length === 0) return null;
  const all = activeOnly ? accounts.filter(account => !account.suspended) : accounts;
  if (all.length <= 1) return all;
  const now = Date.now();
  const healthy: TwitterCredentials[] = [];
  const suspended: TwitterCredentials[] = [];
  const cooledDown: { account: TwitterCredentials; expires: number }[] = [];
  for (const acc of all) {
    const exp = accountCooldowns.get(`${acc.username}:${bucket}`) ?? 0;
    if (exp > now) {
      cooledDown.push({ account: acc, expires: exp });
    } else if (preferActive && acc.suspended) {
      suspended.push(acc);
    } else {
      healthy.push(acc);
    }
  }
  // Preserve shuffle within each group. Accounts on cooldown stay last for every caller.
  if (cooledDown.length === 0 && suspended.length === 0) return all;
  cooledDown.sort((a, b) => a.expires - b.expires);
  return healthy.concat(
    suspended,
    cooledDown.map(({ account }) => account)
  );
}

/**
 * Generates an x-client-transaction-id, or returns null if it can't. Never throws.
 */
async function generateTransactionId(
  method: string,
  path: string,
  options: { refresh: boolean; required: boolean; waitUntil?: (p: Promise<unknown>) => void }
): Promise<string | null> {
  try {
    const transaction = await getClientTransaction({
      refresh: options.refresh,
      ignoreBackoff: options.required,
      waitUntil: options.waitUntil
    });
    return await transaction.generateTransactionId(method, path);
  } catch (e) {
    console.log('Error generating transaction ID:', e);
    return null;
  }
}

function formatVariablesForAlert(url: URL): string {
  let variablesDisplay = url.searchParams.get('variables') ?? '';
  try {
    if (variablesDisplay) {
      variablesDisplay = JSON.stringify(JSON.parse(variablesDisplay), null, 2);
    }
  } catch {
    variablesDisplay = url.search;
  }
  return variablesDisplay || url.search;
}

/**
 * Core in-process proxy returning the already-parsed JSON object so in-process callers
 * (`twitterFetch`) avoid re-serializing and re-parsing the entire GraphQL response.
 */
export async function proxyTwitterJson(
  request: Request,
  env: ProxyEnv,
  options: ProxyTwitterOptions = {}
): Promise<ProxyTwitterJsonResult> {
  const url = new URL(request.url);
  const apiUrl = `https://api.x.com${url.pathname}${url.search}`;
  const requestPath = url.pathname;
  const endpointBucket = endpointBucketForPath(requestPath);
  const graphql = apiUrl.includes('graphql');
  const keepRawBody = apiUrl.includes('translation.json') || apiUrl.includes('live_video_stream');

  const headers = new Headers(request.headers);
  headers.delete('x-guest-token');
  headers.delete('Accept-Encoding');

  let existingCookies = request.headers.get('Cookie');

  const newRequestInit: RequestInit = {
    method: request.method,
    headers,
    body: request.body,
    redirect: request.redirect,
    integrity: request.integrity,
    signal: request.signal
  };

  let response!: Response;
  let json: unknown;
  let errors: boolean;
  /** Set only for retries that should page Discord. Empty-body retries stay quiet. */
  let alertDiscord: boolean;
  let rawText: string | undefined;
  let attempts = 0;
  const transactionIdRequired = requiresTransactionId(apiUrl);
  let transactionIdFailed = false;

  const activeOnly = ACTIVE_ACCOUNT_REQUIRED.has(endpointBucket);
  const preferActive = Boolean(options.isStatusEmbed && STATUS_ENDPOINTS.has(endpointBucket));
  const accountQueue = buildAccountQueue(endpointBucket, activeOnly, preferActive);
  let queueIndex = 0;
  let temporarySuspensions = 0;
  /** Set after enough temporary suspensions so a later pick cannot land on a flagged account. */
  let requireActiveAccount = false;

  function nextAccount(): TwitterCredentials | undefined {
    const skipSuspended = activeOnly || requireActiveAccount;
    if (accountQueue) {
      if (!accountQueue.length) return undefined;
      const scans = skipSuspended ? accountQueue.length : 1;
      for (let i = 0; i < scans; i++) {
        const account = accountQueue[queueIndex++ % accountQueue.length];
        if (account && (!skipSuspended || !account.suspended)) return account;
      }
      return undefined;
    }
    // Runtimes that only expose random selection cannot enumerate the eligible pool.
    const rt = getTwitterProxyRuntime();
    let fallback: TwitterCredentials | undefined;
    for (let i = 0; i < maxAttempts; i++) {
      const account = rt.getRandomTwitterAccount();
      if (!account.suspended || (!skipSuspended && !preferActive)) return account;
      if (!skipSuspended) fallback ??= account;
    }
    return fallback;
  }

  do {
    errors = false;
    alertDiscord = false;
    rawText = undefined;

    const account = nextAccount();
    if (!account) {
      return { ok: false, response: jsonError('No eligible Twitter account available', 503) };
    }

    // Sent on every request. Most paths fail open and go out without it; paths that
    // require it count a generation failure as a failed attempt and retry with a
    // freshly fetched x.com home page.
    headers.delete('x-client-transaction-id');
    const transactionId = await generateTransactionId(request.method, requestPath, {
      refresh: transactionIdRequired && (attempts > 1 || transactionIdFailed),
      required: transactionIdRequired,
      waitUntil: options.waitUntil
    });
    transactionIdFailed = transactionId === null;
    if (transactionId) {
      headers.set('x-client-transaction-id', transactionId);
    }

    const { authToken, csrfToken, username } = account;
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
      newRequestInit.headers = headers;

      const newRequest = new Request(apiUrl, newRequestInit);
      const startTime = performance.now();
      response = await fetch(newRequest);
      const endTime = performance.now();
      console.log(`Fetch completed in ${endTime - startTime}ms`);

      const rawBody = await response.text();
      const decodedBody = extractJsonObject(rawBody);

      const rateLimitRemaining = response.headers.get('x-rate-limit-remaining');
      const rateLimitLimit = response.headers.get('x-rate-limit-limit');
      console.log(
        `Rate limit remaining for account: ${rateLimitRemaining ?? 'N/A'} of ${rateLimitLimit ?? 'N/A'} `
      );
      const rateLimitReset = response.headers.get('x-rate-limit-reset');
      const rateLimitResetDate = new Date(Number(rateLimitReset ?? '0') * 1000);
      console.log(`Rate limit reset for account: ${rateLimitResetDate}`);
      const rateLimited = rateLimitRemaining === '0' || response.status === 429;
      if (rateLimited) {
        const now = Date.now();
        const resetMs = rateLimitReset ? Number(rateLimitReset) * 1000 : 0;
        const expiresAt =
          Number.isFinite(resetMs) && resetMs > now
            ? Math.min(resetMs, now + MAX_RATE_LIMIT_COOLDOWN_MS)
            : now + ERROR_COOLDOWN_MS;
        setAccountCooldown(username, endpointBucket, expiresAt);
      } else if (response.status === 401 || response.status === 403) {
        setAccountCooldown(username, endpointBucket, Date.now() + ERROR_COOLDOWN_MS);
      }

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
          const outcome = classifyAPIErrors(json, decodedBody, response.status, {
            accountSuspended: Boolean(account.suspended)
          });
          if (outcome.action === 'respond') {
            return { ok: false, response: outcome.response };
          }
          errors = outcome.action === 'retry';
          alertDiscord = outcome.action === 'retry' && outcome.alert !== false;
          if (errors && isTemporaryAccountSuspension(json)) {
            temporarySuspensions++;
            if (temporarySuspensions === TEMP_SUSPENSIONS_BEFORE_ACTIVE_ACCOUNT) {
              requireActiveAccount = true;
              console.log(
                `${TEMP_SUSPENSIONS_BEFORE_ACTIVE_ACCOUNT} temporary suspensions; requiring an account that is not marked suspended`
              );
            }
          }
          if (errors && !rateLimited && isTwitterAccountError(json)) {
            setAccountCooldown(username, endpointBucket, Date.now() + ERROR_COOLDOWN_MS);
          }
        }

        if (env.EXCEPTION_DISCORD_WEBHOOK && alertDiscord) {
          const alertPromise = sendDiscordAlert(
            env,
            username,
            requestPath,
            asRecord(json)?.['errors'],
            formatVariablesForAlert(url)
          ).catch(alertErr => {
            console.error('Discord exception alert failed', {
              username: redactUsername ? '[REDACTED]' : username,
              requestPath,
              error: alertErr
            });
          });
          if (options.waitUntil) {
            try {
              options.waitUntil(alertPromise);
            } catch {
              await alertPromise;
            }
          } else {
            await alertPromise;
          }
        }

        if (twitterResponseLooksEmpty(json) && !isSearchTimelineClientErrorResponse(json)) {
          console.log(
            `No data was sent. Response code ${response.status}. Data sent`,
            rawBody ?? '[empty]'
          );
          errors = true;
        }

        if (!errors && username && rawBody.includes(username)) {
          console.log('Username is leaking, vaporizing object...');
          json = filterObject(json, username);
        }
      } catch (e) {
        console.log('Error parsing JSON:', e);
        errors = true;
      }

      if (!errors && keepRawBody) {
        rawText = rawBody;
      }
    }

    if (errors) {
      console.log(`Account is not working, trying another one...`);
      attempts++;
      if (attempts > maxAttempts) {
        console.log('Maximum failed attempts reached');
        return { ok: false, response: jsonError('Maximum failed attempts reached', 502) };
      }
    }
  } while (errors);

  console.log(`Got our response with code ${response.status}, we're done here!`);

  return {
    ok: true,
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
    json,
    rawText
  };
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
export async function proxyTwitterRequest(
  request: Request,
  env: ProxyEnv,
  options: ProxyTwitterOptions = {}
): Promise<Response> {
  const result = await proxyTwitterJson(request, env, options);
  if (!result.ok) {
    return result.response;
  }
  const body = result.rawText !== undefined ? result.rawText : JSON.stringify(result.json);
  return new Response(body, {
    status: result.status,
    statusText: result.statusText,
    headers: result.headers
  });
}
