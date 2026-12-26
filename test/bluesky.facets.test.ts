import { expect, test } from 'vitest';
import { blueskyFacetsToApiFacets } from '@fxembed/atmosphere/providers/bluesky/facets';
import { linkFixerBluesky } from '@fxembed/atmosphere/helpers/link-fixer';

test('blueskyFacetsToApiFacets maps link facets to UTF-16 indices', () => {
  const text = 'hello https://ex.com end';
  const facets: BlueskyFacet[] = [
    {
      index: { byteStart: 6, byteEnd: 23 },
      features: [
        {
          $type: 'app.bsky.richtext.facet#link',
          uri: 'https://example.com/page'
        }
      ]
    }
  ];
  const api = blueskyFacetsToApiFacets(text, facets);
  expect(api.length).toBe(1);
  expect(api[0].type).toBe('url');
  expect(text.slice(api[0].indices[0], api[0].indices[1])).toMatch(/https:\/\/ex\.com/);
});

test('linkFixerBluesky keeps later facets in place after a non-ASCII URI', () => {
  const text = 'a https://ex.com b https://ex.org c';
  const facets: BlueskyFacet[] = [
    {
      index: { byteStart: 2, byteEnd: 16 },
      features: [
        {
          $type: 'app.bsky.richtext.facet#link',
          uri: 'https://example.com/café'
        }
      ]
    },
    {
      index: { byteStart: 19, byteEnd: 33 },
      features: [
        {
          $type: 'app.bsky.richtext.facet#link',
          uri: 'https://example.org/page'
        }
      ]
    }
  ];
  expect(linkFixerBluesky(facets, text)).toBe(
    'a https://example.com/café b https://example.org/page c'
  );
});
