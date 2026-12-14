import { isTombstone } from '../../helpers/tombstone.js';
import type { APIVideo, APIVideoCaption } from '../../types/api-schemas.js';
import type { SocialThread } from '../../types/api-status.js';

/**
 * Video captions (closed captions) for X videos.
 *
 * X lists a video's caption tracks in its HLS master playlist, which `formats` already exposes
 * (`container: 'm3u8'`):
 *
 *   #EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en (auto-generated)",LANGUAGE="en",
 *     URI="/amplify_video/<id>/pl/s0/<key>.m3u8",
 *     CHARACTERISTICS="twitter.show-text-when-muted,twitter.auto-generated"
 *
 * Each track's own playlist points to WebVTT segments
 * (`/subtitles/amplify_video/<id>/0/<key>.vtt`). Fetching them costs upstream requests (the master
 * playlist, then one per track), so captions are opt-in (`?captions=1`) and bounded: at most
 * MAX_CAPTIONED_VIDEOS × (1 + MAX_TRACKS_PER_VIDEO) requests per response.
 *
 * Captions never fail the response. A video whose captions could not be read (a failed fetch, or
 * every track failing) gets no `captions` field; one whose playlist lists no tracks gets `[]`.
 * Malformed entries in a playlist are skipped, keeping the valid ones.
 */

/** Videos looked at per response at most: a thread of many videos must not fan out unbounded. */
export const MAX_CAPTIONED_VIDEOS = 8;
/** Caption tracks fetched per video at most (X lists one or two; a long list must not fan out). */
export const MAX_TRACKS_PER_VIDEO = 4;
const FETCH_TIMEOUT_MS = 5000;

export type SubtitleTrack = {
  language: string;
  label: string;
  auto_generated: boolean;
  playlist_url: string;
};

/** Attribute list of an HLS tag (`KEY=VALUE,KEY="quoted, value"`) as a map. */
export const parseHlsAttributes = (list: string): Record<string, string> => {
  const attributes: Record<string, string> = {};
  const pattern = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(list)) !== null) {
    attributes[match[1]] = match[3] ?? match[2];
  }
  return attributes;
};

/** `reference` resolved against `base`, or null when it is not a valid URL (it is skipped). */
const resolveUrl = (reference: string, base: string): string | null => {
  try {
    return new URL(reference, base).toString();
  } catch {
    return null;
  }
};

/** The subtitle tracks an HLS master playlist lists, with absolute playlist URLs. */
export const parseSubtitleTracks = (masterPlaylist: string, masterUrl: string): SubtitleTrack[] => {
  const tracks: SubtitleTrack[] = [];
  for (const line of masterPlaylist.split(/\r?\n/)) {
    if (!line.startsWith('#EXT-X-MEDIA:')) continue;
    const attributes = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length));
    if (attributes.TYPE !== 'SUBTITLES' || !attributes.URI) continue;
    const playlistUrl = resolveUrl(attributes.URI, masterUrl);
    if (!playlistUrl) continue; // a malformed URI: skip this track, keep the others
    const characteristics = (attributes.CHARACTERISTICS ?? '').split(',');
    tracks.push({
      language: attributes.LANGUAGE ?? '',
      label: attributes.NAME ?? attributes.LANGUAGE ?? '',
      auto_generated: characteristics.includes('twitter.auto-generated'),
      playlist_url: playlistUrl
    });
  }
  return tracks;
};

/** Does the master playlist list any subtitle track at all, readable or not? */
const listsSubtitles = (masterPlaylist: string): boolean =>
  masterPlaylist.split(/\r?\n/).some(line => {
    if (!line.startsWith('#EXT-X-MEDIA:')) return false;
    const attributes = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length));
    return attributes.TYPE === 'SUBTITLES' && Boolean(attributes.URI);
  });

/** The WebVTT segment URLs of a subtitle playlist, absolute and in order (malformed ones skipped). */
export const parseSegmentUrls = (subtitlePlaylist: string, playlistUrl: string): string[] =>
  subtitlePlaylist
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .map(line => resolveUrl(line, playlistUrl))
    .filter((url): url is string => url !== null);

type Fetcher = (url: string) => Promise<string | null>;

const defaultFetcher: Fetcher = async url => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    return response.ok ? await response.text() : null;
  } catch {
    return null; // captions are extra: a failed fetch leaves them out, it never fails the response
  }
};

/**
 * Caption tracks of one video: [] when it has none, null when they could not be read (the master
 * playlist failed, or every listed track failed), so the caller can leave `captions` out.
 */
export const fetchVideoCaptions = async (
  video: APIVideo,
  fetcher: Fetcher = defaultFetcher
): Promise<APIVideoCaption[] | null> => {
  const master = video.formats?.find(format => format.container === 'm3u8');
  if (!master) return [];
  const playlist = await fetcher(master.url);
  if (!playlist) return null;
  const tracks = parseSubtitleTracks(playlist, master.url).slice(0, MAX_TRACKS_PER_VIDEO);
  // none readable: a playlist listing only malformed tracks is "unknown", not "no captions"
  if (tracks.length === 0) return listsSubtitles(playlist) ? null : [];
  const captions = await Promise.all(
    tracks.map(async (track): Promise<APIVideoCaption | null> => {
      const trackPlaylist = await fetcher(track.playlist_url);
      if (!trackPlaylist) return null;
      const segments = parseSegmentUrls(trackPlaylist, track.playlist_url);
      if (segments.length === 0) return null;
      return {
        language: track.language,
        label: track.label,
        auto_generated: track.auto_generated,
        format: 'vtt',
        url: segments[0],
        segments
      };
    })
  );
  const found = captions.filter((caption): caption is APIVideoCaption => caption !== null);
  return found.length > 0 ? found : null; // tracks listed, none readable: unknown, not "none"
};

/** Every video of a thread response (the post, its thread, and quoted posts), each once. */
const collectVideos = (response: SocialThread): APIVideo[] => {
  const seen = new Set<APIVideo>();
  const visit = (status: unknown) => {
    if (!status || isTombstone(status)) return;
    const s = status as {
      media?: { videos?: APIVideo[]; all?: { type: string }[] };
      quote?: unknown;
    };
    for (const video of s.media?.videos ?? []) {
      if (video.type === 'video') seen.add(video);
    }
    for (const item of s.media?.all ?? []) {
      if (item.type === 'video') seen.add(item as APIVideo);
    }
    visit(s.quote);
  };
  visit(response.status);
  response.thread?.forEach(visit);
  (response as { replies?: unknown[] | null }).replies?.forEach(visit); // conversation responses
  return [...seen];
};

/**
 * Adds `captions` to the videos of a thread response (opt-in: `?captions=1`). Videos sharing an
 * id (one in `media.videos`, one in `media.all`) share one fetch.
 */
export const attachVideoCaptions = async (
  response: SocialThread,
  fetcher: Fetcher = defaultFetcher
): Promise<SocialThread> => {
  const videos = collectVideos(response);
  const byKey = new Map<string, APIVideo[]>();
  for (const video of videos) {
    const key = video.id ?? video.url;
    byKey.set(key, [...(byKey.get(key) ?? []), video]);
  }
  const keys = [...byKey.keys()].slice(0, MAX_CAPTIONED_VIDEOS);
  await Promise.all(
    keys.map(async key => {
      const group = byKey.get(key)!;
      let captions: APIVideoCaption[] | null = null;
      try {
        captions = await fetchVideoCaptions(group[0], fetcher);
      } catch {
        captions = null; // anything unexpected stays inside caption enrichment: the post is returned
      }
      if (captions === null) return; // could not be read: no `captions` field
      for (const video of group) video.captions = captions;
    })
  );
  return response;
};
