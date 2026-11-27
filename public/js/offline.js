/**
 * Budots Offline Music Store (IndexedDB)
 *
 * Persists real audio Blobs + metadata locally inside browser IndexedDB so
 * downloaded songs play instantly even with zero internet connection, and can
 * also be exported as standalone .mp3 files.
 */

import { SoundCloudAPI } from './api.js';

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

async function fetchBlobWithFallback(endpoints) {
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
      if (blob && blob.size > 4096) {
        return blob;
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
   * Download audio for a track (SoundCloud progressive stream first, Deezer preview fallback)
   * and store the Blob in IndexedDB for true offline playback.
   */
  async downloadTrack(track) {
    if (!track || !track.uid) {
      throw new Error('Invalid track');
    }

    let scUrl = track.soundcloudUrl || null;
    if (!scUrl) {
      try {
        const resolved = await SoundCloudAPI.resolveForTrack(track, 4);
        const match = (resolved.tracks || []).find((t) => t.policy !== 'BLOCK' && t.permalinkUrl);
        if (match) scUrl = match.permalinkUrl;
      } catch {
        // Proceed with preview fallback
      }
    }

    const safeFile = `${track.artist || 'Budots'} - ${track.title || 'Track'}`;
    let audioBlob = null;
    let offlineSource = 'soundcloud';

    // 1. Try full SoundCloud progressive MP3 stream via backend
    if (scUrl) {
      const qs = new URLSearchParams({ url: scUrl, filename: safeFile });
      audioBlob = await fetchBlobWithFallback(
        buildApiCandidates(`/api/soundcloud/stream?${qs.toString()}`)
      );
    }

    // 2. Fallback to Deezer audio MP3 via proxy (or direct fetch)
    if (!audioBlob && track.previewUrl) {
      offlineSource = 'deezer-preview';
      const qs = new URLSearchParams({ url: track.previewUrl, filename: safeFile });
      audioBlob = await fetchBlobWithFallback([
        ...buildApiCandidates(`/api/audio/proxy?${qs.toString()}`),
        track.previewUrl,
      ]);
    }

    if (!audioBlob) {
      throw new Error(`Could not download audio for "${track.title}". Make sure the Budots server is running or try another track.`);
    }

    // Cache artwork locally as Data URL when possible so covers show offline too
    const coverData = await fetchCoverDataUrl(track.coverSmall || track.cover || '');

    const record = {
      ...track,
      cover: coverData || track.cover || '',
      coverSmall: coverData || track.coverSmall || '',
      soundcloudUrl: scUrl || track.soundcloudUrl || null,
      audioBlob,
      sizeBytes: audioBlob.size,
      offlineSource,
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
   * Export an offline track as a local .mp3 file download to the user's device.
   */
  async exportTrackFile(uid) {
    const rec = await this.getRecord(uid);
    if (!rec || !rec.audioBlob) {
      throw new Error('Track is not downloaded offline yet.');
    }
    const url = URL.createObjectURL(rec.audioBlob);
    const a = document.createElement('a');
    const cleanName = `${rec.artist || 'Budots'} - ${rec.title || 'Track'}`
      .replace(/[<>:"/\\|?*]/g, '')
      .trim();
    a.href = url;
    a.download = `${cleanName || 'budots-track'}.mp3`;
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
// Creates a valid .zip archive containing .mp3 tracks + .m3u + metadata JSON
// with zero external libraries (MP3s are already compressed, so STORE is instant).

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
 * Download an entire playlist (ensuring tracks are cached offline first) as a real .zip archive
 * containing numbered .mp3 files, an .m3u playlist file, and a Budots JSON backup.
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

    const num = String(downloadedCount + 1).padStart(2, '0');
    let baseName = `${num} - ${sanitizeZipFilename(`${track.artist || 'Budots'} - ${track.title || 'Track'}`)}`;
    let mp3Name = `${baseName}.mp3`;
    let suffix = 2;
    while (usedNames.has(mp3Name.toLowerCase())) {
      mp3Name = `${baseName} (${suffix++}).mp3`;
    }
    usedNames.add(mp3Name.toLowerCase());

    const audioBytes = new Uint8Array(await rec.audioBlob.arrayBuffer());
    entries.push({ name: mp3Name, data: audioBytes });
    m3uLines.push(`#EXTINF:${Math.round(track.durationSec || 0)},${track.artist || 'Unknown'} - ${track.title || 'Untitled'}`);
    m3uLines.push(mp3Name);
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
      durationSec: track.durationSec || 0,
      previewUrl: track.previewUrl || null,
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

