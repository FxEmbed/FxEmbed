import { decodeHTMLAttribute } from 'entities';
import { chromeDesktopUserAgent } from '../../../../helpers/user-agent.js';
import { Cubic } from './cubic.js';
import { isOdd, interpolate, convertRotationToMatrix, floatToHex } from './utils.js';

const TEXT_ENCODER = new TextEncoder();

/** Cache TTL for x.com/home and derived generator state (5 minutes). */
const HOME_CACHE_TTL_SECONDS = 300;
/** Cache TTL for content-addressed abs.twimg.com JS chunks and entry -> indices map (24 hours). */
const IMMUTABLE_ASSET_CACHE_TTL_SECONDS = 24 * 60 * 60;

const CTID_CACHE_ORIGIN = 'https://x-ctid-cache.internal';

function getDefaultCache(): Cache | undefined {
  // @ts-expect-error caches may be absent in non-Worker contexts
  return globalThis.caches?.default;
}

async function putCachedResponse(
  cache: Cache,
  key: RequestInfo,
  response: Response,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<void> {
  const write = cache.put(key, response).catch(() => {});
  if (waitUntil) {
    try {
      waitUntil(write);
      return;
    } catch {
      // The execution context is unavailable. Finish the write in this request.
    }
  }
  await write;
}

type FetchedText = { text: string; createdAt: number };

async function cachedFetch(
  url: string,
  init?: RequestInit,
  fetchNew = false,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<FetchedText> {
  const startTime = performance.now();
  const request = new Request(url, init);
  const cache = request.method === 'GET' ? getDefaultCache() : undefined;
  const maxAge = url.startsWith('https://abs.twimg.com/')
    ? IMMUTABLE_ASSET_CACHE_TTL_SECONDS
    : HOME_CACHE_TTL_SECONDS;
  if (!fetchNew && cache) {
    const hit = await cache.match(request);
    if (hit) {
      const createdAt = Number(hit.headers.get('x-ctid-created-at') ?? NaN);
      const age = Date.now() - createdAt;
      if (age >= 0 && age < maxAge * 1000) {
        const endTime = performance.now();
        console.log(`Cache hit for ${url} in ${endTime - startTime}ms`);
        return { text: await hit.text(), createdAt };
      }
    }
  }
  const response = await fetch(fetchNew ? new Request(url + `?${Math.random()}`, init) : request);
  const endTime = performance.now();
  console.log(`Cache miss for ${url} in ${endTime - startTime}ms`);
  const createdAt = Date.now();
  if (response.ok && cache) {
    const cached = new Response(response.clone().body, {
      headers: {
        'cache-control': `public, max-age=${maxAge}`,
        'x-ctid-created-at': String(createdAt)
      }
    });
    await putCachedResponse(cache, request, cached, waitUntil);
  }
  return { text: await response.text(), createdAt };
}

function getHtmlAttr(tagAttrs: string, attrName: string): string | undefined {
  const re = new RegExp(
    `(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`,
    'i'
  );
  const m = re.exec(tagAttrs);
  if (!m) return undefined;
  const raw = m[1] ?? m[2] ?? m[3] ?? '';
  return raw.includes('&') ? decodeHTMLAttribute(raw) : raw;
}

/**
 * x-web maps logical asset URLs to content-addressed files via an inline import
 * map. Relative imports in the entry use the logical names, so fetch through the
 * map before requesting any chunk.
 */
function parseImportMap(html: string, baseUrl: string): Map<string, string> {
  const map = new Map<string, string>();
  const match = html.match(IMPORT_MAP_SCRIPT_REGEX);
  if (!match?.[1]) return map;
  try {
    const parsed = JSON.parse(match[1]) as { imports?: Record<string, unknown> };
    for (const [key, value] of Object.entries(parsed.imports ?? {})) {
      if (typeof value !== 'string') continue;
      try {
        map.set(new URL(key, baseUrl).href, new URL(value, baseUrl).href);
      } catch {
        /* ignore malformed entry */
      }
    }
  } catch {
    /* ignore malformed import map */
  }
  return map;
}

const MIGRATION_REGEX =
  /(https?:\/\/(?:www\.)?(?:twitter|x)\.com(?:\/x)?\/migrate[/?]tok=[A-Za-z0-9%+/=_-]+)/;
const META_REFRESH_REGEX = /<meta\b[^>]*\bhttp-equiv\s*=\s*["']?refresh["']?[^>]*>/i;
const FORM_REGEX = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
const INPUT_REGEX = /<input\b([^>]*)>/gi;

/**
 * Handle X.com migration (refresh meta and form-based redirect)
 */
export async function handleXMigration(
  fetchNewHomePage = false,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<string> {
  return (await fetchHomePage(fetchNewHomePage, waitUntil)).text;
}

async function fetchHomePage(
  fetchNewHomePage: boolean,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<FetchedText> {
  const homeUrl = 'https://x.com/home';
  let page = await cachedFetch(
    homeUrl,
    {
      headers: {
        'User-Agent': chromeDesktopUserAgent
      }
    },
    fetchNewHomePage,
    waitUntil
  );
  const metaRefresh = page.text.match(META_REFRESH_REGEX);
  let migMatch: RegExpMatchArray | null = metaRefresh
    ? decodeHTMLAttribute(metaRefresh[0]).match(MIGRATION_REGEX)
    : null;
  if (!migMatch) {
    migMatch = page.text.match(MIGRATION_REGEX);
  }
  if (migMatch) {
    page = await cachedFetch(migMatch[1], undefined, false, waitUntil);
  }

  let matchedForm: { attrs: string; body: string } | null = null;
  FORM_REGEX.lastIndex = 0;
  let fm: RegExpExecArray | null;
  while ((fm = FORM_REGEX.exec(page.text)) !== null) {
    const attrs = fm[1] ?? '';
    const name = getHtmlAttr(attrs, 'name');
    const action = getHtmlAttr(attrs, 'action');
    if (name === 'f') {
      matchedForm = { attrs, body: fm[2] ?? '' };
      break;
    }
    if (!matchedForm && action === 'https://x.com/x/migrate') {
      matchedForm = { attrs, body: fm[2] ?? '' };
    }
  }

  if (matchedForm) {
    const actionUrl = getHtmlAttr(matchedForm.attrs, 'action') || 'https://x.com/x/migrate';
    const method = (getHtmlAttr(matchedForm.attrs, 'method') || 'POST').toUpperCase();
    const data: Record<string, string> = {};
    INPUT_REGEX.lastIndex = 0;
    let im: RegExpExecArray | null;
    while ((im = INPUT_REGEX.exec(matchedForm.body)) !== null) {
      const inputAttrs = im[1] ?? '';
      const name = getHtmlAttr(inputAttrs, 'name');
      const val = getHtmlAttr(inputAttrs, 'value') || '';
      if (name) data[name] = val;
    }
    if (method === 'GET') {
      const url = actionUrl + '?' + new URLSearchParams(data).toString();
      page = await cachedFetch(url, undefined, false, waitUntil);
    } else {
      const body = new URLSearchParams(data).toString();
      page = await cachedFetch(
        actionUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body
        },
        false,
        waitUntil
      );
    }
  }

  return page;
}

const ON_DEMAND_FILE_REGEX = /,(\d+):["']ondemand\.s["']/;
const ON_DEMAND_HASH_PATTERN = (index: string) => new RegExp(`,${index}:"([0-9a-f]+)"`);
const INDICES_REGEX = /\(\w\[(\d{1,2})\],\s*16\)/g;
const STATIC_ASSET_IMPORT_REGEX = /(?:from|import)["']\.\/assets\/([A-Za-z0-9_-]+\.js)["']/g;
const GENERATOR_IMPORT_REGEX =
  /import\(`\.\/([A-Za-z0-9_-]+\.js)`\)\.then\(\w+=>\w+\.default\(\)\)/;
const IMPORT_MAP_SCRIPT_REGEX =
  /<script\b[^>]*\btype\s*=\s*["']?importmap["']?[^>]*>([\s\S]*?)<\/script\s*>/i;
const META_TAG_REGEX = /<meta\b([^>]*)>/gi;
const ANIM_SVG_REGEX = /<svg\b([^>]*)>([\s\S]*?)<\/svg>/gi;
const SVG_TAG_REGEX = /<!--[\s\S]*?-->|<(\/?)([\w:-]+)\b([^>]*)>/g;
const ANIM_ID_REGEX = /^loading-x-anim-\d+$/;

/** How long an initialized generator is reused; matches the cachedFetch max-age. */
const GENERATOR_TTL_MS = HOME_CACHE_TTL_SECONDS * 1000;
/** After a failed init, best-effort callers skip generation for this long. */
const GENERATOR_FAILURE_BACKOFF_MS = 60_000;

let cachedGenerator: ClientTransaction | undefined;
let generatorBackoffUntil = 0;
/** Entry URL (with import-map digest when present) -> [rowIndex, keyIndices]. */
const entryIndicesCache = new Map<string, [number, number[]]>();
/** Incremented by resetClientTransactionCache() so tests stay isolated in Cache API. */
let cacheEpoch = 0;

function stateCacheUrl(): string {
  return `${CTID_CACHE_ORIGIN}/v1/${cacheEpoch}/state`;
}

function entryIndicesCacheUrl(cacheKey: string): string {
  return `${CTID_CACHE_ORIGIN}/v1/${cacheEpoch}/indices/${encodeURIComponent(cacheKey)}`;
}

async function entryIndicesCacheKey(
  entryUrl: string,
  importMap: Map<string, string>
): Promise<string> {
  if (importMap.size === 0) return entryUrl;
  const serialized = [...importMap.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}\0${value}`)
    .join('\n');
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', TEXT_ENCODER.encode(serialized))
  );
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${entryUrl}#importmap=${hex}`;
}

async function readCachedState(): Promise<ClientTransaction | null> {
  const cache = getDefaultCache();
  if (!cache) return null;
  try {
    const res = await cache.match(stateCacheUrl());
    if (!res) return null;
    const state = (await res.json()) as Partial<{
      createdAt: number;
      keyBytes: number[];
      animationKey: string;
    }>;
    const now = Date.now();
    if (
      typeof state?.createdAt === 'number' &&
      state.createdAt <= now &&
      state.createdAt + GENERATOR_TTL_MS > now &&
      Array.isArray(state.keyBytes) &&
      state.keyBytes.length > 0 &&
      typeof state.animationKey === 'string' &&
      state.animationKey.length > 0
    ) {
      return ClientTransaction.fromPrecomputed(
        new Uint8Array(state.keyBytes),
        state.animationKey,
        state.createdAt
      );
    }
  } catch {
    /* ignore cache read errors */
  }
  return null;
}

async function writeCachedState(
  tx: ClientTransaction,
  waitUntil?: (p: Promise<unknown>) => void
): Promise<void> {
  const cache = getDefaultCache();
  const maxAge = Math.floor((tx.expires - Date.now()) / 1000);
  if (!cache || maxAge <= 0) return;
  const { keyBytes, animationKey } = tx.exportState();
  const payload = JSON.stringify({
    createdAt: tx.createdAt,
    keyBytes: Array.from(keyBytes),
    animationKey
  });
  const response = new Response(payload, {
    headers: {
      'content-type': 'application/json',
      'cache-control': `public, max-age=${maxAge}`
    }
  });
  await putCachedResponse(cache, stateCacheUrl(), response, waitUntil);
}

async function readCachedEntryIndices(entryUrl: string): Promise<[number, number[]] | null> {
  const mem = entryIndicesCache.get(entryUrl);
  if (mem) return mem;
  const cache = getDefaultCache();
  if (!cache) return null;
  try {
    const res = await cache.match(entryIndicesCacheUrl(entryUrl));
    if (!res) return null;
    const parsed = (await res.json()) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'number' &&
      Array.isArray(parsed[1])
    ) {
      const tuple: [number, number[]] = [parsed[0], parsed[1] as number[]];
      entryIndicesCache.set(entryUrl, tuple);
      return tuple;
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function writeCachedEntryIndices(
  entryUrl: string,
  indices: [number, number[]],
  waitUntil?: (p: Promise<unknown>) => void
): Promise<void> {
  entryIndicesCache.set(entryUrl, indices);
  const cache = getDefaultCache();
  if (!cache) return;
  const response = new Response(JSON.stringify(indices), {
    headers: {
      'content-type': 'application/json',
      'cache-control': `public, max-age=${IMMUTABLE_ASSET_CACHE_TTL_SECONDS}`
    }
  });
  await putCachedResponse(cache, entryIndicesCacheUrl(entryUrl), response, waitUntil);
}

/**
 * Returns a ClientTransaction, reused across requests in this isolate so a
 * transaction id on every proxied request does not re-parse x.com/home each time.
 * Only resolved instances are shared (never an in-flight promise, which Workers
 * may cancel when the request that started it ends).
 *
 * @param options.refresh - Bypass the memo and the HTTP cache and fetch a fresh home page
 * @param options.ignoreBackoff - Try even if a recent init failed (for callers that need the id)
 * @param options.waitUntil - Optional ExecutionContext.waitUntil for non-blocking cache writes
 */
export async function getClientTransaction(
  options: {
    refresh?: boolean;
    ignoreBackoff?: boolean;
    waitUntil?: (p: Promise<unknown>) => void;
  } = {}
): Promise<ClientTransaction> {
  const { refresh = false, ignoreBackoff = false, waitUntil } = options;
  const now = Date.now();
  if (!refresh && !ignoreBackoff && now < generatorBackoffUntil) {
    throw new Error('Skipping transaction id generation after a recent failure');
  }
  if (!refresh) {
    if (cachedGenerator && cachedGenerator.expires > now) return cachedGenerator;
    const cached = await readCachedState();
    if (cached) {
      cachedGenerator = cached;
      return cached;
    }
  }
  try {
    let tx = await ClientTransaction.create(refresh, waitUntil);
    // A nearly expired cached page may age out while its scripts are being fetched.
    if (!refresh && tx.expires <= Date.now()) {
      tx = await ClientTransaction.create(true, waitUntil);
    }
    if (tx.expires <= Date.now()) throw new Error('Transaction home page expired during init');
    cachedGenerator = tx;
    generatorBackoffUntil = 0;
    await writeCachedState(tx, waitUntil);
    return tx;
  } catch (e) {
    cachedGenerator = undefined;
    generatorBackoffUntil = Date.now() + GENERATOR_FAILURE_BACKOFF_MS;
    throw e;
  }
}

/** Test hook: forget the memoized generator and failure backoff. */
export function resetClientTransactionCache(): void {
  cachedGenerator = undefined;
  generatorBackoffUntil = 0;
  entryIndicesCache.clear();
  cacheEpoch++;
}

export class ClientTransaction {
  private defaultRowIndex!: number;
  private defaultKeyBytesIndices!: number[];
  private keyBytes!: Uint8Array;
  private animationKey!: string;

  static ADDITIONAL_RANDOM_NUMBER = 3;
  static DEFAULT_KEYWORD = 'obfiowerehiring';

  // The home page, shared state and isolate memo all expire at the same instant.
  private constructor(readonly createdAt: number) {}

  get expires(): number {
    return this.createdAt + GENERATOR_TTL_MS;
  }

  /** Construct a lightweight generator directly from cached keyBytes + animationKey. */
  static fromPrecomputed(
    keyBytes: Uint8Array,
    animationKey: string,
    createdAt = Date.now()
  ): ClientTransaction {
    const tx = new ClientTransaction(createdAt);
    tx.keyBytes = keyBytes;
    tx.animationKey = animationKey;
    return tx;
  }

  exportState(): { keyBytes: Uint8Array; animationKey: string } {
    return { keyBytes: this.keyBytes, animationKey: this.animationKey };
  }

  static async create(
    fetchNewHomePage = false,
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<ClientTransaction> {
    if (fetchNewHomePage) {
      console.log(`Let's try fetching the home page again`);
    }
    const { text: html, createdAt } = await fetchHomePage(fetchNewHomePage, waitUntil);
    const tx = new ClientTransaction(createdAt);
    await tx.init(html, waitUntil);
    return tx;
  }

  private async init(html: string, waitUntil?: (p: Promise<unknown>) => void): Promise<void> {
    const [rowIndex, keyIndices] = await this.getIndices(html, waitUntil);
    this.defaultRowIndex = rowIndex;
    this.defaultKeyBytesIndices = keyIndices;
    const key = this.getKey(html);
    this.keyBytes = this.getKeyBytes(key);
    this.animationKey = this.getAnimationKey(html);
    console.log('Animation key:', this.animationKey);
  }

  private async getIndices(
    html: string,
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<[number, number[]]> {
    const ondemand = await this.indicesFromOndemand(html, waitUntil);
    if (ondemand) return ondemand;
    const xweb = await this.indicesFromXWebSign(html, waitUntil);
    if (xweb) return xweb;
    throw new Error("Couldn't get on-demand file index");
  }

  private parseKeyByteIndices(source: string): [number, number[]] | null {
    const indices: number[] = [];
    let match: RegExpExecArray | null;
    INDICES_REGEX.lastIndex = 0;
    while ((match = INDICES_REGEX.exec(source)) !== null) {
      indices.push(parseInt(match[1], 10));
    }
    if (indices.length < 2) return null;
    console.log(`Indices: ${indices}`);
    return [indices[0], indices.slice(1)];
  }

  private async indicesFromOndemand(
    html: string,
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<[number, number[]] | null> {
    const indexMatch = ON_DEMAND_FILE_REGEX.exec(html);
    if (!indexMatch?.[1]) return null;
    const hashMatch = ON_DEMAND_HASH_PATTERN(indexMatch[1]).exec(html);
    if (!hashMatch?.[1]) {
      throw new Error("Couldn't get on-demand file hash");
    }
    const url = `https://abs.twimg.com/responsive-web/client-web/ondemand.s.${hashMatch[1]}a.js`;
    const cached = await readCachedEntryIndices(url);
    if (cached) {
      console.log(`Indices: ${[cached[0], ...cached[1]]}`);
      return cached;
    }
    const { text } = await cachedFetch(url, undefined, false, waitUntil);
    const indices = this.parseKeyByteIndices(text);
    if (!indices) throw new Error("Couldn't get KEY_BYTE indices");
    await writeCachedEntryIndices(url, indices, waitUntil);
    return indices;
  }

  /**
   * Logged-out x.com no longer inlines ondemand.s. The key-byte indices live in a
   * lazily imported chunk of the x-web bundle. Chunk file names are now opaque
   * hashes (e.g. assets/BmFofgsP.js, no "sign.o-" prefix any more), so the chunk
   * is located structurally: the entry statically imports a module that
   * registers the `x-client-transaction-id` middleware (formerly
   * `x-botox-client-transaction-id`; both names are matched), and that module does
   * `import(`./<chunk>.js`).then(e => e.default())` to load the generator.
   * Older layouts (sign.o-*.js named directly in the entry / sentry-filter chunk)
   * are still tried first; on layouts like the current one that branch is dormant
   * (the entry no longer references those chunks), and its fetch failures
   * intentionally propagate, matching pre-fallback behavior, instead of masking a
   * real layout change with an empty parse.
   */
  private async indicesFromXWebSign(
    html: string,
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<[number, number[]] | null> {
    const entryMatch = html.match(
      /https:\/\/abs\.twimg\.com\/x-web\/x-web\/entry-client[^"'\\\s]+/
    );
    if (!entryMatch) return null;
    const entryUrl = entryMatch[0];
    const importMap = parseImportMap(html, entryUrl);
    const cacheKey = await entryIndicesCacheKey(entryUrl, importMap);

    const cached = await readCachedEntryIndices(cacheKey);
    if (cached) {
      console.log(`Indices: ${[cached[0], ...cached[1]]}`);
      return cached;
    }

    const resolveAssetUrl = (url: string) => importMap.get(url) ?? url;
    const fetchUrlText = async (url: string) =>
      (await cachedFetch(resolveAssetUrl(url), undefined, false, waitUntil)).text;
    const entryJs = await fetchUrlText(entryUrl);
    const assetBase = entryUrl.slice(0, entryUrl.lastIndexOf('/') + 1);
    const fetchText = async (name: string) =>
      fetchUrlText(`${assetBase}assets/${name.replace(/^(\.\/)?(assets\/)?/, '')}`);

    // Layout A (older): sign.o-*.js referenced from the entry or the sentry-filter chunk.
    let signName = entryJs.match(/sign\.o-[A-Za-z0-9_-]+\.js/)?.[0];
    if (!signName) {
      const sentry = entryJs.match(/assets\/sentry-filter-[A-Za-z0-9_-]+\.js/);
      if (sentry) {
        const sentryJs = await fetchText(sentry[0]);
        signName = sentryJs.match(/sign\.o-[A-Za-z0-9_-]+\.js/)?.[0];
      }
    }
    if (signName) {
      const parsed = this.parseKeyByteIndices(await fetchText(signName));
      if (parsed) {
        await writeCachedEntryIndices(cacheKey, parsed, waitUntil);
        return parsed;
      }
    }

    // Layout B (current): hashed chunk names. Scan the modules the entry statically
    // imports for the transaction middleware and follow its lazy generator import.
    // Candidate fetches tolerate failures so one dead asset cannot abort the scan.
    const candidates = [
      ...new Set(
        [...entryJs.matchAll(STATIC_ASSET_IMPORT_REGEX)].map(m => `${assetBase}assets/${m[1]}`)
      )
    ];
    const modules = await Promise.all(
      candidates.map(async url => ({
        url,
        text: await fetchUrlText(url).catch(() => '')
      }))
    );
    for (const { url, text } of modules) {
      if (!text.includes('client-transaction-id')) continue;
      const chunk = text.match(GENERATOR_IMPORT_REGEX)?.[1];
      if (!chunk) continue;
      const moduleUrl = resolveAssetUrl(url);
      const chunkUrl = new URL(`./${chunk}`, moduleUrl).href;
      const parsed = this.parseKeyByteIndices(await fetchUrlText(chunkUrl));
      if (parsed) {
        await writeCachedEntryIndices(cacheKey, parsed, waitUntil);
        return parsed;
      }
    }
    return null;
  }

  private getKey(html: string): string {
    META_TAG_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = META_TAG_REGEX.exec(html)) !== null) {
      const attrs = m[1] ?? '';
      if (getHtmlAttr(attrs, 'name') === 'twitter-site-verification') {
        const content = getHtmlAttr(attrs, 'content');
        if (content) {
          console.log(`Key: ${content}`);
          return content;
        }
      }
    }
    throw new Error("Couldn't get key from the page source");
  }

  private getKeyBytes(key: string): Uint8Array {
    const binary = atob(key);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  /**
   * The four animation frames are `<svg id="loading-x-anim-0..3">`. x.com also ships
   * `<style id="loading-x-anim-css">` and a wrapper `<div id="loading-x-anim-svgs">`,
   * so only numbered `<svg>` elements are accepted.
   */
  private get2dArray(html: string): number[][] {
    const targetIdx = this.keyBytes[5] % 4;
    let frameIndex = 0;
    let targetBody: string | null = null;

    ANIM_SVG_REGEX.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ANIM_SVG_REGEX.exec(html)) !== null) {
      const id = getHtmlAttr(m[1] ?? '', 'id');
      if (id && ANIM_ID_REGEX.test(id)) {
        if (frameIndex === targetIdx) {
          targetBody = m[2] ?? '';
          break;
        }
        frameIndex++;
      }
    }

    if (targetBody === null) {
      throw new Error("Couldn't find path 'd' attribute");
    }

    // Count direct element children of the first top-level <g>, including non-paths.
    let depth = 0;
    let inGroup = false;
    let childIndex = 0;
    let d: string | undefined;
    for (const [, closing, name, attrs] of targetBody.matchAll(SVG_TAG_REGEX)) {
      if (!name) continue; // comment
      if (closing) {
        depth--;
        if (inGroup && depth === 0) break;
        continue;
      }
      if (depth === 0 && name === 'g') {
        if (attrs.endsWith('/')) break;
        inGroup = true;
      } else if (inGroup && depth === 1 && ++childIndex === 2) {
        if (name === 'path') d = getHtmlAttr(attrs, 'd');
        break;
      }
      if (!attrs.endsWith('/')) depth++;
    }

    if (!d) {
      throw new Error("Couldn't find path 'd' attribute");
    }

    return d
      .slice(9)
      .split('C')
      .map(item =>
        item
          .replace(/[^\d]+/g, ' ')
          .trim()
          .split(/\s+/)
          .map(n => parseInt(n, 10))
      );
  }

  private solve(value: number, minVal: number, maxVal: number, rounding: boolean): number {
    const res = (value * (maxVal - minVal)) / 255 + minVal;
    return rounding ? Math.floor(res) : parseFloat(res.toFixed(2));
  }

  private animate(frames: number[], targetTime: number): string {
    const fromColor = [frames[0], frames[1], frames[2], 1];
    const toColor = [frames[3], frames[4], frames[5], 1];
    const toRot = [this.solve(frames[6], 60, 360, true)];
    const curves = frames.slice(7).map((v, i) => this.solve(v, isOdd(i), 1, false));
    const cubic = new Cubic(curves);
    const f = cubic.getValue(targetTime);
    const color = interpolate(fromColor, toColor, f).map(v => Math.max(0, Math.min(255, v)));
    const rot = interpolate([0], toRot, f);
    const matrix = convertRotationToMatrix(rot[0]);

    const hexArr: string[] = [];
    for (let i = 0; i < color.length - 1; i++) {
      hexArr.push(Math.round(color[i]).toString(16));
    }
    for (const val of matrix) {
      let rv = parseFloat(val.toFixed(2));
      if (rv < 0) rv = -rv;
      const hx = floatToHex(rv);
      if (hx.startsWith('.')) {
        hexArr.push(('0' + hx).toLowerCase());
      } else if (hx) {
        hexArr.push(hx.toLowerCase());
      } else {
        hexArr.push('0');
      }
    }
    hexArr.push('0', '0');
    return hexArr.join('').replace(/[.-]/g, '');
  }

  private getAnimationKey(html: string): string {
    const total = 4096;
    const rowIndex = this.keyBytes[this.defaultRowIndex] % 16;
    let frameTime = 1;
    for (const i of this.defaultKeyBytesIndices) {
      frameTime *= this.keyBytes[i] % 16;
    }
    frameTime = Math.round(frameTime / 10) * 10;
    const grid = this.get2dArray(html);
    const row = grid[rowIndex];
    const t = frameTime / total;
    return this.animate(row, t);
  }

  async generateTransactionId(method: string, path: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000 - 1682924400);
    const hashInput = `${method}!${path}!${now}${ClientTransaction.DEFAULT_KEYWORD}${this.animationKey}`;

    const data = TEXT_ENCODER.encode(hashInput);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const fullHash = new Uint8Array(hashBuffer);
    const rnd = Math.floor(Math.random() * 256);

    const keyLen = this.keyBytes.length;
    const outBytes = new Uint8Array(1 + keyLen + 4 + 16 + 1);
    outBytes[0] = rnd;

    let offset = 1;
    for (let i = 0; i < keyLen; i++) {
      outBytes[offset++] = this.keyBytes[i] ^ rnd;
    }
    outBytes[offset++] = (now & 0xff) ^ rnd;
    outBytes[offset++] = ((now >> 8) & 0xff) ^ rnd;
    outBytes[offset++] = ((now >> 16) & 0xff) ^ rnd;
    outBytes[offset++] = ((now >> 24) & 0xff) ^ rnd;
    for (let i = 0; i < 16; i++) {
      outBytes[offset++] = fullHash[i] ^ rnd;
    }
    outBytes[offset] = ClientTransaction.ADDITIONAL_RANDOM_NUMBER ^ rnd;

    const base64 = btoa(String.fromCharCode(...outBytes));
    return base64.replace(/=+$/, '');
  }
}
