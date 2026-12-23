/**
 * Minimal synthetic x.com / x-web stubs for deterministic offline unit tests.
 * Contains no third-party or X-authored code; live x.com layout parsing is
 * tested directly against x.com in test/clientTransaction.test.ts.
 */

export const HOME_URL = 'https://x.com/home';
export const XWEB_BASE = 'https://abs.twimg.com/x-web/x-web/';
export const DEFAULT_ENTRY_NAME = 'entry-client-stub.js';
export const ASSET = (name: string) => `${XWEB_BASE}assets/${name}`;

/** 48 synthetic bytes whose base64 encoding contains `/` (for HTML entity decoding tests). */
const SYNTHETIC_KEY_BYTES = Uint8Array.from({ length: 48 }, (_, i) =>
  i < 3 ? 0xff : (i * 17 + 5) & 0xff
);
export const SYNTHETIC_VERIFICATION_KEY = btoa(String.fromCharCode(...SYNTHETIC_KEY_BYTES));

/** Build a synthetic SVG path `d` with 16 `C`-separated 11-number rows after a 9-char prefix. */
const syntheticSvgPath = (seed: number) =>
  'M0 0 0 0C' +
  Array.from({ length: 16 }, (_, row) =>
    Array.from({ length: 11 }, (_, col) => ((seed * 31 + row * 13 + col * 7) % 200) + 20).join(' ')
  ).join('C');

export const buildSyntheticHomeHtml = (entryName = DEFAULT_ENTRY_NAME) => {
  const svgs = [0, 1, 2, 3]
    .map(
      i =>
        `<svg id="loading-x-anim-${i}"><g><path d="M0 0"></path><path d="${syntheticSvgPath(i)}"></path></g></svg>`
    )
    .join('');
  return (
    `<!DOCTYPE html><html><head>` +
    `<meta name="twitter-site-verification" content="${SYNTHETIC_VERIFICATION_KEY}"/>` +
    `<script>var e="${XWEB_BASE}${entryName}";</script>` +
    `</head><body>${svgs}</body></html>`
  );
};

/** Minimal chunk body whose key-byte indices decode to [rowIndex, ...keyIndices]. */
export const signChunkFor = (rowIndex: number, keyIndices: number[]) =>
  `!function(){const e=[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15];` +
  `console.log(${[rowIndex, ...keyIndices].map(i => `(e[${i}],16)`).join(',')})}();`;

export const SYNTHETIC_ENTRY_JS =
  'import"./assets/MiddlewareStub.js";import"./assets/RegistryStub.js";';
export const SYNTHETIC_MIDDLEWARE_CHUNK =
  'const h="x-botox-client-transaction-id";const load=()=>import(`./GeneratorStub.js`).then(e=>e.default());';
export const SYNTHETIC_REGISTRY_CHUNK = 'export const stub=true;';
export const SYNTHETIC_GENERATOR_CHUNK = signChunkFor(0, [13, 31, 41]);

export const SYNTHETIC_XWEB_FIXTURES: Record<string, string> = {
  [HOME_URL]: buildSyntheticHomeHtml(),
  [`${XWEB_BASE}${DEFAULT_ENTRY_NAME}`]: SYNTHETIC_ENTRY_JS,
  [ASSET('MiddlewareStub.js')]: SYNTHETIC_MIDDLEWARE_CHUNK,
  [ASSET('RegistryStub.js')]: SYNTHETIC_REGISTRY_CHUNK,
  [ASSET('GeneratorStub.js')]: SYNTHETIC_GENERATOR_CHUNK
};
