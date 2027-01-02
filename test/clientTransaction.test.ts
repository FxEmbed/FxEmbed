/**
 * ClientTransaction index extraction against live x.com and synthetic layout stubs.
 *
 * The happy-path test fetches the live logged-out x.com home page and its x-web
 * chunks directly from x.com / abs.twimg.com rather than committing third-party
 * scripts into the repository. Targeted unit tests use minimal synthetic stubs
 * from helpers/syntheticXWeb.ts for deterministic offline coverage of edge cases
 * and legacy bundle layouts.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  ClientTransaction,
  getClientTransaction,
  handleXMigration,
  resetClientTransactionCache
} from '../packages/atmosphere/src/providers/twitter/proxy/transaction/transaction.js';
import {
  ASSET,
  buildSyntheticHomeHtml,
  DEFAULT_ENTRY_NAME,
  HOME_URL,
  signChunkFor,
  SYNTHETIC_ENTRY_JS,
  SYNTHETIC_GENERATOR_CHUNK,
  SYNTHETIC_MIDDLEWARE_CHUNK,
  SYNTHETIC_REGISTRY_CHUNK,
  SYNTHETIC_XWEB_FIXTURES,
  XWEB_BASE
} from './helpers/syntheticXWeb';

type FixtureMap = Record<string, string>;

const stubFetch = (fixtures: FixtureMap) =>
  vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = fixtures[url];
    if (body === undefined) {
      return new Response('', { status: 404 });
    }
    return new Response(body, { headers: { 'content-type': 'text/javascript' } });
  });

const serve = (fixtures: FixtureMap) => vi.stubGlobal('fetch', stubFetch(fixtures));

describe('ClientTransaction indices extraction', () => {
  let consoleLogs: string[];

  beforeEach(async () => {
    resetClientTransactionCache();
    consoleLogs = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      consoleLogs.push(args.map(a => (typeof a === 'string' ? a : String(a))).join(' '));
    });
    // cachedFetch stores responses in the Workers cache keyed by URL; the home page URL
    // is shared across scenarios, so drop it before each one
    await caches.default.delete(HOME_URL);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test('extracts key-byte indices from hashed chunks (x-web layout)', async () => {
    serve(SYNTHETIC_XWEB_FIXTURES);

    const tx = await ClientTransaction.create();
    expect(consoleLogs).toContain('Indices: 0,13,31,41');
    expect(consoleLogs.some(l => /^Animation key: [0-9a-f]+$/.test(l))).toBe(true);

    const id = await tx.generateTransactionId('GET', '/i/api/graphql/xxxx/SearchTimeline');
    // 48 key bytes + 4 time bytes + 16 hash bytes + 1 constant + 1 random xor byte
    expect(atob(id).length).toBe(70);
  });

  // GitHub Actions runs on Azure datacenter IPs that x.com routinely blocks/challenges.
  test.skipIf(process.env.CI === 'true')(
    'extracts key-byte indices from live x.com',
    { timeout: 15_000 },
    async () => {
      const tx = await ClientTransaction.create();
      expect(consoleLogs.some(l => /^Indices: \d+(,\d+)+$/.test(l))).toBe(true);
      expect(consoleLogs.some(l => /^Animation key: [0-9a-f]+$/.test(l))).toBe(true);

      const id = await tx.generateTransactionId('GET', '/i/api/graphql/xxxx/SearchTimeline');
      // 48 key bytes + 4 time bytes + 16 hash bytes + 1 constant + 1 random xor byte
      expect(atob(id).length).toBe(70);
    }
  );

  test('decodes numeric and named references in migration inputs exactly once', async () => {
    const requests: Request[] = [];
    vi.stubGlobal('fetch', async (request: Request) => {
      requests.push(request);
      return new Response(
        request.method === 'POST'
          ? 'done'
          : '<form name="f"><input name="tok" value="&#43;&#x2F;&#61;&plus;&amp;quot;&quot;"></form>'
      );
    });
    expect(await handleXMigration()).toBe('done');
    const body = await requests[1].formData();
    expect(body.get('tok')).toBe('+/=+&quot;"');
  });

  test('decodes the verification key and uses the second direct child of the frame group', async () => {
    serve(SYNTHETIC_XWEB_FIXTURES);
    const baseline = await ClientTransaction.create();

    resetClientTransactionCache();
    await caches.default.delete(HOME_URL);

    const html = buildSyntheticHomeHtml()
      .replace('/', '&#x2F;')
      .replace(
        /(<svg [^>]*id="loading-x-anim-\d+"[^>]*>)<g><path [^>]*><\/path>/g,
        '$1<defs><path d="decoy"/><path d="decoy"/></defs><g><!-- ignored --><title>frame</title>'
      );
    serve({
      ...SYNTHETIC_XWEB_FIXTURES,
      [HOME_URL]: html
    });
    const tx = await ClientTransaction.create();
    expect(tx.exportState().animationKey).toBe(baseline.exportState().animationKey);
  });

  test.each([false, true])(
    'shares one expiry and finishes cache writes (waitUntil throws: %s)',
    async throws => {
      // Simulate a shared Cache API that can return expired entries, even across isolate resets.
      const storage = new Map<string, Response>();
      const keyOf = (key: string | Request) =>
        typeof key === 'string' ? key.replace(/\/v1\/\d+\//, '/v1/') : key.url;
      vi.stubGlobal('caches', {
        default: {
          match: async (key: string | Request) => storage.get(keyOf(key))?.clone(),
          put: async (key: string | Request, value: Response) => {
            await new Promise(resolve => setTimeout(resolve, 0));
            storage.set(keyOf(key), value);
          }
        }
      });
      const waitUntil = throws
        ? () => {
            throw new Error('No execution context');
          }
        : undefined;
      const start = 1_793_836_502_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      const entry = 'entry-client-expiry.js';
      serve({
        [HOME_URL]: buildSyntheticHomeHtml(entry),
        [XWEB_BASE + entry]: 'const s="sign.o-expiry.js";',
        [ASSET('sign.o-expiry.js')]: signChunkFor(0, [13, 31, 41])
      });

      await handleXMigration(false, waitUntil);
      expect(storage.has(HOME_URL)).toBe(true);
      clock.mockReturnValue(start + 298_000);
      const first = await getClientTransaction({ waitUntil });
      expect(first.expires).toBe(start + 300_000);
      expect([...storage.keys()].some(key => key.includes('/indices/'))).toBe(true);
      const state = storage.get('https://x-ctid-cache.internal/v1/state');
      expect(state?.headers.get('cache-control')).toBe('public, max-age=2');

      resetClientTransactionCache();
      const home = storage.get(HOME_URL)!;
      storage.delete(HOME_URL); // Only the shared state can supply the original timestamp.
      clock.mockReturnValue(start + 299_000);
      const restored = await getClientTransaction({ waitUntil });
      expect(restored.expires).toBe(first.expires);
      expect(restored.exportState()).toEqual(first.exportState());

      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const restoredId = await restored.generateTransactionId(
        'POST',
        '/i/api/graphql/xxxx/SearchTimeline'
      );
      const directId = await first.generateTransactionId(
        'POST',
        '/i/api/graphql/xxxx/SearchTimeline'
      );
      expect(restoredId).toBe(directId);
      expect(atob(restoredId).length).toBe(70);

      storage.set(HOME_URL, home);
      clock.mockReturnValue(start + 300_000);
      const renewed = await getClientTransaction({ waitUntil });
      expect(renewed.createdAt).toBe(start + 300_000);
    }
  );

  test('follows the middleware chunk after the header rename to x-client-transaction-id', async () => {
    // x.com renamed the middleware header to `x-client-transaction-id` in November 2026; the
    // `x-botox-` name is gone from every chunk, so matching only the old name finds nothing.
    // New entry and chunk names keep the cached copies from the other scenarios out of play.
    const entryName = 'entry-client-logged-out-RENAMED.js';
    const renamedMiddlewareChunk = SYNTHETIC_MIDDLEWARE_CHUNK.split(
      'x-botox-client-transaction-id'
    ).join('x-client-transaction-id');
    expect(renamedMiddlewareChunk).not.toContain('x-botox-client-transaction-id');
    serve({
      [HOME_URL]: buildSyntheticHomeHtml(entryName),
      [`${XWEB_BASE}${entryName}`]: SYNTHETIC_ENTRY_JS.split('./assets/MiddlewareStub.js').join(
        './assets/RenamedA.js'
      ),
      [ASSET('RenamedA.js')]: renamedMiddlewareChunk,
      [ASSET('RegistryStub.js')]: SYNTHETIC_REGISTRY_CHUNK,
      [ASSET('GeneratorStub.js')]: SYNTHETIC_GENERATOR_CHUNK
    });

    await ClientTransaction.create();
    expect(consoleLogs).toContain('Indices: 0,13,31,41');
  });

  test('resolves x-web logical asset imports through the HTML import map', async () => {
    const entryName = 'entry-client-importmap-EEEEEE.js';
    const logicalMiddlewareUrl = ASSET('LogicalMiddleware.js');
    const actualMiddlewareUrl = ASSET('ActualMiddleware.js');
    const html = buildSyntheticHomeHtml(entryName).replace(
      '</head>',
      `<script type="importmap">${JSON.stringify({
        imports: { [logicalMiddlewareUrl]: actualMiddlewareUrl }
      })}</script></head>`
    );
    serve({
      [HOME_URL]: html,
      [`${XWEB_BASE}${entryName}`]: 'import"./assets/LogicalMiddleware.js";',
      [actualMiddlewareUrl]: SYNTHETIC_MIDDLEWARE_CHUNK,
      [ASSET('GeneratorStub.js')]: SYNTHETIC_GENERATOR_CHUNK
    });

    await ClientTransaction.create();
    expect(consoleLogs).toContain('Indices: 0,13,31,41');
  });

  test('invalidates cached indices when the import map retargets chunks under the same entry URL', async () => {
    const entryName = 'entry-client-importmap-cache-FFFFFF.js';
    const logicalMiddlewareUrl = ASSET('LogicalMiddleware.js');
    const logicalGeneratorUrl = ASSET('GeneratorStub.js');
    const actualMiddlewareUrl = ASSET('ActualMiddlewareV1.js');
    const generatorV1Url = ASSET('GeneratorV1.js');
    const generatorV2Url = ASSET('GeneratorV2.js');

    const withImportMap = (imports: Record<string, string>) =>
      buildSyntheticHomeHtml(entryName).replace(
        '</head>',
        `<script type="importmap">${JSON.stringify({ imports })}</script></head>`
      );

    serve({
      [HOME_URL]: withImportMap({
        [logicalMiddlewareUrl]: actualMiddlewareUrl,
        [logicalGeneratorUrl]: generatorV1Url
      }),
      [`${XWEB_BASE}${entryName}`]: 'import"./assets/LogicalMiddleware.js";',
      [actualMiddlewareUrl]: SYNTHETIC_MIDDLEWARE_CHUNK,
      [generatorV1Url]: signChunkFor(0, [13, 31, 41])
    });

    await ClientTransaction.create();
    expect(consoleLogs).toContain('Indices: 0,13,31,41');

    // Keep entryIndicesCache intact and simulate a fresh home fetch with an updated import map.
    consoleLogs = [];
    await caches.default.delete(HOME_URL);
    serve({
      [HOME_URL]: withImportMap({
        [logicalMiddlewareUrl]: actualMiddlewareUrl,
        [logicalGeneratorUrl]: generatorV2Url
      }),
      [`${XWEB_BASE}${entryName}`]: 'import"./assets/LogicalMiddleware.js";',
      [actualMiddlewareUrl]: SYNTHETIC_MIDDLEWARE_CHUNK,
      [generatorV2Url]: signChunkFor(3, [8, 19, 27])
    });

    await ClientTransaction.create();
    expect(consoleLogs).toContain('Indices: 3,8,19,27');
  });

  test('still reads sign.o-*.js referenced directly from the entry (older layout)', async () => {
    const entryName = 'entry-client-legacy-direct-AAAAAA.js';
    serve({
      [HOME_URL]: buildSyntheticHomeHtml(entryName),
      // the entry also statically imports a marker-carrying hashed chunk: a passing
      // assertion here proves the legacy lookup wins BEFORE the hashed-chunk scan
      [`${XWEB_BASE}${entryName}`]:
        'import"./assets/MiddlewareStub.js";const e={signChunk:"sign.o-AAAAAA.js"};',
      [ASSET('MiddlewareStub.js')]: SYNTHETIC_MIDDLEWARE_CHUNK,
      [ASSET('GeneratorStub.js')]: SYNTHETIC_GENERATOR_CHUNK,
      [ASSET('sign.o-AAAAAA.js')]: signChunkFor(2, [5, 9])
    });

    await ClientTransaction.create();
    expect(consoleLogs).toContain('Indices: 2,5,9');
  });

  test('falls back to the hashed-chunk scan when the legacy sign chunk is unparseable', async () => {
    const entryName = 'entry-client-sign-unparseable-DDDDDD.js';
    serve({
      [HOME_URL]: buildSyntheticHomeHtml(entryName),
      [`${XWEB_BASE}${entryName}`]:
        'import"./assets/MiddlewareStub.js";const s="sign.o-DDDDDD.js";',
      [ASSET('MiddlewareStub.js')]: SYNTHETIC_MIDDLEWARE_CHUNK,
      [ASSET('GeneratorStub.js')]: SYNTHETIC_GENERATOR_CHUNK,
      [ASSET('sign.o-DDDDDD.js')]: ''
    });

    await ClientTransaction.create();
    expect(consoleLogs).toContain('Indices: 0,13,31,41');
  });

  test('still reads sign.o-*.js via the sentry-filter chunk (older layout)', async () => {
    const entryName = 'entry-client-legacy-sentry-BBBBBB.js';
    serve({
      [HOME_URL]: buildSyntheticHomeHtml(entryName),
      [`${XWEB_BASE}${entryName}`]: 'import("./assets/sentry-filter-BBBBBB.js");',
      [ASSET('sentry-filter-BBBBBB.js')]: 'const s="sign.o-BBBBBB.js";',
      [ASSET('sign.o-BBBBBB.js')]: signChunkFor(1, [7, 11])
    });

    await ClientTransaction.create();
    expect(consoleLogs).toContain('Indices: 1,7,11');
  });

  test('throws when no layout provides the on-demand file index', async () => {
    const entryName = 'entry-client-legacy-none-CCCCCC.js';
    serve({
      [HOME_URL]: buildSyntheticHomeHtml(entryName),
      [`${XWEB_BASE}${entryName}`]: 'const e={other:"assets/util-CCCCCC.js"};'
    });

    await expect(ClientTransaction.create()).rejects.toThrow("Couldn't get on-demand file index");
  });

  test('synthetic entry name matches default fixture key', () => {
    expect(SYNTHETIC_XWEB_FIXTURES[`${XWEB_BASE}${DEFAULT_ENTRY_NAME}`]).toBe(SYNTHETIC_ENTRY_JS);
  });
});
