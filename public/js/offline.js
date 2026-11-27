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
