/**
 * Budots Audio Engine
 *
 * Engine priority:
 *   1. Offline IndexedDB audio Blob (native HTML5 <audio> — plays offline & with phone screen off!)
 *   2. Direct Full-Track Audio Stream (native HTML5 <audio> via /api/youtube/stream M4A or
 *      /api/soundcloud/stream — supports background/screen-off playback, lock-screen Media Session
 *      controls, Range seeking, seamless screen-off queue auto-advance, and optional 5-band EQ!)
 *   3. YouTube IFrame Player API (fallback if backend stream is unavailable)
 *   4. SoundCloud Embedded Player via SC.Widget (fallback)
 *   5. HTML5 <audio> for Deezer 30s preview (last-resort fallback)
 */

import { SoundCloudAPI, YouTubeAPI } from './api.js';
import { OfflineStore } from './offline.js';

export const EQ_FREQUENCIES = [60, 230, 910, 3600, 14000];

export const EQ_PRESETS = {
  flat: { label: 'Flat', gains: [0, 0, 0, 0, 0] },
  budots: { label: 'Budots Bass', gains: [7, 5, -1, 3, 5] },
  club: { label: 'Club / EDM', gains: [6, 4, 0, 3, 4] },
  pop: { label: 'Pop', gains: [-1, 2, 4, 2, -1] },
  vocal: { label: 'Vocal', gains: [-2, 0, 4, 5, 2] },
  acoustic: { label: 'Acoustic', gains: [3, 2, 1, 3, 2] },
  latenight: { label: 'Late Night', gains: [4, 2, -2, 1, -3] },
};

export class SpotCloudPlayer extends EventTarget {
  constructor({
    iframeId = 'sc-widget-iframe',
    fallbackAudioId = 'fallback-audio',
    ytContainerId = 'yt-iframe-container',
  } = {}) {
    super();
    this.iframe = document.getElementById(iframeId);
    this.fallbackAudio = document.getElementById(fallbackAudioId);
    this.ytContainerId = ytContainerId;

    // YouTube IFrame Player state (fallback when direct stream unavailable)
    this.ytPlayer = null;
    this.ytReady = false;
    this._ytCreating = false;
    this._pendingYtVideoId = null;
    this._ytProgressInterval = null;
    this.activeVideoId = null;
    this.activeYouTubeUrl = null;

    // SoundCloud Widget state
    this.widget = null;
    this.scReady = false;
    this.activeSoundCloudUrl = null;

    // 'stream' | 'offline' | 'youtube' | 'soundcloud' | 'preview'
    this.activeEngine = 'stream';
    this.activeStreamKind = null; // 'youtube' | 'soundcloud' | null
    this._offlineObjectUrl = null;

    this.currentTrack = null;
    this.candidates = [];
    this.activeCandidateIndex = -1;

    this.isPlaying = false;
    this.isLoading = false;
    this.positionMs = 0;
    this.durationMs = 0;
    this.loadedProgress = 0;

    this.volume = 80; // 0..100
    this.muted = false;
    this.prevVolume = 80;
    this.playbackRate = 1;

    // A-B Loop markers (in ms)
    this.abLoop = { aMs: null, bMs: null };

    // Web Audio API Equalizer graph (attached lazily ONLY when EQ/Bass is active so iOS screen-off audio stays native)
    this.eqGains = [0, 0, 0, 0, 0];
    this.bassBoost = false;
    this._audioCtx = null;
    this._mediaSource = null;
    this._bassFilter = null;
    this._eqFilters = [];
    this._analyser = null;
    this._eqAttached = false;

    this._requestId = 0;
    this._scEventsBound = false;
    this._seeking = false;

    // Background-safe next-track preloader (allows synchronous src swap inside `ended` while phone screen is off)
    this._preloadedNext = null;
    this._preloadSeq = 0;

    // Media Session state
    this._mediaHandlers = { onNext: null, onPrev: null };
    this._lastMediaPosUpdate = 0;
    this._lastMediaTrackUid = null;

    this._hookYouTubeReady();
    this._initSoundCloudWidget();
    this._initFallbackAudio();
    this._initMediaSession();
    this._initVisibilityRecovery();
  }

  _emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _isHtmlAudioEngine() {
    return (
      this.activeEngine === 'stream' ||
      this.activeEngine === 'offline' ||
      this.activeEngine === 'preview'
    );
  }

  _hasActiveEq() {
    return this.bassBoost || this.eqGains.some((g) => Math.abs(Number(g) || 0) > 0.05);
  }

  // ==================== MEDIA SESSION API (LOCK SCREEN & BACKGROUND CONTROLS) ====================

  setMediaSessionHandlers({ onNext = null, onPrev = null } = {}) {
    this._mediaHandlers.onNext = onNext;
    this._mediaHandlers.onPrev = onPrev;
    this._bindMediaSessionActions();
  }

  _initMediaSession() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    this._bindMediaSessionActions();
  }

  _bindMediaSessionActions() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const safeBind = (action, handler) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Action unsupported on this browser
      }
    };

    safeBind('play', () => this.play());
    safeBind('pause', () => this.pause());
    safeBind('stop', () => this.pause());
    safeBind('previoustrack', () => {
      if (typeof this._mediaHandlers.onPrev === 'function') {
        this._mediaHandlers.onPrev();
      } else {
        this.restartTrack();
      }
    });
    safeBind('nexttrack', () => {
      if (typeof this._mediaHandlers.onNext === 'function') {
        this._mediaHandlers.onNext();
      }
    });
    safeBind('seekto', (details) => {
      if (details && Number.isFinite(details.seekTime)) {
        this.seekToSeconds(details.seekTime);
      }
    });
    safeBind('seekbackward', (details) => {
      this.seekBySeconds(-(details?.seekOffset || 10));
    });
    safeBind('seekforward', (details) => {
      this.seekBySeconds(details?.seekOffset || 10);
    });
  }

  _syncMediaSessionMetadata(track) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !track) return;
    if (this._lastMediaTrackUid === track.uid) return;
    this._lastMediaTrackUid = track.uid;

    try {
      const artwork = [];
      const primaryArt = track.cover || track.coverSmall || '';
      const smallArt = track.coverSmall || track.cover || '';

      if (primaryArt && !primaryArt.startsWith('data:')) {
        artwork.push(
          { src: smallArt, sizes: '192x192', type: 'image/jpeg' },
          { src: primaryArt, sizes: '512x512', type: 'image/jpeg' }
        );
      } else if (primaryArt) {
        artwork.push({ src: primaryArt, sizes: '512x512', type: 'image/jpeg' });
      }

      // Always include app icon fallback so lock screen never renders a broken image
      try {
        const icon192 = new URL('./icons/icon-192.png', window.location.href).href;
        const icon512 = new URL('./icons/icon-512.png', window.location.href).href;
        if (!artwork.length) {
          artwork.push(
            { src: icon192, sizes: '192x192', type: 'image/png' },
            { src: icon512, sizes: '512x512', type: 'image/png' }
          );
        }
      } catch {
        // Ignore URL failure
      }

      if (typeof window.MediaMetadata === 'function') {
        navigator.mediaSession.metadata = new window.MediaMetadata({
          title: track.title || 'Budots Track',
          artist: track.artist || 'Budots',
          album: track.album || 'Budots Music',
          artwork,
        });
      }
    } catch {
      // Ignore MediaMetadata errors on older browsers
    }
  }

  _syncMediaSessionPlaybackState() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = this.currentTrack
        ? this.isPlaying
          ? 'playing'
          : 'paused'
        : 'none';
    } catch {
      // Ignore
    }
  }

  _syncMediaSessionPosition(force = false) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    if (typeof navigator.mediaSession.setPositionState !== 'function') return;
    const now = Date.now();
    if (!force && now - this._lastMediaPosUpdate < 1000) return;
    const durSec = (this.durationMs || 0) / 1000;
    if (!Number.isFinite(durSec) || durSec <= 0) return;
    const posSec = Math.max(0, Math.min(durSec, (this.positionMs || 0) / 1000));
    const rate = Number(this.playbackRate) || 1;
    try {
      navigator.mediaSession.setPositionState({
        duration: durSec,
        playbackRate: rate,
        position: posSec,
      });
      this._lastMediaPosUpdate = now;
    } catch {
      // Ignore invalid position states
    }
  }

  _initVisibilityRecovery() {
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', () => {
      if (this._audioCtx && this._audioCtx.state === 'suspended' && this.isPlaying) {
        this._audioCtx.resume().catch(() => {});
      }
      if (!document.hidden && this._isHtmlAudioEngine() && this.fallbackAudio) {
        this._syncMediaSessionPlaybackState();
        this._syncMediaSessionPosition(true);
      }
    });
  }

  // ==================== PRELOAD NEXT TRACK FOR SCREEN-OFF AUTO-ADVANCE ====================

  /**
   * Pre-resolve the next track in the queue while the current song is playing so that
   * when `ended` fires while the phone screen is OFF, we can synchronously swap `<audio>.src`
   * on the exact same tick without losing the iOS/Android background audio session.
   */
  async prepareNextTrack(nextTrack) {
    if (!nextTrack || !nextTrack.uid) {
      this._clearPreloadedNext();
      return;
    }
    if (this._preloadedNext && this._preloadedNext.uid === nextTrack.uid) {
      return;
    }

    const seq = ++this._preloadSeq;
    this._clearPreloadedNext();

    // 1. Check IndexedDB offline store first
    try {
      const offlineRec = await OfflineStore.getRecord(nextTrack.uid);
      if (seq !== this._preloadSeq) return;
      if (offlineRec && offlineRec.audioBlob) {
        const blobUrl = URL.createObjectURL(offlineRec.audioBlob);
        this._preloadedNext = {
          uid: nextTrack.uid,
          engine: 'offline',
          streamKind: null,
          url: blobUrl,
          isBlobUrl: true,
          record: offlineRec,
          durationMs: (offlineRec.durationSec || nextTrack.durationSec || 0) * 1000,
          activeVideoId: offlineRec.youtubeVideoId || null,
          activeYouTubeUrl: offlineRec.youtubeVideoId
            ? `https://www.youtube.com/watch?v=${offlineRec.youtubeVideoId}`
            : null,
          activeSoundCloudUrl: offlineRec.soundcloudUrl || null,
          candidates: [],
          activeCandidateIndex: -1,
        };
        return;
      }
    } catch {
      // Fall through to online preload
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    // 2. Direct YouTube videoId
    if (nextTrack.videoId || nextTrack.youtubeVideoId) {
      const vid = nextTrack.videoId || nextTrack.youtubeVideoId;
      const streamUrl = YouTubeAPI.getStreamUrl(vid);
      if (seq !== this._preloadSeq) return;
      this._preloadedNext = {
        uid: nextTrack.uid,
        engine: 'stream',
        streamKind: 'youtube',
        url: streamUrl,
        isBlobUrl: false,
        durationMs: (nextTrack.durationSec || 0) * 1000,
        activeVideoId: vid,
        activeYouTubeUrl: `https://www.youtube.com/watch?v=${vid}`,
        activeSoundCloudUrl: null,
        candidates: [
          {
            id: vid,
            videoId: vid,
            source: 'youtube',
            title: nextTrack.title,
            artist: nextTrack.artist,
            artwork: nextTrack.cover,
            permalinkUrl: `https://www.youtube.com/watch?v=${vid}`,
            durationMs: (nextTrack.durationSec || 0) * 1000,
          },
        ],
        activeCandidateIndex: 0,
      };
      // Warm server cache in background so swap is instant when current song ends
      fetch(streamUrl, { method: 'HEAD' }).catch(() => {});
      return;
    }

    // 3. Direct SoundCloud URL
    if (nextTrack.soundcloudUrl) {
      const streamUrl = SoundCloudAPI.getStreamUrl(nextTrack.soundcloudUrl, { fullOnly: false });
      if (seq !== this._preloadSeq) return;
      this._preloadedNext = {
        uid: nextTrack.uid,
        engine: 'stream',
        streamKind: 'soundcloud',
        url: streamUrl,
        isBlobUrl: false,
        durationMs: (nextTrack.durationSec || 0) * 1000,
        activeVideoId: null,
        activeYouTubeUrl: null,
        activeSoundCloudUrl: nextTrack.soundcloudUrl,
        candidates: [
          {
            title: nextTrack.title,
            artist: nextTrack.artist,
            artwork: nextTrack.cover,
            permalinkUrl: nextTrack.soundcloudUrl,
            durationMs: (nextTrack.durationSec || 0) * 1000,
            policy: nextTrack.policy || 'ALLOW',
          },
        ],
        activeCandidateIndex: 0,
      };
      fetch(streamUrl, { method: 'HEAD' }).catch(() => {});
      return;
    }

    // 4. Deezer track -> resolve YouTube match & warm M4A stream cache
    try {
      const res = await YouTubeAPI.resolveForTrack(nextTrack, 6);
      if (seq !== this._preloadSeq) return;
      const matches = Array.isArray(res.tracks) ? res.tracks : [];
      if (matches.length > 0 && matches[0].videoId) {
        const first = matches[0];
        const streamUrl = YouTubeAPI.getStreamUrl(first.videoId);
        this._preloadedNext = {
          uid: nextTrack.uid,
          engine: 'stream',
          streamKind: 'youtube',
          url: streamUrl,
          isBlobUrl: false,
          durationMs: first.durationMs || (nextTrack.durationSec || 0) * 1000,
          activeVideoId: first.videoId,
          activeYouTubeUrl:
            first.permalinkUrl || `https://www.youtube.com/watch?v=${first.videoId}`,
          activeSoundCloudUrl: null,
          candidates: matches,
          activeCandidateIndex: 0,
        };
        fetch(streamUrl, { method: 'HEAD' }).catch(() => {});
      }
    } catch {
      // Ignore preload errors; normal playTrack will handle it
    }
  }

  _clearPreloadedNext(keepBlobUrl = false) {
    if (this._preloadedNext?.isBlobUrl && this._preloadedNext.url && !keepBlobUrl) {
      URL.revokeObjectURL(this._preloadedNext.url);
    }
    this._preloadedNext = null;
  }

  // ==================== YOUTUBE IFRAME PLAYER API (FALLBACK) ====================

  _hookYouTubeReady() {
    this._ytApiPromise = new Promise((resolve) => {
      if (window.YT && window.YT.Player) {
        resolve(true);
        return;
      }

      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        clearTimeout(timeout);
        resolve(ok);
      };

      const prevReady = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        try {
          if (typeof prevReady === 'function') prevReady();
        } catch {
          // Ignore
        }
        done(true);
      };

      const poll = setInterval(() => {
        if (window.YT && window.YT.Player) done(true);
      }, 150);

      const timeout = setTimeout(() => done(Boolean(window.YT && window.YT.Player)), 10000);
    });
  }

  async _waitForYouTubeApi() {
    if (window.YT && window.YT.Player) return true;
    const ok = await this._ytApiPromise;
    return ok && Boolean(window.YT && window.YT.Player);
  }

  _startYtProgressLoop() {
    this._stopYtProgressLoop();
    this._ytProgressInterval = setInterval(() => {
      if (this.activeEngine !== 'youtube' || !this.ytPlayer || !this.ytReady || this._seeking) {
        return;
      }
      try {
        const curSec = this.ytPlayer.getCurrentTime?.() || 0;
        const durSec = this.ytPlayer.getDuration?.() || 0;
        const loadedFrac = this.ytPlayer.getVideoLoadedFraction?.() || 0;

        this.positionMs = Math.round(curSec * 1000);
        if (durSec > 0) this.durationMs = Math.round(durSec * 1000);
        this.loadedProgress = loadedFrac;

        this._checkAbLoop();
        this._syncMediaSessionPosition();
        this._emit('progress', {
          positionMs: this.positionMs,
          durationMs: this.durationMs,
          loadedProgress: this.loadedProgress,
        });
      } catch {
        // Ignore transient player reads
      }
    }, 500);
  }

  _stopYtProgressLoop() {
    if (this._ytProgressInterval) {
      clearInterval(this._ytProgressInterval);
      this._ytProgressInterval = null;
    }
  }

  _pauseYouTube() {
    this._stopYtProgressLoop();
    if (this.ytPlayer && this.ytReady) {
      try {
        this.ytPlayer.pauseVideo();
      } catch {
        // Ignore
      }
    }
  }

  _createYouTubePlayer(initialVideoId) {
    if (this._ytCreating || this.ytPlayer) return;
    const container = document.getElementById(this.ytContainerId);
    if (!container || !window.YT || !window.YT.Player) return;

    this._ytCreating = true;
    this._pendingYtVideoId = initialVideoId;

    const playerVars = {
      autoplay: 1,
      controls: 0,
      disablekb: 1,
      modestbranding: 1,
      rel: 0,
      playsinline: 1,
      enablejsapi: 1,
    };
    if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
      playerVars.origin = window.location.origin;
    }

    this.ytPlayer = new window.YT.Player(this.ytContainerId, {
      height: '56',
      width: '100',
      videoId: initialVideoId,
      playerVars,
      events: {
        onReady: () => {
          this.ytReady = true;
          this._ytCreating = false;
          this._emit('yt-ready', { ready: true });

          try {
            if (this.muted || this.volume === 0) {
              this.ytPlayer.mute();
              this.ytPlayer.setVolume(0);
            } else {
              this.ytPlayer.unMute();
              this.ytPlayer.setVolume(this.volume);
            }
            if (this.playbackRate && this.playbackRate !== 1) {
              this.ytPlayer.setPlaybackRate(this.playbackRate);
            }
          } catch {
            // Ignore
          }

          if (this.activeEngine === 'youtube') {
            if (this._pendingYtVideoId && this._pendingYtVideoId !== initialVideoId) {
              try {
                this.ytPlayer.loadVideoById(this._pendingYtVideoId);
              } catch {
                // Ignore
              }
            } else {
              try {
                this.ytPlayer.playVideo();
              } catch {
                // Ignore
              }
            }
          } else {
            this._pauseYouTube();
          }
        },
        onStateChange: (event) => {
          if (this.activeEngine !== 'youtube') return;
          const YTState = window.YT?.PlayerState;
          if (!YTState) return;

          if (event.data === YTState.PLAYING) {
            this.isPlaying = true;
            this.isLoading = false;
            try {
              const durSec = this.ytPlayer.getDuration?.() || 0;
              if (durSec > 0) this.durationMs = Math.round(durSec * 1000);
              if (this.playbackRate && this.playbackRate !== 1) {
                this.ytPlayer.setPlaybackRate(this.playbackRate);
              }
            } catch {
              // Ignore
            }
            this._startYtProgressLoop();
            this._syncMediaSessionPlaybackState();
            this._syncMediaSessionPosition(true);
            this._emit('state', this.getState());
          } else if (event.data === YTState.PAUSED) {
            this.isPlaying = false;
            this.isLoading = false;
            this._stopYtProgressLoop();
            this._syncMediaSessionPlaybackState();
            this._emit('state', this.getState());
          } else if (event.data === YTState.BUFFERING) {
            this.isLoading = true;
            this._emit('state', this.getState());
          } else if (event.data === YTState.ENDED) {
            this.isPlaying = false;
            this.isLoading = false;
            this._stopYtProgressLoop();
            this._syncMediaSessionPlaybackState();
            this._emit('state', this.getState());
            this._emit('ended');
          } else if (event.data === YTState.CUED) {
            this.isLoading = false;
            this._emit('state', this.getState());
          }
        },
        onError: (event) => {
          if (this.activeEngine !== 'youtube') return;
          this._handleYouTubeError(event?.data);
        },
      },
    });
  }

  async _handleYouTubeError(errorCode) {
    this._stopYtProgressLoop();
    const reqId = this._requestId;

    const nextIdx = this.activeCandidateIndex + 1;
    if (nextIdx < this.candidates.length && this.candidates[nextIdx]?.videoId) {
      this._emit('info', {
        message: 'Trying alternate YouTube match...',
        variant: 'default',
      });
      this.loadYouTubeIframeCandidate(nextIdx, reqId);
      return;
    }

    console.warn('[YouTube error]', errorCode, 'Falling back to SoundCloud/Preview');
    await this._fallbackToSoundCloudOrPreview(this.currentTrack, reqId);
  }

  async loadYouTubeIframeCandidate(index, expectedReqId = null) {
    if (expectedReqId !== null && expectedReqId !== this._requestId) return;
    const candidate = this.candidates[index];
    if (!candidate || !candidate.videoId) return;

    const reqId = expectedReqId ?? this._requestId;

    this._stopFallbackAudio();
    this._pauseSoundCloud();
    this._stopYtProgressLoop();

    this.activeEngine = 'youtube';
    this.activeStreamKind = null;
    this.activeCandidateIndex = index;
    this.activeVideoId = candidate.videoId;
    this.activeYouTubeUrl =
      candidate.permalinkUrl || `https://www.youtube.com/watch?v=${candidate.videoId}`;
    this.activeSoundCloudUrl = null;
    this.isLoading = true;
    this.isPlaying = false;
    this.positionMs = 0;
    this.durationMs = candidate.durationMs || (this.currentTrack?.durationSec || 0) * 1000;
    this.loadedProgress = 0;

    this._emit('state', this.getState());

    const apiReady = await this._waitForYouTubeApi();
    if (reqId !== this._requestId) return;

    if (!apiReady) {
      await this._fallbackToSoundCloudOrPreview(this.currentTrack, reqId);
      return;
    }

    this._pendingYtVideoId = candidate.videoId;

    if (!this.ytPlayer && !this._ytCreating) {
      this._createYouTubePlayer(candidate.videoId);
    } else if (this.ytPlayer && this.ytReady) {
      try {
        this.ytPlayer.loadVideoById(candidate.videoId);
        if (this.muted || this.volume === 0) {
          this.ytPlayer.mute();
          this.ytPlayer.setVolume(0);
        } else {
          this.ytPlayer.unMute();
          this.ytPlayer.setVolume(this.volume);
        }
        if (this.playbackRate && this.playbackRate !== 1) {
          this.ytPlayer.setPlaybackRate(this.playbackRate);
        }
      } catch {
        this._handleYouTubeError(-1);
        return;
      }
    }

    setTimeout(() => {
      if (reqId === this._requestId && this.activeEngine === 'youtube' && this.isLoading) {
        this.isLoading = false;
        this._emit('state', this.getState());
      }
    }, 3200);
  }

  // ==================== DIRECT BACKGROUND-CAPABLE AUDIO STREAM ====================

  /**
   * Load a resolved YouTube candidate directly as a pure audio-only M4A stream in
   * HTML5 <audio> (plays in background & with phone screen off!). Falls back to
   * YT.Player iframe automatically if backend stream fails.
   */
  loadYouTubeCandidate(index, expectedReqId = null) {
    if (expectedReqId !== null && expectedReqId !== this._requestId) return;
    const candidate = this.candidates[index];
    if (!candidate || !candidate.videoId) return;

    const reqId = expectedReqId ?? this._requestId;

    this._pauseSoundCloud();
    this._pauseYouTube();
    this._revokeOfflineObjectUrl();

    this.activeEngine = 'stream';
    this.activeStreamKind = 'youtube';
    this.activeCandidateIndex = index;
    this.activeVideoId = candidate.videoId;
    this.activeYouTubeUrl =
      candidate.permalinkUrl || `https://www.youtube.com/watch?v=${candidate.videoId}`;
    this.activeSoundCloudUrl = null;
    this.isLoading = true;
    this.isPlaying = false;
    this.positionMs = 0;
    this.durationMs = candidate.durationMs || (this.currentTrack?.durationSec || 0) * 1000;
    this.loadedProgress = 0;

    this._syncMediaSessionMetadata(this.currentTrack);
    this._emit('state', this.getState());

    const streamUrl = YouTubeAPI.getStreamUrl(candidate.videoId);
    this._playHtmlAudioSource(streamUrl, { cors: true, reqId });
  }

  /**
   * Load a resolved SoundCloud candidate directly as a full audio stream in HTML5 <audio>
   * (background & screen-off capable). Falls back to SC.Widget if stream fails.
   */
  loadSoundCloudStreamCandidate(index, expectedReqId = null) {
    if (expectedReqId !== null && expectedReqId !== this._requestId) return;
    const candidate = this.candidates[index];
    if (!candidate || !candidate.permalinkUrl) return;

    const reqId = expectedReqId ?? this._requestId;

    this._pauseSoundCloud();
    this._pauseYouTube();
    this._revokeOfflineObjectUrl();

    this.activeEngine = 'stream';
    this.activeStreamKind = 'soundcloud';
    this.activeCandidateIndex = index;
    this.activeVideoId = null;
    this.activeYouTubeUrl = null;
    this.activeSoundCloudUrl = candidate.permalinkUrl;
    this.isLoading = true;
    this.isPlaying = false;
    this.positionMs = 0;
    this.durationMs = candidate.durationMs || (this.currentTrack?.durationSec || 0) * 1000;
    this.loadedProgress = 0;

    this._syncMediaSessionMetadata(this.currentTrack);
    this._emit('state', this.getState());

    const streamUrl = SoundCloudAPI.getStreamUrl(candidate.permalinkUrl, { fullOnly: false });
    this._playHtmlAudioSource(streamUrl, { cors: true, reqId });
  }

  _playHtmlAudioSource(srcUrl, { cors = true, reqId = this._requestId } = {}) {
    if (!this.fallbackAudio) return;

    // Only wire Web Audio EQ if user actually enabled EQ or bass boost (keeps iOS background audio native by default)
    if (cors && this._hasActiveEq()) {
      this._ensureWebAudioEq();
    }
    if (this._audioCtx && this._audioCtx.state === 'suspended') {
      this._audioCtx.resume().catch(() => {});
    }

    if (cors) {
      this.fallbackAudio.crossOrigin = 'anonymous';
    } else {
      this.fallbackAudio.removeAttribute('crossorigin');
    }

    this.fallbackAudio.playsInline = true;
    this.fallbackAudio.preload = 'auto';
    this.fallbackAudio.src = srcUrl;
    this.fallbackAudio.volume = this.muted ? 0 : this.volume / 100;
    this.fallbackAudio.playbackRate = this.playbackRate || 1;

    const playPromise = this.fallbackAudio.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((err) => {
        if (reqId !== this._requestId) return;
        // AbortError happens normally when user rapidly clicks another song
        if (err && err.name === 'AbortError') return;
        this.isLoading = false;
        this._emit('state', this.getState());
      });
    }
  }

  async _handleStreamAudioError() {
    const reqId = this._requestId;
    if (this.activeEngine !== 'stream') return;

    // 1. If streaming YouTube M4A, try next YouTube candidate or fall back to YT.Player iframe
    if (this.activeStreamKind === 'youtube') {
      const nextIdx = this.activeCandidateIndex + 1;
      if (nextIdx < Math.min(3, this.candidates.length) && this.candidates[nextIdx]?.videoId) {
        this.loadYouTubeCandidate(nextIdx, reqId);
        return;
      }
      // Backend stream unavailable -> gracefully fall back to YT.Player iframe
      if (this.candidates[0]?.videoId) {
        await this.loadYouTubeIframeCandidate(0, reqId);
        return;
      }
      await this._fallbackToSoundCloudOrPreview(this.currentTrack, reqId);
      return;
    }

    // 2. If streaming SoundCloud audio, try next SoundCloud candidate or fall back to SC.Widget
    if (this.activeStreamKind === 'soundcloud') {
      const nextIdx = this.activeCandidateIndex + 1;
      if (nextIdx < Math.min(3, this.candidates.length) && this.candidates[nextIdx]?.permalinkUrl) {
        this.loadSoundCloudStreamCandidate(nextIdx, reqId);
        return;
      }
      if (this.candidates[0]?.permalinkUrl && this.widget) {
        this.loadSoundCloudCandidate(0, reqId);
        return;
      }
      if (this.currentTrack?.previewUrl) {
        this._playDeezerPreview(this.currentTrack);
        return;
      }
    }

    this.isLoading = false;
    this.isPlaying = false;
    this._emit('state', this.getState());
    this._emit('error', { message: 'Could not stream this track.' });
  }

  // ==================== SOUNDCLOUD WIDGET (FALLBACK) ====================

  _initSoundCloudWidget() {
    const tryBind = () => {
      if (!window.SC || !window.SC.Widget || !this.iframe) {
        return false;
      }
      if (this.widget) return true;

      this.widget = window.SC.Widget(this.iframe);
      const Events = window.SC.Widget.Events;

      this.widget.bind(Events.READY, () => {
        this.scReady = true;
        this.widget.setVolume(this.muted ? 0 : this.volume);
        this._emit('sc-ready', { ready: true });
      });

      this.widget.bind(Events.PLAY, () => {
        if (this.activeEngine !== 'soundcloud') return;
        this.isPlaying = true;
        this.isLoading = false;
        this._syncMediaSessionPlaybackState();
        this.widget.getDuration((ms) => {
          if (ms && ms > 0) this.durationMs = ms;
          this._syncMediaSessionPosition(true);
          this._emit('state', this.getState());
        });
        this._emit('state', this.getState());
      });

      this.widget.bind(Events.PAUSE, () => {
        if (this.activeEngine !== 'soundcloud') return;
        this.isPlaying = false;
        this._syncMediaSessionPlaybackState();
        this._emit('state', this.getState());
      });

      this.widget.bind(Events.PLAY_PROGRESS, (evt) => {
        if (this.activeEngine !== 'soundcloud' || this._seeking) return;
        this.positionMs = evt.currentPosition || 0;
        this.loadedProgress = evt.loadedProgress || 0;
        if (evt.relativePosition > 0 && this.positionMs > 0 && !this.durationMs) {
          this.durationMs = Math.round(this.positionMs / evt.relativePosition);
        }
        this._checkAbLoop();
        this._syncMediaSessionPosition();
        this._emit('progress', {
          positionMs: this.positionMs,
          durationMs: this.durationMs,
          loadedProgress: this.loadedProgress,
        });
      });

      this.widget.bind(Events.LOAD_PROGRESS, (evt) => {
        if (this.activeEngine !== 'soundcloud') return;
        this.loadedProgress = evt.loadedProgress || 0;
      });

      this.widget.bind(Events.FINISH, () => {
        if (this.activeEngine !== 'soundcloud') return;
        this.isPlaying = false;
        this._syncMediaSessionPlaybackState();
        this._emit('state', this.getState());
        this._emit('ended');
      });

      this.widget.bind(Events.ERROR, () => {
        if (this.activeEngine !== 'soundcloud') return;
        this._handleSoundCloudError();
      });

      this._scEventsBound = true;
      return true;
    };

    if (!tryBind()) {
      let attempts = 0;
      const poll = setInterval(() => {
        attempts += 1;
        if (tryBind() || attempts > 40) {
          clearInterval(poll);
        }
      }, 150);
    }
  }

  // ==================== HTML5 <AUDIO> ENGINE (OFFLINE + DIRECT STREAM + PREVIEW) ====================

  _initFallbackAudio() {
    if (!this.fallbackAudio) return;
    this.fallbackAudio.volume = this.volume / 100;
    this.fallbackAudio.playsInline = true;

    this.fallbackAudio.addEventListener('play', () => {
      if (!this._isHtmlAudioEngine()) return;
      this.isPlaying = true;
      this.isLoading = false;
      this._syncMediaSessionMetadata(this.currentTrack);
      this._syncMediaSessionPlaybackState();
      this._syncMediaSessionPosition(true);
      this._emit('state', this.getState());
    });

    this.fallbackAudio.addEventListener('playing', () => {
      if (!this._isHtmlAudioEngine()) return;
      this.isPlaying = true;
      this.isLoading = false;
      this._syncMediaSessionPlaybackState();
      this._emit('state', this.getState());
    });

    this.fallbackAudio.addEventListener('waiting', () => {
      if (!this._isHtmlAudioEngine()) return;
      this.isLoading = true;
      this._emit('state', this.getState());
    });

    this.fallbackAudio.addEventListener('pause', () => {
      if (!this._isHtmlAudioEngine()) return;
      this.isPlaying = false;
      this._syncMediaSessionPlaybackState();
      this._emit('state', this.getState());
    });

    this.fallbackAudio.addEventListener('loadedmetadata', () => {
      if (!this._isHtmlAudioEngine()) return;
      if (this.fallbackAudio.duration && Number.isFinite(this.fallbackAudio.duration)) {
        this.durationMs = Math.round(this.fallbackAudio.duration * 1000);
      }
      this._syncMediaSessionPosition(true);
      this._emit('state', this.getState());
    });

    this.fallbackAudio.addEventListener('progress', () => {
      if (!this._isHtmlAudioEngine()) return;
      const dur = this.fallbackAudio.duration;
      const buf = this.fallbackAudio.buffered;
      if (dur && Number.isFinite(dur) && buf && buf.length > 0) {
        this.loadedProgress = Math.min(1, buf.end(buf.length - 1) / dur);
      }
    });

    this.fallbackAudio.addEventListener('timeupdate', () => {
      if (!this._isHtmlAudioEngine() || this._seeking) return;
      this.positionMs = Math.round((this.fallbackAudio.currentTime || 0) * 1000);
      if (this.fallbackAudio.duration && Number.isFinite(this.fallbackAudio.duration)) {
        this.durationMs = Math.round(this.fallbackAudio.duration * 1000);
      }
      this._checkAbLoop();
      this._syncMediaSessionPosition();
      this._emit('progress', {
        positionMs: this.positionMs,
        durationMs: this.durationMs,
        loadedProgress: this.activeEngine === 'offline' ? 1 : this.loadedProgress,
      });
    });

    this.fallbackAudio.addEventListener('ended', () => {
      if (!this._isHtmlAudioEngine()) return;
      this.isPlaying = false;
      this._syncMediaSessionPlaybackState();
      this._emit('state', this.getState());
      this._emit('ended');
    });

    this.fallbackAudio.addEventListener('error', () => {
      if (!this._isHtmlAudioEngine()) return;
      if (!this.fallbackAudio.getAttribute('src')) return;
      if (this.activeEngine === 'stream') {
        this._handleStreamAudioError();
      } else {
        this.isLoading = false;
        this.isPlaying = false;
        this._emit('state', this.getState());
      }
    });
  }

  _revokeOfflineObjectUrl() {
    if (this._offlineObjectUrl) {
      URL.revokeObjectURL(this._offlineObjectUrl);
      this._offlineObjectUrl = null;
    }
  }

  _stopFallbackAudio() {
    if (this.fallbackAudio) {
      this.fallbackAudio.pause();
      this.fallbackAudio.removeAttribute('src');
      this.fallbackAudio.load();
    }
    this._revokeOfflineObjectUrl();
  }

  _pauseSoundCloud() {
    if (this.widget) {
      try {
        this.widget.pause();
      } catch {
        // Ignore if not ready
      }
    }
  }

  async _handleSoundCloudError() {
    const nextIdx = this.activeCandidateIndex + 1;
    if (nextIdx < this.candidates.length && this.candidates[nextIdx]?.permalinkUrl) {
      this._emit('info', {
        message: 'Trying alternate SoundCloud match...',
        variant: 'sc',
      });
      this.loadSoundCloudCandidate(nextIdx);
      return;
    }

    if (this.currentTrack?.previewUrl) {
      this._playDeezerPreview(this.currentTrack);
      return;
    }

    this.isLoading = false;
    this.isPlaying = false;
    this._emit('state', this.getState());
    this._emit('error', { message: 'Could not play this track.' });
  }

  async _fallbackToSoundCloudOrPreview(track, reqId) {
    if (!track || reqId !== this._requestId) return;

    try {
      const result = await SoundCloudAPI.resolveForTrack(track, 8);
      if (reqId !== this._requestId) return;
      const matches = Array.isArray(result.tracks) ? result.tracks : [];
      // Prefer full-length non-SNIP SoundCloud matches first
      const ordered = [
        ...matches.filter((m) => m.policy !== 'SNIP'),
        ...matches.filter((m) => m.policy === 'SNIP'),
      ];
      if (ordered.length > 0) {
        this.candidates = ordered;
        this.loadSoundCloudStreamCandidate(0, reqId);
        return;
      }
    } catch (err) {
      if (reqId !== this._requestId) return;
      console.warn('[SoundCloud fallback failed]', err.message);
    }

    if (reqId !== this._requestId) return;
    if (track.previewUrl) {
      this._playDeezerPreview(track);
    } else {
      this.isLoading = false;
      this._emit('state', this.getState());
      this._emit('error', { message: `No playable stream found for "${track.title}".` });
    }
  }

  getState() {
    return {
      track: this.currentTrack,
      activeEngine: this.activeEngine,
      activeStreamKind: this.activeStreamKind,
      activeVideoId: this.activeVideoId,
      activeYouTubeUrl: this.activeYouTubeUrl,
      activeSoundCloudUrl: this.activeSoundCloudUrl,
      candidates: this.candidates,
      activeCandidateIndex: this.activeCandidateIndex,
      isPlaying: this.isPlaying,
      isLoading: this.isLoading,
      positionMs: this.positionMs,
      durationMs: this.durationMs,
      volume: this.volume,
      muted: this.muted,
      ytReady: this.ytReady,
      scReady: this.scReady,
    };
  }

  /**
   * Load and play any unified track (Deezer catalog item, YouTube item, OR direct SoundCloud track).
   * If the track was preloaded by `prepareNextTrack()`, starts SYNCHRONOUSLY on the existing
   * `<audio>` element so iOS/Android background playback continues seamlessly with screen off!
   */
  async playTrack(track) {
    if (!track) return;
    const reqId = ++this._requestId;

    this.currentTrack = track;
    this.isLoading = true;
    this.isPlaying = false;
    this.positionMs = 0;
    this.durationMs = (track.durationSec || 0) * 1000;
    this.loadedProgress = 0;
    this.candidates = [];
    this.activeCandidateIndex = -1;
    this.activeVideoId = null;
    this.activeYouTubeUrl = null;
    this.activeSoundCloudUrl = null;
    this.activeStreamKind = null;
    this.clearAbLoop(false);

    this._syncMediaSessionMetadata(track);

    // FAST PATH: Synchronous swap from preloaded next track (keeps screen-off audio session alive!)
    if (this._preloadedNext && this._preloadedNext.uid === track.uid && this._preloadedNext.url) {
      const pre = this._preloadedNext;
      this._clearPreloadedNext(true); // We take ownership of any blob URL
      this._pauseSoundCloud();
      this._pauseYouTube();
      this._revokeOfflineObjectUrl();

      this.activeEngine = pre.engine;
      this.activeStreamKind = pre.streamKind;
      this.activeVideoId = pre.activeVideoId;
      this.activeYouTubeUrl = pre.activeYouTubeUrl;
      this.activeSoundCloudUrl = pre.activeSoundCloudUrl;
      this.candidates = pre.candidates || [];
      this.activeCandidateIndex = pre.activeCandidateIndex ?? -1;
      if (pre.durationMs > 0) this.durationMs = pre.durationMs;
      if (pre.isBlobUrl) this._offlineObjectUrl = pre.url;

      this._emit('state', this.getState());
      this._playHtmlAudioSource(pre.url, { cors: true, reqId });
      return;
    }

    this._pauseSoundCloud();
    this._pauseYouTube();
    // Pause (do NOT removeAttribute/load) existing <audio> so mobile keeps the audio session active
    if (this.fallbackAudio && !this.fallbackAudio.paused) {
      this.fallbackAudio.pause();
    }
    this._emit('state', this.getState());

    // Case 0: Play directly from IndexedDB Offline storage if downloaded!
    try {
      const offlineRec = await OfflineStore.getRecord(track.uid);
      if (reqId !== this._requestId) return;
      if (offlineRec && offlineRec.audioBlob) {
        this._playOfflineBlob(offlineRec, reqId);
        return;
      }
    } catch {
      // Fall through to online playback
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.isLoading = false;
      this._emit('state', this.getState());
      this._emit('error', {
        message: 'You are offline. Play a track from Downloads or reconnect.',
      });
      return;
    }

    // Case 1: Track already has a direct YouTube videoId -> stream audio-only M4A directly!
    if (track.videoId || track.youtubeVideoId) {
      const vid = track.videoId || track.youtubeVideoId;
      this.candidates = [
        {
          id: vid,
          videoId: vid,
          source: 'youtube',
          title: track.title,
          artist: track.artist,
          artwork: track.cover,
          permalinkUrl: `https://www.youtube.com/watch?v=${vid}`,
          durationMs: this.durationMs,
        },
      ];
      this.loadYouTubeCandidate(0, reqId);
      return;
    }

    // Case 2: Track already has a direct SoundCloud URL -> stream full SoundCloud audio directly!
    if (track.soundcloudUrl) {
      this.candidates = [
        {
          title: track.title,
          artist: track.artist,
          artwork: track.cover,
          permalinkUrl: track.soundcloudUrl,
          durationMs: this.durationMs,
          policy: track.policy || 'ALLOW',
        },
      ];
      this.loadSoundCloudStreamCandidate(0, reqId);
      return;
    }

    // Case 3: Track came from Deezer DB -> resolve full-length YouTube match & stream audio-only M4A!
    try {
      const result = await YouTubeAPI.resolveForTrack(track, 6);
      if (reqId !== this._requestId) return;

      const matches = Array.isArray(result.tracks) ? result.tracks : [];
      if (matches.length > 0) {
        this.candidates = matches;
        this.loadYouTubeCandidate(0, reqId);
        return;
      }
    } catch (err) {
      if (reqId !== this._requestId) return;
      console.warn('[YouTube resolve failed]', err.message);
    }

    // Case 4: Fallback to SoundCloud full stream -> SC.Widget -> Deezer 30s preview
    await this._fallbackToSoundCloudOrPreview(track, reqId);
  }

  /**
   * Load a specific resolved candidate (YouTube or SoundCloud) by index.
   */
  loadCandidate(index, expectedReqId = null) {
    const candidate = this.candidates[index];
    if (!candidate) return;
    if (candidate.videoId) {
      this.loadYouTubeCandidate(index, expectedReqId);
    } else if (candidate.permalinkUrl) {
      this.loadSoundCloudStreamCandidate(index, expectedReqId);
    }
  }

  /**
   * Load a specific SoundCloud candidate by index into SC.Widget (fallback).
   */
  loadSoundCloudCandidate(index, expectedReqId = null) {
    if (expectedReqId !== null && expectedReqId !== this._requestId) return;
    const candidate = this.candidates[index];
    if (!candidate || !candidate.permalinkUrl) return;

    this._stopFallbackAudio();
    this._pauseYouTube();
    this.activeEngine = 'soundcloud';
    this.activeStreamKind = null;
    this.activeCandidateIndex = index;
    this.activeVideoId = null;
    this.activeYouTubeUrl = null;
    this.activeSoundCloudUrl = candidate.permalinkUrl;
    this.isLoading = true;
    this.positionMs = 0;
    this.durationMs = candidate.durationMs || (this.currentTrack?.durationSec || 0) * 1000;
    this._emit('state', this.getState());

    if (!this.widget && window.SC && window.SC.Widget && this.iframe) {
      this._initSoundCloudWidget();
    }

    if (!this.widget) {
      this._handleSoundCloudError();
      return;
    }

    const reqId = expectedReqId ?? this._requestId;
    this.widget.load(candidate.permalinkUrl, {
      auto_play: true,
      color: '#1db954',
      buying: false,
      sharing: false,
      download: false,
      hide_related: true,
      show_comments: false,
      show_playcount: false,
      show_user: true,
      show_reposts: false,
      show_teaser: false,
      visual: false,
      callback: () => {
        if (reqId !== this._requestId) return;
        this.scReady = true;
        this.widget.setVolume(this.muted ? 0 : this.volume);
        this.widget.getDuration((ms) => {
          if (reqId !== this._requestId) return;
          if (ms && ms > 0) this.durationMs = ms;
          this._emit('state', this.getState());
        });
        this.widget.play();
        setTimeout(() => {
          if (reqId === this._requestId && this.isLoading) {
            this.isLoading = false;
            this._emit('state', this.getState());
          }
        }, 1800);
      },
    });
  }

  /**
   * Load any raw SoundCloud track or playlist URL directly.
   */
  async playDirectSoundCloudUrl(scUrl) {
    const cleanUrl = String(scUrl || '').trim();
    if (!cleanUrl) return;

    let meta = null;
    try {
      meta = await SoundCloudAPI.oembed(cleanUrl);
    } catch {
      // Still allow playback attempt
    }

    const track = {
      uid: `sc-direct-${Date.now()}`,
      source: 'soundcloud',
      deezerId: null,
      title: meta?.title || 'SoundCloud Stream',
      artist: meta?.author_name || 'SoundCloud',
      artistId: null,
      album: 'SoundCloud Direct',
      albumId: null,
      cover: meta?.thumbnail_url || '',
      coverSmall: meta?.thumbnail_url || '',
      durationSec: 0,
      explicit: false,
      previewUrl: null,
      soundcloudUrl: cleanUrl,
    };

    await this.playTrack(track);
    return track;
  }

  _ensureWebAudioEq() {
    if (this._eqAttached || !this.fallbackAudio) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    try {
      this._audioCtx = new AudioCtx();
      this._mediaSource = this._audioCtx.createMediaElementSource(this.fallbackAudio);

      this._bassFilter = this._audioCtx.createBiquadFilter();
      this._bassFilter.type = 'lowshelf';
      this._bassFilter.frequency.value = 85;
      this._bassFilter.gain.value = this.bassBoost ? 6 : 0;

      this._eqFilters = EQ_FREQUENCIES.map((freq, i) => {
        const f = this._audioCtx.createBiquadFilter();
        f.type = i === 0 ? 'lowshelf' : i === EQ_FREQUENCIES.length - 1 ? 'highshelf' : 'peaking';
        f.frequency.value = freq;
        f.Q.value = 1.1;
        f.gain.value = this.eqGains[i] || 0;
        return f;
      });

      this._analyser = this._audioCtx.createAnalyser();
      this._analyser.fftSize = 64;
      this._analyser.smoothingTimeConstant = 0.8;

      let node = this._mediaSource;
      node.connect(this._bassFilter);
      node = this._bassFilter;
      for (const f of this._eqFilters) {
        node.connect(f);
        node = f;
      }
      node.connect(this._analyser);
      this._analyser.connect(this._audioCtx.destination);
      this._eqAttached = true;
    } catch {
      // Ignore if Web Audio is unavailable
    }
  }

  _playOfflineBlob(record, reqId = this._requestId) {
    this._pauseSoundCloud();
    this._pauseYouTube();
    this._revokeOfflineObjectUrl();

    this.activeEngine = 'offline';
    this.activeStreamKind = null;
    this.activeVideoId = record.youtubeVideoId || null;
    this.activeYouTubeUrl = record.youtubeVideoId
      ? `https://www.youtube.com/watch?v=${record.youtubeVideoId}`
      : null;
    this.activeSoundCloudUrl = record.soundcloudUrl || null;
    this.isLoading = true;
    this.positionMs = 0;
    this.durationMs = (record.durationSec || 0) * 1000;
    this._emit('state', this.getState());

    this._offlineObjectUrl = URL.createObjectURL(record.audioBlob);
    this._playHtmlAudioSource(this._offlineObjectUrl, { cors: true, reqId });
  }

  _playDeezerPreview(track) {
    this._pauseSoundCloud();
    this._pauseYouTube();
    this._revokeOfflineObjectUrl();

    this.activeEngine = 'preview';
    this.activeStreamKind = null;
    this.activeVideoId = null;
    this.activeYouTubeUrl = null;
    this.activeSoundCloudUrl = null;
    this.isLoading = true;
    this.positionMs = 0;
    this.durationMs = 30000;
    this._emit('state', this.getState());
    this._emit('info', {
      message: 'Playing 30s Deezer preview (no full YouTube/SoundCloud stream matched)',
      variant: 'default',
    });

    this._playHtmlAudioSource(track.previewUrl, { cors: false, reqId: this._requestId });
  }

  restartTrack() {
    if (!this.currentTrack) return;
    this.positionMs = 0;
    if (this.activeEngine === 'youtube' && this.ytPlayer && this.ytReady) {
      try {
        this.ytPlayer.seekTo(0, true);
        this.ytPlayer.playVideo();
      } catch {
        // Ignore
      }
    } else if (this.activeEngine === 'soundcloud' && this.widget) {
      this.widget.seekTo(0);
      this.widget.play();
    } else if (this._isHtmlAudioEngine() && this.fallbackAudio) {
      this.fallbackAudio.currentTime = 0;
      this.fallbackAudio.play().catch(() => {});
    }
    this._syncMediaSessionPosition(true);
    this._emit('progress', {
      positionMs: 0,
      durationMs: this.durationMs,
      loadedProgress: this.loadedProgress,
    });
  }

  setEqBand(index, gainDb) {
    const clamped = Math.max(-12, Math.min(12, Number(gainDb) || 0));
    this.eqGains[index] = clamped;
    if (
      Math.abs(clamped) > 0.05 &&
      !this._eqAttached &&
      (this.activeEngine === 'offline' || this.activeEngine === 'stream')
    ) {
      this._ensureWebAudioEq();
      if (this._audioCtx && this._audioCtx.state === 'suspended') {
        this._audioCtx.resume().catch(() => {});
      }
    }
    if (this._eqFilters[index]) {
      this._eqFilters[index].gain.value = clamped;
    }
  }

  setEqGains(gains) {
    if (!Array.isArray(gains)) return;
    gains.forEach((g, i) => {
      if (i < EQ_FREQUENCIES.length) this.setEqBand(i, g);
    });
  }

  setBassBoost(enabled) {
    this.bassBoost = Boolean(enabled);
    if (
      this.bassBoost &&
      !this._eqAttached &&
      (this.activeEngine === 'offline' || this.activeEngine === 'stream')
    ) {
      this._ensureWebAudioEq();
      if (this._audioCtx && this._audioCtx.state === 'suspended') {
        this._audioCtx.resume().catch(() => {});
      }
    }
    if (this._bassFilter) {
      this._bassFilter.gain.value = this.bassBoost ? 6 : 0;
    }
  }

  setPlaybackRate(rate) {
    const clamped = Math.max(0.5, Math.min(2, Number(rate) || 1));
    this.playbackRate = clamped;
    if (this.fallbackAudio) {
      this.fallbackAudio.playbackRate = clamped;
    }
    if (this.ytPlayer && this.ytReady) {
      try {
        this.ytPlayer.setPlaybackRate(clamped);
      } catch {
        // Ignore
      }
    }
    this._syncMediaSessionPosition(true);
  }

  setAbPoint(point) {
    if (!this.currentTrack || !this.durationMs) return this.abLoop;
    if (point === 'a') {
      this.abLoop.aMs = this.positionMs;
      if (this.abLoop.bMs !== null && this.abLoop.bMs <= this.abLoop.aMs + 500) {
        this.abLoop.bMs = null;
      }
    } else if (point === 'b') {
      if (this.abLoop.aMs === null) this.abLoop.aMs = 0;
      if (this.positionMs > this.abLoop.aMs + 500) {
        this.abLoop.bMs = this.positionMs;
      }
    }
    this._emit('ab-loop', { ...this.abLoop });
    return this.abLoop;
  }

  clearAbLoop(emit = true) {
    this.abLoop = { aMs: null, bMs: null };
    if (emit) this._emit('ab-loop', { ...this.abLoop });
  }

  _checkAbLoop() {
    if (
      this.abLoop.aMs !== null &&
      this.abLoop.bMs !== null &&
      this.positionMs >= this.abLoop.bMs
    ) {
      if (this.durationMs > 0) {
        this.seekToFraction(this.abLoop.aMs / this.durationMs);
      }
    }
  }

  getVisualizerData() {
    if (
      this._analyser &&
      (this.activeEngine === 'offline' || this.activeEngine === 'stream') &&
      this.isPlaying
    ) {
      const bins = new Uint8Array(this._analyser.frequencyBinCount);
      this._analyser.getByteFrequencyData(bins);
      return bins;
    }
    return null;
  }

  togglePlay() {
    if (!this.currentTrack) return;

    if (this.activeEngine === 'youtube' && this.ytPlayer && this.ytReady) {
      try {
        if (this.isPlaying) {
          this.ytPlayer.pauseVideo();
        } else {
          this.ytPlayer.playVideo();
        }
      } catch {
        // Ignore
      }
    } else if (this.activeEngine === 'soundcloud' && this.widget) {
      this.widget.toggle();
    } else if (this._isHtmlAudioEngine() && this.fallbackAudio) {
      if (this.fallbackAudio.paused) {
        if (this._audioCtx && this._audioCtx.state === 'suspended') {
          this._audioCtx.resume().catch(() => {});
        }
        this.fallbackAudio.play().catch(() => {});
      } else {
        this.fallbackAudio.pause();
      }
    }
  }

  play() {
    if (!this.currentTrack) return;
    if (this.activeEngine === 'youtube' && this.ytPlayer && this.ytReady) {
      try {
        this.ytPlayer.playVideo();
      } catch {
        // Ignore
      }
    } else if (this.activeEngine === 'soundcloud' && this.widget) {
      this.widget.play();
    } else if (this._isHtmlAudioEngine() && this.fallbackAudio) {
      if (this._audioCtx && this._audioCtx.state === 'suspended') {
        this._audioCtx.resume().catch(() => {});
      }
      this.fallbackAudio.play().catch(() => {});
    }
  }

  pause() {
    if (this.activeEngine === 'youtube') {
      this._pauseYouTube();
    } else if (this.activeEngine === 'soundcloud' && this.widget) {
      this.widget.pause();
    } else if (this._isHtmlAudioEngine() && this.fallbackAudio) {
      this.fallbackAudio.pause();
    }
  }

  setSeeking(flag) {
    this._seeking = Boolean(flag);
  }

  seekToFraction(fraction) {
    const clamped = Math.max(0, Math.min(1, fraction));
    if (!this.durationMs) return;
    const targetMs = Math.round(clamped * this.durationMs);
    this.positionMs = targetMs;

    if (this.activeEngine === 'youtube' && this.ytPlayer && this.ytReady) {
      try {
        this.ytPlayer.seekTo(targetMs / 1000, true);
      } catch {
        // Ignore
      }
    } else if (this.activeEngine === 'soundcloud' && this.widget) {
      this.widget.seekTo(targetMs);
    } else if (this._isHtmlAudioEngine() && this.fallbackAudio) {
      this.fallbackAudio.currentTime = targetMs / 1000;
    }

    this._syncMediaSessionPosition(true);
    this._emit('progress', {
      positionMs: this.positionMs,
      durationMs: this.durationMs,
      loadedProgress: this.loadedProgress,
    });
  }

  seekToSeconds(targetSec) {
    if (!this.durationMs || !Number.isFinite(targetSec)) return;
    const clampedSec = Math.max(0, Math.min(this.durationMs / 1000, targetSec));
    this.seekToFraction(clampedSec / (this.durationMs / 1000));
  }

  seekBySeconds(deltaSec) {
    if (!this.durationMs) return;
    const nextMs = Math.max(0, Math.min(this.durationMs, this.positionMs + deltaSec * 1000));
    this.seekToFraction(nextMs / this.durationMs);
  }

  setVolume(vol) {
    const clamped = Math.max(0, Math.min(100, Math.round(vol)));
    this.volume = clamped;
    this.muted = clamped === 0;
    if (clamped > 0) this.prevVolume = clamped;

    if (this.ytPlayer && this.ytReady) {
      try {
        if (clamped === 0) {
          this.ytPlayer.mute();
          this.ytPlayer.setVolume(0);
        } else {
          this.ytPlayer.unMute();
          this.ytPlayer.setVolume(clamped);
        }
      } catch {
        // Ignore
      }
    }
    if (this.widget) {
      try {
        this.widget.setVolume(clamped);
      } catch {
        // Ignore if not ready
      }
    }
    if (this.fallbackAudio) {
      this.fallbackAudio.volume = clamped / 100;
    }
    this._emit('volume', { volume: this.volume, muted: this.muted });
  }

  toggleMute() {
    if (this.muted || this.volume === 0) {
      this.setVolume(this.prevVolume || 80);
    } else {
      this.prevVolume = this.volume;
      this.setVolume(0);
    }
  }
}
