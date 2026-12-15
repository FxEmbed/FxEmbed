export const sanitizeText = (text: string) => {
  return text
    .replace(/"/g, '&#34;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
};

export const unescapeText = (text: string) => {
  return text
    .replace(/&#34;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
};

export const formatReplyingToAuthorLabel = (replyingTo: {
  display_name?: string;
  screen_name: string;
}): string => {
  const displayName = replyingTo.display_name?.trim();
  return displayName ? `${displayName} (@${replyingTo.screen_name})` : `@${replyingTo.screen_name}`;
};

export const truncateWithEllipsis = (str: string, maxLength: number): string => {
  const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
  const segments = segmenter.segment(str);
  let truncated = '';
  let length = 0;

  for (const segment of segments) {
    if (length + segment.segment.length > maxLength - 1) {
      break;
    }
    truncated += segment.segment;
    length += segment.segment.length;
  }

  return truncated.length < str.length ? truncated + '…' : truncated;
};

export async function withTimeout<T>(
  asyncTask: (signal: AbortSignal) => Promise<T>,
  timeout: number = 3500,
  retries: number = 3
): Promise<T> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
    const result = await asyncTask(controller.signal);
    clearTimeout(timeoutId);
    return result;
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      if (retries > 0) {
        // Try again, reducing the retries count
        return withTimeout(asyncTask, timeout, retries - 1);
      }
      throw new Error('Request has timed out too many times', { cause: error });
    } else {
      throw error as Error;
    }
  }
}

export const formatNumber = (num: number) => {
  if (num >= 1e6) {
    return (num / 1e6).toFixed(2) + 'M';
  } else if (num >= 1e3) {
    return (num / 1e3).toFixed(1) + 'K';
  } else {
    return num.toString();
  }
};

export const generateSnowflake = () => {
  const epoch = 1288834974657n; /* Twitter snowflake epoch */
  const timestamp = BigInt(Date.now()) - epoch;
  return String((timestamp << 22n) | BigInt(Math.floor(Math.random() * 696969)));
};

export const escapeRegex = (text: string) => {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

export const formatImageUrl = (url: string, name = 'orig') => {
  try {
    const urlObj = new URL(url);
    // remove existing name in url in case of conflicting
    // e.g. https://pbs.twimg.com/media/foobar.jpg:orig
    urlObj.pathname = urlObj.pathname.replace(/:\w+$/, '');

    if (name) {
      // add name parameter to url
      urlObj.searchParams.set('name', name);
    } else {
      urlObj.searchParams.delete('name');
    }
    return urlObj.toString();
  } catch (_e) {
    return url;
  }
};

/**
 * Wraps foreign links through our API to prevent Telegram Instant View from crawling them directly.
 * This prevents IV generation failures due to external site issues.
 */
export const wrapForeignLinks = (url: string, apiHost: string): string => {
  let unwrap = false;
  const whitelistedDomains = ['fxtwitter.com', 'fixupx.com', 'fxbsky.app'];
  try {
    const urlObj = new URL(url);

    if (!whitelistedDomains.includes(urlObj.hostname)) {
      unwrap = true;
    }
  } catch (_e) {
    unwrap = true;
  }

  return unwrap ? `https://${apiHost}/2/hit?url=${encodeURIComponent(url)}` : url;
};

/**
 * X keeps scheme-less link text such as `example.com` as the URL entity value.
 * Treat a value shaped like a host name as an https URL so it can be opened and redirected.
 */
export const normalizeLinkHref = (url: string): string => {
  if (/^[a-z][a-z\d+.-]*:/i.test(url)) return url;
  const bareHost = /^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$/i;
  return bareHost.test(url) ? `https://${url}` : url;
};

export const isParamTruthy = (param: string | undefined) => {
  if (typeof param !== 'string') {
    return false;
  }
  if (param === '') {
    return true;
  }
  const value = param.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
};

/** X/Twitter status snowflake as a string of digits; bounds match URL parsing in embed routes. */
export const TWITTER_NUMERIC_STATUS_ID_PATTERN = /^\d{2,20}$/;

export const isTwitterNumericStatusId = (id: string): boolean =>
  TWITTER_NUMERIC_STATUS_ID_PATTERN.test(id);
