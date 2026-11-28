/**
 * Music Database Client (Deezer API) + SoundCloud Resolver Client
 *
 * Works seamlessly in BOTH environments:
 *   1. Node backend server (http://localhost:3000) via /api/deezer/* & /api/soundcloud/*
 *   2. Static servers like VS Code Live Server (http://127.0.0.1:5500/public/index.html)
 *      using Deezer's official JSONP API (output=jsonp) + automatic fallback to
 *      http://localhost:3000/api/soundcloud/* if the Node helper is running.
 */

const DEEZER_PROXY_BASE = '/api/deezer';
const FALLBACK_NODE_ORIGIN = 'http://localhost:3000';

// Detect whether we should skip same-origin /api/* calls after a 404 (e.g. Live Server)
let sameOriginProxyAvailable = null; // null = unknown, true = yes, false = static server
let jsonpCounter = 0;

async function fetchJson(url) {
  const res = await fetch(url);
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Non-JSON response (${res.status})`);
  }
  if (!res.ok || data.error) {
    const msg =
      typeof data.error === 'string'
        ? data.error
        : data.error?.message || `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data;
}

/**
 * Direct browser JSONP call to https://api.deezer.com/<path>?...&output=jsonp
 * Allows full Deezer API access from static hosts like VS Code Live Server with zero CORS errors.
 */
function deezerJsonp(cleanPath, params = {}) {
  return new Promise((resolve, reject) => {
    const cbName = `__budotsDzJsonp_${Date.now()}_${++jsonpCounter}`;
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        qs.set(k, String(v));
      }
    }
    qs.set('output', 'jsonp');
    qs.set('callback', cbName);

    const script = document.createElement('script');
    const url = `https://api.deezer.com/${cleanPath}?${qs.toString()}`;

    let settled = false;
    const cleanup = () => {
      try {
        delete window[cbName];
      } catch {
        window[cbName] = undefined;
      }
      script.remove();
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Deezer API JSONP request timed out'));
    }, 12000);

    window[cbName] = (data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      if (data && data.error) {
        reject(new Error(data.error.message || 'Deezer API error'));
      } else {
        resolve(data);
      }
    };

    script.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(new Error('Failed to load Deezer API script'));
    };

    script.src = url;
    document.head.appendChild(script);
  });
}

/**
 * Call any Deezer API path following /service/id/method?parameters
 */
export async function deezerRequest(path, params = {}) {
  const cleanPath = String(path || '').replace(/^\/+/, '');
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      qs.set(k, String(v));
    }
  }
  const queryStr = qs.toString();

  // If we haven't ruled out the local Node proxy yet, try it first
  if (sameOriginProxyAvailable !== false) {
    try {
      const proxyUrl = `${DEEZER_PROXY_BASE}/${cleanPath}${queryStr ? `?${queryStr}` : ''}`;
      const data = await fetchJson(proxyUrl);
      sameOriginProxyAvailable = true;
      return data;
    } catch {
      // Static server (e.g. VS Code Live Server) -> switch to Deezer JSONP
      sameOriginProxyAvailable = false;
    }
  }

  return deezerJsonp(cleanPath, params);
}

export function getBackendOrigin() {
  if (sameOriginProxyAvailable === false && window.location.origin !== FALLBACK_NODE_ORIGIN) {
    return FALLBACK_NODE_ORIGIN;
  }
  return '';
}

export function buildBackendUrl(endpointPath) {
  return `${getBackendOrigin()}${endpointPath}`;
}

async function fetchSoundCloudBackend(endpointPath) {
  // 1. Try same-origin Node server first (when served from http://localhost:3000)
  if (sameOriginProxyAvailable !== false) {
    try {
      const data = await fetchJson(endpointPath);
      sameOriginProxyAvailable = true;
      return data;
    } catch {
      sameOriginProxyAvailable = false;
    }
  }

  // 2. If opened via Live Server (e.g. :5500), try the local Node helper at :3000 (CORS enabled)
  if (window.location.origin !== FALLBACK_NODE_ORIGIN) {
    try {
      return await fetchJson(`${FALLBACK_NODE_ORIGIN}${endpointPath}`);
    } catch {
      // Node helper not running
    }
  }

  return null;
}

/**
 * Normalize a Deezer track object into our unified app track model.
 */
export function normalizeDeezerTrack(raw, fallbackAlbum = null) {
  if (!raw) return null;
  const album = raw.album || fallbackAlbum || {};
  const artist = raw.artist || {};
  const cover =
    album.cover_big ||
    album.cover_medium ||
    album.cover ||
    artist.picture_big ||
    artist.picture_medium ||
    '';

  return {
    uid: `dz-${raw.id}`,
    source: 'deezer',
    deezerId: raw.id,
    title: raw.title || raw.title_short || 'Untitled Track',
    artist: artist.name || 'Unknown Artist',
    artistId: artist.id || null,
    album: album.title || '',
    albumId: album.id || null,
    cover,
    coverSmall: album.cover_medium || album.cover_small || cover,
    durationSec: Number(raw.duration) || 0,
    explicit: Boolean(raw.explicit_lyrics),
    previewUrl: raw.preview || null,
    soundcloudUrl: null,
  };
}

/**
 * Normalize a SoundCloud track object into our unified app track model.
 */
export function normalizeSoundCloudTrack(raw) {
  if (!raw) return null;
  const durationSec = raw.durationMs ? Math.round(raw.durationMs / 1000) : 0;
  return {
    uid: `sc-${raw.id || raw.permalinkUrl}`,
    source: 'soundcloud',
    deezerId: null,
    title: raw.title || 'SoundCloud Track',
    artist: raw.artist || 'SoundCloud',
    artistId: null,
    album: raw.genre || 'SoundCloud',
    albumId: null,
    cover: raw.artwork || '',
    coverSmall: raw.artwork || '',
    durationSec,
    explicit: false,
    previewUrl: null,
    soundcloudUrl: raw.permalinkUrl,
    policy: raw.policy || 'ALLOW',
  };
}

// ==================== DEEZER DATABASE METHODS ====================

export const DeezerAPI = {
  getChart(limit = 20) {
    return deezerRequest('chart', { limit });
  },

  getGenres() {
    return deezerRequest('genre');
  },

  getGenreArtists(genreId) {
    return deezerRequest(`genre/${genreId}/artists`);
  },

  getGenreDetail(genreId) {
    return deezerRequest(`genre/${genreId}`);
  },

  searchTracks(q, limit = 25) {
    return deezerRequest('search/track', { q, limit });
  },

  searchArtists(q, limit = 12) {
    return deezerRequest('search/artist', { q, limit });
  },

  searchAlbums(q, limit = 12) {
    return deezerRequest('search/album', { q, limit });
  },

  searchPlaylists(q, limit = 12) {
    return deezerRequest('search/playlist', { q, limit });
  },

  getArtist(id) {
    return deezerRequest(`artist/${id}`);
  },

  getArtistTop(id, limit = 15) {
    return deezerRequest(`artist/${id}/top`, { limit });
  },

  getArtistAlbums(id, limit = 20) {
    return deezerRequest(`artist/${id}/albums`, { limit });
  },

  getAlbum(id) {
    return deezerRequest(`album/${id}`);
  },

  getPlaylist(id) {
    return deezerRequest(`playlist/${id}`);
  },
};

// ==================== SOUNDCLOUD & YOUTUBE RESOLVER METHODS ====================

export const YouTubeAPI = {
  /**
   * Resolve best YouTube video candidates for a Deezer track (artist + title).
   */
  async resolveForTrack(track, limit = 6) {
    const qs = new URLSearchParams({
      title: track.title || '',
      artist: track.artist || '',
      duration: String(track.durationSec || ''),
      limit: String(limit),
    });
    const res = await fetchSoundCloudBackend(`/api/youtube/resolve?${qs.toString()}`);
    return res || { query: `${track.artist} ${track.title}`, count: 0, tracks: [] };
  },

  /**
   * Direct YouTube search.
   */
  async search(q, limit = 12) {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    const res = await fetchSoundCloudBackend(`/api/youtube/search?${qs.toString()}`);
    return res || { query: q, count: 0, tracks: [] };
  },

  /**
   * Build direct audio-only M4A stream URL for background-capable HTML5 <audio> playback.
   */
  getStreamUrl(videoId) {
    const qs = new URLSearchParams({ videoId: String(videoId || '') });
    return buildBackendUrl(`/api/youtube/stream?${qs.toString()}`);
  },
};

export const LyricsAPI = {
  /**
   * Fetch synced / plain lyrics for a track via backend (or direct lrclib.net fallback).
   */
  async getForTrack(track) {
    if (!track || !track.title) return { found: false, syncedLyrics: '', plainLyrics: '' };
    const qs = new URLSearchParams({
      title: track.title || '',
      artist: track.artist || '',
    });
    const backendRes = await fetchSoundCloudBackend(`/api/lyrics?${qs.toString()}`);
    if (backendRes) return backendRes;

    try {
      const cleanTitle = String(track.title || '')
        .replace(/\s*[\(\[].*?[\)\]]\s*/g, ' ')
        .trim();
      const q = `${track.artist || ''} ${cleanTitle}`.trim();
      const list = await fetchJson(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`);
      if (Array.isArray(list) && list.length) {
        const hit = list.find((x) => x?.syncedLyrics) || list.find((x) => x?.plainLyrics);
        if (hit) {
          return {
            found: true,
            syncedLyrics: hit.syncedLyrics || '',
            plainLyrics: hit.plainLyrics || '',
          };
        }
      }
    } catch {
      // Ignore lyrics fallback failure
    }
    return { found: false, syncedLyrics: '', plainLyrics: '' };
  },
};

export const SoundCloudAPI = {
  /**
   * Resolve best SoundCloud track candidates for a Deezer track (artist + title).
   */
  async resolveForTrack(track, limit = 6) {
    const qs = new URLSearchParams({
      title: track.title || '',
      artist: track.artist || '',
      duration: String(track.durationSec || ''),
      limit: String(limit),
    });
    const res = await fetchSoundCloudBackend(`/api/soundcloud/resolve?${qs.toString()}`);
    return res || { query: `${track.artist} ${track.title}`, count: 0, tracks: [] };
  },

  /**
   * Direct SoundCloud search.
   */
  async search(q, limit = 15) {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    const res = await fetchSoundCloudBackend(`/api/soundcloud/search?${qs.toString()}`);
    if (!res) {
      throw new Error(
        'SoundCloud keyword search requires the local Budots server (run "node server.js"). You can still paste any SoundCloud URL above to play directly in SC.Widget!'
      );
    }
    return res;
  },

  /**
   * Validate and fetch metadata for any pasted SoundCloud URL via oEmbed.
   */
  async oembed(url) {
    const qs = new URLSearchParams({ url });
    const backendRes = await fetchSoundCloudBackend(`/api/soundcloud/oembed?${qs.toString()}`);
    if (backendRes) return backendRes;

    // Fallback directly to SoundCloud public oEmbed endpoint
    return fetchJson(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(url)}`);
  },

  /**
   * Build direct full-track SoundCloud audio stream URL for background-capable HTML5 <audio>.
   */
  getStreamUrl(url, { fullOnly = false } = {}) {
    const qs = new URLSearchParams({ url: String(url || '') });
    if (fullOnly) qs.set('fullOnly', '1');
    return buildBackendUrl(`/api/soundcloud/stream?${qs.toString()}`);
  },
};
