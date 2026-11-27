/**
 * SpotCloud Audio Engine
 *
 * Primary engine: SoundCloud Embedded Player via official API:
 *   https://w.soundcloud.com/player/api.js
 *   SC.Widget(iframeElement | iframeElementID)
 *
 * Fallback engine: HTML5 <audio> for Deezer 30s preview ONLY when
 * no streamable SoundCloud track can be found for a Deezer catalog item.
 */

import { SoundCloudAPI } from './api.js';
import { OfflineStore } from './offline.js';

export class SpotCloudPlayer extends EventTarget {
  constructor({ iframeId = 'sc-widget-iframe', fallbackAudioId = 'fallback-audio' } = {}) {
    super();
    this.iframe = document.getElementById(iframeId);
    this.fallbackAudio = document.getElementById(fallbackAudioId);

    this.widget = null;
    this.scReady = false;
    this.activeEngine = 'soundcloud'; // 'soundcloud' | 'preview' | 'offline'
    this._offlineObjectUrl = null;

    this.currentTrack = null;
    this.candidates = [];
    this.activeCandidateIndex = -1;
    this.activeSoundCloudUrl = null;

    this.isPlaying = false;
    this.isLoading = false;
    this.positionMs = 0;
    this.durationMs = 0;
    this.loadedProgress = 0;

    this.volume = 80; // 0..100
    this.muted = false;
    this.prevVolume = 80;

    this._requestId = 0;
    this._scEventsBound = false;
    this._seeking = false;

    this._initSoundCloudWidget();
    this._initFallbackAudio();
  }

  _emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _initSoundCloudWidget() {
    const tryBind = () => {
      if (!window.SC || !window.SC.Widget || !this.iframe) {
        return false;
      }
      if (this.widget) return true;

      // Official SC.Widget(iframeElement | iframeElementID) initialization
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
        this.widget.getDuration((ms) => {
          if (ms && ms > 0) this.durationMs = ms;
          this._emit('state', this.getState());
        });
        this._emit('state', this.getState());
      });

      this.widget.bind(Events.PAUSE, () => {
        if (this.activeEngine !== 'soundcloud') return;
        this.isPlaying = false;
        this._emit('state', this.getState());
      });

      this.widget.bind(Events.PLAY_PROGRESS, (evt) => {
        if (this.activeEngine !== 'soundcloud' || this._seeking) return;
        this.positionMs = evt.currentPosition || 0;
        this.loadedProgress = evt.loadedProgress || 0;
        if (evt.relativePosition > 0 && this.positionMs > 0 && !this.durationMs) {
          this.durationMs = Math.round(this.positionMs / evt.relativePosition);
        }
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
      // Wait briefly in case api.js is still finishing load
      let attempts = 0;
      const poll = setInterval(() => {
        attempts += 1;
        if (tryBind() || attempts > 40) {
          clearInterval(poll);
        }
      }, 150);
    }
  }

  _initFallbackAudio() {
    if (!this.fallbackAudio) return;
    this.fallbackAudio.volume = this.volume / 100;

    const isHtmlAudioEngine = () =>
      this.activeEngine === 'preview' || this.activeEngine === 'offline';

    this.fallbackAudio.addEventListener('play', () => {
      if (!isHtmlAudioEngine()) return;
      this.isPlaying = true;
      this.isLoading = false;
      this._emit('state', this.getState());
    });

    this.fallbackAudio.addEventListener('pause', () => {
      if (!isHtmlAudioEngine()) return;
      this.isPlaying = false;
      this._emit('state', this.getState());
    });

    this.fallbackAudio.addEventListener('loadedmetadata', () => {
      if (!isHtmlAudioEngine()) return;
      if (this.fallbackAudio.duration && Number.isFinite(this.fallbackAudio.duration)) {
        this.durationMs = Math.round(this.fallbackAudio.duration * 1000);
      }
      this._emit('state', this.getState());
    });

    this.fallbackAudio.addEventListener('timeupdate', () => {
      if (!isHtmlAudioEngine() || this._seeking) return;
      this.positionMs = Math.round((this.fallbackAudio.currentTime || 0) * 1000);
      if (this.fallbackAudio.duration && Number.isFinite(this.fallbackAudio.duration)) {
        this.durationMs = Math.round(this.fallbackAudio.duration * 1000);
      }
      this._emit('progress', {
        positionMs: this.positionMs,
        durationMs: this.durationMs,
        loadedProgress: 1,
      });
    });

    this.fallbackAudio.addEventListener('ended', () => {
      if (!isHtmlAudioEngine()) return;
      this.isPlaying = false;
      this._emit('state', this.getState());
      this._emit('ended');
    });
  }

  _stopFallbackAudio() {
    if (this.fallbackAudio) {
      this.fallbackAudio.pause();
      this.fallbackAudio.removeAttribute('src');
      this.fallbackAudio.load();
    }
    if (this._offlineObjectUrl) {
      URL.revokeObjectURL(this._offlineObjectUrl);
      this._offlineObjectUrl = null;
    }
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
    // Try next SoundCloud candidate automatically if available
    const nextIdx = this.activeCandidateIndex + 1;
    if (nextIdx < this.candidates.length) {
      this._emit('info', {
        message: 'Trying alternate SoundCloud match...',
        variant: 'sc',
      });
      this.loadCandidate(nextIdx);
      return;
    }

    // Fallback to Deezer preview if available
    if (this.currentTrack?.previewUrl) {
      this._playDeezerPreview(this.currentTrack);
      return;
    }

    this.isLoading = false;
    this.isPlaying = false;
    this._emit('state', this.getState());
    this._emit('error', { message: 'Could not play this track on SoundCloud.' });
  }

  getState() {
    return {
      track: this.currentTrack,
      activeEngine: this.activeEngine,
      activeSoundCloudUrl: this.activeSoundCloudUrl,
      candidates: this.candidates,
      activeCandidateIndex: this.activeCandidateIndex,
      isPlaying: this.isPlaying,
      isLoading: this.isLoading,
      positionMs: this.positionMs,
      durationMs: this.durationMs,
      volume: this.volume,
      muted: this.muted,
      scReady: this.scReady,
    };
  }

  /**
   * Load and play any unified track (Deezer catalog item OR direct SoundCloud track).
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
    this.activeSoundCloudUrl = null;

    this._stopFallbackAudio();
    this._pauseSoundCloud();
    this._emit('state', this.getState());

    // Case 0: Play directly from IndexedDB Offline storage if downloaded!
    try {
      const offlineRec = await OfflineStore.getRecord(track.uid);
      if (reqId !== this._requestId) return;
      if (offlineRec && offlineRec.audioBlob) {
        this._playOfflineBlob(offlineRec);
        return;
      }
    } catch {
      // Fall through to online playback
    }

    // If completely offline and not downloaded, inform user clearly
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.isLoading = false;
      this._emit('state', this.getState());
      this._emit('error', {
        message: 'You are offline. Play a track from Downloads or reconnect.',
      });
      return;
    }

    // Case 1: Track already has a direct SoundCloud URL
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
      this.loadCandidate(0, reqId);
      return;
    }

    // Case 2: Track came from Deezer DB — resolve matching SoundCloud streams
    try {
      const result = await SoundCloudAPI.resolveForTrack(track, 6);
      if (reqId !== this._requestId) return; // Superseded by newer click

      const matches = Array.isArray(result.tracks) ? result.tracks : [];
      if (matches.length > 0 && this.widget) {
        this.candidates = matches;
        this.loadCandidate(0, reqId);
        return;
      }
    } catch (err) {
      if (reqId !== this._requestId) return;
      console.warn('[SoundCloud resolve failed]', err.message);
    }

    // Case 3: Graceful fallback to Deezer 30s preview if no SoundCloud match found
    if (reqId !== this._requestId) return;
    if (track.previewUrl) {
      this._playDeezerPreview(track);
    } else {
      this.isLoading = false;
      this._emit('state', this.getState());
      this._emit('error', { message: `No playable SoundCloud match found for "${track.title}".` });
    }
  }

  /**
   * Load a specific SoundCloud candidate by index into SC.Widget.
   */
  loadCandidate(index, expectedReqId = null) {
    if (expectedReqId !== null && expectedReqId !== this._requestId) return;
    const candidate = this.candidates[index];
    if (!candidate || !candidate.permalinkUrl) return;

    this._stopFallbackAudio();
    this.activeEngine = 'soundcloud';
    this.activeCandidateIndex = index;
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
        // Ensure playback starts smoothly
        this.widget.play();
        // Clear loading indicator even if browser blocks autoplay until user interacts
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
   * Load any raw SoundCloud track or playlist URL directly into SC.Widget.
   */
  async playDirectSoundCloudUrl(scUrl) {
    const cleanUrl = String(scUrl || '').trim();
    if (!cleanUrl) return;

    let meta = null;
    try {
      meta = await SoundCloudAPI.oembed(cleanUrl);
    } catch {
      // Still allow SC.Widget to attempt loading direct URL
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

  _playOfflineBlob(record) {
    this._pauseSoundCloud();
    this._stopFallbackAudio();
    this.activeEngine = 'offline';
    this.activeSoundCloudUrl = record.soundcloudUrl || null;
    this.isLoading = true;
    this.positionMs = 0;
    this.durationMs = (record.durationSec || 0) * 1000;
    this._emit('state', this.getState());

    this._offlineObjectUrl = URL.createObjectURL(record.audioBlob);
    this.fallbackAudio.src = this._offlineObjectUrl;
    this.fallbackAudio.volume = this.muted ? 0 : this.volume / 100;
    this.fallbackAudio.play().catch(() => {
      this.isLoading = false;
      this._emit('state', this.getState());
    });
  }

  _playDeezerPreview(track) {
    this._pauseSoundCloud();
    this.activeEngine = 'preview';
    this.activeSoundCloudUrl = null;
    this.isLoading = true;
    this.positionMs = 0;
    this.durationMs = 30000;
    this._emit('state', this.getState());
    this._emit('info', {
      message: 'Playing 30s Deezer preview (no full SoundCloud stream matched)',
      variant: 'default',
    });

    this.fallbackAudio.src = track.previewUrl;
    this.fallbackAudio.volume = this.muted ? 0 : this.volume / 100;
    this.fallbackAudio.play().catch(() => {
      this.isLoading = false;
      this._emit('state', this.getState());
    });
  }

  togglePlay() {
    if (!this.currentTrack) return;

    if (this.activeEngine === 'soundcloud' && this.widget) {
      this.widget.toggle();
    } else if (
      (this.activeEngine === 'preview' || this.activeEngine === 'offline') &&
      this.fallbackAudio
    ) {
      if (this.fallbackAudio.paused) {
        this.fallbackAudio.play().catch(() => {});
      } else {
        this.fallbackAudio.pause();
      }
    }
  }

  play() {
    if (!this.currentTrack) return;
    if (this.activeEngine === 'soundcloud' && this.widget) {
      this.widget.play();
    } else if (
      (this.activeEngine === 'preview' || this.activeEngine === 'offline') &&
      this.fallbackAudio
    ) {
      this.fallbackAudio.play().catch(() => {});
    }
  }

  pause() {
    if (this.activeEngine === 'soundcloud' && this.widget) {
      this.widget.pause();
    } else if (
      (this.activeEngine === 'preview' || this.activeEngine === 'offline') &&
      this.fallbackAudio
    ) {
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

    if (this.activeEngine === 'soundcloud' && this.widget) {
      this.widget.seekTo(targetMs);
    } else if (
      (this.activeEngine === 'preview' || this.activeEngine === 'offline') &&
      this.fallbackAudio
    ) {
      this.fallbackAudio.currentTime = targetMs / 1000;
    }

    this._emit('progress', {
      positionMs: this.positionMs,
      durationMs: this.durationMs,
      loadedProgress: this.loadedProgress,
    });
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
