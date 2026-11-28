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
    host.endsWith('soundcloud.com')
  );
}

async function streamRemoteAudio(audioUrl, res, { download = false, filename = 'track' } = {}) {
  const upstream = await fetchWithTimeout(audioUrl, {}, 20000);
  if (!upstream.ok) {
    return sendJson(res, upstream.status, { error: `Upstream audio returned ${upstream.status}` });
  }

  const buffer = Buffer.from(await upstream.arrayBuffer());
  const contentType = upstream.headers.get('content-type') || 'audio/mpeg';
  const headers = {
    'Content-Type': contentType,
    'Content-Length': buffer.length,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=3600',
  };

  if (download) {
    headers['Content-Disposition'] = `attachment; filename="${sanitizeFilename(filename)}.mp3"`;
  }

  res.writeHead(200, headers);
  res.end(buffer);
}

async function handleSoundCloudStream(reqUrl, res) {
  const scUrl = reqUrl.searchParams.get('url');
  const download = reqUrl.searchParams.get('download') === '1';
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
      return sendJson(res, trackRes.status, { error: 'Could not resolve SoundCloud track' });
    }

    const trackData = await trackRes.json();
    const transcodings = trackData?.media?.transcodings || [];

    // Prefer direct progressive MP3 transcoding for clean offline caching
    const progressive = transcodings.find(
      (t) => t?.format?.protocol === 'progressive' && t?.url
    );

    if (!progressive) {
      return sendJson(res, 404, { error: 'No progressive MP3 stream available for this SoundCloud track' });
    }

    const transUrl = `${progressive.url}${progressive.url.includes('?') ? '&' : '?'}client_id=${encodeURIComponent(clientId)}`;
    const mediaRes = await fetchWithTimeout(transUrl, { headers: { Accept: 'application/json' } }, 10000);
    if (!mediaRes.ok) {
      return sendJson(res, mediaRes.status, { error: 'Failed to resolve stream media URL' });
    }
    const mediaJson = await mediaRes.json();
    if (!mediaJson?.url) {
      return sendJson(res, 404, { error: 'Stream URL missing' });
    }

    return await streamRemoteAudio(mediaJson.url, res, { download, filename });
  } catch (err) {
    return sendJson(res, 502, { error: `SoundCloud stream error: ${err.message}` });
  }
}

async function handleAudioProxy(reqUrl, res) {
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
    return await streamRemoteAudio(target, res, { download, filename });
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
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  if (reqUrl.pathname.startsWith('/api/deezer')) {
    return handleDeezerProxy(reqUrl, res);
  }

  if (reqUrl.pathname === '/api/youtube/search' || reqUrl.pathname === '/api/youtube/resolve') {
    return handleYouTubeSearch(reqUrl, res);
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
    return handleSoundCloudStream(reqUrl, res);
  }

  if (reqUrl.pathname === '/api/audio/proxy') {
    return handleAudioProxy(reqUrl, res);
  }

  if (reqUrl.pathname === '/api/ios-profile') {
    return handleIosProfile(reqUrl, res, req);
  }

  if (reqUrl.pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      deezerProxy: '/api/deezer/*',
      youtubeResolver: '/api/youtube/resolve',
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
