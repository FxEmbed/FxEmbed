import type { AnyNode } from 'domhandler';
import { load, CheerioAPI } from 'cheerio';
import { chromeDesktopUserAgent } from '../../../../helpers/user-agent.js';
import { Cubic } from './cubic.js';
import { isOdd, interpolate, convertRotationToMatrix, floatToHex } from './utils.js';

// Cached fetch helper that uses Cloudflare Worker cache
async function cachedFetch(
  input: RequestInfo,
  init?: RequestInit,
  fetchNew = false
): Promise<Response> {
  const startTime = performance.now();
  const request = new Request(fetchNew ? input + `?${Math.random()}` : input, init);
  // @ts-expect-error caches may be absent in non-Worker contexts
  const cache = globalThis.caches?.default;
  if (!fetchNew && cache) {
    const cachedResponse = await cache.match(request);
    if (cachedResponse) {
      const endTime = performance.now();
      console.log(`Cache hit for ${input} in ${endTime - startTime}ms`);
      return cachedResponse.clone();
    }
  }
  const response = await fetch(request);
  if (request.method === 'GET' && response.ok) {
    const endTime = performance.now();
    console.log(`Cache miss for ${input} in ${endTime - startTime}ms`);
    const clonedResponse = response.clone();
    const cacheHeaders = new Headers();
    cacheHeaders.set('cache-control', `public, max-age=300`);
    const newResponse = new Response(clonedResponse.body, {
      status: clonedResponse.status,
      statusText: clonedResponse.statusText,
      headers: cacheHeaders
    });
    const cacheRequest = new Request(input, init);
    if (cache) {
      await cache.put(cacheRequest, newResponse);
    }
  }
  return response;
}

/**
 * Handle X.com migration (refresh meta and form-based redirect)
 */
export async function handleXMigration(fetchNewHomePage = false): Promise<CheerioAPI> {
  const homeUrl = 'https://x.com/home';
  let resp = await cachedFetch(
    homeUrl,
    {
      headers: {
        'User-Agent': chromeDesktopUserAgent
      }
    },
    fetchNewHomePage
  );
  let html = await resp.text();
  let $ = load(html);

  const migrationRegex =
    /(https?:\/\/(?:www\.)?(?:twitter|x)\.com(?:\/x)?\/migrate[/?]tok=[A-Za-z0-9%\-_]+)/;

  const metaRefresh = $('meta[http-equiv="refresh"]').get(0);
  let migMatch: RegExpMatchArray | null = null;
  if (metaRefresh) {
    migMatch = $(metaRefresh).toString().match(migrationRegex);
  }
  if (!migMatch) {
    migMatch = html.match(migrationRegex);
  }
  if (migMatch) {
    resp = await cachedFetch(migMatch[1]);
    html = await resp.text();
    $ = load(html);
  }

  const form = $('form[name="f"]').length
    ? $('form[name="f"]')
    : $('form[action="https://x.com/x/migrate"]');
  if (form.length) {
    const actionUrl = form.attr('action') || 'https://x.com/x/migrate';
    const method = (form.attr('method') || 'POST').toUpperCase();
    const inputs = form.find('input').toArray();
    const data: Record<string, string> = {};
    inputs.forEach(input => {
      const name = $(input).attr('name');
      const val = $(input).attr('value') || '';
      if (name) data[name] = val;
    });
    if (method === 'GET') {
      const url = actionUrl + '?' + new URLSearchParams(data).toString();
      resp = await cachedFetch(url);
    } else {
      const body = new URLSearchParams(data).toString();
      resp = await cachedFetch(actionUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body
      });
    }
    html = await resp.text();
    $ = load(html);
  }

  return $;
}

const ON_DEMAND_FILE_REGEX = /,(\d+):["']ondemand\.s["']/;
const ON_DEMAND_HASH_PATTERN = (index: string) => new RegExp(`,${index}:"([0-9a-f]+)"`);
const INDICES_REGEX = /\(\w\[(\d{1,2})\],\s*16\)/g;
const STATIC_ASSET_IMPORT_REGEX = /(?:from|import)["']\.\/assets\/([A-Za-z0-9_-]+\.js)["']/g;
const GENERATOR_IMPORT_REGEX =
  /import\(`\.\/([A-Za-z0-9_-]+\.js)`\)\.then\(\w+=>\w+\.default\(\)\)/;

/** How long an initialized generator is reused; matches the cachedFetch max-age. */
const GENERATOR_TTL_MS = 5 * 60_000;
/** After a failed init, best-effort callers skip generation for this long. */
const GENERATOR_FAILURE_BACKOFF_MS = 60_000;

let cachedGenerator: { tx: ClientTransaction; expires: number } | undefined;
let lastGeneratorFailure = 0;

/**
 * Returns a ClientTransaction, reused across requests in this isolate so a
 * transaction id on every proxied request does not re-parse x.com/home each time.
 * Only resolved instances are shared (never an in-flight promise, which Workers
 * may cancel when the request that started it ends).
 *
 * @param options.refresh - Bypass the memo and the HTTP cache and fetch a fresh home page
 * @param options.ignoreBackoff - Try even if a recent init failed (for callers that need the id)
 */
export async function getClientTransaction(
  options: { refresh?: boolean; ignoreBackoff?: boolean } = {}
): Promise<ClientTransaction> {
  const { refresh = false, ignoreBackoff = false } = options;
  const now = Date.now();
  if (!refresh && cachedGenerator && cachedGenerator.expires > now) {
    return cachedGenerator.tx;
  }
  if (!refresh && !ignoreBackoff && now - lastGeneratorFailure < GENERATOR_FAILURE_BACKOFF_MS) {
    throw new Error('Skipping transaction id generation after a recent failure');
  }
  try {
    const tx = await ClientTransaction.create(refresh);
    cachedGenerator = { tx, expires: Date.now() + GENERATOR_TTL_MS };
    lastGeneratorFailure = 0;
    return tx;
  } catch (e) {
    cachedGenerator = undefined;
    lastGeneratorFailure = Date.now();
    throw e;
  }
}

/** Test hook: forget the memoized generator and failure backoff. */
export function resetClientTransactionCache(): void {
  cachedGenerator = undefined;
  lastGeneratorFailure = 0;
}

export class ClientTransaction {
  private homePage: CheerioAPI;
  private defaultRowIndex!: number;
  private defaultKeyBytesIndices!: number[];
  private key!: string;
  private keyBytes!: number[];
  private animationKey!: string;

  static ADDITIONAL_RANDOM_NUMBER = 3;
  static DEFAULT_KEYWORD = 'obfiowerehiring';

  private constructor(homePage: CheerioAPI) {
    this.homePage = homePage;
  }

  static async create(fetchNewHomePage = false): Promise<ClientTransaction> {
    if (fetchNewHomePage) {
      console.log(`Let's try fetching the home page again`);
    }
    const page = await handleXMigration(fetchNewHomePage);
    const tx = new ClientTransaction(page);
    await tx.init();
    return tx;
  }

  private async init(): Promise<void> {
    const [rowIndex, keyIndices] = await this.getIndices();
    this.defaultRowIndex = rowIndex;
    this.defaultKeyBytesIndices = keyIndices;
    this.key = this.getKey();
    this.keyBytes = this.getKeyBytes(this.key);
    this.animationKey = this.getAnimationKey();
    console.log('Animation key:', this.animationKey);
  }

  private async getIndices(): Promise<[number, number[]]> {
    const html = this.homePage.html() || '';
    const ondemand = await this.indicesFromOndemand(html);
    if (ondemand) return ondemand;
    const xweb = await this.indicesFromXWebSign(html);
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

  private async indicesFromOndemand(html: string): Promise<[number, number[]] | null> {
    const indexMatch = ON_DEMAND_FILE_REGEX.exec(html);
    if (!indexMatch?.[1]) return null;
    const hashMatch = ON_DEMAND_HASH_PATTERN(indexMatch[1]).exec(html);
    if (!hashMatch?.[1]) {
      throw new Error("Couldn't get on-demand file hash");
    }
    const url = `https://abs.twimg.com/responsive-web/client-web/ondemand.s.${hashMatch[1]}a.js`;
    const text = await (await cachedFetch(url)).text();
    const indices = this.parseKeyByteIndices(text);
    if (!indices) throw new Error("Couldn't get KEY_BYTE indices");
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
  private async indicesFromXWebSign(html: string): Promise<[number, number[]] | null> {
    const entryMatch = html.match(
      /https:\/\/abs\.twimg\.com\/x-web\/x-web\/entry-client[^"'\\\s]+/
    );
    if (!entryMatch) return null;
    const entryUrl = entryMatch[0];
    const entryJs = await (await cachedFetch(entryUrl)).text();
    const assetBase = entryUrl.slice(0, entryUrl.lastIndexOf('/') + 1);
    const fetchText = async (name: string) =>
      (await cachedFetch(`${assetBase}assets/${name.replace(/^(\.\/)?(assets\/)?/, '')}`)).text();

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
      if (parsed) return parsed;
    }

    // Layout B (current): hashed chunk names. Scan the modules the entry statically
    // imports for the transaction middleware and follow its lazy generator import.
    // Candidate fetches tolerate failures so one dead asset cannot abort the scan.
    const candidates = [
      ...new Set([...entryJs.matchAll(STATIC_ASSET_IMPORT_REGEX)].map(m => m[1]))
    ];
    const texts = await Promise.all(candidates.map(c => fetchText(c).catch(() => '')));
    for (const text of texts) {
      if (!text.includes('client-transaction-id')) continue;
      const chunk = text.match(GENERATOR_IMPORT_REGEX)?.[1];
      if (!chunk) continue;
      const parsed = this.parseKeyByteIndices(await fetchText(chunk));
      if (parsed) return parsed;
    }
    return null;
  }

  private getKey(): string {
    const elem = this.homePage('[name="twitter-site-verification"]').first();
    const content = elem.attr('content');
    if (!content) {
      throw new Error("Couldn't get key from the page source");
    }
    console.log(`Key: ${content}`);
    return content;
  }

  private getKeyBytes(key: string): number[] {
    const binary = atob(key);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return Array.from(bytes);
  }

  /**
   * The four animation frames are `<svg id="loading-x-anim-0..3">`. x.com also ships
   * `<style id="loading-x-anim-css">` and a wrapper `<div id="loading-x-anim-svgs">`,
   * so a bare `[id^="loading-x-anim"]` prefix match shifts every index; only accept
   * numbered ids.
   */
  private getFrames(): AnyNode[] {
    return this.homePage('[id^="loading-x-anim-"]')
      .toArray()
      .filter(el => /^loading-x-anim-\d+$/.test(this.homePage(el).attr('id') ?? ''));
  }

  private get2dArray(): number[][] {
    const frames = this.getFrames();
    const idx = this.keyBytes[5] % 4;
    const el = frames[idx];
    const $el = this.homePage(el);
    const g = $el.children().first();
    const pathEl = g.children().eq(1);
    const d = pathEl.attr('d');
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
    const fromColor = [...frames.slice(0, 3).map(v => v), 1];
    const toColor = [...frames.slice(3, 6).map(v => v), 1];
    const toRot = [this.solve(frames[6], 60, 360, true)];
    const curves = frames.slice(7).map((v, i) => this.solve(v, isOdd(i), 1, false));
    const cubic = new Cubic(curves);
    const f = cubic.getValue(targetTime);
    const color = interpolate(fromColor, toColor, f).map(v => Math.max(0, Math.min(255, v)));
    const rot = interpolate([0], toRot, f);
    const matrix = convertRotationToMatrix(rot[0]);

    const hexArr: string[] = [];
    color.slice(0, -1).forEach(v => hexArr.push(Math.round(v).toString(16)));
    matrix.forEach(val => {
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
    });
    hexArr.push('0', '0');
    return hexArr.join('').replace(/[.-]/g, '');
  }

  private getAnimationKey(): string {
    const total = 4096;
    const rowIndex = this.keyBytes[this.defaultRowIndex] % 16;
    let frameTime = this.defaultKeyBytesIndices
      .map(i => this.keyBytes[i] % 16)
      .reduce((a, b) => a * b, 1);
    frameTime = Math.round(frameTime / 10) * 10;
    const grid = this.get2dArray();
    const row = grid[rowIndex];
    const t = frameTime / total;
    return this.animate(row, t);
  }

  async generateTransactionId(method: string, path: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000 - 1682924400);
    const timeBytes = [0, 1, 2, 3].map(i => (now >> (i * 8)) & 0xff);
    const hashInput = `${method}!${path}!${now}${ClientTransaction.DEFAULT_KEYWORD}${this.animationKey}`;

    const encoder = new TextEncoder();
    const data = encoder.encode(hashInput);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const fullHash = new Uint8Array(hashBuffer);
    const hashBytes = Array.from(fullHash.slice(0, 16));
    const rnd = Math.floor(Math.random() * 256);
    const arr = [
      ...this.keyBytes,
      ...timeBytes,
      ...hashBytes.slice(0, 16),
      ClientTransaction.ADDITIONAL_RANDOM_NUMBER
    ];
    const xored = arr.map(x => x ^ rnd);
    const outBytes = new Uint8Array([rnd, ...xored]);
    let binary = '';
    outBytes.forEach(b => (binary += String.fromCharCode(b)));
    const base64 = btoa(binary);
    return base64.replace(/=+$/, '');
  }
}
