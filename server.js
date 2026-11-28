const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.mobileconfig': 'application/x-apple-aspen-config',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// In-memory caches to keep browsing snappy and avoid hammering external APIs
const deezerCache = new Map();
const DEEZER_CACHE_TTL_MS = 5 * 60 * 1000;

const scResolveCache = new Map();
const SC_CACHE_TTL_MS = 30 * 60 * 1000;

const ytResolveCache = new Map();
const YT_CACHE_TTL_MS = 60 * 60 * 1000;

const lyricsCache = new Map();
const LYRICS_CACHE_TTL_MS = 2 * 60 * 60 * 1000;

// In-memory LRU cache for extracted full-length audio buffers (fast Range seeking + instant offline save)
const audioStreamCache = new Map();
const audioInFlight = new Map();
const AUDIO_CACHE_TTL_MS = 30 * 60 * 1000;
const AUDIO_CACHE_MAX_ITEMS = 12;

let cachedScClientId = null;
let scClientIdFetchedAt = 0;
const SC_CLIENT_ID_TTL_MS = 6 * 60 * 60 * 1000;

function getCache(map, key, ttlMs) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > ttlMs) {
    map.delete(key);
    return null;
  }
  return entry.data;
}

function setCache(map, key, data, maxSize = 250) {
  if (map.size >= maxSize) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, { ts: Date.now(), data });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(str) {
  return normalizeText(str).split(' ').filter(Boolean);
}

function scoreTrackMatch(candidate, targetTitle, targetArtist, targetDurationSec) {
  const candTitle = normalizeText(candidate.title);
  const candUser = normalizeText(candidate.artist || candidate.user?.username || '');
  const candFull = `${candUser} ${candTitle}`;

  const normTitle = normalizeText(targetTitle);
  const normArtist = normalizeText(targetArtist);

  let score = 0;

  // Title overlap
  if (normTitle) {
    if (candTitle === normTitle) score += 45;
    else if (candTitle.includes(normTitle)) score += 32;
    else {
      const titleTokens = tokenize(normTitle);
      const matched = titleTokens.filter((t) => candFull.includes(t)).length;
      score += titleTokens.length ? Math.round((matched / titleTokens.length) * 28) : 0;
    }
  }

  // Artist overlap
  if (normArtist) {
    if (candUser.includes(normArtist) || candTitle.includes(normArtist)) {
      score += 30;
    } else {
      const artistTokens = tokenize(normArtist);
      const matched = artistTokens.filter((t) => candFull.includes(t)).length;
      score += artistTokens.length ? Math.round((matched / artistTokens.length) * 22) : 0;
    }
  }

  // Prefer full streams over SoundCloud Go+ 30-second snips
  if (candidate.policy === 'ALLOW') score += 18;
  else if (candidate.policy === 'SNIP') score -= 12;
  else if (candidate.policy === 'BLOCK') score -= 100;

  if (candidate.streamable === false) score -= 50;

  // Penalize obvious covers/remixes/nightcore unless requested
  const rawLower = String(candidate.title || '').toLowerCase();
  const targetLower = String(targetTitle || '').toLowerCase();
  const unwantedTags = ['remix', 'cover', 'karaoke', 'instrumental', 'slowed', 'reverb', 'nightcore', 'sped up', '8d', 'live'];
  for (const tag of unwantedTags) {
    if (rawLower.includes(tag) && !targetLower.includes(tag)) {
      score -= 10;
    }
  }

  // Duration closeness bonus (when Deezer duration is known)
  if (targetDurationSec && candidate.durationMs) {
    const candSec = candidate.durationMs / 1000;
    const diff = Math.abs(candSec - targetDurationSec);
    if (diff <= 6) score += 14;
    else if (diff <= 15) score += 8;
    else if (diff <= 30) score += 3;
    else if (candSec < 45 && targetDurationSec > 90) score -= 15;
  }

  // Slight popularity tiebreaker
  if (candidate.playbackCount > 100000) score += 5;
  else if (candidate.playbackCount > 10000) score += 2;

  return score;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'User-Agent': USER_AGENT,
        ...(options.headers || {}),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function getSoundCloudClientId(forceRefresh = false) {
  if (
    !forceRefresh &&
    cachedScClientId &&
    Date.now() - scClientIdFetchedAt < SC_CLIENT_ID_TTL_MS
  ) {
    return cachedScClientId;
  }

  const homeRes = await fetchWithTimeout('https://soundcloud.com', {}, 10000);
  if (!homeRes.ok) {
    throw new Error(`SoundCloud homepage returned ${homeRes.status}`);
  }
  const html = await homeRes.text();

  // Extract script URLs (usually sndcdn.com assets)
  const scriptMatches = [...html.matchAll(/<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)];
  const scriptUrls = scriptMatches.map((m) => m[1]).reverse();

  for (const scriptUrl of scriptUrls.slice(0, 8)) {
    try {
      const jsRes = await fetchWithTimeout(scriptUrl, {}, 8000);
      if (!jsRes.ok) continue;
      const jsText = await jsRes.text();
      const match = jsText.match(/client_id\s*[:=]\s*["']([a-zA-Z0-9]{20,40})["']/);
      if (match && match[1]) {
        cachedScClientId = match[1];
        scClientIdFetchedAt = Date.now();
        return cachedScClientId;
      }
    } catch {
      // Try next bundle
    }
  }

  throw new Error('Could not obtain SoundCloud client_id');
}

async function searchSoundCloudV2(query, limit = 10) {
  let clientId = await getSoundCloudClientId(false);

  const runSearch = async (cid) => {
    const searchUrl = new URL('https://api-v2.soundcloud.com/search/tracks');
    searchUrl.searchParams.set('q', query);
    searchUrl.searchParams.set('client_id', cid);
    searchUrl.searchParams.set('limit', String(limit));
    searchUrl.searchParams.set('offset', '0');

    return fetchWithTimeout(searchUrl.toString(), {
      headers: { Accept: 'application/json' },
    }, 10000);
  };

  let res = await runSearch(clientId);
  if (res.status === 401 || res.status === 403) {
    clientId = await getSoundCloudClientId(true);
    res = await runSearch(clientId);
  }

  if (!res.ok) {
    throw new Error(`SoundCloud API v2 returned ${res.status}`);
  }

  const data = await res.json();
  const collection = Array.isArray(data.collection) ? data.collection : [];

  return collection
    .filter((item) => item && item.kind === 'track' && item.permalink_url)
    .map((item) => ({
      id: item.id,
      title: item.title || 'Untitled',
      artist: item.user?.username || 'Unknown Artist',
      artwork:
        (item.artwork_url || item.user?.avatar_url || '').replace('-large', '-t500x500') || null,
      permalinkUrl: item.permalink_url,
      durationMs: item.duration || 0,
      fullDurationMs: item.full_duration || item.duration || 0,
      playbackCount: item.playback_count || 0,
      likesCount: item.likes_count || 0,
      streamable: item.streamable !== false,
      policy: item.policy || 'ALLOW',
      genre: item.genre || '',
    }));
}

async function searchSoundCloudHtmlFallback(query) {
  const searchUrl = `https://soundcloud.com/search/sounds?q=${encodeURIComponent(query)}`;
  const res = await fetchWithTimeout(searchUrl, {}, 10000);
  if (!res.ok) return [];
  const html = await res.text();

  // Attempt to parse __sc_hydration JSON
  const hydrationMatch = html.match(/window\.__sc_hydration\s*=\s*(\[[\s\S]*?\]);<\/script>/);
  if (hydrationMatch) {
    try {
      const hydration = JSON.parse(hydrationMatch[1]);
      for (const item of hydration) {
        if (item?.hydratable === 'search' && Array.isArray(item?.data?.collection)) {
          return item.data.collection
            .filter((t) => t && t.permalink_url)
            .map((t) => ({
              id: t.id,
              title: t.title || 'Untitled',
              artist: t.user?.username || 'Unknown Artist',
              artwork: (t.artwork_url || t.user?.avatar_url || '').replace('-large', '-t500x500') || null,
              permalinkUrl: t.permalink_url,
              durationMs: t.duration || 0,
              fullDurationMs: t.full_duration || t.duration || 0,
              playbackCount: t.playback_count || 0,
              likesCount: t.likes_count || 0,
              streamable: t.streamable !== false,
              policy: t.policy || 'ALLOW',
              genre: t.genre || '',
            }));
        }
      }
    } catch {
      // Ignore parse failure
    }
  }

  // Fallback regex for track links in noscript section
  const links = [];
  const seen = new Set();
  const linkRegex = /href="(\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+)"[^>]*>([^<]+)<\/a>/g;
  let m;
  while ((m = linkRegex.exec(html)) !== null && links.length < 8) {
    const relPath = m[1];
    if (
      relPath.startsWith('/search') ||
      relPath.startsWith('/discover') ||
      relPath.startsWith('/charts') ||
      relPath.startsWith('/pages') ||
      relPath.startsWith('/terms') ||
      seen.has(relPath)
    ) {
      continue;
    }
    seen.add(relPath);
    links.push({
      id: relPath,
      title: m[2].trim(),
      artist: relPath.split('/')[1] || 'SoundCloud',
      artwork: null,
      permalinkUrl: `https://soundcloud.com${relPath}`,
      durationMs: 0,
      fullDurationMs: 0,
      playbackCount: 0,
      likesCount: 0,
      streamable: true,
      policy: 'ALLOW',
      genre: '',
    });
  }
  return links;
}

async function resolveSoundCloudTracks({ q, title, artist, duration, limit = 8 }) {
  const query = (q || `${artist || ''} ${title || ''}`).trim();
  if (!query) return [];

  const cacheKey = `${query.toLowerCase()}|${title || ''}|${artist || ''}|${duration || ''}|${limit}`;
  const cached = getCache(scResolveCache, cacheKey, SC_CACHE_TTL_MS);
  if (cached) return cached;

  let tracks = [];
  try {
    tracks = await searchSoundCloudV2(query, Math.min(20, Math.max(limit, 8)));
  } catch (err) {
    console.warn('[SoundCloud v2 fallback]', err.message);
    try {
      tracks = await searchSoundCloudHtmlFallback(query);
    } catch (fallbackErr) {
      console.warn('[SoundCloud HTML fallback failed]', fallbackErr.message);
      tracks = [];
    }
  }

  if (title || artist) {
    const targetDuration = Number(duration) || 0;
    tracks = tracks
      .map((t) => ({
        ...t,
        matchScore: scoreTrackMatch(t, title || query, artist || '', targetDuration),
      }))
      .filter((t) => t.policy !== 'BLOCK')
      .sort((a, b) => b.matchScore - a.matchScore);
  }

  const sliced = tracks.slice(0, limit);
  if (sliced.length > 0) {
    setCache(scResolveCache, cacheKey, sliced);
  }
  return sliced;
}

function parseDurationTextToMs(str) {
  if (!str) return 0;
  const parts = String(str)
    .trim()
    .split(':')
    .map((p) => Number(p))
    .filter((n) => Number.isFinite(n));
  if (!parts.length) return 0;
  let sec = 0;
  for (const p of parts) {
    sec = sec * 60 + p;
  }
  return sec * 1000;
}

function scoreYouTubeMatch(candidate, targetTitle, targetArtist, targetDurationSec) {
  const candTitle = normalizeText(candidate.title);
  const candChannel = normalizeText(candidate.artist || '');
  const candFull = `${candChannel} ${candTitle}`;

  const normTitle = normalizeText(targetTitle);
  const normArtist = normalizeText(targetArtist);

  let score = 0;

  if (normTitle) {
    if (candTitle === normTitle) score += 45;
    else if (candTitle.includes(normTitle)) score += 34;
    else {
      const titleTokens = tokenize(normTitle);
      const matched = titleTokens.filter((t) => candFull.includes(t)).length;
      score += titleTokens.length ? Math.round((matched / titleTokens.length) * 28) : 0;
    }
  }

  if (normArtist) {
    if (candChannel.includes(normArtist) || candTitle.includes(normArtist)) {
      score += 30;
    } else {
      const artistTokens = tokenize(normArtist);
      const matched = artistTokens.filter((t) => candFull.includes(t)).length;
      score += artistTokens.length ? Math.round((matched / artistTokens.length) * 22) : 0;
    }
  }

  const rawTitle = String(candidate.title || '').toLowerCase();
  const rawChannel = String(candidate.artist || '').toLowerCase();
  const targetLower = String(targetTitle || '').toLowerCase();

  // Prefer official audio / Topic auto-generated audio / official videos
  if (rawChannel.endsWith(' - topic')) score += 16;
  if (rawTitle.includes('official audio') || rawTitle.includes('provided to youtube')) score += 12;
  else if (rawTitle.includes('official music video') || rawTitle.includes('official video')) score += 6;
  else if (rawTitle.includes('lyrics') || rawTitle.includes('lyric video')) score += 4;

  // Penalize covers/remixes/slowed/reactions unless specifically requested
  const unwantedTags = [
    'remix',
    'cover',
    'karaoke',
    'instrumental',
    'slowed',
    'reverb',
    'nightcore',
    'sped up',
    '8d',
    'live',
    'reaction',
    'tutorial',
    'piano',
    'guitar',
    'shorts',
    '1 hour',
  ];
  for (const tag of unwantedTags) {
    if (rawTitle.includes(tag) && !targetLower.includes(tag)) {
      score -= 14;
    }
  }

  // Duration closeness bonus
  if (targetDurationSec && candidate.durationMs) {
    const candSec = candidate.durationMs / 1000;
    const diff = Math.abs(candSec - targetDurationSec);
    if (diff <= 6) score += 18;
    else if (diff <= 15) score += 12;
    else if (diff <= 35) score += 5;
    else if (candSec > targetDurationSec * 2.2 || (candSec < 45 && targetDurationSec > 90)) {
      score -= 18;
    }
  }

  return score;
}

function parseYtmSubtitle(subText) {
  const parts = String(subText || '')
    .split('•')
    .map((p) => p.trim())
    .filter(Boolean);

  let durationText = '';
  let artist = '';
  for (const part of parts) {
    if (/^\d+:\d{2}(:\d{2})?$/.test(part)) {
      durationText = part;
    } else if (
      !/^(song|video|single|album|ep|podcast|episode)$/i.test(part) &&
      !/\b(views?|plays?)\b/i.test(part) &&
      !artist
    ) {
      artist = part;
    }
  }
  return { artist: artist || 'YouTube', durationText, durationMs: parseDurationTextToMs(durationText) };
}

async function searchYouTubeMusicInnerTube(query, limit = 10) {
  const res = await fetchWithTimeout(
    'https://music.youtube.com/youtubei/v1/search?prettyPrint=false',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: '1.20250101.01.00',
            hl: 'en',
            gl: 'US',
          },
        },
        query,
      }),
    },
    10000
  );

  if (!res.ok) {
    throw new Error(`YouTube Music search returned ${res.status}`);
  }

  const data = await res.json();
  const videos = [];
  const seen = new Set();

  const pushItem = ({ videoId, title, subText, artwork, isSongCard = false }) => {
    if (!videoId || seen.has(videoId) || videos.length >= limit) return;
    seen.add(videoId);
    const { artist, durationText, durationMs } = parseYtmSubtitle(subText);
    videos.push({
      id: videoId,
      videoId,
      source: 'youtube',
      title: title || 'Untitled',
      artist,
      artwork: artwork || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      permalinkUrl: `https://www.youtube.com/watch?v=${videoId}`,
      durationMs,
      durationText,
      isSongCard,
    });
  };

  const walk = (node) => {
    if (!node || typeof node !== 'object' || videos.length >= limit) return;

    if (node.musicCardShelfRenderer) {
      const m = node.musicCardShelfRenderer;
      const vid =
        m?.title?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.videoId ||
        m?.onTap?.watchEndpoint?.videoId;
      if (vid) {
        const title = (m.title?.runs || []).map((r) => r.text).join('');
        const subText = (m.subtitle?.runs || []).map((r) => r.text).join('');
        const thumbs = m?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
        pushItem({
          videoId: vid,
          title,
          subText,
          artwork: thumbs[thumbs.length - 1]?.url || '',
          isSongCard: /\bsong\b/i.test(subText),
        });
      }
    }

    if (node.musicResponsiveListItemRenderer) {
      const m = node.musicResponsiveListItemRenderer;
      const vid =
        m?.playlistItemData?.videoId ||
        m?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
          ?.playNavigationEndpoint?.watchEndpoint?.videoId;
      if (vid) {
        const cols = (m.flexColumns || []).map((c) =>
          (c?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []).map((r) => r.text).join('')
        );
        const title = cols[0] || '';
        const subText = cols.slice(1).join(' • ');
        const thumbs = m?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
        pushItem({
          videoId: vid,
          title,
          subText,
          artwork: thumbs[thumbs.length - 1]?.url || '',
          isSongCard: /\bsong\b/i.test(subText),
        });
      }
    }

    for (const val of Object.values(node)) {
      if (videos.length >= limit) break;
      walk(val);
    }
  };

  walk(data);
  return videos;
}

async function searchYouTubeInnerTube(query, limit = 10) {
  const res = await fetchWithTimeout(
    'https://www.youtube.com/youtubei/v1/search?prettyPrint=false',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB',
            clientVersion: '2.20250101.00.00',
            hl: 'en',
            gl: 'US',
          },
        },
        query,
      }),
    },
    10000
  );

  if (!res.ok) {
    throw new Error(`YouTube search returned ${res.status}`);
  }

  const data = await res.json();
  const sections =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer
      ?.contents || [];

  const videos = [];
  const seen = new Set();

  for (const sec of sections) {
    const items = sec?.itemSectionRenderer?.contents || [];
    for (const item of items) {
      const v = item?.videoRenderer;
      if (!v || !v.videoId || seen.has(v.videoId)) continue;
      // Skip live broadcasts (no lengthText)
      const durText = v.lengthText?.simpleText || '';
      const durationMs = parseDurationTextToMs(durText);
      if (!durationMs) continue;

      seen.add(v.videoId);
      const thumbs = v.thumbnail?.thumbnails || [];
      const artwork =
        thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`;

      videos.push({
        id: v.videoId,
        videoId: v.videoId,
        source: 'youtube',
        title: (v.title?.runs || []).map((r) => r.text).join('') || 'Untitled',
        artist: (v.ownerText?.runs || []).map((r) => r.text).join('') || 'YouTube',
        artwork,
        permalinkUrl: `https://www.youtube.com/watch?v=${v.videoId}`,
        durationMs,
        durationText: durText,
      });

      if (videos.length >= limit) break;
    }
    if (videos.length >= limit) break;
  }

  return videos;
}

async function resolveYouTubeTracks({ q, title, artist, duration, limit = 6 }) {
  const baseQuery = (q || `${artist || ''} ${title || ''}`).trim();
  if (!baseQuery) return [];

  const cacheKey = `${baseQuery.toLowerCase()}|${title || ''}|${artist || ''}|${duration || ''}|${limit}`;
  const cached = getCache(ytResolveCache, cacheKey, YT_CACHE_TTL_MS);
  if (cached) return cached;

  const fetchLimit = Math.min(18, Math.max(limit * 2, 12));
  let videos = [];

  // Primary: YouTube Music InnerTube (returns official songs & music videos reliably)
  try {
    videos = await searchYouTubeMusicInnerTube(baseQuery, fetchLimit);
  } catch (err) {
    console.warn('[YouTube Music search failed]', err.message);
    videos = [];
  }

  // Fallback: standard YouTube InnerTube
  if (!videos.length) {
    try {
      videos = await searchYouTubeInnerTube(q ? baseQuery : `${baseQuery} official audio`, fetchLimit);
    } catch (err) {
      console.warn('[YouTube search failed]', err.message);
      videos = [];
    }
  }

  if ((title || artist) && videos.length) {
    const targetDuration = Number(duration) || 0;
    videos = videos
      .map((v) => ({
        ...v,
        matchScore:
          scoreYouTubeMatch(v, title || baseQuery, artist || '', targetDuration) +
          (v.isSongCard ? 10 : 0),
      }))
      .sort((a, b) => b.matchScore - a.matchScore);
  }

  const sliced = videos.slice(0, limit);
  if (sliced.length > 0) {
    setCache(ytResolveCache, cacheKey, sliced);
  }
  return sliced;
}

async function handleYouTubeSearch(reqUrl, res) {
  const q = reqUrl.searchParams.get('q') || '';
  const title = reqUrl.searchParams.get('title') || '';
  const artist = reqUrl.searchParams.get('artist') || '';
  const duration = reqUrl.searchParams.get('duration') || '';
  const limit = Math.min(15, Math.max(1, Number(reqUrl.searchParams.get('limit')) || 6));

  if (!q && !title && !artist) {
    return sendJson(res, 400, { error: 'Missing query parameter (q, title, or artist)' });
  }

  try {
    const tracks = await resolveYouTubeTracks({ q, title, artist, duration, limit });
    return sendJson(res, 200, {
      query: q || `${artist} ${title}`.trim(),
      count: tracks.length,
      tracks,
    });
  } catch (err) {
    return sendJson(res, 500, { error: err.message, tracks: [] });
  }
}

async function handleLyricsLookup(reqUrl, res) {
  const title = String(reqUrl.searchParams.get('title') || '').trim();
  const artist = String(reqUrl.searchParams.get('artist') || '').trim();
  if (!title) {
    return sendJson(res, 400, { found: false, error: 'Missing title parameter' });
  }

  const cleanTitle = title.replace(/\s*[\(\[].*?[\)\]]\s*/g, ' ').replace(/\s+/g, ' ').trim() || title;
  const cacheKey = `${artist.toLowerCase()}|${cleanTitle.toLowerCase()}`;
  const cached = getCache(lyricsCache, cacheKey, LYRICS_CACHE_TTL_MS);
  if (cached) {
    return sendJson(res, 200, cached);
  }

  const tryExact = async (t, a) => {
    const qs = new URLSearchParams({ track_name: t, artist_name: a });
    const r = await fetchWithTimeout(`https://lrclib.net/api/get?${qs.toString()}`, {
      headers: { Accept: 'application/json' },
    }, 8000);
    if (!r.ok) return null;
    const d = await r.json();
    if (d && (d.syncedLyrics || d.plainLyrics)) return d;
    return null;
  };

  let match = null;
  try {
    if (artist) {
      match = await tryExact(title, artist);
      if (!match && cleanTitle !== title) {
        match = await tryExact(cleanTitle, artist);
      }
    }

    if (!match) {
      const q = `${artist} ${cleanTitle}`.trim();
      const r = await fetchWithTimeout(
        `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`,
        { headers: { Accept: 'application/json' } },
        8000
      );
      if (r.ok) {
        const list = await r.json();
        if (Array.isArray(list) && list.length) {
          match =
            list.find((x) => x && x.syncedLyrics) ||
            list.find((x) => x && x.plainLyrics) ||
            null;
        }
      }
    }
  } catch (err) {
    console.warn('[Lyrics lookup failed]', err.message);
  }

  const payload = match
    ? {
        found: true,
        trackName: match.trackName || title,
        artistName: match.artistName || artist,
        syncedLyrics: match.syncedLyrics || '',
        plainLyrics: match.plainLyrics || '',
      }
    : { found: false, syncedLyrics: '', plainLyrics: '' };

  setCache(lyricsCache, cacheKey, payload, 200);
  return sendJson(res, 200, payload);
}

async function handleDeezerProxy(reqUrl, res) {
  // Maps /api/deezer/<service>/<id>/<method>?parameters -> https://api.deezer.com/<service>/<id>/<method>?parameters
  const deezerPath = reqUrl.pathname.replace(/^\/api\/deezer\/?/, '');
  const targetUrl = `https://api.deezer.com/${deezerPath}${reqUrl.search || ''}`;

  const cached = getCache(deezerCache, targetUrl, DEEZER_CACHE_TTL_MS);
  if (cached) {
    return sendJson(res, 200, cached);
  }

  try {
    const upstream = await fetchWithTimeout(targetUrl, {
      headers: { Accept: 'application/json' },
    }, 10000);
    const text = await upstream.text();

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return sendJson(res, 502, {
        error: { message: 'Invalid JSON returned from Deezer API' },
      });
    }

    if (upstream.ok && !parsed.error) {
      setCache(deezerCache, targetUrl, parsed);
    }

    return sendJson(res, upstream.status, parsed);
  } catch (err) {
    return sendJson(res, 502, {
      error: { message: `Deezer API request failed: ${err.message}` },
    });
  }
}

async function handleSoundCloudSearch(reqUrl, res) {
  const q = reqUrl.searchParams.get('q') || '';
  const title = reqUrl.searchParams.get('title') || '';
  const artist = reqUrl.searchParams.get('artist') || '';
  const duration = reqUrl.searchParams.get('duration') || '';
  const limit = Math.min(20, Math.max(1, Number(reqUrl.searchParams.get('limit')) || 8));

  if (!q && !title && !artist) {
    return sendJson(res, 400, { error: 'Missing query parameter (q, title, or artist)' });
  }

  try {
    const tracks = await resolveSoundCloudTracks({ q, title, artist, duration, limit });
    return sendJson(res, 200, {
      query: q || `${artist} ${title}`.trim(),
      count: tracks.length,
      tracks,
    });
  } catch (err) {
    return sendJson(res, 500, { error: err.message, tracks: [] });
  }
}

async function handleSoundCloudOembed(reqUrl, res) {
  const scUrl = reqUrl.searchParams.get('url');
  if (!scUrl) {
    return sendJson(res, 400, { error: 'Missing url parameter' });
  }

  try {
    const parsedUrl = new URL(scUrl);
    if (!parsedUrl.hostname.includes('soundcloud.com') && !parsedUrl.hostname.includes('snd.sc')) {
      return sendJson(res, 400, { error: 'URL must be a valid SoundCloud link' });
    }
  } catch {
    return sendJson(res, 400, { error: 'Invalid URL format' });
  }

  try {
    const oembedUrl = `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(scUrl)}`;
    const upstream = await fetchWithTimeout(oembedUrl, {
      headers: { Accept: 'application/json' },
    }, 10000);
    if (!upstream.ok) {
      return sendJson(res, upstream.status, { error: 'SoundCloud track or playlist not found' });
    }
    const data = await upstream.json();
    return sendJson(res, 200, data);
  } catch (err) {
    return sendJson(res, 502, { error: `SoundCloud oEmbed failed: ${err.message}` });
  }
}

function xmlEscape(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeFilename(str) {
  return String(str || 'budots-track')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'budots-track';
}

function isAllowedAudioHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host.endsWith('dzcdn.net') ||
    host.endsWith('deezer.com') ||
    host.endsWith('sndcdn.com') ||
    host.endsWith('soundcloud.com') ||
    host.endsWith('soundcloud.cloud')
  );
}

// ==================== PURE-JS MP4 -> AUDIO-ONLY M4A EXTRACTOR ====================
// Strips the H.264 video track from a standard MP4 (such as YouTube itag 18) and
// compacts mdat to ONLY the AAC audio chunks, producing a pure audio/mp4 (.m4a)
// file (~70% smaller) that plays natively in iOS/Android background & lock screen.

function parseMp4Boxes(buf, start, end) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    let hdr = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = Number(buf.readBigUInt64BE(pos + 8));
      hdr = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < hdr || pos + size > end) break;
    boxes.push({ type, start: pos, dataStart: pos + hdr, end: pos + size, size, hdr });
    pos += size;
  }
  return boxes;
}

function extractAudioOnlyM4a(mp4Buf) {
  try {
    if (!Buffer.isBuffer(mp4Buf) || mp4Buf.length < 64) return mp4Buf;
    const topBoxes = parseMp4Boxes(mp4Buf, 0, mp4Buf.length);
    const moov = topBoxes.find((b) => b.type === 'moov');
    if (!moov) return mp4Buf;

    const moovKids = parseMp4Boxes(mp4Buf, moov.dataStart, moov.end);
    let sounTrak = null;
    const keptMoovKids = [];

    for (const kid of moovKids) {
      if (kid.type !== 'trak') {
        keptMoovKids.push(kid);
        continue;
      }
      const tkKids = parseMp4Boxes(mp4Buf, kid.dataStart, kid.end);
      const mdia = tkKids.find((b) => b.type === 'mdia');
      if (!mdia) continue;
      const mdiaKids = parseMp4Boxes(mp4Buf, mdia.dataStart, mdia.end);
      const hdlr = mdiaKids.find((b) => b.type === 'hdlr');
      if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;
      const handler = mp4Buf.toString('ascii', hdlr.dataStart + 8, hdlr.dataStart + 12);
      if (handler === 'soun' && !sounTrak) {
        sounTrak = { box: kid, mdiaKids };
        keptMoovKids.push(kid);
      }
    }

    if (!sounTrak) return mp4Buf;

    const minf = sounTrak.mdiaKids.find((b) => b.type === 'minf');
    if (!minf) return mp4Buf;
    const minfKids = parseMp4Boxes(mp4Buf, minf.dataStart, minf.end);
    const stbl = minfKids.find((b) => b.type === 'stbl');
    if (!stbl) return mp4Buf;
    const stblKids = parseMp4Boxes(mp4Buf, stbl.dataStart, stbl.end);

    const stsc = stblKids.find((b) => b.type === 'stsc');
    const stsz = stblKids.find((b) => b.type === 'stsz');
    const stco = stblKids.find((b) => b.type === 'stco');
    const co64 = stblKids.find((b) => b.type === 'co64');
    const offsetBox = stco || co64;
    if (!stsc || !stsz || !offsetBox) return mp4Buf;

    // Parse stsc (sample-to-chunk)
    const stscCount = mp4Buf.readUInt32BE(stsc.dataStart + 4);
    const stscEntries = [];
    for (let i = 0; i < stscCount; i += 1) {
      const p = stsc.dataStart + 8 + i * 12;
      if (p + 12 > stsc.end) return mp4Buf;
      stscEntries.push({
        firstChunk: mp4Buf.readUInt32BE(p),
        samplesPerChunk: mp4Buf.readUInt32BE(p + 4),
      });
    }

    // Parse stsz (sample sizes)
    const uniformSampleSize = mp4Buf.readUInt32BE(stsz.dataStart + 4);
    const sampleCount = mp4Buf.readUInt32BE(stsz.dataStart + 8);
    const sampleSizes = new Uint32Array(sampleCount);
    if (uniformSampleSize > 0) {
      sampleSizes.fill(uniformSampleSize);
    } else {
      for (let i = 0; i < sampleCount; i += 1) {
        const p = stsz.dataStart + 12 + i * 4;
        if (p + 4 > stsz.end) return mp4Buf;
        sampleSizes[i] = mp4Buf.readUInt32BE(p);
      }
    }

    // Parse stco / co64 (chunk offsets)
    const is64 = offsetBox.type === 'co64';
    const chunkCount = mp4Buf.readUInt32BE(offsetBox.dataStart + 4);
    const oldOffsets = new Array(chunkCount);
    for (let i = 0; i < chunkCount; i += 1) {
      const p = offsetBox.dataStart + 8 + i * (is64 ? 8 : 4);
      if (p + (is64 ? 8 : 4) > offsetBox.end) return mp4Buf;
      oldOffsets[i] = is64 ? Number(mp4Buf.readBigUInt64BE(p)) : mp4Buf.readUInt32BE(p);
    }

    // Collect only audio chunk slices from mdat
    const audioChunks = [];
    let sampleCursor = 0;
    let stscIdx = 0;
    let totalAudioBytes = 0;

    for (let c = 0; c < chunkCount; c += 1) {
      const chunkNum1 = c + 1;
      while (stscIdx + 1 < stscEntries.length && stscEntries[stscIdx + 1].firstChunk <= chunkNum1) {
        stscIdx += 1;
      }
      const spc = stscEntries[stscIdx]?.samplesPerChunk || 0;
      let chunkLen = 0;
      for (let s = 0; s < spc && sampleCursor < sampleCount; s += 1) {
        chunkLen += sampleSizes[sampleCursor++];
      }
      const off = oldOffsets[c];
      if (off < 0 || off + chunkLen > mp4Buf.length) return mp4Buf;
      audioChunks.push(mp4Buf.subarray(off, off + chunkLen));
      totalAudioBytes += chunkLen;
    }

    if (totalAudioBytes < 4096) return mp4Buf;

    // Build clean M4A ftyp box (28 bytes: 'M4A ', minor 0, brands 'M4A ', 'mp42', 'isom')
    const ftypBuf = Buffer.alloc(28);
    ftypBuf.writeUInt32BE(28, 0);
    ftypBuf.write('ftypM4A ', 4, 'ascii');
    ftypBuf.writeUInt32BE(0, 12);
    ftypBuf.write('M4A mp42isom', 16, 'ascii');

    // Compute new moov size (all kept children keep exact byte lengths; only stco entries change in-place)
    let moovBodySize = 0;
    for (const kid of keptMoovKids) moovBodySize += kid.size;
    const newMoovSize = 8 + moovBodySize;
    const mdatHeaderSize = 8;
    const newMdatDataStart = ftypBuf.length + newMoovSize + mdatHeaderSize;

    // Clone soun trak and rewrite stco/co64 offsets to point inside our compacted mdat
    const sounCopy = Buffer.from(mp4Buf.subarray(sounTrak.box.start, sounTrak.box.end));
    const relOffsetEntriesStart = offsetBox.dataStart + 8 - sounTrak.box.start;
    let cursor = newMdatDataStart;
    for (let c = 0; c < chunkCount; c += 1) {
      const p = relOffsetEntriesStart + c * (is64 ? 8 : 4);
      if (is64) {
        sounCopy.writeBigUInt64BE(BigInt(cursor), p);
      } else {
        sounCopy.writeUInt32BE(cursor >>> 0, p);
      }
      cursor += audioChunks[c].length;
    }

    const moovHeader = Buffer.alloc(8);
    moovHeader.writeUInt32BE(newMoovSize, 0);
    moovHeader.write('moov', 4, 'ascii');

    const moovParts = [moovHeader];
    for (const kid of keptMoovKids) {
      if (kid === sounTrak.box) {
        moovParts.push(sounCopy);
      } else {
        moovParts.push(mp4Buf.subarray(kid.start, kid.end));
      }
    }

    const mdatHeader = Buffer.alloc(8);
    mdatHeader.writeUInt32BE(mdatHeaderSize + totalAudioBytes, 0);
    mdatHeader.write('mdat', 4, 'ascii');

    return Buffer.concat([ftypBuf, ...moovParts, mdatHeader, ...audioChunks]);
  } catch (err) {
    console.warn('[M4A extract fallback to raw MP4]', err.message);
    return mp4Buf;
  }
}

function sendAudioBuffer(req, res, audioObj, { download = false, filename = 'budots-track' } = {}) {
  const {
    buffer,
    contentType = 'audio/mp4',
    ext = 'm4a',
    durationSec = 0,
    isFull = true,
    source = 'stream',
  } = audioObj;

  const total = buffer.length;
  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers':
      'Content-Length, Content-Range, Accept-Ranges, X-Budots-Audio-Full, X-Budots-Audio-Ext, X-Budots-Duration-Sec, X-Budots-Audio-Source',
    'Cache-Control': 'public, max-age=1800',
    'X-Budots-Audio-Full': isFull ? '1' : '0',
    'X-Budots-Audio-Ext': ext,
    'X-Budots-Duration-Sec': String(Math.round(durationSec || 0)),
    'X-Budots-Audio-Source': source,
  };

  if (download) {
    baseHeaders['Content-Disposition'] = `attachment; filename="${sanitizeFilename(filename)}.${ext}"`;
  }

  const rangeHeader = req?.headers?.range;
  if (rangeHeader && !download) {
    const match = String(rangeHeader).match(/^bytes=(\d*)-(\d*)$/);
    if (match) {
      let start = match[1] === '' ? null : Number(match[1]);
      let end = match[2] === '' ? null : Number(match[2]);

      if (start === null && end !== null) {
        // Suffix byte range: last N bytes
        start = Math.max(0, total - end);
        end = total - 1;
      } else {
        if (start === null) start = 0;
        if (end === null || end >= total) end = total - 1;
      }

      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
        res.writeHead(416, {
          ...baseHeaders,
          'Content-Range': `bytes */${total}`,
        });
        return res.end();
      }

      const chunk = buffer.subarray(start, end + 1);
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': chunk.length,
      });
      return res.end(req.method === 'HEAD' ? undefined : chunk);
    }
  }

  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': total,
  });
  return res.end(req.method === 'HEAD' ? undefined : buffer);
}

async function getOrFetchCachedAudio(cacheKey, fetcher) {
  const cached = getCache(audioStreamCache, cacheKey, AUDIO_CACHE_TTL_MS);
  if (cached) return cached;

  if (audioInFlight.has(cacheKey)) {
    return audioInFlight.get(cacheKey);
  }

  const promise = (async () => {
    try {
      const result = await fetcher();
      if (result && result.buffer && result.buffer.length > 4096) {
        setCache(audioStreamCache, cacheKey, result, AUDIO_CACHE_MAX_ITEMS);
      }
      return result;
    } finally {
      audioInFlight.delete(cacheKey);
    }
  })();

  audioInFlight.set(cacheKey, promise);
  return promise;
}

async function fetchYouTubeAudioBuffer(videoId) {
  const ytAndroidUa = 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip';
  const playerRes = await fetchWithTimeout(
    'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': ytAndroidUa,
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'ANDROID',
            clientVersion: '20.10.38',
            androidSdkVersion: 34,
            hl: 'en',
            gl: 'US',
          },
        },
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
      }),
    },
    12000
  );

  if (!playerRes.ok) {
    throw new Error(`YouTube player API returned ${playerRes.status}`);
  }

  const data = await playerRes.json();
  if (data?.playabilityStatus?.status !== 'OK') {
    throw new Error(data?.playabilityStatus?.reason || 'YouTube track not playable');
  }

  const durationSec = Number(data?.videoDetails?.lengthSeconds) || 0;
  const formats = Array.isArray(data?.streamingData?.formats) ? data.streamingData.formats : [];
  const mp4Format =
    formats.find((f) => f?.url && Number(f.itag) === 18) ||
    formats.find((f) => f?.url && String(f.mimeType || '').includes('mp4')) ||
    formats.find((f) => f?.url);

  if (!mp4Format || !mp4Format.url) {
    throw new Error('No direct YouTube stream format available for this video');
  }

  const mediaRes = await fetchWithTimeout(
    mp4Format.url,
    { headers: { 'User-Agent': ytAndroidUa } },
    45000
  );
  if (!mediaRes.ok) {
    throw new Error(`YouTube media fetch returned ${mediaRes.status}`);
  }

  const rawBuf = Buffer.from(await mediaRes.arrayBuffer());
  if (rawBuf.length < 4096) {
    throw new Error('YouTube media payload was empty');
  }

  const m4aBuf = extractAudioOnlyM4a(rawBuf);
  const extractedM4a = m4aBuf !== rawBuf;

  return {
    buffer: m4aBuf,
    contentType: 'audio/mp4',
    ext: 'm4a',
    durationSec,
    isFull: true,
    source: extractedM4a ? 'youtube-m4a' : 'youtube-mp4',
  };
}

async function handleYouTubeStream(reqUrl, req, res) {
  const videoId = String(reqUrl.searchParams.get('videoId') || '').trim();
  const download = reqUrl.searchParams.get('download') === '1';
  const filename = reqUrl.searchParams.get('filename') || 'budots-track';

  if (!videoId || !/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
    return sendJson(res, 400, { error: 'Invalid or missing YouTube videoId' });
  }

  try {
    const audioObj = await getOrFetchCachedAudio(`yt:${videoId}`, () =>
      fetchYouTubeAudioBuffer(videoId)
    );
    return sendAudioBuffer(req, res, audioObj, { download, filename });
  } catch (err) {
    return sendJson(res, 502, { error: `YouTube audio stream error: ${err.message}` });
  }
}

async function downloadInBatches(urls, batchSize = 8) {
  const results = new Array(urls.length);
  for (let i = 0; i < urls.length; i += batchSize) {
    const slice = urls.slice(i, i + batchSize);
    const batchBufs = await Promise.all(
      slice.map(async (u) => {
        const r = await fetchWithTimeout(u, {}, 15000);
        if (!r.ok) throw new Error(`Segment returned ${r.status}`);
        return Buffer.from(await r.arrayBuffer());
      })
    );
    for (let j = 0; j < batchBufs.length; j += 1) {
      results[i + j] = batchBufs[j];
    }
  }
  return Buffer.concat(results);
}

async function fetchSoundCloudAudioBuffer(scUrl, { fullOnly = false } = {}) {
  let clientId = await getSoundCloudClientId(false);
  const resolveTrack = async (cid) => {
    const apiUrl = `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(scUrl)}&client_id=${encodeURIComponent(cid)}`;
    return fetchWithTimeout(apiUrl, { headers: { Accept: 'application/json' } }, 10000);
  };

  let trackRes = await resolveTrack(clientId);
  if (trackRes.status === 401 || trackRes.status === 403) {
    clientId = await getSoundCloudClientId(true);
    trackRes = await resolveTrack(clientId);
  }

  if (!trackRes.ok) {
    const err = new Error('Could not resolve SoundCloud track');
    err.statusCode = trackRes.status;
    throw err;
  }

  const trackData = await trackRes.json();
  const durationMs = Number(trackData?.duration) || 0;
  const fullDurationMs = Number(trackData?.full_duration) || durationMs;
  const isSnip =
    trackData?.policy === 'SNIP' ||
    (durationMs > 0 && durationMs <= 35000 && fullDurationMs > 60000);

  if (fullOnly && isSnip) {
    const err = new Error('SoundCloud track is a 30-second Go+ preview (SNIP)');
    err.statusCode = 422;
    throw err;
  }

  const transcodings = Array.isArray(trackData?.media?.transcodings)
    ? trackData.media.transcodings
    : [];
  const trackAuth = trackData?.track_authorization
    ? `&track_authorization=${encodeURIComponent(trackData.track_authorization)}`
    : '';

  // Priority:
  // 1. Progressive MP3 (single direct file)
  // 2. HLS fMP4 AAC (aac_160k -> aac_96k -> any audio/mp4 hls): init.mp4 + data*.m4s -> pure playable M4A
  // 3. HLS MP3 (audio/mpeg segments concatenated)
  const ordered = [
    ...transcodings.filter((t) => t?.format?.protocol === 'progressive' && t?.url),
    ...transcodings.filter(
      (t) =>
        t?.format?.protocol === 'hls' &&
        t?.url &&
        String(t?.format?.mime_type || '').includes('mp4') &&
        t?.preset === 'aac_160k'
    ),
    ...transcodings.filter(
      (t) =>
        t?.format?.protocol === 'hls' &&
        t?.url &&
        String(t?.format?.mime_type || '').includes('mp4') &&
        t?.preset !== 'aac_160k'
    ),
    ...transcodings.filter(
      (t) =>
        t?.format?.protocol === 'hls' &&
        t?.url &&
        (String(t?.format?.mime_type || '').includes('audio/mpeg') ||
          String(t?.preset || '').includes('mp3'))
    ),
  ];

  const seenTrans = new Set();
  for (const trans of ordered) {
    if (!trans?.url || seenTrans.has(trans.url)) continue;
    seenTrans.add(trans.url);

    try {
      const sep = trans.url.includes('?') ? '&' : '?';
      const transUrl = `${trans.url}${sep}client_id=${encodeURIComponent(clientId)}${trackAuth}`;
      const mediaRes = await fetchWithTimeout(transUrl, { headers: { Accept: 'application/json' } }, 10000);
      if (!mediaRes.ok) continue;
      const mediaJson = await mediaRes.json();
      if (!mediaJson?.url) continue;

      if (trans.format?.protocol === 'progressive') {
        const audioRes = await fetchWithTimeout(mediaJson.url, {}, 30000);
        if (!audioRes.ok) continue;
        const buf = Buffer.from(await audioRes.arrayBuffer());
        if (buf.length < 4096) continue;
        return {
          buffer: buf,
          contentType: audioRes.headers.get('content-type') || 'audio/mpeg',
          ext: 'mp3',
          durationSec: Math.round(durationMs / 1000),
          isFull: !isSnip,
          source: 'soundcloud-mp3',
        };
      }

      // HLS playlist (fMP4 AAC or raw MP3 segments)
      const m3u8Res = await fetchWithTimeout(mediaJson.url, {}, 12000);
      if (!m3u8Res.ok) continue;
      const m3u8Text = await m3u8Res.text();
      if (!m3u8Text.includes('#EXTM3U')) continue;

      const resolveRel = (u) => {
        try {
          return new URL(u, mediaJson.url).toString();
        } catch {
          return u;
        }
      };

      const mapMatch = m3u8Text.match(/#EXT-X-MAP:URI="([^"]+)"/);
      const segUrls = m3u8Text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'))
        .map(resolveRel);

      if (!segUrls.length) continue;

      const allUrls = mapMatch ? [resolveRel(mapMatch[1]), ...segUrls] : segUrls;
      const fullBuf = await downloadInBatches(allUrls, 8);
      if (fullBuf.length < 4096) continue;

      const isMp4 = Boolean(mapMatch) || String(trans.format?.mime_type || '').includes('mp4');
      return {
        buffer: fullBuf,
        contentType: isMp4 ? 'audio/mp4' : 'audio/mpeg',
        ext: isMp4 ? 'm4a' : 'mp3',
        durationSec: Math.round(durationMs / 1000),
        isFull: !isSnip,
        source: isMp4 ? 'soundcloud-m4a' : 'soundcloud-mp3',
      };
    } catch {
      // Try next transcoding
    }
  }

  const err = new Error('No downloadable stream available for this SoundCloud track');
  err.statusCode = 404;
  throw err;
}

async function streamRemoteAudio(audioUrl, req, res, { download = false, filename = 'track' } = {}) {
  const upstream = await fetchWithTimeout(audioUrl, {}, 20000);
  if (!upstream.ok) {
    return sendJson(res, upstream.status, { error: `Upstream audio returned ${upstream.status}` });
  }

  const buffer = Buffer.from(await upstream.arrayBuffer());
  const contentType = upstream.headers.get('content-type') || 'audio/mpeg';
  const ext = contentType.includes('mp4') ? 'm4a' : 'mp3';
  return sendAudioBuffer(
    req,
    res,
    {
      buffer,
      contentType,
      ext,
      durationSec: 30,
      isFull: false,
      source: 'proxy',
    },
    { download, filename }
  );
}

async function handleSoundCloudStream(reqUrl, req, res) {
  const scUrl = reqUrl.searchParams.get('url');
  const download = reqUrl.searchParams.get('download') === '1';
  const fullOnly = reqUrl.searchParams.get('fullOnly') === '1';
  const filename = reqUrl.searchParams.get('filename') || 'budots-track';

  if (!scUrl) {
    return sendJson(res, 400, { error: 'Missing SoundCloud url parameter' });
  }

  try {
    const parsed = new URL(scUrl);
    if (!parsed.hostname.includes('soundcloud.com') && !parsed.hostname.includes('snd.sc')) {
      return sendJson(res, 400, { error: 'Invalid SoundCloud URL' });
    }
  } catch {
    return sendJson(res, 400, { error: 'Malformed URL' });
  }

  try {
    const cacheKey = `sc:${scUrl}|full:${fullOnly ? '1' : '0'}`;
    const audioObj = await getOrFetchCachedAudio(cacheKey, () =>
      fetchSoundCloudAudioBuffer(scUrl, { fullOnly })
    );
    return sendAudioBuffer(req, res, audioObj, { download, filename });
  } catch (err) {
    return sendJson(res, err.statusCode || 502, {
      error: `SoundCloud stream error: ${err.message}`,
    });
  }
}

async function handleAudioProxy(reqUrl, req, res) {
  const target = reqUrl.searchParams.get('url');
  const download = reqUrl.searchParams.get('download') === '1';
  const filename = reqUrl.searchParams.get('filename') || 'budots-track';

  if (!target) {
    return sendJson(res, 400, { error: 'Missing audio url parameter' });
  }

  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return sendJson(res, 400, { error: 'Invalid audio URL' });
  }

  if (!isAllowedAudioHost(parsed.hostname)) {
    return sendJson(res, 403, { error: 'Host not permitted for audio proxy' });
  }

  try {
    return await streamRemoteAudio(target, req, res, { download, filename });
  } catch (err) {
    return sendJson(res, 502, { error: `Audio download failed: ${err.message}` });
  }
}

function handleIosProfile(reqUrl, res, req) {
  const requestedUrl = reqUrl.searchParams.get('url');
  const proto = String(req?.headers?.['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const defaultUrl = `${proto}://${req?.headers?.host || `localhost:${PORT}`}/`;
  let appUrl = defaultUrl;

  if (requestedUrl) {
    try {
      const parsed = new URL(requestedUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        appUrl = parsed.toString();
      }
    } catch {
      appUrl = defaultUrl;
    }
  }

  let iconBase64 = '';
  try {
    const iconPath = path.join(PUBLIC_DIR, 'icons', 'apple-touch-icon.png');
    iconBase64 = fs.readFileSync(iconPath).toString('base64');
  } catch {
    iconBase64 = '';
  }

  const iconEntry = iconBase64
    ? `      <key>Icon</key>\n      <data>${iconBase64}</data>\n`
    : '';

  const mobileconfig = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>FullScreen</key>
      <true/>
${iconEntry}      <key>IgnoreManifestScope</key>
      <false/>
      <key>IsRemovable</key>
      <true/>
      <key>Label</key>
      <string>Budots</string>
      <key>PayloadDescription</key>
      <string>Adds Budots Music Web App to your Home Screen</string>
      <key>PayloadDisplayName</key>
      <string>Budots Web Clip</string>
      <key>PayloadIdentifier</key>
      <string>app.budots.music.webclip</string>
      <key>PayloadType</key>
      <string>com.apple.webClip.managed</string>
      <key>PayloadUUID</key>
      <string>B1D07500-2026-4A9E-9F11-1DB954000001</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
      <key>Precomposed</key>
      <true/>
      <key>URL</key>
      <string>${xmlEscape(appUrl)}</string>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>Installs the Budots minimalist black and green music app icon directly onto your iOS Home Screen.</string>
  <key>PayloadDisplayName</key>
  <string>Budots Music App</string>
  <key>PayloadIdentifier</key>
  <string>app.budots.music.profile</string>
  <key>PayloadOrganization</key>
  <string>Budots</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>B1D07500-2026-4A9E-9F11-1DB954000002</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
`;

  const body = Buffer.from(mobileconfig, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'application/x-apple-aspen-config',
    'Content-Disposition': 'attachment; filename="Budots.mobileconfig"',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

function serveStaticFile(reqUrl, res) {
  let pathname = decodeURIComponent(reqUrl.pathname);
  if (pathname === '/') pathname = '/index.html';

  const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(PUBLIC_DIR, safePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      // Fallback to index.html for client-side routes
      filePath = path.join(PUBLIC_DIR, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    fs.readFile(filePath, (readErr, data) => {
      if (readErr) {
        res.writeHead(404);
        return res.end('Not Found');
      }
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(data);
    });
  });
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Range',
    });
    return res.end();
  }

  if (reqUrl.pathname.startsWith('/api/deezer')) {
    return handleDeezerProxy(reqUrl, res);
  }

  if (reqUrl.pathname === '/api/youtube/search' || reqUrl.pathname === '/api/youtube/resolve') {
    return handleYouTubeSearch(reqUrl, res);
  }

  if (reqUrl.pathname === '/api/youtube/stream') {
    return handleYouTubeStream(reqUrl, req, res);
  }

  if (reqUrl.pathname === '/api/lyrics') {
    return handleLyricsLookup(reqUrl, res);
  }

  if (reqUrl.pathname === '/api/soundcloud/search' || reqUrl.pathname === '/api/soundcloud/resolve') {
    return handleSoundCloudSearch(reqUrl, res);
  }

  if (reqUrl.pathname === '/api/soundcloud/oembed') {
    return handleSoundCloudOembed(reqUrl, res);
  }

  if (reqUrl.pathname === '/api/soundcloud/stream') {
    return handleSoundCloudStream(reqUrl, req, res);
  }

  if (reqUrl.pathname === '/api/audio/proxy') {
    return handleAudioProxy(reqUrl, req, res);
  }

  if (reqUrl.pathname === '/api/ios-profile') {
    return handleIosProfile(reqUrl, res, req);
  }

  if (reqUrl.pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      deezerProxy: '/api/deezer/*',
      youtubeResolver: '/api/youtube/resolve',
      youtubeStream: '/api/youtube/stream',
      soundcloudResolver: '/api/soundcloud/resolve',
      soundcloudStream: '/api/soundcloud/stream',
      audioProxy: '/api/audio/proxy',
      iosProfile: '/api/ios-profile',
    });
  }

  return serveStaticFile(reqUrl, res);
});

server.listen(PORT, () => {
  console.log(`Budots music server running at http://localhost:${PORT}`);
  // Print LAN URLs so the app (and iOS profile) can be opened from an iPhone/iPad on the same Wi-Fi
  try {
    const nets = require('os').networkInterfaces();
    for (const list of Object.values(nets)) {
      for (const net of list || []) {
        if (net.family === 'IPv4' && !net.internal) {
          console.log(`  On your phone (same Wi-Fi): http://${net.address}:${PORT}`);
        }
      }
    }
  } catch {
    // ignore
  }
});
