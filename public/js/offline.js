/**
 * Budots Offline Music Store (IndexedDB)
 *
 * Persists full-length audio Blobs (.m4a / .mp3) + metadata locally inside
 * browser IndexedDB so downloaded songs play in full even with zero internet
 * connection or with the phone screen turned off, and can also be exported as
 * standalone audio files or playlist ZIP archives.
 */

import { SoundCloudAPI, YouTubeAPI } from './api.js';

const DB_NAME = 'budots_offline_v1';
const DB_VERSION = 1;
const STORE_NAME = 'tracks';
const FALLBACK_NODE_ORIGIN = 'http://localhost:3000';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'uid' });
        store.createIndex('downloadedAt', 'downloadedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Could not open IndexedDB'));
  });
  return dbPromise;
}

function inferExtFromType(contentType, fallback = 'm4a') {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('mp4') || ct.includes('m4a') || ct.includes('aac')) return 'm4a';
  if (ct.includes('mpeg') || ct.includes('mp3')) return 'mp3';
  if (ct.includes('webm') || ct.includes('opus')) return 'webm';
  return fallback;
}

async function fetchAudioWithMeta(endpoints) {
  for (const url of endpoints) {
    if (!url) continue;
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('text/html') || contentType.includes('application/json')) {
        continue;
      }
      const blob = await res.blob();
      if (blob && blob.size > 16384) {
        const headerExt = (res.headers.get('x-budots-audio-ext') || '').toLowerCase();
        const headerFull = res.headers.get('x-budots-audio-full');
        const headerDur = Number(res.headers.get('x-budots-duration-sec')) || 0;
        const headerSource = res.headers.get('x-budots-audio-source') || '';
        const ext = headerExt || inferExtFromType(contentType || blob.type, 'm4a');
        return {
          blob,
          ext,
          mimeType: contentType || blob.type || (ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg'),
          isFull: headerFull === '1' ? true : headerFull === '0' ? false : blob.size > 750000,
          durationSec: headerDur,
          source: headerSource,
        };
      }
    } catch {
      // Try next source
    }
  }
  return null;
}

async function fetchCoverDataUrl(coverUrl) {
  if (!coverUrl) return '';
  try {
    const res = await fetch(coverUrl);
    if (!res.ok) return coverUrl;
    const blob = await res.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : coverUrl);
      reader.onerror = () => resolve(coverUrl);
      reader.readAsDataURL(blob);
    });
  } catch {
    return coverUrl;
  }
}

function buildApiCandidates(pathWithQuery) {
  const list = [pathWithQuery];
  if (window.location.origin !== FALLBACK_NODE_ORIGIN) {
    list.push(`${FALLBACK_NODE_ORIGIN}${pathWithQuery}`);
  }
  return list;
}

function uniqueNonEmpty(arr) {
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const val = String(item || '').trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

async function tryDownloadYouTubeFull(track, safeFile, preferredVideoId = null) {
  const videoIds = uniqueNonEmpty([
    preferredVideoId,
    track.videoId,
    track.youtubeVideoId,
  ]);

  if (!videoIds.length) {
    try {
      const resolved = await YouTubeAPI.resolveForTrack(track, 6);
      for (const cand of resolved.tracks || []) {
        if (cand?.videoId) videoIds.push(cand.videoId);
      }
    } catch {
      // Fall through to SoundCloud
    }
  }

  for (const vid of uniqueNonEmpty(videoIds).slice(0, 3)) {
    const qs = new URLSearchParams({ videoId: vid, filename: safeFile });
    const result = await fetchAudioWithMeta(
      buildApiCandidates(`/api/youtube/stream?${qs.toString()}`)
    );
    if (result && result.blob) {
      return { ...result, youtubeVideoId: vid, offlineSource: 'youtube-full' };
    }
  }

  return null;
}

async function tryDownloadSoundCloudFull(track, safeFile, preferredScUrl = null) {
  const scUrls = uniqueNonEmpty([preferredScUrl, track.soundcloudUrl]);
  const expectedDurSec = Number(track.durationSec) || 0;

  if (!scUrls.length) {
    try {
      const resolved = await SoundCloudAPI.resolveForTrack(track, 10);
      const matches = (resolved.tracks || []).filter((t) => {
        if (!t?.permalinkUrl) return false;
        if (t.policy === 'BLOCK' || t.policy === 'SNIP') return false;
        // Never pick a ~30s preview when the song itself is longer than 1 minute
        if (expectedDurSec > 60 && t.durationMs > 0 && t.durationMs < 45000) return false;
        return true;
      });
      for (const m of matches) scUrls.push(m.permalinkUrl);
    } catch {
      // Fall through
    }
  }

  for (const scUrl of uniqueNonEmpty(scUrls).slice(0, 3)) {
    const qs = new URLSearchParams({ url: scUrl, fullOnly: '1', filename: safeFile });
    const result = await fetchAudioWithMeta(
      buildApiCandidates(`/api/soundcloud/stream?${qs.toString()}`)
    );
    if (result && result.blob) {
      return { ...result, soundcloudUrl: scUrl, offlineSource: 'soundcloud-full' };
    }
  }

  return null;
}

export const OfflineStore = {
  async getAllRecords() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        rows.sort((a, b) => (b.downloadedAt || 0) - (a.downloadedAt || 0));
        resolve(rows);
      };
      req.onerror = () => reject(req.error);
    });
  },

  async getAllTracksMeta() {
    const rows = await this.getAllRecords();
    return rows.map(({ audioBlob, ...meta }) => ({
      ...meta,
      sizeBytes: meta.sizeBytes || audioBlob?.size || 0,
      fileExt: meta.fileExt || inferExtFromType(meta.mimeType || audioBlob?.type, 'mp3'),
      isFullTrack:
        typeof meta.isFullTrack === 'boolean'
          ? meta.isFullTrack
          : meta.offlineSource !== 'deezer-preview' && (meta.sizeBytes || audioBlob?.size || 0) > 750000,
      offlineReady: true,
    }));
  },

  async getRecord(uid) {
    if (!uid) return null;
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(uid);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  },

  async hasTrack(uid) {
    const rec = await this.getRecord(uid);
    return Boolean(rec && rec.audioBlob);
  },

  async saveRecord(record) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve(record);
      tx.onerror = () => reject(tx.error);
    });
  },

  async removeTrack(uid) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(uid);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  },

  async clearAll() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  },

  /**
   * Download FULL-LENGTH audio for a track (YouTube audio-only M4A -> SoundCloud full stream ->
   * Deezer 30s preview only as absolute last resort) and store the Blob in IndexedDB.
   */
  async downloadTrack(track, { activeVideoId = null, activeSoundCloudUrl = null } = {}) {
    if (!track || !track.uid) {
      throw new Error('Invalid track');
    }

    const safeFile = `${track.artist || 'Budots'} - ${track.title || 'Track'}`;
    let downloaded = null;

    if (track.source === 'soundcloud' && (track.soundcloudUrl || activeSoundCloudUrl)) {
      // Direct SoundCloud tracks: prefer full SoundCloud stream first, then YouTube
      downloaded = await tryDownloadSoundCloudFull(track, safeFile, activeSoundCloudUrl);
      if (!downloaded) {
        downloaded = await tryDownloadYouTubeFull(track, safeFile, activeVideoId);
      }
    } else {
      // Deezer / YouTube catalog tracks: prefer full YouTube audio-only M4A first, then full SoundCloud
      downloaded = await tryDownloadYouTubeFull(track, safeFile, activeVideoId);
      if (!downloaded) {
        downloaded = await tryDownloadSoundCloudFull(track, safeFile, activeSoundCloudUrl);
      }
    }

    // Last-resort fallback: Deezer 30s preview only if full sources failed (e.g. server unreachable)
    if (!downloaded && track.previewUrl) {
      const qs = new URLSearchParams({ url: track.previewUrl, filename: safeFile });
      const preview = await fetchAudioWithMeta([
        ...buildApiCandidates(`/api/audio/proxy?${qs.toString()}`),
        track.previewUrl,
      ]);
      if (preview && preview.blob) {
        downloaded = {
          ...preview,
          isFull: false,
          ext: 'mp3',
          offlineSource: 'deezer-preview',
        };
      }
    }

    if (!downloaded || !downloaded.blob) {
      throw new Error(
        `Could not download full audio for "${track.title}". Make sure the Budots server (node server.js) is running.`
      );
    }

    // Cache artwork locally as Data URL when possible so covers show offline & on lock screen too
    const coverData = await fetchCoverDataUrl(track.coverSmall || track.cover || '');

    const record = {
      ...track,
      cover: coverData || track.cover || '',
      coverSmall: coverData || track.coverSmall || '',
      durationSec: downloaded.durationSec || track.durationSec || 0,
      youtubeVideoId: downloaded.youtubeVideoId || track.youtubeVideoId || track.videoId || null,
      soundcloudUrl: downloaded.soundcloudUrl || track.soundcloudUrl || null,
      audioBlob: downloaded.blob,
      mimeType: downloaded.mimeType,
      fileExt: downloaded.ext || 'm4a',
      sizeBytes: downloaded.blob.size,
      isFullTrack: Boolean(downloaded.isFull),
      offlineSource: downloaded.offlineSource,
      downloadedAt: Date.now(),
    };

    await this.saveRecord(record);
    return {
      ...record,
      audioBlob: undefined,
      offlineReady: true,
    };
  },

  /**
   * Export an offline track as a local .m4a / .mp3 file download to the user's device.
   */
  async exportTrackFile(uid) {
    const rec = await this.getRecord(uid);
    if (!rec || !rec.audioBlob) {
      throw new Error('Track is not downloaded offline yet.');
    }
    const ext = rec.fileExt || inferExtFromType(rec.mimeType || rec.audioBlob.type, 'm4a');
    const url = URL.createObjectURL(rec.audioBlob);
    const a = document.createElement('a');
    const cleanName = `${rec.artist || 'Budots'} - ${rec.title || 'Track'}`
      .replace(/[<>:"/\\|?*]/g, '')
      .trim();
    a.href = url;
    a.download = `${cleanName || 'budots-track'}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  },
};

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ==================== PURE-JS STANDARD ZIP BUILDER (STORE / METHOD 0) ====================
// Creates a valid .zip archive containing audio tracks + .m3u + metadata JSON
// with zero external libraries (M4A/MP3 are already compressed, so STORE is instant).

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Bytes(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function sanitizeZipFilename(name, fallback = 'track') {
  return (
    String(name || fallback)
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90) || fallback
  );
}

/**
 * entries: Array<{ name: string, data: Uint8Array }>
 * Returns a standard application/zip Blob.
 */
export function buildZipBlob(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
    const crc = crc32Bytes(data);
    const size = data.length;

    // Local File Header (30 bytes + name)
    const localHeader = new ArrayBuffer(30);
    const lv = new DataView(localHeader);
    lv.setUint32(0, 0x04034b50, true); // signature
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // STORE (no compression)
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);

    localParts.push(new Uint8Array(localHeader), nameBytes, data);

    // Central Directory Header (46 bytes + name)
    const centralHeader = new ArrayBuffer(46);
    const cv = new DataView(centralHeader);
    cv.setUint32(0, 0x02014b50, true); // signature
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // STORE
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true); // relative offset of local header

    centralParts.push(new Uint8Array(centralHeader), nameBytes);
    offset += 30 + nameBytes.length + size;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.length;

  // End of Central Directory (22 bytes)
  const eocd = new ArrayBuffer(22);
  const ev = new DataView(eocd);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, new Uint8Array(eocd)], {
    type: 'application/zip',
  });
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 8000);
}

/**
 * Download an entire playlist (ensuring full tracks are cached offline first) as a real .zip archive
 * containing numbered .m4a/.mp3 files, an .m3u playlist file, and a Budots JSON backup.
 */
export async function downloadPlaylistAsZip(playlistTitle, tracks, onProgress = null) {
  const list = Array.isArray(tracks) ? tracks.filter(Boolean) : [];
  if (!list.length) {
    throw new Error('This playlist has no tracks to download.');
  }

  const encoder = new TextEncoder();
  const entries = [];
  const m3uLines = ['#EXTM3U'];
  const manifestTracks = [];
  const usedNames = new Set();

  let downloadedCount = 0;

  for (let i = 0; i < list.length; i += 1) {
    const track = list[i];
    onProgress?.({ current: i + 1, total: list.length, title: track.title });

    let rec = await OfflineStore.getRecord(track.uid);
    if (!rec || !rec.audioBlob) {
      try {
        await OfflineStore.downloadTrack(track);
        rec = await OfflineStore.getRecord(track.uid);
      } catch {
        // Skip tracks that cannot be fetched
        continue;
      }
    }

    if (!rec || !rec.audioBlob) continue;

    const ext = rec.fileExt || inferExtFromType(rec.mimeType || rec.audioBlob.type, 'm4a');
    const num = String(downloadedCount + 1).padStart(2, '0');
    let baseName = `${num} - ${sanitizeZipFilename(`${track.artist || 'Budots'} - ${track.title || 'Track'}`)}`;
    let audioName = `${baseName}.${ext}`;
    let suffix = 2;
    while (usedNames.has(audioName.toLowerCase())) {
      audioName = `${baseName} (${suffix++}).${ext}`;
    }
    usedNames.add(audioName.toLowerCase());

    const audioBytes = new Uint8Array(await rec.audioBlob.arrayBuffer());
    entries.push({ name: audioName, data: audioBytes });
    m3uLines.push(`#EXTINF:${Math.round(rec.durationSec || track.durationSec || 0)},${track.artist || 'Unknown'} - ${track.title || 'Untitled'}`);
    m3uLines.push(audioName);
    manifestTracks.push({
      uid: track.uid,
      source: track.source,
      deezerId: track.deezerId || null,
      title: track.title,
      artist: track.artist,
      artistId: track.artistId || null,
      album: track.album || '',
      albumId: track.albumId || null,
      cover: track.cover || '',
      coverSmall: track.coverSmall || '',
      durationSec: rec.durationSec || track.durationSec || 0,
      previewUrl: track.previewUrl || null,
      youtubeVideoId: rec.youtubeVideoId || track.youtubeVideoId || null,
      soundcloudUrl: rec.soundcloudUrl || track.soundcloudUrl || null,
    });

    downloadedCount += 1;
  }

  if (downloadedCount === 0) {
    throw new Error('Could not download any tracks from this playlist. Make sure the Budots server is running.');
  }

  const safePlaylist = sanitizeZipFilename(playlistTitle, 'Budots Playlist');
  entries.push({
    name: `${safePlaylist}.m3u`,
    data: encoder.encode(`${m3uLines.join('\n')}\n`),
  });
  entries.push({
    name: `${safePlaylist}.budots.json`,
    data: encoder.encode(
      JSON.stringify(
        {
          app: 'Budots',
          version: 1,
          name: playlistTitle,
          exportedAt: new Date().toISOString(),
          tracks: manifestTracks,
        },
        null,
        2
      )
    ),
  });

  const zipBlob = buildZipBlob(entries);
  triggerBlobDownload(zipBlob, `${safePlaylist}.zip`);
  return { downloadedCount, total: list.length, sizeBytes: zipBlob.size };
}

/**
 * Export playlist metadata as a lightweight .budots.json file that can be re-imported anytime.
 */
export function exportPlaylistAsJson(playlistTitle, description, tracks) {
  const safePlaylist = sanitizeZipFilename(playlistTitle, 'Budots Playlist');
  const payload = {
    app: 'Budots',
    version: 1,
    name: playlistTitle,
    description: description || '',
    exportedAt: new Date().toISOString(),
    tracks: (tracks || []).map((t) => ({ ...t })),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  triggerBlobDownload(blob, `${safePlaylist}.budots.json`);
}
