import { test, expect } from 'vitest';
import {
  attachVideoCaptions,
  fetchVideoCaptions,
  MAX_TRACKS_PER_VIDEO,
  parseHlsAttributes,
  parseSegmentUrls,
  parseSubtitleTracks
} from '@fxembed/atmosphere/providers/twitter/captions';
import type { APIVideo } from '@fxembed/atmosphere/types/api-schemas';
import type { SocialThread } from '@fxembed/atmosphere/types/api-status';

const MASTER_URL = 'https://video.twimg.com/amplify_video/1111/pl/MasterKey.m3u8?tag=29&v=1';

const MASTER_PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-INDEPENDENT-SEGMENTS',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en (auto-generated)",DEFAULT=NO,FORCED=NO,' +
    'URI="/amplify_video/1111/pl/s0/SubsKey.m3u8",LANGUAGE="en",AUTOSELECT=YES,' +
    'CHARACTERISTICS="twitter.show-text-when-muted,twitter.auto-generated"',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Español",' +
    'URI="/amplify_video/1111/pl/s1/EsKey.m3u8",LANGUAGE="es"',
  '#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-128000",AUTOSELECT=YES,' +
    'URI="/amplify_video/1111/pl/mp4a/128000/AudioKey.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=785665,RESOLUTION=1280x720,SUBTITLES="subs",AUDIO="audio-128000"',
  '/amplify_video/1111/pl/avc1/1280x720/VideoKey.m3u8'
].join('\n');

const SUBTITLE_PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-TARGETDURATION:108',
  '#EXT-X-PLAYLIST-TYPE:VOD',
  '#EXTINF:108.000,',
  '/subtitles/amplify_video/1111/0/SegmentKey.vtt',
  '#EXT-X-ENDLIST'
].join('\n');

const video = (id: string, withPlaylist = true): APIVideo => ({
  id,
  type: 'video',
  url: `https://video.twimg.com/amplify_video/${id}/vid/avc1/1280x720/Key.mp4`,
  width: 1280,
  height: 720,
  duration: 108,
  formats: withPlaylist
    ? [
        { container: 'm3u8', url: MASTER_URL },
        { container: 'mp4', codec: 'h264', bitrate: 2176000, url: 'https://video.twimg.com/x.mp4' }
      ]
    : [{ container: 'mp4', codec: 'h264', bitrate: 2176000, url: 'https://video.twimg.com/x.mp4' }]
});

const fakeFetcher = (pages: Record<string, string>) => {
  const asked: string[] = [];
  const fetcher = async (url: string) => {
    asked.push(url);
    return pages[url] ?? null;
  };
  return { fetcher, asked };
};

const EN_TRACK = 'https://video.twimg.com/amplify_video/1111/pl/s0/SubsKey.m3u8';
const ES_TRACK = 'https://video.twimg.com/amplify_video/1111/pl/s1/EsKey.m3u8';

const PAGES = {
  [MASTER_URL]: MASTER_PLAYLIST,
  [EN_TRACK]: SUBTITLE_PLAYLIST,
  [ES_TRACK]: SUBTITLE_PLAYLIST.replace('/0/', '/1/')
};

test('HLS attribute lists keep quoted commas', () => {
  expect(parseHlsAttributes('TYPE=SUBTITLES,NAME="a, b",CHARACTERISTICS="x,y"')).toEqual({
    TYPE: 'SUBTITLES',
    NAME: 'a, b',
    CHARACTERISTICS: 'x,y'
  });
});

test('subtitle tracks come from the master playlist with absolute URLs', () => {
  expect(parseSubtitleTracks(MASTER_PLAYLIST, MASTER_URL)).toEqual([
    {
      language: 'en',
      label: 'en (auto-generated)',
      auto_generated: true,
      playlist_url: EN_TRACK
    },
    {
      language: 'es',
      label: 'Español',
      auto_generated: false,
      playlist_url: ES_TRACK
    }
  ]);
  expect(parseSegmentUrls(SUBTITLE_PLAYLIST, EN_TRACK)).toEqual([
    'https://video.twimg.com/subtitles/amplify_video/1111/0/SegmentKey.vtt'
  ]);
});

test('a video gets one caption per track', async () => {
  const { fetcher } = fakeFetcher(PAGES);
  const captions = await fetchVideoCaptions(video('1111'), fetcher);
  expect(captions?.map(c => [c.language, c.auto_generated, c.format, c.url])).toEqual([
    ['en', true, 'vtt', 'https://video.twimg.com/subtitles/amplify_video/1111/0/SegmentKey.vtt'],
    ['es', false, 'vtt', 'https://video.twimg.com/subtitles/amplify_video/1111/1/SegmentKey.vtt']
  ]);
});

test('no playlist means no captions; a failed fetch means unknown, and no error', async () => {
  const { fetcher, asked } = fakeFetcher(PAGES);
  expect(await fetchVideoCaptions(video('2222', false), fetcher)).toEqual([]);
  expect(asked).toEqual([]);
  expect(await fetchVideoCaptions(video('1111'), async () => null)).toBeNull();
  // the master lists tracks, but none of them can be fetched
  expect(await fetchVideoCaptions(video('1111'), fakeFetcher({ [MASTER_URL]: MASTER_PLAYLIST }).fetcher)).toBeNull();
  // the master lists no subtitle track at all: a known "none"
  const noTracks = MASTER_PLAYLIST.split('\n')
    .filter(line => !line.includes('TYPE=SUBTITLES'))
    .join('\n');
  expect(await fetchVideoCaptions(video('1111'), fakeFetcher({ [MASTER_URL]: noTracks }).fetcher)).toEqual([]);
});

test('malformed playlist entries are skipped, the valid tracks kept', async () => {
  const master = MASTER_PLAYLIST.replace('URI="/amplify_video/1111/pl/s1/EsKey.m3u8"', 'URI="http://["');
  const segments = SUBTITLE_PLAYLIST.replace(
    '/subtitles/amplify_video/1111/0/SegmentKey.vtt',
    'http://[\n/subtitles/amplify_video/1111/0/SegmentKey.vtt'
  );
  expect(parseSubtitleTracks(master, MASTER_URL).map(t => t.language)).toEqual(['en']);
  expect(parseSegmentUrls(segments, EN_TRACK)).toEqual([
    'https://video.twimg.com/subtitles/amplify_video/1111/0/SegmentKey.vtt'
  ]);
  const { fetcher } = fakeFetcher({ [MASTER_URL]: master, [EN_TRACK]: segments });
  const captions = await fetchVideoCaptions(video('1111'), fetcher);
  expect(captions?.map(c => c.language)).toEqual(['en']);
  // every listed track malformed: unknown, so no captions field, rather than "none"
  const onlyBad = MASTER_PLAYLIST.replace(/URI="\/amplify_video\/1111\/pl\/s[01]\/[A-Za-z]+\.m3u8"/g, 'URI="http://["');
  expect(parseSubtitleTracks(onlyBad, MASTER_URL)).toEqual([]);
  expect(await fetchVideoCaptions(video('1111'), fakeFetcher({ [MASTER_URL]: onlyBad }).fetcher)).toBeNull();
});

test('tracks fetched per video are bounded', async () => {
  const many = Array.from(
    { length: MAX_TRACKS_PER_VIDEO + 6 },
    (_, i) => `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="t${i}",URI="/amplify_video/1111/pl/s${i}/K.m3u8",LANGUAGE="l${i}"`
  );
  const { fetcher, asked } = fakeFetcher({ [MASTER_URL]: ['#EXTM3U', ...many].join('\n') });
  await fetchVideoCaptions(video('1111'), fetcher);
  expect(asked.filter(url => url !== MASTER_URL)).toHaveLength(MAX_TRACKS_PER_VIDEO);
});

test('a video whose captions cannot be read gets no captions field; the response still returns', async () => {
  const failing = video('3333');
  const throwing = video('4444');
  const response = {
    code: 200,
    author: null,
    thread: null,
    status: { media: { videos: [failing, throwing], all: [] } }
  } as unknown as SocialThread;
  let asked = 0;
  const fetcher = async (url: string) => {
    if (url === MASTER_URL && asked++ === 1) throw new Error('unexpected'); // the second video's lookup throws
    return null;
  };
  await expect(attachVideoCaptions(response, fetcher)).resolves.toBe(response);
  expect('captions' in failing).toBe(false);
  expect('captions' in throwing).toBe(false);
});

test('attachVideoCaptions fills every copy of a video once', async () => {
  const { fetcher, asked } = fakeFetcher(PAGES);
  const inVideos = video('1111');
  const inAll = video('1111');
  const response = {
    code: 200,
    author: null,
    thread: null,
    status: { media: { videos: [inVideos], all: [inAll] } }
  } as unknown as SocialThread;
  await attachVideoCaptions(response, fetcher);
  expect(inVideos.captions?.length).toEqual(2);
  expect(inAll.captions).toEqual(inVideos.captions);
  expect(asked.filter(url => url === MASTER_URL)).toHaveLength(1);
});
