import {
  DeezerAPI,
  SoundCloudAPI,
  LyricsAPI,
  normalizeDeezerTrack,
  normalizeSoundCloudTrack,
} from './api.js';
import { SpotCloudPlayer, EQ_PRESETS } from './player.js';
import {
  OfflineStore,
  formatBytes,
  downloadPlaylistAsZip,
  exportPlaylistAsJson,
} from './offline.js';

// ==================== HELPERS ====================

const STORAGE_KEY = 'budots_user_data_v1';
const AUTH_STORAGE_KEY = 'budots_auth_user_v1';

// Hardcoded Budots Login Credentials
const AUTH_CREDENTIALS = {
  username: 'wakengwapo',
  password: 'waken123',
};

const GENRE_COLORS = [
  'linear-gradient(135deg, #0c1710, #163321)',
  'linear-gradient(135deg, #0d1411, #193b27)',
  'linear-gradient(135deg, #0a1511, #123626)',
  'linear-gradient(135deg, #0f1712, #1c422a)',
  'linear-gradient(135deg, #0b140e, #15301f)',
  'linear-gradient(135deg, #0d1912, #1d4a2f)',
  'linear-gradient(135deg, #0c1512, #15382a)',
  'linear-gradient(135deg, #0e1611, #1b3d27)',
];

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.floor(sec);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatMs(ms) {
  return formatTime((ms || 0) / 1000);
}

function formatNumber(n) {
  if (!n) return '0';
  return Number(n).toLocaleString();
}

function getGreeting() {
  const hr = new Date().getHours();
  if (hr < 12) return 'Good morning';
  if (hr < 18) return 'Good afternoon';
  return 'Good evening';
}

function loadUserData() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        liked: Array.isArray(parsed.liked) ? parsed.liked : [],
        recent: Array.isArray(parsed.recent) ? parsed.recent : [],
        playlists: Array.isArray(parsed.playlists) ? parsed.playlists : [],
        volume: typeof parsed.volume === 'number' ? parsed.volume : 80,
      };
    }
  } catch {
    // Ignore corrupt localStorage
  }
  return { liked: [], recent: [], playlists: [], volume: 80 };
}

function saveUserData() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        liked: state.liked,
        recent: state.recent,
        playlists: state.playlists,
        volume: player.volume,
      })
    );
  } catch {
    // Ignore storage quota errors
  }
}

// ==================== APP STATE ====================

const saved = loadUserData();

const state = {
  // Navigation history
  history: [],
  historyIndex: -1,
  currentRoute: { name: 'home', params: {} },

  // Library
  liked: saved.liked,
  recent: saved.recent,
  playlists: saved.playlists,
  libraryFilter: 'all',

  // Playback Queue
  queue: [],
  queueIndex: -1,
  shuffle: false,
  repeat: 'off', // 'off' | 'all' | 'one'

  // Search state
  searchQuery: '',
  searchTab: 'all',
  searchResults: null,
  scSearchResults: null,

  // Right panel
  rightPanelOpen: false,
  rightPanelTab: 'nowplaying', // 'nowplaying' | 'queue'

  // Cached chart data
  chartData: null,
  genresData: null,

  // Track map for current rendered view so click handlers resolve full track objects safely
  viewTrackLists: new Map(),

  // Offline downloads & install state
  offlineTracks: [],
  offlineUids: new Set(),
  downloadingUids: new Set(),
  addPlTargetTrack: null,
  deferredInstallPrompt: null,
};

const player = new SpotCloudPlayer({
  iframeId: 'sc-widget-iframe',
  fallbackAudioId: 'fallback-audio',
  ytContainerId: 'yt-iframe-container',
});
player.setVolume(saved.volume);

// ==================== DOM REFS ====================

const els = {
  // Auth & Shell
  appShell: document.getElementById('app'),
  loginScreen: document.getElementById('login-screen'),
  loginCard: document.querySelector('.login-card'),
  loginForm: document.getElementById('login-form'),
  loginUsername: document.getElementById('login-username'),
  loginPassword: document.getElementById('login-password'),
  loginRemember: document.getElementById('login-remember'),
  loginError: document.getElementById('login-error'),
  btnTogglePassword: document.getElementById('btn-toggle-password'),
  eyeOpen: document.getElementById('eye-open'),
  eyeClosed: document.getElementById('eye-closed'),
  topbarUsername: document.getElementById('topbar-username'),
  mobileSidebarUser: document.getElementById('mobile-sidebar-user'),
  userAvatarLetter: document.getElementById('user-avatar-letter'),
  btnLogout: document.getElementById('btn-logout'),
  btnMobileLogout: document.getElementById('btn-mobile-logout'),
  btnCloseSidebar: document.getElementById('btn-close-sidebar'),
  mobileBottomNav: document.getElementById('mobile-bottom-nav'),
  navOfflineCount: document.getElementById('nav-offline-count'),
  btnInstallApp: document.getElementById('btn-install-app'),
  btnLoginInstall: document.getElementById('btn-login-install'),
  btnPlayerAddPl: document.getElementById('btn-player-add-pl'),
  btnPlayerDownload: document.getElementById('btn-player-download'),
  addToPlaylistModal: document.getElementById('add-to-playlist-modal'),
  btnCloseAddPl: document.getElementById('btn-close-add-pl'),
  addPlTrackPreview: document.getElementById('add-pl-track-preview'),
  addPlList: document.getElementById('add-pl-list'),
  quickCreatePlForm: document.getElementById('quick-create-pl-form'),
  quickPlNameInput: document.getElementById('quick-pl-name-input'),
  installModal: document.getElementById('install-modal'),
  btnCloseInstall: document.getElementById('btn-close-install'),
  btnPwaInstall: document.getElementById('btn-pwa-install'),
  pwaInstallDesc: document.getElementById('pwa-install-desc'),
  btnDownloadIosProfile: document.getElementById('btn-download-ios-profile'),

  // Studio (EQ, Volume, Loop, Sleep Timer & Appearance)
  btnOpenStudio: document.getElementById('btn-open-studio'),
  btnPlayerStudio: document.getElementById('btn-player-studio'),
  studioModal: document.getElementById('studio-modal'),
  btnCloseStudio: document.getElementById('btn-close-studio'),
  sleepTimerBadge: document.getElementById('sleep-timer-badge'),
  volumePct: document.getElementById('volume-pct'),
  eqCanvas: document.getElementById('eq-visualizer-canvas'),
  eqEngineStatus: document.getElementById('eq-engine-status'),
  btnEqSaveOffline: document.getElementById('btn-eq-save-offline'),
  studioVolPct: document.getElementById('studio-vol-pct'),
  studioVolumeRange: document.getElementById('studio-volume-range'),
  btnStudioMute: document.getElementById('btn-studio-mute'),
  studioLoopStatus: document.getElementById('studio-loop-status'),
  studioLoopModes: document.getElementById('studio-loop-modes'),
  studioAbReadout: document.getElementById('studio-ab-readout'),
  btnSetA: document.getElementById('btn-set-a'),
  btnSetB: document.getElementById('btn-set-b'),
  btnClearAb: document.getElementById('btn-clear-ab'),
  btnBassBoost: document.getElementById('btn-bass-boost'),
  btnEqReset: document.getElementById('btn-eq-reset'),
  eqPresetChips: document.getElementById('eq-preset-chips'),
  eqBandsGrid: document.getElementById('eq-bands-grid'),
  studioSpeedVal: document.getElementById('studio-speed-val'),
  studioSpeedChips: document.getElementById('studio-speed-chips'),
  studioSleepVal: document.getElementById('studio-sleep-val'),
  studioSleepChips: document.getElementById('studio-sleep-chips'),
  customAccentPicker: document.getElementById('custom-accent-picker'),
  accentSwatchGrid: document.getElementById('accent-swatch-grid'),
  surfaceThemeGrid: document.getElementById('surface-theme-grid'),
  prefDensityChips: document.getElementById('pref-density-chips'),
  prefRadiusChips: document.getElementById('pref-radius-chips'),
  prefGlowChips: document.getElementById('pref-glow-chips'),
  prefFontChips: document.getElementById('pref-font-chips'),
  btnResetAppearance: document.getElementById('btn-reset-appearance'),

  mainContent: document.getElementById('main-content'),
  mainScroll: document.getElementById('main-scroll'),
  mainAmbient: document.getElementById('main-ambient-bg'),
  libraryList: document.getElementById('library-list'),
  libraryPills: document.getElementById('library-pills'),
  btnBack: document.getElementById('btn-back'),
  btnForward: document.getElementById('btn-forward'),
  searchInput: document.getElementById('global-search-input'),
  btnClearSearch: document.getElementById('btn-clear-search'),
  btnEnginePill: document.getElementById('btn-engine-pill'),
  scStatusDot: document.getElementById('sc-status-dot'),
  scStatusLabel: document.getElementById('sc-status-label'),

  // Sidebar & Mobile
  sidebar: document.getElementById('sidebar'),
  btnMobileMenu: document.getElementById('btn-mobile-menu'),
  mobileBackdrop: document.getElementById('mobile-backdrop'),
  brandHome: document.getElementById('brand-home'),

  // Right Panel
  rightPanel: document.getElementById('right-panel'),
  rightPanelBody: document.querySelector('.right-panel-body'),
  btnCloseRightPanel: document.getElementById('btn-close-right-panel'),
  scWidgetHost: document.getElementById('sc-widget-host'),
  scWidgetSlot: document.getElementById('sc-widget-slot'),
  scOpenExternal: document.getElementById('sc-open-external'),
  scWidgetHint: document.getElementById('sc-widget-hint'),
  scCandidatesSection: document.getElementById('sc-candidates-section'),
  scCandidatesList: document.getElementById('sc-candidates-list'),
  npCover: document.getElementById('np-cover'),
  npCoverPlaceholder: document.getElementById('np-cover-placeholder'),
  npTitle: document.getElementById('np-title'),
  npArtist: document.getElementById('np-artist'),
  npDbBadge: document.getElementById('np-db-badge'),
  npEngineBadge: document.getElementById('np-engine-badge'),
  queueNowPlaying: document.getElementById('queue-now-playing'),
  queueUpcoming: document.getElementById('queue-upcoming'),
  btnClearQueue: document.getElementById('btn-clear-queue'),

  // Full-Screen Now Playing Sheet
  fsPlayer: document.getElementById('fs-player'),
  fsDragHandle: document.getElementById('fs-drag-handle'),
  btnFsClose: document.getElementById('btn-fs-close'),
  fsContextTitle: document.getElementById('fs-context-title'),
  btnFsMore: document.getElementById('btn-fs-more'),
  fsArtWrap: document.getElementById('fs-art-wrap'),
  fsArt: document.getElementById('fs-art'),
  fsArtEmpty: document.getElementById('fs-art-empty'),
  fsTitle: document.getElementById('fs-title'),
  fsArtist: document.getElementById('fs-artist'),
  btnFsAddPl: document.getElementById('btn-fs-add-pl'),
  btnFsLike: document.getElementById('btn-fs-like'),
  fsProgressSlider: document.getElementById('fs-progress-slider'),
  fsProgressBuffer: document.getElementById('fs-progress-buffer'),
  fsProgressFill: document.getElementById('fs-progress-fill'),
  fsProgressThumb: document.getElementById('fs-progress-thumb'),
  fsTimeCurrent: document.getElementById('fs-time-current'),
  fsTimeRemaining: document.getElementById('fs-time-remaining'),
  btnFsShuffle: document.getElementById('btn-fs-shuffle'),
  btnFsPrev: document.getElementById('btn-fs-prev'),
  btnFsPlayPause: document.getElementById('btn-fs-play-pause'),
  fsPlaySpinner: document.getElementById('fs-play-spinner'),
  btnFsNext: document.getElementById('btn-fs-next'),
  btnFsRepeat: document.getElementById('btn-fs-repeat'),
  fsRepeatOneBadge: document.getElementById('fs-repeat-one-badge'),
  btnFsDevice: document.getElementById('btn-fs-device'),
  fsDeviceLabel: document.getElementById('fs-device-label'),
  btnFsDownload: document.getElementById('btn-fs-download'),
  btnFsShare: document.getElementById('btn-fs-share'),
  btnFsQueue: document.getElementById('btn-fs-queue'),
  fsLyricsCard: document.getElementById('fs-lyrics-card'),
  fsLyricsBody: document.getElementById('fs-lyrics-body'),
  btnFsLyricsCopy: document.getElementById('btn-fs-lyrics-copy'),
  btnFsLyricsExpand: document.getElementById('btn-fs-lyrics-expand'),

  // Bottom Player Bar
  ytMiniWrap: document.getElementById('yt-mini-wrap'),
  playerTrackInfo: document.querySelector('.player-track-info'),
  playerArtWrap: document.getElementById('player-art-wrap'),
  playerArt: document.getElementById('player-art'),
  playerArtEmpty: document.getElementById('player-art-empty'),
  playerTitle: document.getElementById('player-title'),
  playerArtist: document.getElementById('player-artist'),
  playerSourceTag: document.getElementById('player-source-tag'),
  btnPlayerLike: document.getElementById('btn-player-like'),
  btnShuffle: document.getElementById('btn-shuffle'),
  btnPrev: document.getElementById('btn-prev'),
  btnPlayPause: document.getElementById('btn-play-pause'),
  playSpinner: document.getElementById('play-spinner'),
  btnNext: document.getElementById('btn-next'),
  btnRepeat: document.getElementById('btn-repeat'),
  repeatOneBadge: document.getElementById('repeat-one-badge'),
  timeCurrent: document.getElementById('time-current'),
  timeDuration: document.getElementById('time-duration'),
  progressSlider: document.getElementById('progress-slider'),
  progressFill: document.getElementById('progress-fill'),
  progressBuffer: document.getElementById('progress-buffer'),
  progressThumb: document.getElementById('progress-thumb'),
  btnToggleScPanel: document.getElementById('btn-toggle-sc-panel'),
  btnToggleQueue: document.getElementById('btn-toggle-queue'),
  btnMute: document.getElementById('btn-mute'),
  iconVolHigh: document.getElementById('icon-vol-high'),
  iconVolMuted: document.getElementById('icon-vol-muted'),
  volumeSlider: document.getElementById('volume-slider'),
  volumeFill: document.getElementById('volume-fill'),
  volumeThumb: document.getElementById('volume-thumb'),

  // Modal & Context & Toast
  btnCreatePlaylist: document.getElementById('btn-create-playlist'),
  playlistModal: document.getElementById('playlist-modal'),
  playlistForm: document.getElementById('playlist-form'),
  playlistNameInput: document.getElementById('playlist-name-input'),
  playlistDescInput: document.getElementById('playlist-desc-input'),
  btnCloseModal: document.getElementById('btn-close-modal'),
  btnCancelModal: document.getElementById('btn-cancel-modal'),
  contextMenu: document.getElementById('context-menu'),
  toastContainer: document.getElementById('toast-container'),
};

// ==================== TOASTS ====================

function showToast(message, variant = 'default') {
  const el = document.createElement('div');
  el.className = `toast ${variant}`;
  el.textContent = message;
  els.toastContainer.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 2800);
}

// ==================== PERSISTENT SC.WIDGET POSITIONING ====================
// Keeps <iframe id="sc-widget-iframe"> mounted permanently in <body> so it NEVER
// reloads when opening/closing the panel or switching tabs, while seamlessly
// overlaying #sc-widget-slot whenever the SoundCloud Player tab is visible!

function syncWidgetOverlayPosition() {
  const host = els.scWidgetHost;
  const slot = els.scWidgetSlot;
  if (!host || !slot) return;

  const isVisible =
    state.rightPanelOpen &&
    state.rightPanelTab === 'nowplaying' &&
    player.activeEngine === 'soundcloud' &&
    !els.rightPanel.classList.contains('collapsed');

  slot.classList.toggle('hidden', player.activeEngine !== 'soundcloud');

  if (!isVisible) {
    host.classList.add('offscreen');
    host.style.top = '';
    host.style.left = '';
    host.style.width = '';
    host.style.height = '';
    host.style.zIndex = '';
    return;
  }

  const rect = slot.getBoundingClientRect();
  const bodyRect = els.rightPanelBody.getBoundingClientRect();

  // Hide gracefully if scrolled out of the right panel viewport
  if (rect.width < 40 || rect.bottom < bodyRect.top + 8 || rect.top > bodyRect.bottom - 8) {
    host.classList.add('offscreen');
    return;
  }

  host.classList.remove('offscreen');
  host.style.position = 'fixed';
  host.style.left = `${Math.round(rect.left)}px`;
  host.style.top = `${Math.round(rect.top)}px`;
  host.style.width = `${Math.round(rect.width)}px`;
  host.style.height = `${Math.round(rect.height)}px`;
  host.style.opacity = '1';
  host.style.pointerEvents = 'auto';
  host.style.zIndex = '65';
  host.style.borderRadius = '8px';
  host.style.overflow = 'hidden';
}

window.addEventListener('resize', syncWidgetOverlayPosition);
els.rightPanelBody?.addEventListener('scroll', syncWidgetOverlayPosition, { passive: true });

// ==================== LIBRARY & LIKES ====================

function isTrackLiked(uid) {
  return state.liked.some((t) => t.uid === uid);
}

function toggleLikeTrack(track) {
  if (!track) return false;
  const idx = state.liked.findIndex((t) => t.uid === track.uid);
  let likedNow;
  if (idx >= 0) {
    state.liked.splice(idx, 1);
    likedNow = false;
    showToast(`Removed "${track.title}" from Liked Songs`);
  } else {
    state.liked.unshift({ ...track });
    likedNow = true;
    showToast(`Added "${track.title}" to Liked Songs`, 'success');
  }
  saveUserData();
  renderSidebarLibrary();
  updatePlayerUI(player.getState());
  refreshVisibleLikeButtons();

  if (state.currentRoute.name === 'liked') {
    renderCurrentRoute();
  }
  return likedNow;
}

function recordRecentTrack(track) {
  if (!track) return;
  state.recent = [track, ...state.recent.filter((t) => t.uid !== track.uid)].slice(0, 40);
  saveUserData();
  renderSidebarLibrary();
}

function createCustomPlaylist(name, description = '') {
  const pl = {
    id: `pl-${Date.now()}`,
    name: name.trim(),
    description: description.trim(),
    tracks: [],
    createdAt: Date.now(),
  };
  state.playlists.unshift(pl);
  saveUserData();
  renderSidebarLibrary();
  showToast(`Created playlist "${pl.name}"`, 'success');
  navigate('custom-playlist', { id: pl.id });
}

function addTrackToPlaylist(playlistId, track) {
  const pl = state.playlists.find((p) => p.id === playlistId);
  if (!pl || !track) return;
  if (pl.tracks.some((t) => t.uid === track.uid)) {
    showToast(`Already in "${pl.name}"`);
    return;
  }
  pl.tracks.push({ ...track });
  saveUserData();
  renderSidebarLibrary();
  showToast(`Added to "${pl.name}"`, 'success');
  if (state.currentRoute.name === 'custom-playlist' && state.currentRoute.params.id === playlistId) {
    renderCurrentRoute();
  }
}

function removeTrackFromPlaylist(playlistId, uid) {
  const pl = state.playlists.find((p) => p.id === playlistId);
  if (!pl) return;
  pl.tracks = pl.tracks.filter((t) => t.uid !== uid);
  saveUserData();
  renderSidebarLibrary();
  showToast(`Removed from "${pl.name}"`);
  if (state.currentRoute.name === 'custom-playlist' && state.currentRoute.params.id === playlistId) {
    renderCurrentRoute();
  }
}

function deleteCustomPlaylist(playlistId) {
  const pl = state.playlists.find((p) => p.id === playlistId);
  if (!pl) return;
  state.playlists = state.playlists.filter((p) => p.id !== playlistId);
  saveUserData();
  renderSidebarLibrary();
  showToast(`Deleted playlist "${pl.name}"`);
  navigate('home');
}

function refreshVisibleLikeButtons() {
  document.querySelectorAll('[data-like-uid]').forEach((btn) => {
    const uid = btn.getAttribute('data-like-uid');
    btn.classList.toggle('liked', isTrackLiked(uid));
  });
}

// ==================== PLAYBACK & QUEUE ====================

function getPlaybackContextLabel(track) {
  const { name, params } = state.currentRoute || {};
  if (name === 'liked') return 'Liked Songs';
  if (name === 'recent') return 'Recently Played';
  if (name === 'downloads') return 'Offline Downloads';
  if (name === 'custom-playlist') {
    const pl = state.playlists.find((p) => p.id === params?.id);
    if (pl?.name) return pl.name;
  }
  if (name === 'genre' && params?.name) return params.name;
  if (name === 'search' && state.searchQuery) return `Search · ${state.searchQuery}`;
  if (name === 'soundcloud') return 'SoundCloud';
  const heading = els.mainContent?.querySelector('.detail-title')?.textContent?.trim();
  if (heading && (name === 'album' || name === 'playlist' || name === 'artist')) return heading;
  return track?.album || 'Budots';
}

function preloadUpcomingTrack() {
  if (!state.queue.length || state.queueIndex < 0) {
    player.prepareNextTrack(null);
    return;
  }
  if (state.repeat === 'one') {
    player.prepareNextTrack(state.queue[state.queueIndex]);
    return;
  }
  if (state.shuffle && state.queue.length > 1) {
    // Pick a deterministic-feeling next candidate to keep warm for background swap
    const nextIdx = (state.queueIndex + 1) % state.queue.length;
    player.prepareNextTrack(state.queue[nextIdx]);
    return;
  }
  let nextIdx = state.queueIndex + 1;
  if (nextIdx >= state.queue.length) {
    if (state.repeat === 'all') nextIdx = 0;
    else {
      player.prepareNextTrack(null);
      return;
    }
  }
  player.prepareNextTrack(state.queue[nextIdx]);
}

function playTrackFromList(tracks, startIndex = 0, { openSheet = true } = {}) {
  if (!Array.isArray(tracks) || !tracks.length) return;
  const idx = Math.max(0, Math.min(tracks.length - 1, startIndex));
  state.queue = tracks.map((t) => ({ ...t }));
  state.queueIndex = idx;
  const target = state.queue[idx];
  state.playbackContextLabel = getPlaybackContextLabel(target);
  recordRecentTrack(target);
  player.playTrack(target);
  preloadUpcomingTrack();
  renderQueuePanel();
  highlightPlayingRows();
  if (openSheet) {
    openFullScreenPlayer();
  }
}

function addToQueue(track) {
  if (!track) return;
  if (!state.queue.length) {
    playTrackFromList([track], 0);
    return;
  }
  state.queue.push({ ...track });
  preloadUpcomingTrack();
  renderQueuePanel();
  showToast(`Added "${track.title}" to queue`);
}

function playNextTrack(fromAutoEnd = false) {
  if (!state.queue.length) return;

  if (fromAutoEnd && sleepState.mode === 'track') {
    clearSleepTimer(false);
    player.pause();
    showToast('Sleep timer paused at end of song');
    return;
  }

  if (fromAutoEnd && state.repeat === 'one') {
    player.restartTrack();
    return;
  }

  let nextIdx;
  if (state.shuffle && state.queue.length > 1) {
    // When auto-advancing in background (screen off), prefer the preloaded track if available so swap is synchronous
    if (fromAutoEnd && document.hidden && player._preloadedNext?.uid) {
      const preIdx = state.queue.findIndex((t) => t.uid === player._preloadedNext.uid);
      if (preIdx >= 0 && preIdx !== state.queueIndex) {
        nextIdx = preIdx;
      }
    }
    if (nextIdx === undefined) {
      do {
        nextIdx = Math.floor(Math.random() * state.queue.length);
      } while (nextIdx === state.queueIndex);
    }
  } else {
    nextIdx = state.queueIndex + 1;
    if (nextIdx >= state.queue.length) {
      if (state.repeat === 'all' || !fromAutoEnd) {
        nextIdx = 0;
      } else {
        return; // Reached end of queue
      }
    }
  }

  state.queueIndex = nextIdx;
  const track = state.queue[nextIdx];
  recordRecentTrack(track);
  player.playTrack(track);
  preloadUpcomingTrack();
  renderQueuePanel();
  highlightPlayingRows();
}

function playPrevTrack() {
  if (!state.queue.length) return;
  // If >3 seconds into track, restart current track like Spotify
  if (player.positionMs > 3000) {
    player.seekToFraction(0);
    return;
  }
  let prevIdx = state.queueIndex - 1;
  if (prevIdx < 0) {
    prevIdx = state.repeat === 'all' ? state.queue.length - 1 : 0;
  }
  state.queueIndex = prevIdx;
  const track = state.queue[prevIdx];
  recordRecentTrack(track);
  player.playTrack(track);
  preloadUpcomingTrack();
  renderQueuePanel();
  highlightPlayingRows();
}

// Wire lock-screen & headphone Media Session next/prev controls
player.setMediaSessionHandlers({
  onNext: () => playNextTrack(false),
  onPrev: () => playPrevTrack(),
});

function highlightPlayingRows() {
  const currentUid = player.currentTrack?.uid;
  const playing = player.isPlaying;
  document.querySelectorAll('.track-row').forEach((row) => {
    const uid = row.getAttribute('data-track-uid');
    const isCurrent = Boolean(currentUid && uid === currentUid);
    row.classList.toggle('playing', isCurrent);
    const numEl = row.querySelector('.row-num');
    const eqEl = row.querySelector('.eq-bars');
    if (numEl && eqEl) {
      numEl.classList.toggle('hidden', isCurrent && playing);
      eqEl.classList.toggle('hidden', !(isCurrent && playing));
    }
  });
}

// ==================== RIGHT PANEL ====================

function setRightPanel(open, tab = null) {
  state.rightPanelOpen = open;
  if (tab) state.rightPanelTab = tab;

  els.rightPanel.classList.toggle('collapsed', !open);
  els.btnToggleScPanel.classList.toggle('active', open && state.rightPanelTab === 'nowplaying');
  els.btnToggleQueue.classList.toggle('active', open && state.rightPanelTab === 'queue');

  document.querySelectorAll('.rp-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.rpTab === state.rightPanelTab);
  });
  document.getElementById('rp-pane-nowplaying')?.classList.toggle('active', state.rightPanelTab === 'nowplaying');
  document.getElementById('rp-pane-queue')?.classList.toggle('active', state.rightPanelTab === 'queue');

  if (open && state.rightPanelTab === 'queue') {
    renderQueuePanel();
  }

  // Wait for CSS transition/layout settle before aligning the live SC.Widget overlay
  requestAnimationFrame(syncWidgetOverlayPosition);
  setTimeout(syncWidgetOverlayPosition, 220);
}

function renderQueuePanel() {
  const cur = player.currentTrack;
  if (cur) {
    els.queueNowPlaying.innerHTML = `
      <div class="queue-item" data-queue-idx="${state.queueIndex}">
        <img src="${escapeHtml(cur.coverSmall || cur.cover || '')}" alt="" onerror="this.style.visibility='hidden'" />
        <div class="queue-item-info">
          <div class="queue-item-title active">${escapeHtml(cur.title)}</div>
          <div class="queue-item-artist">${escapeHtml(cur.artist)}</div>
        </div>
      </div>
    `;
  } else {
    els.queueNowPlaying.innerHTML = `<div class="muted-small" style="padding: 4px 8px;">Nothing playing yet</div>`;
  }

  const upcoming = state.queue.slice(state.queueIndex + 1);
  els.btnClearQueue.classList.toggle('hidden', upcoming.length === 0);

  if (!upcoming.length) {
    els.queueUpcoming.innerHTML = `<div class="muted-small" style="padding: 4px 8px;">Queue is empty. Play an album, playlist, or add tracks.</div>`;
    return;
  }

  els.queueUpcoming.innerHTML = upcoming
    .map((track, offset) => {
      const idx = state.queueIndex + 1 + offset;
      return `
        <div class="queue-item" data-queue-idx="${idx}">
          <img src="${escapeHtml(track.coverSmall || track.cover || '')}" alt="" onerror="this.style.visibility='hidden'" />
          <div class="queue-item-info">
            <div class="queue-item-title">${escapeHtml(track.title)}</div>
            <div class="queue-item-artist">${escapeHtml(track.artist)}</div>
          </div>
          <span class="muted-small">${formatTime(track.durationSec)}</span>
        </div>
      `;
    })
    .join('');
}

// ==================== PLAYER UI SYNC ====================

function updatePlayerUI(pState) {
  const {
    track,
    activeEngine,
    activeStreamKind,
    activeYouTubeUrl,
    activeSoundCloudUrl,
    candidates,
    activeCandidateIndex,
    isPlaying,
    isLoading,
    durationMs,
  } = pState;

  // Keep the mini YouTube video frame visible only when YouTube IFrame fallback is active
  const showYtMini = Boolean(track && activeEngine === 'youtube');
  els.ytMiniWrap?.classList.toggle('hidden', !showYtMini);
  els.playerArtWrap?.classList.toggle('hidden', showYtMini);

  // Transport play/pause/loading icon
  const playIcon = els.btnPlayPause.querySelector('.icon-play');
  const pauseIcon = els.btnPlayPause.querySelector('.icon-pause');
  playIcon.classList.toggle('hidden', isLoading || isPlaying);
  pauseIcon.classList.toggle('hidden', isLoading || !isPlaying);
  els.playSpinner.classList.toggle('hidden', !isLoading);

  // Topbar Engine Pill
  els.scStatusDot.classList.toggle(
    'playing',
    isPlaying &&
      (activeEngine === 'stream' ||
        activeEngine === 'youtube' ||
        activeEngine === 'soundcloud' ||
        activeEngine === 'offline')
  );
  els.scStatusDot.classList.toggle('preview', activeEngine === 'preview');
  if (isLoading) {
    els.scStatusLabel.textContent = 'Loading...';
  } else if (track && activeEngine === 'offline') {
    els.scStatusLabel.textContent = isPlaying ? 'Offline · BG Ready' : 'Offline Ready';
  } else if (track && activeEngine === 'stream') {
    els.scStatusLabel.textContent = isPlaying ? 'Background Audio' : 'Audio Paused';
  } else if (track && activeEngine === 'youtube') {
    els.scStatusLabel.textContent = isPlaying ? 'YouTube Playing' : 'YouTube Paused';
  } else if (track && activeEngine === 'soundcloud') {
    els.scStatusLabel.textContent = isPlaying ? 'SC.Widget Playing' : 'SC.Widget Paused';
  } else if (track && activeEngine === 'preview') {
    els.scStatusLabel.textContent = 'Deezer 30s Preview';
  } else {
    els.scStatusLabel.textContent = 'Background Audio';
  }

  if (track) {
    els.playerTitle.textContent = track.title;
    els.playerArtist.textContent = track.artist;
    els.btnPlayerLike.classList.remove('hidden');
    els.btnPlayerLike.classList.toggle('liked', isTrackLiked(track.uid));
    els.btnPlayerAddPl?.classList.remove('hidden');
    els.btnPlayerDownload?.classList.remove('hidden');
    if (els.btnPlayerDownload) {
      const isOff = state.offlineUids.has(track.uid);
      const isDl = state.downloadingUids.has(track.uid);
      els.btnPlayerDownload.classList.toggle('downloaded', isOff);
      els.btnPlayerDownload.classList.toggle('downloading', isDl);
      els.btnPlayerDownload.title = isOff ? 'Saved Offline (click to export audio)' : 'Download Full Song Offline';
    }

    els.playerSourceTag.classList.remove('hidden');
    els.playerSourceTag.classList.remove('preview', 'yt');
    if (activeEngine === 'offline') {
      els.playerSourceTag.textContent = 'OFFLINE';
    } else if (activeEngine === 'stream') {
      els.playerSourceTag.textContent = 'BG AUDIO';
    } else if (activeEngine === 'youtube') {
      els.playerSourceTag.textContent = 'YT';
      els.playerSourceTag.classList.add('yt');
    } else if (activeEngine === 'soundcloud') {
      els.playerSourceTag.textContent = 'SC';
    } else {
      els.playerSourceTag.textContent = '30s';
      els.playerSourceTag.classList.add('preview');
    }

    if (track.cover) {
      els.playerArt.src = track.coverSmall || track.cover;
      els.playerArt.classList.remove('hidden');
      els.playerArtEmpty.classList.add('hidden');
      els.npCover.src = track.cover;
      els.npCover.classList.remove('hidden');
      els.npCoverPlaceholder.classList.add('hidden');
    } else {
      els.playerArt.classList.add('hidden');
      els.playerArtEmpty.classList.remove('hidden');
      els.npCover.classList.add('hidden');
      els.npCoverPlaceholder.classList.remove('hidden');
    }

    // Right panel Now Playing metadata
    els.npTitle.textContent = track.title;
    els.npArtist.textContent = `${track.artist}${track.album ? ` · ${track.album}` : ''}`;
    els.npDbBadge.textContent = track.source === 'deezer' ? 'Deezer' : 'SoundCloud';
    els.npEngineBadge.textContent =
      activeEngine === 'offline'
        ? 'Offline · BG Ready'
        : activeEngine === 'stream'
          ? activeStreamKind === 'soundcloud'
            ? 'Full Audio · SC'
            : 'Full Audio · BG'
          : activeEngine === 'youtube'
            ? 'YouTube IFrame'
            : activeEngine === 'soundcloud'
              ? 'SC.Widget'
              : '30s Preview';

    if (activeEngine === 'offline') {
      els.scOpenExternal.classList.add('hidden');
      els.scWidgetHint.textContent =
        'Playing locally from IndexedDB offline storage (works with screen off & zero internet).';
    } else if (activeEngine === 'stream') {
      const extHref = activeYouTubeUrl || activeSoundCloudUrl;
      if (extHref) {
        els.scOpenExternal.href = extHref;
        els.scOpenExternal.classList.remove('hidden');
      } else {
        els.scOpenExternal.classList.add('hidden');
      }
      els.scWidgetHint.textContent =
        'Streaming full audio via native HTML5 Audio + Media Session (keeps playing with phone locked/screen off).';
    } else if (activeEngine === 'youtube' && activeYouTubeUrl) {
      els.scOpenExternal.href = activeYouTubeUrl;
      els.scOpenExternal.classList.remove('hidden');
      els.scWidgetHint.innerHTML = `Streaming full track via <code>YT.Player</code> fallback.`;
    } else if (activeSoundCloudUrl) {
      els.scOpenExternal.href = activeSoundCloudUrl;
      els.scOpenExternal.classList.remove('hidden');
      els.scWidgetHint.innerHTML = `Streaming via <code>SC.Widget</code> API.`;
    } else {
      els.scOpenExternal.classList.add('hidden');
      if (activeEngine === 'preview') {
        els.scWidgetHint.textContent =
          'Playing 30s Deezer preview (no full YouTube/SoundCloud stream matched).';
      }
    }

    els.timeDuration.textContent = formatMs(durationMs || (track.durationSec || 0) * 1000);
  }

  // SoundCloud alternate matches selector
  if (candidates && candidates.length > 1) {
    els.scCandidatesSection.classList.remove('hidden');
    els.scCandidatesList.innerHTML = candidates
      .map(
        (c, i) => `
        <button class="sc-candidate-item ${i === activeCandidateIndex ? 'active' : ''}" data-sc-cand="${i}">
          <img class="sc-candidate-thumb" src="${escapeHtml(c.artwork || track?.coverSmall || '')}" alt="" onerror="this.style.visibility='hidden'" />
          <div class="sc-candidate-meta">
            <div class="sc-candidate-title">${escapeHtml(c.title)}</div>
            <div class="sc-candidate-sub">${escapeHtml(c.artist)} · ${formatMs(c.durationMs)}${c.policy === 'SNIP' ? ' · Go+ Preview' : ''}</div>
          </div>
        </button>
      `
      )
      .join('');
  } else {
    els.scCandidatesSection.classList.add('hidden');
  }

  highlightPlayingRows();
  syncFullScreenPlayerUI(pState);
  requestAnimationFrame(syncWidgetOverlayPosition);
}

function updateProgressUI({ positionMs, durationMs, loadedProgress }) {
  const dur = durationMs || 0;
  const pct = dur > 0 ? Math.min(100, Math.max(0, (positionMs / dur) * 100)) : 0;
  const bufPct = Math.min(100, Math.max(0, (loadedProgress || 0) * 100));

  els.timeCurrent.textContent = formatMs(positionMs);
  if (dur > 0) els.timeDuration.textContent = formatMs(dur);
  els.progressFill.style.width = `${pct}%`;
  els.progressThumb.style.left = `${pct}%`;
  els.progressBuffer.style.width = `${bufPct}%`;
  els.progressSlider.setAttribute('aria-valuenow', String(Math.round(pct)));

  // Sync full-screen Now Playing scrubber & synced lyrics highlight
  if (els.fsProgressFill) {
    els.fsProgressFill.style.width = `${pct}%`;
    els.fsProgressThumb.style.left = `${pct}%`;
    els.fsProgressBuffer.style.width = `${bufPct}%`;
    els.fsProgressSlider?.setAttribute('aria-valuenow', String(Math.round(pct)));
    els.fsTimeCurrent.textContent = formatMs(positionMs);
    const remMs = Math.max(0, dur - positionMs);
    els.fsTimeRemaining.textContent = dur > 0 ? `-${formatMs(remMs)}` : '-0:00';
  }
  syncActiveLyricLine(positionMs);
}

function updateVolumeUI({ volume, muted }) {
  const effective = muted ? 0 : volume;
  els.volumeFill.style.width = `${effective}%`;
  els.volumeThumb.style.left = `${effective}%`;
  els.volumeSlider.setAttribute('aria-valuenow', String(effective));
  els.iconVolHigh.classList.toggle('hidden', effective === 0);
  els.iconVolMuted.classList.toggle('hidden', effective > 0);
  if (els.volumePct) els.volumePct.textContent = `${effective}%`;
  if (els.studioVolPct) els.studioVolPct.textContent = `${effective}%`;
  if (els.studioVolumeRange) els.studioVolumeRange.value = String(effective);
  if (els.btnStudioMute) {
    els.btnStudioMute.textContent = effective === 0 ? 'Unmute' : 'Mute';
    els.btnStudioMute.classList.toggle('active', effective === 0);
  }
}

// Subscribe to player events
player.addEventListener('state', (e) => updatePlayerUI(e.detail));
player.addEventListener('progress', (e) => updateProgressUI(e.detail));
player.addEventListener('volume', (e) => {
  updateVolumeUI(e.detail);
  saveUserData();
});
player.addEventListener('ended', () => playNextTrack(true));
player.addEventListener('info', (e) => showToast(e.detail.message, e.detail.variant || 'default'));
player.addEventListener('error', (e) => showToast(e.detail.message, 'error'));
player.addEventListener('yt-ready', () => {
  if (!player.currentTrack) {
    els.scStatusLabel.textContent = 'YouTube Ready';
  }
});
player.addEventListener('sc-ready', () => {
  if (!player.currentTrack && !player.ytReady) {
    els.scStatusLabel.textContent = 'YouTube Player';
  }
});

// ==================== SIDEBAR LIBRARY ====================

function renderSidebarLibrary() {
  const items = [];
  const f = state.libraryFilter;

  if (f === 'all' || f === 'playlists') {
    const totalBytes = state.offlineTracks.reduce((sum, t) => sum + (t.sizeBytes || 0), 0);
    items.push({
      key: 'downloads',
      title: 'Offline Downloads',
      sub: `${state.offlineTracks.length} ${state.offlineTracks.length === 1 ? 'song' : 'songs'}${totalBytes ? ` · ${formatBytes(totalBytes)}` : ''}`,
      thumbClass: 'offline-gradient',
      icon: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
      active: state.currentRoute.name === 'downloads',
      route: { name: 'downloads', params: {} },
    });

    items.push({
      key: 'liked',
      title: 'Liked Songs',
      sub: `Playlist · ${state.liked.length} ${state.liked.length === 1 ? 'song' : 'songs'}`,
      thumbClass: 'liked-gradient',
      icon: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>`,
      active: state.currentRoute.name === 'liked',
      route: { name: 'liked', params: {} },
    });
  }

  if (f === 'all' || f === 'recent') {
    items.push({
      key: 'recent',
      title: 'Recently Played',
      sub: `History · ${state.recent.length} ${state.recent.length === 1 ? 'track' : 'tracks'}`,
      thumbClass: 'recent-gradient',
      icon: `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
      active: state.currentRoute.name === 'recent',
      route: { name: 'recent', params: {} },
    });
  }

  if (f === 'all' || f === 'playlists') {
    for (const pl of state.playlists) {
      const firstCover = pl.tracks[0]?.coverSmall || '';
      items.push({
        key: pl.id,
        title: pl.name,
        sub: `Custom Playlist · ${pl.tracks.length} ${pl.tracks.length === 1 ? 'song' : 'songs'}`,
        thumbClass: 'custom-gradient',
        img: firstCover,
        icon: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>`,
        active: state.currentRoute.name === 'custom-playlist' && state.currentRoute.params.id === pl.id,
        route: { name: 'custom-playlist', params: { id: pl.id } },
      });
    }
  }

  // Also show top 4 Deezer chart playlists once loaded when filter is 'all' or 'playlists'
  if ((f === 'all' || f === 'playlists') && state.chartData?.playlists?.data) {
    for (const dp of state.chartData.playlists.data.slice(0, 5)) {
      items.push({
        key: `dz-pl-${dp.id}`,
        title: dp.title,
        sub: `Deezer Playlist · ${dp.nb_tracks || ''} tracks`,
        img: dp.picture_medium || dp.picture,
        active: state.currentRoute.name === 'playlist' && String(state.currentRoute.params.id) === String(dp.id),
        route: { name: 'playlist', params: { id: dp.id } },
      });
    }
  }

  els.libraryList.innerHTML = items
    .map(
      (item, idx) => `
      <button class="library-item ${item.active ? 'active' : ''}" data-lib-idx="${idx}">
        <div class="library-thumb ${item.thumbClass || ''}">
          ${item.img ? `<img src="${escapeHtml(item.img)}" alt="" />` : item.icon || ''}
        </div>
        <div class="library-item-info">
          <div class="library-item-title">${escapeHtml(item.title)}</div>
          <div class="library-item-sub">${escapeHtml(item.sub)}</div>
        </div>
      </button>
    `
    )
    .join('');

  els.libraryList.querySelectorAll('.library-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = items[Number(btn.dataset.libIdx)];
      if (item) {
        closeMobileSidebar();
        navigate(item.route.name, item.route.params);
      }
    });
  });
}

// ==================== ROUTER ====================

function navigate(name, params = {}, pushHistory = true) {
  const route = { name, params };
  if (pushHistory) {
    state.history = state.history.slice(0, state.historyIndex + 1);
    state.history.push(route);
    state.historyIndex = state.history.length - 1;
  }
  state.currentRoute = route;
  updateNavButtons();
  renderSidebarLibrary();
  renderCurrentRoute();
}

function updateNavButtons() {
  els.btnBack.disabled = state.historyIndex <= 0;
  els.btnForward.disabled = state.historyIndex >= state.history.length - 1;

  document.querySelectorAll('.nav-item[data-nav]').forEach((btn) => {
    const nav = btn.dataset.nav;
    btn.classList.toggle('active', state.currentRoute.name === nav);
  });

  document.querySelectorAll('.mob-nav-btn[data-mob-nav]').forEach((btn) => {
    const nav = btn.dataset.mobNav;
    const isLibRoute = ['liked', 'recent', 'custom-playlist'].includes(state.currentRoute.name);
    const active = nav === 'library' ? isLibRoute : state.currentRoute.name === nav;
    btn.classList.toggle('active', active);
  });
}

function setAmbientColor(colorRgba) {
  els.mainAmbient.style.background = `linear-gradient(180deg, ${colorRgba} 0%, rgba(7, 11, 8, 0) 100%)`;
}

function renderLoadingSkeleton() {
  els.mainContent.innerHTML = `
    <div style="padding: 8px 0;">
      <div class="skeleton" style="width: 240px; height: 32px; margin-bottom: 20px;"></div>
      <div class="quick-grid">
        ${Array(6)
          .fill('<div class="skeleton" style="height: 64px;"></div>')
          .join('')}
      </div>
      <div class="skeleton" style="width: 180px; height: 24px; margin-bottom: 14px;"></div>
      <div class="card-grid">
        ${Array(6)
          .fill('<div class="skeleton" style="height: 230px;"></div>')
          .join('')}
      </div>
    </div>
  `;
}

async function renderCurrentRoute() {
  state.viewTrackLists.clear();
  els.mainScroll.scrollTop = 0;

  const { name, params } = state.currentRoute;
  try {
    switch (name) {
      case 'home':
        await renderHomeView();
        break;
      case 'search':
        await renderSearchView();
        break;
      case 'soundcloud':
        renderSoundCloudDirectView();
        break;
      case 'downloads':
        await renderDownloadsView();
        break;
      case 'artist':
        await renderArtistView(params.id);
        break;
      case 'album':
        await renderAlbumView(params.id);
        break;
      case 'playlist':
        await renderDeezerPlaylistView(params.id);
        break;
      case 'genre':
        await renderGenreView(params.id, params.name);
        break;
      case 'liked':
        renderUserCollectionView({
          type: 'Playlist',
          title: 'Liked Songs',
          description: 'Songs you hearted across Deezer & SoundCloud.',
          tracks: state.liked,
          coverClass: 'liked-gradient',
          ambient: 'rgba(29, 185, 84, 0.36)',
          icon: `<svg viewBox="0 0 24 24" width="64" height="64" fill="#000"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>`,
        });
        break;
      case 'recent':
        renderUserCollectionView({
          type: 'History',
          title: 'Recently Played',
          description: 'Your recent listening history.',
          tracks: state.recent,
          coverClass: 'recent-gradient',
          ambient: 'rgba(16, 185, 129, 0.32)',
          icon: `<svg viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
        });
        break;
      case 'custom-playlist': {
        const pl = state.playlists.find((p) => p.id === params.id);
        if (!pl) {
          navigate('home');
          return;
        }
        renderUserCollectionView({
          type: 'Custom Playlist',
          title: pl.name,
          description: pl.description || 'Custom Budots playlist synced locally in your browser.',
          tracks: pl.tracks,
          coverClass: 'custom-gradient',
          coverUrl: pl.tracks[0]?.cover || '',
          ambient: 'rgba(0, 230, 107, 0.28)',
          customPlaylistId: pl.id,
          icon: `<svg viewBox="0 0 24 24" width="64" height="64" fill="#000"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>`,
        });
        break;
      }
      default:
        await renderHomeView();
    }
  } catch (err) {
    els.mainContent.innerHTML = `
      <div class="empty-state">
        <h3>Couldn't load music catalog</h3>
        <p>${escapeHtml(err.message)}</p>
        <div style="margin-top: 16px;">
          <button class="btn-primary" id="btn-retry-route">Try Again</button>
        </div>
      </div>
    `;
    document.getElementById('btn-retry-route')?.addEventListener('click', () => renderCurrentRoute());
  }
}

// ==================== SHARED RENDER COMPONENTS ====================

function registerTrackList(listId, tracks) {
  state.viewTrackLists.set(listId, tracks);
}

function renderTrackTableHtml(tracks, listId, { showHeader = true, customPlaylistId = null } = {}) {
  registerTrackList(listId, tracks);

  if (!tracks.length) {
    return `<div class="empty-state"><h3>No tracks here yet</h3><p>Search Deezer or SoundCloud to discover and play songs.</p></div>`;
  }

  const currentUid = player.currentTrack?.uid;
  const isPlaying = player.isPlaying;

  const headerHtml = showHeader
    ? `
      <div class="track-table-header">
        <span style="text-align:center;">#</span>
        <span>Title</span>
        <span class="col-album">Album</span>
        <span style="text-align:right;">Time</span>
      </div>
    `
    : '';

  const rowsHtml = tracks
    .map((track, idx) => {
      const isCurrent = Boolean(currentUid && currentUid === track.uid);
      const liked = isTrackLiked(track.uid);
      const isOff = state.offlineUids.has(track.uid);
      const isDl = state.downloadingUids.has(track.uid);
      return `
        <div class="track-row ${isCurrent ? 'playing' : ''}" data-list-id="${escapeHtml(listId)}" data-track-idx="${idx}" data-track-uid="${escapeHtml(track.uid)}">
          <div class="track-index-col">
            <span class="row-num ${isCurrent && isPlaying ? 'hidden' : ''}">${idx + 1}</span>
            <span class="eq-bars ${isCurrent && isPlaying ? '' : 'hidden'}"><span></span><span></span><span></span></span>
            <span class="row-play-icon">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
            </span>
          </div>

          <div class="track-main-col">
            <img class="track-thumb" src="${escapeHtml(track.coverSmall || track.cover || '')}" alt="" loading="lazy" onerror="this.style.visibility='hidden'" />
            <div class="track-text">
              <div class="track-title-line">
                <span class="track-title-text">${escapeHtml(track.title)}</span>
                ${track.explicit ? '<span class="explicit-tag">E</span>' : ''}
                ${isOff ? '<span class="offline-pill-tag">OFFLINE</span>' : ''}
              </div>
              <button class="track-artist-link" data-open-artist="${track.artistId || ''}">${escapeHtml(track.artist)}</button>
            </div>
          </div>

          <div class="track-album-col" data-open-album="${track.albumId || ''}">${escapeHtml(track.album || '—')}</div>

          <div class="track-end-col">
            <button class="row-action-btn ${isOff ? 'downloaded' : ''} ${isDl ? 'downloading' : ''}" data-dl-uid="${escapeHtml(track.uid)}" data-action="download" title="${isOff ? 'Saved offline (click to export MP3)' : 'Download for offline'}">
              ${
                isOff
                  ? `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`
                  : `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`
              }
            </button>
            <button class="row-action-btn" data-action="add-pl-modal" title="Add to playlist">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
                <path d="M12 5v14M5 12h14"/>
              </svg>
            </button>
            <button class="row-action-btn ${liked ? 'liked' : ''}" data-like-uid="${escapeHtml(track.uid)}" data-action="like" title="Like">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>
              </svg>
            </button>
            <span class="track-duration">${formatTime(track.durationSec)}</span>
            <button class="row-action-btn" data-action="menu" data-custom-pl="${escapeHtml(customPlaylistId || '')}" title="More options">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor">
                <circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/>
              </svg>
            </button>
          </div>
        </div>
      `;
    })
    .join('');

  return `<div class="track-table">${headerHtml}${rowsHtml}</div>`;
}

function playFabHtml() {
  return `
    <button class="card-play-fab" aria-label="Play">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
    </button>
  `;
}

// ==================== VIEW: HOME ====================

async function renderHomeView() {
  setAmbientColor('rgba(29, 185, 84, 0.24)');

  if (!state.chartData || !state.genresData) {
    renderLoadingSkeleton();
    const [chart, genres] = await Promise.all([
      DeezerAPI.getChart(20),
      DeezerAPI.getGenres().catch(() => ({ data: [] })),
    ]);
    state.chartData = chart;
    state.genresData = (genres.data || []).filter((g) => g.id !== 0);
    renderSidebarLibrary();
  }

  const tracks = (state.chartData.tracks?.data || []).map((t) => normalizeDeezerTrack(t));
  const albums = state.chartData.albums?.data || [];
  const artists = state.chartData.artists?.data || [];
  const playlists = state.chartData.playlists?.data || [];
  const genres = (state.genresData || []).slice(0, 12);

  // Quick access 6 items
  const quickCardsHtml = [
    `
      <div class="quick-card" data-quick-route="liked">
        <div class="quick-card-art liked-gradient">
          <svg viewBox="0 0 24 24" width="26" height="26" fill="#fff"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
        </div>
        <div class="quick-card-title">Liked Songs</div>
        ${playFabHtml()}
      </div>
    `,
    ...playlists.slice(0, 3).map(
      (pl) => `
      <div class="quick-card" data-open-playlist="${pl.id}">
        <img class="quick-card-art" src="${escapeHtml(pl.picture_medium || pl.picture)}" alt="" />
        <div class="quick-card-title">${escapeHtml(pl.title)}</div>
        ${playFabHtml()}
      </div>
    `
    ),
    ...albums.slice(0, 2).map(
      (al) => `
      <div class="quick-card" data-open-album="${al.id}">
        <img class="quick-card-art" src="${escapeHtml(al.cover_medium || al.cover)}" alt="" />
        <div class="quick-card-title">${escapeHtml(al.title)}</div>
        ${playFabHtml()}
      </div>
    `
    ),
  ].join('');

  els.mainContent.innerHTML = `
    <div class="dashboard-hero-row">
      <div>
        <h1 class="greeting-title">${getGreeting()}</h1>
        <p class="greeting-sub">Discover via Deezer &middot; Stream via SoundCloud</p>
      </div>
      <button class="btn-primary" id="btn-play-trending-now" style="border-radius: 9999px; display: inline-flex; align-items: center; gap: 7px;">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
        Play Trending
      </button>
    </div>
    <div class="quick-grid">${quickCardsHtml}</div>

    <section class="section-block">
      <div class="section-header">
        <h2 class="section-title">Trending</h2>
        <span class="section-subtitle">Global Chart</span>
      </div>
      ${renderTrackTableHtml(tracks.slice(0, 10), 'home-trending')}
    </section>

    <section class="section-block">
      <div class="section-header">
        <h2 class="section-title">Top Albums</h2>
        <span class="section-subtitle">Deezer Charts</span>
      </div>
      <div class="card-grid">
        ${albums
          .slice(0, 10)
          .map(
            (al) => `
          <div class="media-card" data-open-album="${al.id}">
            <div class="media-card-art-wrap">
              <img src="${escapeHtml(al.cover_big || al.cover_medium)}" alt="" loading="lazy" />
              ${playFabHtml()}
            </div>
            <div class="media-card-title">${escapeHtml(al.title)}</div>
            <div class="media-card-sub">${escapeHtml(al.artist?.name || '')}</div>
          </div>
        `
          )
          .join('')}
      </div>
    </section>

    <section class="section-block">
      <div class="section-header">
        <h2 class="section-title">Popular Artists</h2>
      </div>
      <div class="card-grid">
        ${artists
          .slice(0, 10)
          .map(
            (ar) => `
          <div class="media-card" data-open-artist="${ar.id}">
            <div class="media-card-art-wrap round">
              <img src="${escapeHtml(ar.picture_big || ar.picture_medium)}" alt="" loading="lazy" />
              ${playFabHtml()}
            </div>
            <div class="media-card-title">${escapeHtml(ar.name)}</div>
            <div class="media-card-sub">Artist</div>
          </div>
        `
          )
          .join('')}
      </div>
    </section>

    <section class="section-block">
      <div class="section-header">
        <h2 class="section-title">Featured Playlists</h2>
      </div>
      <div class="card-grid">
        ${playlists
          .slice(0, 10)
          .map(
            (pl) => `
          <div class="media-card" data-open-playlist="${pl.id}">
            <div class="media-card-art-wrap">
              <img src="${escapeHtml(pl.picture_big || pl.picture_medium)}" alt="" loading="lazy" />
              ${playFabHtml()}
            </div>
            <div class="media-card-title">${escapeHtml(pl.title)}</div>
            <div class="media-card-sub">${pl.nb_tracks ? `${pl.nb_tracks} tracks · ` : ''}${escapeHtml(pl.user?.name || 'Deezer')}</div>
          </div>
        `
          )
          .join('')}
      </div>
    </section>

    ${
      genres.length
        ? `
      <section class="section-block">
        <div class="section-header">
          <h2 class="section-title">Browse Genres</h2>
        </div>
        <div class="genre-grid">
          ${genres
            .map(
              (g, i) => `
            <div class="genre-card" style="background: ${GENRE_COLORS[i % GENRE_COLORS.length]};" data-open-genre="${g.id}" data-genre-name="${escapeHtml(g.name)}">
              <div class="genre-card-name">${escapeHtml(g.name)}</div>
              ${g.picture_medium ? `<img class="genre-card-img" src="${escapeHtml(g.picture_medium)}" alt="" loading="lazy" />` : ''}
            </div>
          `
            )
            .join('')}
        </div>
      </section>
    `
        : ''
    }
  `;
}

// ==================== VIEW: SEARCH ====================

async function renderSearchView() {
  setAmbientColor('rgba(29, 185, 84, 0.24)');
  const q = state.searchQuery.trim();

  if (!q) {
    // Browse genres view when search input is empty
    if (!state.genresData) {
      renderLoadingSkeleton();
      const genres = await DeezerAPI.getGenres().catch(() => ({ data: [] }));
      state.genresData = (genres.data || []).filter((g) => g.id !== 0);
    }

    els.mainContent.innerHTML = `
      <h1 class="greeting-title">Search</h1>
      <p style="color: var(--text-secondary); margin: -10px 0 22px;">
        Search millions of tracks, artists, albums & playlists from Deezer — or switch to the SoundCloud tab to search SoundCloud directly.
      </p>
      <div class="section-header">
        <h2 class="section-title">Browse All Genres</h2>
      </div>
      <div class="genre-grid">
        ${(state.genresData || [])
          .map(
            (g, i) => `
          <div class="genre-card" style="background: ${GENRE_COLORS[i % GENRE_COLORS.length]};" data-open-genre="${g.id}" data-genre-name="${escapeHtml(g.name)}">
            <div class="genre-card-name">${escapeHtml(g.name)}</div>
            ${g.picture_medium ? `<img class="genre-card-img" src="${escapeHtml(g.picture_medium)}" alt="" loading="lazy" />` : ''}
          </div>
        `
          )
          .join('')}
      </div>
    `;
    return;
  }

  // Render tabs + loading state if query changed
  const tabsHtml = `
    <div class="search-tabs">
      ${[
        ['all', 'All'],
        ['songs', 'Songs'],
        ['artists', 'Artists'],
        ['albums', 'Albums'],
        ['playlists', 'Playlists'],
        ['soundcloud', 'SoundCloud Direct'],
      ]
        .map(
          ([key, label]) =>
            `<button class="pill ${state.searchTab === key ? 'active' : ''}" data-search-tab="${key}">${label}</button>`
        )
        .join('')}
    </div>
  `;

  if (state.searchTab === 'soundcloud') {
    if (!state.scSearchResults || state.scSearchResults.q !== q) {
      els.mainContent.innerHTML = `${tabsHtml}<div class="empty-state"><h3>Searching SoundCloud for "${escapeHtml(q)}"...</h3></div>`;
      const res = await SoundCloudAPI.search(q, 20);
      if (state.searchQuery.trim() !== q) return;
      state.scSearchResults = {
        q,
        tracks: (res.tracks || []).map((t) => normalizeSoundCloudTrack(t)),
      };
    }

    els.mainContent.innerHTML = `
      ${tabsHtml}
      <div class="section-header">
        <h2 class="section-title">SoundCloud Results for "${escapeHtml(q)}"</h2>
        <span class="section-subtitle">Direct SoundCloud SC.Widget streams</span>
      </div>
      ${renderTrackTableHtml(state.scSearchResults.tracks, 'search-sc-tracks')}
    `;
    return;
  }

  // Deezer search
  if (!state.searchResults || state.searchResults.q !== q) {
    els.mainContent.innerHTML = `${tabsHtml}<div class="empty-state"><h3>Searching Deezer catalog for "${escapeHtml(q)}"...</h3></div>`;
    const [tracksRes, artistsRes, albumsRes, playlistsRes] = await Promise.all([
      DeezerAPI.searchTracks(q, 25),
      DeezerAPI.searchArtists(q, 10),
      DeezerAPI.searchAlbums(q, 10),
      DeezerAPI.searchPlaylists(q, 10),
    ]);
    if (state.searchQuery.trim() !== q) return;

    state.searchResults = {
      q,
      tracks: (tracksRes.data || []).map((t) => normalizeDeezerTrack(t)),
      artists: artistsRes.data || [],
      albums: albumsRes.data || [],
      playlists: playlistsRes.data || [],
    };
  }

  const { tracks, artists, albums, playlists } = state.searchResults;

  if (state.searchTab === 'songs') {
    els.mainContent.innerHTML = `
      ${tabsHtml}
      ${renderTrackTableHtml(tracks, 'search-songs')}
    `;
    return;
  }

  if (state.searchTab === 'artists') {
    els.mainContent.innerHTML = `
      ${tabsHtml}
      <div class="card-grid">
        ${artists
          .map(
            (ar) => `
          <div class="media-card" data-open-artist="${ar.id}">
            <div class="media-card-art-wrap round">
              <img src="${escapeHtml(ar.picture_big || ar.picture_medium)}" alt="" loading="lazy" />
              ${playFabHtml()}
            </div>
            <div class="media-card-title">${escapeHtml(ar.name)}</div>
            <div class="media-card-sub">${ar.nb_fan ? `${formatNumber(ar.nb_fan)} fans` : 'Artist'}</div>
          </div>
        `
          )
          .join('')}
      </div>
    `;
    return;
  }

  if (state.searchTab === 'albums') {
    els.mainContent.innerHTML = `
      ${tabsHtml}
      <div class="card-grid">
        ${albums
          .map(
            (al) => `
          <div class="media-card" data-open-album="${al.id}">
            <div class="media-card-art-wrap">
              <img src="${escapeHtml(al.cover_big || al.cover_medium)}" alt="" loading="lazy" />
              ${playFabHtml()}
            </div>
            <div class="media-card-title">${escapeHtml(al.title)}</div>
            <div class="media-card-sub">${escapeHtml(al.artist?.name || '')}</div>
          </div>
        `
          )
          .join('')}
      </div>
    `;
    return;
  }

  if (state.searchTab === 'playlists') {
    els.mainContent.innerHTML = `
      ${tabsHtml}
      <div class="card-grid">
        ${playlists
          .map(
            (pl) => `
          <div class="media-card" data-open-playlist="${pl.id}">
            <div class="media-card-art-wrap">
              <img src="${escapeHtml(pl.picture_big || pl.picture_medium)}" alt="" loading="lazy" />
              ${playFabHtml()}
            </div>
            <div class="media-card-title">${escapeHtml(pl.title)}</div>
            <div class="media-card-sub">${pl.nb_tracks ? `${pl.nb_tracks} tracks` : 'Playlist'}</div>
          </div>
        `
          )
          .join('')}
      </div>
    `;
    return;
  }

  // 'all' tab — Spotify iconic layout
  const topArtist = artists[0];
  const topTrack = tracks[0];
  let topResultHtml = '';
  if (topArtist && topArtist.name.toLowerCase().includes(q.toLowerCase())) {
    topResultHtml = `
      <div class="top-result-card" data-open-artist="${topArtist.id}">
        <img class="top-result-art round" src="${escapeHtml(topArtist.picture_big || topArtist.picture_medium)}" alt="" />
        <div>
          <div class="top-result-title">${escapeHtml(topArtist.name)}</div>
          <div class="top-result-meta">
            <span class="top-result-badge">Artist</span>
            ${topArtist.nb_fan ? `<span>${formatNumber(topArtist.nb_fan)} fans</span>` : ''}
          </div>
        </div>
        ${playFabHtml()}
      </div>
    `;
  } else if (topTrack) {
    topResultHtml = `
      <div class="top-result-card" data-play-top-track="0">
        <img class="top-result-art" src="${escapeHtml(topTrack.cover)}" alt="" />
        <div>
          <div class="top-result-title">${escapeHtml(topTrack.title)}</div>
          <div class="top-result-meta">
            <span class="top-result-badge">Song</span>
            <span>${escapeHtml(topTrack.artist)}</span>
          </div>
        </div>
        ${playFabHtml()}
      </div>
    `;
  }

  els.mainContent.innerHTML = `
    ${tabsHtml}
    ${
      !tracks.length && !artists.length && !albums.length
        ? `<div class="empty-state"><h3>No results found for "${escapeHtml(q)}"</h3><p>Try a different spelling or switch to the SoundCloud Direct tab.</p></div>`
        : `
      <div class="search-top-grid">
        <div>
          <h2 class="section-title" style="margin-bottom: 12px;">Top Result</h2>
          ${topResultHtml}
        </div>
        <div>
          <h2 class="section-title" style="margin-bottom: 12px;">Songs</h2>
          ${renderTrackTableHtml(tracks.slice(0, 4), 'search-top-songs', { showHeader: false })}
        </div>
      </div>

      ${
        artists.length
          ? `
        <section class="section-block">
          <h2 class="section-title" style="margin-bottom: 14px;">Artists</h2>
          <div class="card-grid">
            ${artists
              .slice(0, 6)
              .map(
                (ar) => `
              <div class="media-card" data-open-artist="${ar.id}">
                <div class="media-card-art-wrap round">
                  <img src="${escapeHtml(ar.picture_big || ar.picture_medium)}" alt="" loading="lazy" />
                  ${playFabHtml()}
                </div>
                <div class="media-card-title">${escapeHtml(ar.name)}</div>
                <div class="media-card-sub">Artist</div>
              </div>
            `
              )
              .join('')}
          </div>
        </section>
      `
          : ''
      }

      ${
        albums.length
          ? `
        <section class="section-block">
          <h2 class="section-title" style="margin-bottom: 14px;">Albums</h2>
          <div class="card-grid">
            ${albums
              .slice(0, 6)
              .map(
                (al) => `
              <div class="media-card" data-open-album="${al.id}">
                <div class="media-card-art-wrap">
                  <img src="${escapeHtml(al.cover_big || al.cover_medium)}" alt="" loading="lazy" />
                  ${playFabHtml()}
                </div>
                <div class="media-card-title">${escapeHtml(al.title)}</div>
                <div class="media-card-sub">${escapeHtml(al.artist?.name || '')}</div>
              </div>
            `
              )
              .join('')}
          </div>
        </section>
      `
          : ''
      }

      ${
        playlists.length
          ? `
        <section class="section-block">
          <h2 class="section-title" style="margin-bottom: 14px;">Playlists</h2>
          <div class="card-grid">
            ${playlists
              .slice(0, 6)
              .map(
                (pl) => `
              <div class="media-card" data-open-playlist="${pl.id}">
                <div class="media-card-art-wrap">
                  <img src="${escapeHtml(pl.picture_big || pl.picture_medium)}" alt="" loading="lazy" />
                  ${playFabHtml()}
                </div>
                <div class="media-card-title">${escapeHtml(pl.title)}</div>
                <div class="media-card-sub">${pl.nb_tracks ? `${pl.nb_tracks} tracks` : 'Playlist'}</div>
              </div>
            `
              )
              .join('')}
          </div>
        </section>
      `
          : ''
      }
    `
    }
  `;

  els.mainContent.querySelector('[data-play-top-track]')?.addEventListener('click', () => {
    playTrackFromList(tracks, 0);
  });
}

// ==================== VIEW: SOUNDCLOUD DIRECT ====================

function renderSoundCloudDirectView() {
  setAmbientColor('rgba(0, 230, 107, 0.26)');

  els.mainContent.innerHTML = `
    <div class="sc-direct-hero">
      <div class="detail-type">BUDOTS · Embedded SC.Widget Engine</div>
      <h1>Play Any SoundCloud Track or Playlist</h1>
      <p>
        Paste any SoundCloud URL below to load it directly into <code>SC.Widget(iframeElement)</code>, or search SoundCloud directly.
      </p>
      <form class="sc-url-form" id="sc-direct-url-form">
        <input
          type="url"
          id="sc-direct-url-input"
          placeholder="https://soundcloud.com/artist/track-or-playlist"
          required
        />
        <button type="submit" class="btn-sc-primary">Load in SC.Widget</button>
      </form>
      <div class="sc-examples">
        <span>Try quick SoundCloud search:</span>
        <button type="button" class="sc-chip" data-sc-quick="lofi hip hop beats">Lo-Fi Beats</button>
        <button type="button" class="sc-chip" data-sc-quick="budots remix">Budots Remix</button>
        <button type="button" class="sc-chip" data-sc-quick="synthwave chill">Synthwave</button>
        <button type="button" class="sc-chip" data-sc-quick="electronic house mix">House Mix</button>
      </div>
    </div>

    <section class="section-block">
      <div class="section-header">
        <h2 class="section-title">Search SoundCloud Tracks</h2>
      </div>
      <form class="sc-url-form" id="sc-direct-search-form" style="margin-bottom: 20px;">
        <input
          type="text"
          id="sc-direct-search-input"
          placeholder="Search SoundCloud directly (remixes, DJ sets, indie tracks)..."
          required
        />
        <button type="submit" class="btn-primary">Search SoundCloud</button>
      </form>
      <div id="sc-direct-results"></div>
    </section>
  `;

  document.getElementById('sc-direct-url-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = document.getElementById('sc-direct-url-input').value.trim();
    if (!url) return;
    setRightPanel(true, 'nowplaying');
    const track = await player.playDirectSoundCloudUrl(url);
    if (track) {
      state.queue = [track];
      state.queueIndex = 0;
      recordRecentTrack(track);
      renderQueuePanel();
      showToast(`Loaded into SC.Widget`, 'sc');
    }
  });

  const runDirectSearch = async (query) => {
    const out = document.getElementById('sc-direct-results');
    if (!out) return;
    out.innerHTML = `<div class="empty-state"><h3>Searching SoundCloud for "${escapeHtml(query)}"...</h3></div>`;
    try {
      const res = await SoundCloudAPI.search(query, 20);
      const tracks = (res.tracks || []).map((t) => normalizeSoundCloudTrack(t));
      out.innerHTML = renderTrackTableHtml(tracks, 'sc-direct-list');
    } catch (err) {
      out.innerHTML = `<div class="empty-state"><h3>SoundCloud search failed</h3><p>${escapeHtml(err.message)}</p></div>`;
    }
  };

  document.getElementById('sc-direct-search-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = document.getElementById('sc-direct-search-input').value.trim();
    if (q) runDirectSearch(q);
  });

  els.mainContent.querySelectorAll('[data-sc-quick]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const q = chip.getAttribute('data-sc-quick');
      document.getElementById('sc-direct-search-input').value = q;
      runDirectSearch(q);
    });
  });
}

// ==================== VIEW: ARTIST ====================

async function renderArtistView(artistId) {
  setAmbientColor('rgba(29, 185, 84, 0.28)');
  renderLoadingSkeleton();

  const [artist, topRes, albumsRes] = await Promise.all([
    DeezerAPI.getArtist(artistId),
    DeezerAPI.getArtistTop(artistId, 15),
    DeezerAPI.getArtistAlbums(artistId, 16),
  ]);

  const tracks = (topRes.data || []).map((t) => normalizeDeezerTrack(t));
  const albums = albumsRes.data || [];

  els.mainContent.innerHTML = `
    <div class="detail-hero">
      <div class="detail-cover round">
        <img src="${escapeHtml(artist.picture_xl || artist.picture_big || artist.picture_medium)}" alt="" />
      </div>
      <div class="detail-meta">
        <div class="detail-type" style="color: #4cb3ff;">✓ Deezer Artist</div>
        <h1 class="detail-title">${escapeHtml(artist.name)}</h1>
        <div class="detail-stats">
          <strong>${formatNumber(artist.nb_fan)}</strong> fans · <span>${artist.nb_album || albums.length} releases</span>
        </div>
      </div>
    </div>

    <div class="detail-actions">
      <button class="big-play-btn" id="btn-hero-play" aria-label="Play artist">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
      </button>
      <button class="outline-btn" id="btn-hero-shuffle">Shuffle</button>
    </div>

    <section class="section-block">
      <h2 class="section-title" style="margin-bottom: 12px;">Popular</h2>
      ${renderTrackTableHtml(tracks, 'artist-top')}
    </section>

    ${
      albums.length
        ? `
      <section class="section-block">
        <h2 class="section-title" style="margin-bottom: 14px;">Discography</h2>
        <div class="card-grid">
          ${albums
            .map(
              (al) => `
            <div class="media-card" data-open-album="${al.id}">
              <div class="media-card-art-wrap">
                <img src="${escapeHtml(al.cover_big || al.cover_medium)}" alt="" loading="lazy" />
                ${playFabHtml()}
              </div>
              <div class="media-card-title">${escapeHtml(al.title)}</div>
              <div class="media-card-sub">${escapeHtml((al.release_date || '').slice(0, 4))} · ${escapeHtml(al.record_type || 'Album')}</div>
            </div>
          `
            )
            .join('')}
        </div>
      </section>
    `
        : ''
    }
  `;

  document.getElementById('btn-hero-play')?.addEventListener('click', () => playTrackFromList(tracks, 0));
  document.getElementById('btn-hero-shuffle')?.addEventListener('click', () => {
    if (!tracks.length) return;
    state.shuffle = true;
    els.btnShuffle.classList.add('active');
    playTrackFromList(tracks, Math.floor(Math.random() * tracks.length));
  });
}

// ==================== VIEW: ALBUM ====================

async function renderAlbumView(albumId) {
  setAmbientColor('rgba(22, 163, 74, 0.28)');
  renderLoadingSkeleton();

  const album = await DeezerAPI.getAlbum(albumId);
  const tracks = (album.tracks?.data || []).map((t) => normalizeDeezerTrack(t, album));
  const totalMin = Math.round((album.duration || 0) / 60);

  els.mainContent.innerHTML = `
    <div class="detail-hero">
      <div class="detail-cover">
        <img src="${escapeHtml(album.cover_xl || album.cover_big || album.cover_medium)}" alt="" />
      </div>
      <div class="detail-meta">
        <div class="detail-type">${escapeHtml(album.record_type || 'Album')}</div>
        <h1 class="detail-title">${escapeHtml(album.title)}</h1>
        <div class="detail-stats">
          <button class="track-artist-link" style="font-weight:700; color:#fff;" data-open-artist="${album.artist?.id || ''}">${escapeHtml(album.artist?.name || '')}</button>
          ${album.release_date ? `· <span>${escapeHtml(album.release_date.slice(0, 4))}</span>` : ''}
          · <span>${tracks.length} songs</span>
          ${totalMin ? `· <span>${totalMin} min</span>` : ''}
        </div>
      </div>
    </div>

    <div class="detail-actions">
      <button class="big-play-btn" id="btn-hero-play" aria-label="Play album">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
      </button>
      <button class="outline-btn" id="btn-hero-shuffle">Shuffle</button>
      <button class="outline-btn" id="btn-hero-download-all">Save Offline</button>
      <button class="outline-btn" id="btn-hero-download-zip">Download ZIP (.mp3)</button>
    </div>

    ${renderTrackTableHtml(tracks, 'album-tracks')}
  `;

  document.getElementById('btn-hero-play')?.addEventListener('click', () => playTrackFromList(tracks, 0));
  document.getElementById('btn-hero-shuffle')?.addEventListener('click', () => {
    if (!tracks.length) return;
    state.shuffle = true;
    els.btnShuffle.classList.add('active');
    playTrackFromList(tracks, Math.floor(Math.random() * tracks.length));
  });
  document.getElementById('btn-hero-download-all')?.addEventListener('click', () => downloadMultipleTracks(tracks));
  document.getElementById('btn-hero-download-zip')?.addEventListener('click', (e) =>
    handlePlaylistZipDownload(album.title, tracks, e.currentTarget)
  );
}

// ==================== VIEW: DEEZER PLAYLIST ====================

async function renderDeezerPlaylistView(playlistId) {
  setAmbientColor('rgba(16, 185, 129, 0.28)');
  renderLoadingSkeleton();

  const pl = await DeezerAPI.getPlaylist(playlistId);
  const tracks = (pl.tracks?.data || []).map((t) => normalizeDeezerTrack(t));

  els.mainContent.innerHTML = `
    <div class="detail-hero">
      <div class="detail-cover">
        <img src="${escapeHtml(pl.picture_xl || pl.picture_big || pl.picture_medium)}" alt="" />
      </div>
      <div class="detail-meta">
        <div class="detail-type">Deezer Playlist</div>
        <h1 class="detail-title">${escapeHtml(pl.title)}</h1>
        ${pl.description ? `<p class="detail-desc">${escapeHtml(pl.description)}</p>` : ''}
        <div class="detail-stats">
          <strong>${escapeHtml(pl.creator?.name || 'Deezer')}</strong>
          · <span>${tracks.length} songs</span>
          ${pl.fans ? `· <span>${formatNumber(pl.fans)} fans</span>` : ''}
        </div>
      </div>
    </div>

    <div class="detail-actions">
      <button class="big-play-btn" id="btn-hero-play" aria-label="Play playlist">
        <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
      </button>
      <button class="outline-btn" id="btn-hero-shuffle">Shuffle</button>
      <button class="outline-btn" id="btn-hero-download-all">Save Offline</button>
      <button class="outline-btn" id="btn-hero-download-zip">Download ZIP (.mp3)</button>
      <button class="outline-btn" id="btn-hero-export-json">Export JSON</button>
    </div>

    ${renderTrackTableHtml(tracks, 'deezer-playlist')}
  `;

  document.getElementById('btn-hero-play')?.addEventListener('click', () => playTrackFromList(tracks, 0));
  document.getElementById('btn-hero-shuffle')?.addEventListener('click', () => {
    if (!tracks.length) return;
    state.shuffle = true;
    els.btnShuffle.classList.add('active');
    playTrackFromList(tracks, Math.floor(Math.random() * tracks.length));
  });
  document.getElementById('btn-hero-download-all')?.addEventListener('click', () => downloadMultipleTracks(tracks));
  document.getElementById('btn-hero-download-zip')?.addEventListener('click', (e) =>
    handlePlaylistZipDownload(pl.title, tracks, e.currentTarget)
  );
  document.getElementById('btn-hero-export-json')?.addEventListener('click', () => {
    exportPlaylistAsJson(pl.title, pl.description || '', tracks);
    showToast(`Exported "${pl.title}" playlist JSON`, 'success');
  });
}

// ==================== VIEW: GENRE ====================

async function renderGenreView(genreId, genreName) {
  setAmbientColor('rgba(34, 197, 94, 0.3)');
  renderLoadingSkeleton();

  const [detail, artistsRes] = await Promise.all([
    DeezerAPI.getGenreDetail(genreId).catch(() => ({ name: genreName || 'Genre' })),
    DeezerAPI.getGenreArtists(genreId),
  ]);

  const artists = artistsRes.data || [];
  const title = detail.name || genreName || 'Genre';

  // Fetch top tracks from the top 3 artists in this genre to build an instant Genre Mix
  const topArtistTracks = (
    await Promise.all(
      artists.slice(0, 4).map((a) =>
        DeezerAPI.getArtistTop(a.id, 4)
          .then((r) => (r.data || []).map((t) => normalizeDeezerTrack(t)))
          .catch(() => [])
      )
    )
  ).flat();

  els.mainContent.innerHTML = `
    <div class="detail-hero">
      <div class="detail-cover">
        ${detail.picture_big || detail.picture_medium ? `<img src="${escapeHtml(detail.picture_big || detail.picture_medium)}" alt="" />` : ''}
      </div>
      <div class="detail-meta">
        <div class="detail-type">Genre</div>
        <h1 class="detail-title">${escapeHtml(title)}</h1>
        <div class="detail-stats"><span>${artists.length} featured artists</span></div>
      </div>
    </div>

    ${
      topArtistTracks.length
        ? `
      <div class="detail-actions">
        <button class="big-play-btn" id="btn-hero-play" aria-label="Play genre mix">
          <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
        </button>
      </div>
      <section class="section-block">
        <h2 class="section-title" style="margin-bottom: 12px;">Top ${escapeHtml(title)} Tracks</h2>
        ${renderTrackTableHtml(topArtistTracks, 'genre-mix')}
      </section>
    `
        : ''
    }

    <section class="section-block">
      <h2 class="section-title" style="margin-bottom: 14px;">Top ${escapeHtml(title)} Artists</h2>
      <div class="card-grid">
        ${artists
          .slice(0, 18)
          .map(
            (ar) => `
          <div class="media-card" data-open-artist="${ar.id}">
            <div class="media-card-art-wrap round">
              <img src="${escapeHtml(ar.picture_big || ar.picture_medium)}" alt="" loading="lazy" />
              ${playFabHtml()}
            </div>
            <div class="media-card-title">${escapeHtml(ar.name)}</div>
            <div class="media-card-sub">Artist</div>
          </div>
        `
          )
          .join('')}
      </div>
    </section>
  `;

  document.getElementById('btn-hero-play')?.addEventListener('click', () => playTrackFromList(topArtistTracks, 0));
}

// ==================== VIEW: USER COLLECTION (LIKED / RECENT / CUSTOM PLAYLIST) ====================

function renderUserCollectionView({
  type,
  title,
  description,
  tracks,
  coverClass,
  coverUrl,
  ambient,
  icon,
  customPlaylistId = null,
}) {
  setAmbientColor(ambient);

  els.mainContent.innerHTML = `
    <div class="detail-hero">
      <div class="detail-cover ${coverClass || ''}">
        ${coverUrl ? `<img src="${escapeHtml(coverUrl)}" alt="" />` : icon || ''}
      </div>
      <div class="detail-meta">
        <div class="detail-type">${escapeHtml(type)}</div>
        <h1 class="detail-title">${escapeHtml(title)}</h1>
        ${description ? `<p class="detail-desc">${escapeHtml(description)}</p>` : ''}
        <div class="detail-stats">
          <strong>You</strong> · <span>${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'}</span>
        </div>
      </div>
    </div>

    <div class="detail-actions">
      <button class="big-play-btn" id="btn-hero-play" aria-label="Play collection" ${tracks.length ? '' : 'disabled style="opacity:0.4;cursor:not-allowed;"'}>
        <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
      </button>
      ${
        tracks.length
          ? `<button class="outline-btn" id="btn-hero-shuffle">Shuffle</button>
             <button class="outline-btn" id="btn-hero-download-all">Save Offline</button>
             <button class="outline-btn" id="btn-hero-download-zip">Download ZIP (.mp3)</button>
             <button class="outline-btn" id="btn-hero-export-json">Export JSON</button>`
          : ''
      }
      ${
        customPlaylistId
          ? `<button class="outline-btn danger" id="btn-delete-playlist">Delete Playlist</button>`
          : ''
      }
    </div>

    ${renderTrackTableHtml(tracks, `user-col-${customPlaylistId || type}`, { customPlaylistId })}
  `;

  document.getElementById('btn-hero-play')?.addEventListener('click', () => playTrackFromList(tracks, 0));
  document.getElementById('btn-hero-shuffle')?.addEventListener('click', () => {
    if (!tracks.length) return;
    state.shuffle = true;
    els.btnShuffle.classList.add('active');
    playTrackFromList(tracks, Math.floor(Math.random() * tracks.length));
  });
  document.getElementById('btn-hero-download-all')?.addEventListener('click', () => {
    downloadMultipleTracks(tracks);
  });
  document.getElementById('btn-hero-download-zip')?.addEventListener('click', (e) => {
    handlePlaylistZipDownload(title, tracks, e.currentTarget);
  });
  document.getElementById('btn-hero-export-json')?.addEventListener('click', () => {
    exportPlaylistAsJson(title, description || '', tracks);
    showToast(`Exported "${title}" playlist JSON`, 'success');
  });
  document.getElementById('btn-delete-playlist')?.addEventListener('click', () => {
    if (!window.confirm(`Delete playlist "${title}"? This cannot be undone.`)) return;
    deleteCustomPlaylist(customPlaylistId);
  });
}

// ==================== VIEW: OFFLINE DOWNLOADS ====================

async function renderDownloadsView() {
  setAmbientColor('rgba(29, 185, 84, 0.16)');
  await refreshOfflineTracks();

  const tracks = state.offlineTracks;
  const previewOnlyTracks = tracks.filter((t) => t.isFullTrack === false);
  const totalBytes = tracks.reduce((sum, t) => sum + (t.sizeBytes || 0), 0);
  const netStatus = navigator.onLine ? 'Online · Offline Ready' : 'Offline Mode Active';

  els.mainContent.innerHTML = `
    <div class="detail-hero">
      <div class="detail-cover offline-gradient">
        <svg viewBox="0 0 24 24" width="58" height="58" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="7 10 12 15 17 10" />
          <line x1="12" y1="15" x2="12" y2="3" />
        </svg>
      </div>
      <div class="detail-meta">
        <div class="detail-type">${netStatus}</div>
        <h1 class="detail-title">Offline Downloads</h1>
        <p class="detail-desc">Full-length songs saved locally in your browser so you can listen anytime with zero internet or with your phone screen off, or export audio files.</p>
        <div class="detail-stats">
          <strong>${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'}</strong>
          ${totalBytes ? `&middot; <span>${formatBytes(totalBytes)} stored</span>` : ''}
          ${previewOnlyTracks.length ? `&middot; <span>${previewOnlyTracks.length} old 30s preview${previewOnlyTracks.length === 1 ? '' : 's'}</span>` : ''}
        </div>
      </div>
    </div>

    <div class="detail-actions">
      <button class="big-play-btn" id="btn-offline-play" aria-label="Play offline songs" ${tracks.length ? '' : 'disabled style="opacity:0.4;cursor:not-allowed;"'}>
        <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
      </button>
      ${
        tracks.length
          ? `<button class="outline-btn" id="btn-offline-shuffle">Shuffle</button>
             ${previewOnlyTracks.length ? `<button class="outline-btn" id="btn-offline-upgrade">Upgrade Previews to Full (${previewOnlyTracks.length})</button>` : ''}
             <button class="outline-btn" id="btn-offline-zip">Download All (.zip)</button>
             <button class="outline-btn danger" id="btn-offline-clear">Clear Downloads</button>`
          : ''
      }
    </div>

    ${
      tracks.length
        ? renderTrackTableHtml(tracks, 'offline-downloads')
        : `<div class="empty-state">
             <h3>No offline songs yet</h3>
             <p>Tap the download icon on any track to save the full song for offline &amp; screen-off playback.</p>
           </div>`
    }
  `;

  document.getElementById('btn-offline-play')?.addEventListener('click', () => playTrackFromList(tracks, 0));
  document.getElementById('btn-offline-shuffle')?.addEventListener('click', () => {
    if (!tracks.length) return;
    state.shuffle = true;
    els.btnShuffle.classList.add('active');
    playTrackFromList(tracks, Math.floor(Math.random() * tracks.length));
  });
  document.getElementById('btn-offline-upgrade')?.addEventListener('click', async () => {
    showToast(`Upgrading ${previewOnlyTracks.length} preview(s) to full songs...`);
    let upgraded = 0;
    for (const t of previewOnlyTracks) {
      try {
        const res = await OfflineStore.downloadTrack(t);
        if (res.isFullTrack) upgraded += 1;
      } catch {
        // Continue
      }
    }
    await refreshOfflineTracks();
    showToast(
      upgraded > 0
        ? `Upgraded ${upgraded} track${upgraded === 1 ? '' : 's'} to full songs!`
        : 'Could not upgrade previews. Make sure the local Budots server is running.',
      upgraded > 0 ? 'success' : 'error'
    );
    renderDownloadsView();
  });
  document.getElementById('btn-offline-zip')?.addEventListener('click', (e) => {
    handlePlaylistZipDownload('Budots Offline Songs', tracks, e.currentTarget);
  });
  document.getElementById('btn-offline-clear')?.addEventListener('click', async () => {
    await OfflineStore.clearAll();
    await refreshOfflineTracks();
    showToast('Cleared all offline downloads');
    renderDownloadsView();
  });
}

// ==================== CONTEXT MENU ====================

function openTrackContextMenu(e, track, customPlaylistId = null) {
  e.preventDefault();
  e.stopPropagation();

  const menu = els.contextMenu;
  const liked = isTrackLiked(track.uid);
  const isOff = state.offlineUids.has(track.uid);

  const playlistsHtml = state.playlists.length
    ? `
      <div class="context-divider"></div>
      <div class="context-section-label">Quick Add to Playlist</div>
      ${state.playlists
        .map(
          (pl) =>
            `<button class="context-item" data-ctx="add-pl" data-pl-id="${escapeHtml(pl.id)}">+ ${escapeHtml(pl.name)}</button>`
        )
        .join('')}
    `
    : '';

  menu.innerHTML = `
    <button class="context-item" data-ctx="play-now">Play now</button>
    <button class="context-item" data-ctx="queue">Add to queue</button>
    <button class="context-item" data-ctx="open-add-pl">Add to playlist...</button>
    <button class="context-item" data-ctx="like">${liked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}</button>
    <div class="context-divider"></div>
    ${
      isOff
        ? `<button class="context-item" data-ctx="export-mp3">Save .mp3 to device</button>
           <button class="context-item" data-ctx="remove-offline" style="color:#fca5a5;">Remove offline download</button>`
        : `<button class="context-item" data-ctx="download-offline">Download for offline</button>`
    }
    ${track.artistId ? `<button class="context-item" data-ctx="artist">Go to artist</button>` : ''}
    ${track.albumId ? `<button class="context-item" data-ctx="album">Go to album</button>` : ''}
    ${customPlaylistId ? `<button class="context-item" data-ctx="remove-pl" style="color:#fca5a5;">Remove from this playlist</button>` : ''}
    ${playlistsHtml}
  `;

  menu.classList.remove('hidden');

  const rect = menu.getBoundingClientRect();
  const x = Math.min(e.clientX, window.innerWidth - rect.width - 12);
  const y = Math.min(e.clientY, window.innerHeight - rect.height - 12);
  menu.style.left = `${Math.max(8, x)}px`;
  menu.style.top = `${Math.max(8, y)}px`;

  menu.onclick = (ev) => {
    const btn = ev.target.closest('[data-ctx]');
    if (!btn) return;
    const action = btn.dataset.ctx;
    menu.classList.add('hidden');

    if (action === 'play-now') playTrackFromList([track], 0);
    else if (action === 'queue') addToQueue(track);
    else if (action === 'open-add-pl') openAddToPlaylistModal(track);
    else if (action === 'like') toggleLikeTrack(track);
    else if (action === 'download-offline') downloadTrackOffline(track);
    else if (action === 'export-mp3') exportOfflineMp3(track.uid);
    else if (action === 'remove-offline') removeOfflineTrack(track.uid);
    else if (action === 'artist' && track.artistId) navigate('artist', { id: track.artistId });
    else if (action === 'album' && track.albumId) navigate('album', { id: track.albumId });
    else if (action === 'remove-pl' && customPlaylistId) removeTrackFromPlaylist(customPlaylistId, track.uid);
    else if (action === 'add-pl') addTrackToPlaylist(btn.dataset.plId, track);
  };
}

document.addEventListener('click', () => {
  els.contextMenu.classList.add('hidden');
});

// ==================== DELEGATED MAIN CONTENT EVENTS ====================

els.mainContent.addEventListener('click', async (e) => {
  // Home "Play Trending" quick CTA
  if (e.target.closest('#btn-play-trending-now')) {
    const trending = state.viewTrackLists.get('home-trending') || [];
    if (trending.length) playTrackFromList(trending, 0);
    return;
  }

  // Search tab switch
  const tabBtn = e.target.closest('[data-search-tab]');
  if (tabBtn) {
    state.searchTab = tabBtn.dataset.searchTab;
    renderSearchView();
    return;
  }

  // Track row actions (like, menu, artist, album, or play track)
  const row = e.target.closest('.track-row');
  if (row) {
    const listId = row.dataset.listId;
    const idx = Number(row.dataset.trackIdx);
    const list = state.viewTrackLists.get(listId) || [];
    const track = list[idx];
    if (!track) return;

    const actionBtn = e.target.closest('[data-action]');
    if (actionBtn) {
      e.stopPropagation();
      if (actionBtn.dataset.action === 'like') {
        toggleLikeTrack(track);
      } else if (actionBtn.dataset.action === 'download') {
        if (state.offlineUids.has(track.uid)) {
          exportOfflineMp3(track.uid);
        } else {
          downloadTrackOffline(track);
        }
      } else if (actionBtn.dataset.action === 'add-pl-modal') {
        openAddToPlaylistModal(track);
      } else if (actionBtn.dataset.action === 'menu') {
        openTrackContextMenu(e, track, actionBtn.dataset.customPl || null);
      }
      return;
    }

    const artistLink = e.target.closest('[data-open-artist]');
    if (artistLink && artistLink.dataset.openArtist) {
      e.stopPropagation();
      navigate('artist', { id: artistLink.dataset.openArtist });
      return;
    }

    const albumLink = e.target.closest('[data-open-album]');
    if (albumLink && albumLink.dataset.openAlbum) {
      e.stopPropagation();
      navigate('album', { id: albumLink.dataset.openAlbum });
      return;
    }

    // Play clicked track from its list
    playTrackFromList(list, idx);
    return;
  }

  // Quick access Liked Songs card
  const quickLiked = e.target.closest('[data-quick-route="liked"]');
  if (quickLiked) {
    if (e.target.closest('.card-play-fab') && state.liked.length) {
      playTrackFromList(state.liked, 0);
    } else {
      navigate('liked');
    }
    return;
  }

  // Play FAB directly on Album / Playlist / Artist cards
  const fab = e.target.closest('.card-play-fab');
  if (fab) {
    const card = fab.closest('[data-open-album], [data-open-playlist], [data-open-artist]');
    if (card) {
      e.stopPropagation();
      try {
        if (card.dataset.openAlbum) {
          const al = await DeezerAPI.getAlbum(card.dataset.openAlbum);
          const tracks = (al.tracks?.data || []).map((t) => normalizeDeezerTrack(t, al));
          if (tracks.length) playTrackFromList(tracks, 0);
        } else if (card.dataset.openPlaylist) {
          const pl = await DeezerAPI.getPlaylist(card.dataset.openPlaylist);
          const tracks = (pl.tracks?.data || []).map((t) => normalizeDeezerTrack(t));
          if (tracks.length) playTrackFromList(tracks, 0);
        } else if (card.dataset.openArtist) {
          const top = await DeezerAPI.getArtistTop(card.dataset.openArtist, 15);
          const tracks = (top.data || []).map((t) => normalizeDeezerTrack(t));
          if (tracks.length) playTrackFromList(tracks, 0);
        }
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }
  }

  // Card navigation
  const albumCard = e.target.closest('[data-open-album]');
  if (albumCard && albumCard.dataset.openAlbum) {
    navigate('album', { id: albumCard.dataset.openAlbum });
    return;
  }

  const playlistCard = e.target.closest('[data-open-playlist]');
  if (playlistCard && playlistCard.dataset.openPlaylist) {
    navigate('playlist', { id: playlistCard.dataset.openPlaylist });
    return;
  }

  const artistCard = e.target.closest('[data-open-artist]');
  if (artistCard && artistCard.dataset.openArtist) {
    navigate('artist', { id: artistCard.dataset.openArtist });
    return;
  }

  const genreCard = e.target.closest('[data-open-genre]');
  if (genreCard && genreCard.dataset.openGenre) {
    navigate('genre', {
      id: genreCard.dataset.openGenre,
      name: genreCard.dataset.genreName || '',
    });
  }
});

// Right-click context menu on track rows
els.mainContent.addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.track-row');
  if (!row) return;
  const list = state.viewTrackLists.get(row.dataset.listId) || [];
  const track = list[Number(row.dataset.trackIdx)];
  if (!track) return;
  const menuBtn = row.querySelector('[data-action="menu"]');
  openTrackContextMenu(e, track, menuBtn?.dataset.customPl || null);
});

// ==================== INTERACTIVE SLIDERS ====================

function bindSlider(sliderEl, { onDragStart, onChange, onDragEnd }) {
  const calcFraction = (clientX) => {
    const rect = sliderEl.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  let dragging = false;

  const start = (clientX) => {
    dragging = true;
    sliderEl.classList.add('dragging');
    onDragStart?.();
    onChange(calcFraction(clientX));
  };

  const move = (clientX) => {
    if (!dragging) return;
    onChange(calcFraction(clientX));
  };

  const end = (clientX) => {
    if (!dragging) return;
    dragging = false;
    sliderEl.classList.remove('dragging');
    onDragEnd?.(calcFraction(clientX));
  };

  sliderEl.addEventListener('mousedown', (e) => {
    e.preventDefault();
    start(e.clientX);
  });
  window.addEventListener('mousemove', (e) => move(e.clientX));
  window.addEventListener('mouseup', (e) => end(e.clientX));

  sliderEl.addEventListener('touchstart', (e) => {
    if (e.touches[0]) start(e.touches[0].clientX);
  }, { passive: true });
  window.addEventListener('touchmove', (e) => {
    if (dragging && e.touches[0]) move(e.touches[0].clientX);
  }, { passive: true });
  window.addEventListener('touchend', (e) => {
    if (dragging && e.changedTouches[0]) end(e.changedTouches[0].clientX);
  });
}

bindSlider(els.progressSlider, {
  onDragStart: () => player.setSeeking(true),
  onChange: (frac) => {
    const dur = player.durationMs || 0;
    updateProgressUI({
      positionMs: Math.round(frac * dur),
      durationMs: dur,
      loadedProgress: player.loadedProgress,
    });
  },
  onDragEnd: (frac) => {
    player.setSeeking(false);
    player.seekToFraction(frac);
  },
});

bindSlider(els.volumeSlider, {
  onChange: (frac) => player.setVolume(Math.round(frac * 100)),
});

// ==================== STATIC CONTROLS BINDING ====================

// Primary Sidebar Nav
document.querySelectorAll('.nav-item[data-nav]').forEach((btn) => {
  btn.addEventListener('click', () => {
    closeMobileSidebar();
    navigate(btn.dataset.nav);
    if (btn.dataset.nav === 'search') {
      els.searchInput.focus();
    }
  });
});

els.brandHome.addEventListener('click', () => navigate('home'));

// Library filter pills
els.libraryPills.addEventListener('click', (e) => {
  const pill = e.target.closest('[data-lib-filter]');
  if (!pill) return;
  state.libraryFilter = pill.dataset.libFilter;
  els.libraryPills.querySelectorAll('.pill').forEach((p) => p.classList.toggle('active', p === pill));
  renderSidebarLibrary();
});

// Back / Forward
els.btnBack.addEventListener('click', () => {
  if (state.historyIndex > 0) {
    state.historyIndex -= 1;
    const route = state.history[state.historyIndex];
    navigate(route.name, route.params, false);
  }
});

els.btnForward.addEventListener('click', () => {
  if (state.historyIndex < state.history.length - 1) {
    state.historyIndex += 1;
    const route = state.history[state.historyIndex];
    navigate(route.name, route.params, false);
  }
});

// Global Search Input (debounced)
let searchDebounce = null;
els.searchInput.addEventListener('input', () => {
  const val = els.searchInput.value;
  state.searchQuery = val;
  els.btnClearSearch.classList.toggle('hidden', !val.length);

  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    if (state.currentRoute.name !== 'search') {
      navigate('search');
    } else {
      renderSearchView();
    }
  }, 320);
});

els.searchInput.addEventListener('focus', () => {
  if (state.searchQuery.trim() && state.currentRoute.name !== 'search') {
    navigate('search');
  }
});

els.btnClearSearch.addEventListener('click', () => {
  els.searchInput.value = '';
  state.searchQuery = '';
  els.btnClearSearch.classList.add('hidden');
  if (state.currentRoute.name === 'search') {
    renderSearchView();
  }
  els.searchInput.focus();
});

// Player Controls
els.btnPlayPause.addEventListener('click', () => {
  if (!player.currentTrack && state.chartData?.tracks?.data?.length) {
    const tracks = state.chartData.tracks.data.map((t) => normalizeDeezerTrack(t));
    playTrackFromList(tracks, 0);
    return;
  }
  player.togglePlay();
});

els.btnNext.addEventListener('click', () => playNextTrack(false));
els.btnPrev.addEventListener('click', () => playPrevTrack());

els.btnShuffle.addEventListener('click', () => {
  state.shuffle = !state.shuffle;
  els.btnShuffle.classList.toggle('active', state.shuffle);
  els.btnFsShuffle?.classList.toggle('active', state.shuffle);
  showToast(state.shuffle ? 'Shuffle on' : 'Shuffle off');
});

els.btnRepeat.addEventListener('click', () => {
  const order = ['off', 'all', 'one'];
  setLoopMode(order[(order.indexOf(state.repeat) + 1) % order.length], true);
});

els.btnMute.addEventListener('click', () => player.toggleMute());

els.btnPlayerLike.addEventListener('click', () => {
  if (player.currentTrack) toggleLikeTrack(player.currentTrack);
});

els.playerArtist.addEventListener('click', () => {
  if (player.currentTrack?.artistId) {
    navigate('artist', { id: player.currentTrack.artistId });
  }
});

els.playerArtWrap.addEventListener('click', () => {
  if (player.currentTrack) {
    openFullScreenPlayer();
  } else {
    setRightPanel(!(state.rightPanelOpen && state.rightPanelTab === 'nowplaying'), 'nowplaying');
  }
});

els.playerTrackInfo?.addEventListener('click', (e) => {
  if (e.target.closest('#player-artist') && player.currentTrack?.artistId) return;
  if (player.currentTrack) openFullScreenPlayer();
});

// Right Panel Controls
els.btnEnginePill.addEventListener('click', () => {
  setRightPanel(!(state.rightPanelOpen && state.rightPanelTab === 'nowplaying'), 'nowplaying');
});

els.btnToggleScPanel.addEventListener('click', () => {
  setRightPanel(!(state.rightPanelOpen && state.rightPanelTab === 'nowplaying'), 'nowplaying');
});

els.btnToggleQueue.addEventListener('click', () => {
  setRightPanel(!(state.rightPanelOpen && state.rightPanelTab === 'queue'), 'queue');
});

els.btnCloseRightPanel.addEventListener('click', () => setRightPanel(false));

document.querySelectorAll('.rp-tab').forEach((btn) => {
  btn.addEventListener('click', () => setRightPanel(true, btn.dataset.rpTab));
});

// Alternate Candidate Click (YouTube or SoundCloud)
els.scCandidatesList.addEventListener('click', (e) => {
  const item = e.target.closest('[data-sc-cand]');
  if (!item) return;
  const idx = Number(item.dataset.scCand);
  const cand = player.candidates?.[idx];
  player.loadCandidate(idx);
  showToast(cand?.videoId ? 'Switched YouTube version' : 'Switched SoundCloud version', cand?.videoId ? 'default' : 'sc');
});

// Queue Item Click
els.queueUpcoming.addEventListener('click', (e) => {
  const item = e.target.closest('[data-queue-idx]');
  if (!item) return;
  const idx = Number(item.dataset.queueIdx);
  if (state.queue[idx]) {
    state.queueIndex = idx;
    recordRecentTrack(state.queue[idx]);
    player.playTrack(state.queue[idx]);
    renderQueuePanel();
    highlightPlayingRows();
  }
});

els.btnClearQueue.addEventListener('click', () => {
  if (state.queueIndex >= 0 && state.queue[state.queueIndex]) {
    state.queue = [state.queue[state.queueIndex]];
    state.queueIndex = 0;
  } else {
    state.queue = [];
    state.queueIndex = -1;
  }
  renderQueuePanel();
  showToast('Cleared upcoming queue');
});

// Playlist Creation Modal
function openPlaylistModal() {
  closeMobileSidebar();
  els.playlistNameInput.value = '';
  els.playlistDescInput.value = '';
  els.playlistModal.classList.remove('hidden');
  // Delay focus slightly so iOS Safari opens the keyboard after the drawer closes
  setTimeout(() => els.playlistNameInput.focus(), 50);
}

function closePlaylistModal() {
  els.playlistModal.classList.add('hidden');
}

els.btnCreatePlaylist.addEventListener('click', openPlaylistModal);
els.btnCloseModal.addEventListener('click', closePlaylistModal);
els.btnCancelModal.addEventListener('click', closePlaylistModal);
els.playlistModal.addEventListener('click', (e) => {
  if (e.target === els.playlistModal) closePlaylistModal();
});
els.playlistForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = els.playlistNameInput.value.trim();
  if (!name) return;
  createCustomPlaylist(name, els.playlistDescInput.value.trim());
  closePlaylistModal();
});

// Mobile Sidebar & Mobile Bottom Nav
function openMobileSidebar() {
  els.sidebar.classList.add('mobile-open');
  els.mobileBackdrop.classList.remove('hidden');
}

function closeMobileSidebar() {
  els.sidebar.classList.remove('mobile-open');
  els.mobileBackdrop.classList.add('hidden');
}

els.btnMobileMenu.addEventListener('click', () => {
  if (els.sidebar.classList.contains('mobile-open')) {
    closeMobileSidebar();
  } else {
    openMobileSidebar();
  }
});
els.btnCloseSidebar?.addEventListener('click', closeMobileSidebar);
els.mobileBackdrop.addEventListener('click', closeMobileSidebar);

els.mobileBottomNav?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-mob-nav]');
  if (!btn) return;
  const target = btn.dataset.mobNav;
  setRightPanel(false);
  if (target === 'library') {
    openMobileSidebar();
    return;
  }
  closeMobileSidebar();
  navigate(target);
  if (target === 'search') {
    els.searchInput.focus();
  }
});

// Keyboard Shortcuts
document.addEventListener('keydown', (e) => {
  // Disable player hotkeys while on the login screen
  if (els.appShell.classList.contains('hidden')) return;

  const tag = document.activeElement?.tagName;
  const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable;

  if (e.key === '/' && !isTyping) {
    e.preventDefault();
    els.searchInput.focus();
    return;
  }

  if (e.key === 'Escape') {
    if (els.fsLyricsCard?.classList.contains('expanded')) {
      els.fsLyricsCard.classList.remove('expanded');
      return;
    }
    if (els.fsPlayer && !els.fsPlayer.classList.contains('hidden')) {
      closeFullScreenPlayer();
    }
    closePlaylistModal();
    closeAddToPlaylistModal();
    closeInstallModal();
    closeStudioModal();
    els.contextMenu.classList.add('hidden');
    closeMobileSidebar();
    return;
  }

  if (isTyping) return;

  if (e.code === 'Space') {
    e.preventDefault();
    player.togglePlay();
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    player.seekBySeconds(5);
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    player.seekBySeconds(-5);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    player.setVolume(player.volume + 5);
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    player.setVolume(player.volume - 5);
  } else if (e.key === 'm' || e.key === 'M') {
    player.toggleMute();
  } else if (e.key === 'l' || e.key === 'L') {
    const order = ['off', 'all', 'one'];
    setLoopMode(order[(order.indexOf(state.repeat) + 1) % order.length], true);
  }
});

// ==================== OFFLINE DOWNLOADS MANAGER ====================

async function refreshOfflineTracks() {
  try {
    const tracks = await OfflineStore.getAllTracksMeta();
    state.offlineTracks = tracks;
    state.offlineUids = new Set(tracks.map((t) => t.uid));
  } catch {
    state.offlineTracks = [];
    state.offlineUids = new Set();
  }

  if (els.navOfflineCount) {
    els.navOfflineCount.textContent = String(state.offlineTracks.length);
    els.navOfflineCount.classList.toggle('hidden', state.offlineTracks.length === 0);
  }
  renderSidebarLibrary();
  refreshVisibleDownloadButtons();
  updatePlayerUI(player.getState());
}

function refreshVisibleDownloadButtons() {
  document.querySelectorAll('[data-dl-uid]').forEach((btn) => {
    const uid = btn.getAttribute('data-dl-uid');
    const isOff = state.offlineUids.has(uid);
    const isDl = state.downloadingUids.has(uid);
    btn.classList.toggle('downloaded', isOff);
    btn.classList.toggle('downloading', isDl);
    btn.title = isOff ? 'Saved offline (click to export MP3)' : 'Download for offline';
    btn.innerHTML = isOff
      ? `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`
      : `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
  });
}

async function downloadTrackOffline(track) {
  if (!track || !track.uid) return;
  if (state.downloadingUids.has(track.uid)) return;
  const existing = state.offlineTracks.find((t) => t.uid === track.uid);
  if (existing && existing.isFullTrack !== false) {
    showToast(`"${track.title}" is already saved offline (full song)`, 'success');
    return;
  }

  state.downloadingUids.add(track.uid);
  refreshVisibleDownloadButtons();
  updatePlayerUI(player.getState());
  showToast(`Downloading full song "${track.title}"...`);

  try {
    const isCurrent = player.currentTrack?.uid === track.uid;
    const savedTrack = await OfflineStore.downloadTrack(track, {
      activeVideoId: isCurrent ? player.activeVideoId : null,
      activeSoundCloudUrl: isCurrent ? player.activeSoundCloudUrl : null,
    });
    state.downloadingUids.delete(track.uid);
    await refreshOfflineTracks();
    if (savedTrack.isFullTrack) {
      showToast(
        `Saved full song "${track.title}" offline (${formatBytes(savedTrack.sizeBytes)})`,
        'success'
      );
    } else {
      showToast(
        `Saved 30s preview of "${track.title}" (run local server for full song download)`,
        'default'
      );
    }
    if (state.currentRoute.name === 'downloads') {
      renderDownloadsView();
    }
  } catch (err) {
    state.downloadingUids.delete(track.uid);
    refreshVisibleDownloadButtons();
    updatePlayerUI(player.getState());
    showToast(err.message || 'Offline download failed', 'error');
  }
}

async function downloadMultipleTracks(tracks) {
  const pending = (tracks || []).filter((t) => t && !state.offlineUids.has(t.uid));
  if (!pending.length) {
    showToast('All tracks are already downloaded offline', 'success');
    return;
  }
  showToast(`Downloading ${pending.length} ${pending.length === 1 ? 'track' : 'tracks'} for offline...`);
  let okCount = 0;
  for (const track of pending.slice(0, 20)) {
    try {
      state.downloadingUids.add(track.uid);
      refreshVisibleDownloadButtons();
      await OfflineStore.downloadTrack(track);
      okCount += 1;
    } catch {
      // Continue with remaining tracks
    } finally {
      state.downloadingUids.delete(track.uid);
    }
  }
  await refreshOfflineTracks();
  if (okCount > 0) {
    showToast(`Saved ${okCount} ${okCount === 1 ? 'track' : 'tracks'} for offline listening`, 'success');
  } else {
    showToast('Could not download tracks offline. Check your connection or server.', 'error');
  }
}

async function removeOfflineTrack(uid) {
  await OfflineStore.removeTrack(uid);
  await refreshOfflineTracks();
  showToast('Removed from offline downloads');
  if (state.currentRoute.name === 'downloads') {
    renderDownloadsView();
  }
}

async function handlePlaylistZipDownload(playlistName, tracks, buttonEl = null) {
  if (!tracks || !tracks.length) {
    showToast('No tracks in this playlist to download');
    return;
  }
  const origLabel = buttonEl?.textContent || 'Download ZIP (.mp3)';
  if (buttonEl) {
    buttonEl.disabled = true;
    buttonEl.textContent = `Preparing 1/${tracks.length}...`;
  }
  showToast(`Packaging "${playlistName}" as ZIP (.mp3 + .m3u)...`);

  try {
    const res = await downloadPlaylistAsZip(playlistName, tracks, ({ current, total }) => {
      if (buttonEl) buttonEl.textContent = `Packaging ${current}/${total}...`;
    });
    await refreshOfflineTracks();
    showToast(
      `Downloaded "${playlistName}.zip" (${res.downloadedCount}/${res.total} songs · ${formatBytes(res.sizeBytes)})`,
      'success'
    );
  } catch (err) {
    showToast(err.message || 'Playlist ZIP download failed', 'error');
  } finally {
    if (buttonEl) {
      buttonEl.disabled = false;
      buttonEl.textContent = origLabel;
    }
  }
}

// Import Playlist (.json) from New Playlist Modal
document.getElementById('import-playlist-file')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const name = String(parsed.name || file.name.replace(/\.budots\.json$|\.json$/i, '')).trim() || 'Imported Playlist';
    const tracks = Array.isArray(parsed.tracks)
      ? parsed.tracks
          .filter((t) => t && t.title)
          .map((t, i) => ({
            ...t,
            uid: t.uid || `${t.source || 'import'}-${t.id || `${Date.now()}-${i}`}`,
            artist: t.artist || 'Unknown artist',
          }))
      : [];
    if (!tracks.length) {
      showToast('No valid tracks found in playlist JSON', 'error');
      return;
    }
    const pl = {
      id: `pl-${Date.now()}`,
      name,
      description: String(parsed.description || 'Imported Budots playlist'),
      tracks,
      createdAt: Date.now(),
    };
    state.playlists.unshift(pl);
    saveUserData();
    renderSidebarLibrary();
    closePlaylistModal();
    navigate('custom-playlist', { id: pl.id });
    showToast(`Imported "${pl.name}" (${tracks.length} songs)`, 'success');
  } catch {
    showToast('Invalid playlist JSON file', 'error');
  }
});

async function exportOfflineMp3(uid) {
  try {
    await OfflineStore.exportTrackFile(uid);
    showToast('Exported .mp3 file to your device', 'success');
  } catch (err) {
    showToast(err.message || 'Export failed', 'error');
  }
}

// Player Bar quick Download & Add-to-Playlist buttons
els.btnPlayerAddPl?.addEventListener('click', () => {
  if (player.currentTrack) openAddToPlaylistModal(player.currentTrack);
});

els.btnPlayerDownload?.addEventListener('click', () => {
  if (!player.currentTrack) return;
  if (state.offlineUids.has(player.currentTrack.uid)) {
    exportOfflineMp3(player.currentTrack.uid);
  } else {
    downloadTrackOffline(player.currentTrack);
  }
});

// ==================== ADD TO PLAYLIST MODAL ====================

function openAddToPlaylistModal(track) {
  if (!track || !els.addToPlaylistModal) return;
  state.addPlTargetTrack = { ...track };

  els.addPlTrackPreview.innerHTML = `
    <img src="${escapeHtml(track.coverSmall || track.cover || '')}" alt="" onerror="this.style.visibility='hidden'" />
    <div style="min-width:0;flex:1;">
      <div style="font-weight:600;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(track.title)}</div>
      <div style="font-size:12px;color:var(--text-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(track.artist)}</div>
    </div>
  `;

  els.quickPlNameInput.value = '';
  renderAddToPlaylistList();
  els.addToPlaylistModal.classList.remove('hidden');
}

function closeAddToPlaylistModal() {
  els.addToPlaylistModal?.classList.add('hidden');
  state.addPlTargetTrack = null;
}

function renderAddToPlaylistList() {
  const track = state.addPlTargetTrack;
  if (!track || !els.addPlList) return;

  if (!state.playlists.length) {
    els.addPlList.innerHTML = `<div class="muted-small" style="text-align:center;padding:12px 6px;">No playlists yet — type a name above to create your first playlist!</div>`;
    return;
  }

  els.addPlList.innerHTML = state.playlists
    .map((pl) => {
      const inPl = pl.tracks.some((t) => t.uid === track.uid);
      return `
        <button type="button" class="add-pl-row ${inPl ? 'in-pl' : ''}" data-toggle-pl-id="${escapeHtml(pl.id)}">
          <div style="min-width:0;">
            <div style="font-weight:600;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(pl.name)}</div>
            <div class="muted-small">${pl.tracks.length} ${pl.tracks.length === 1 ? 'song' : 'songs'}</div>
          </div>
          <span style="font-size:12px;font-weight:600;color:${inPl ? 'var(--accent-green)' : 'var(--text-secondary)'};">
            ${inPl ? '✓ Added' : '+ Add'}
          </span>
        </button>
      `;
    })
    .join('');
}

els.btnCloseAddPl?.addEventListener('click', closeAddToPlaylistModal);
els.addToPlaylistModal?.addEventListener('click', (e) => {
  if (e.target === els.addToPlaylistModal) closeAddToPlaylistModal();
});

els.addPlList?.addEventListener('click', (e) => {
  const row = e.target.closest('[data-toggle-pl-id]');
  if (!row || !state.addPlTargetTrack) return;
  const plId = row.dataset.togglePlId;
  const pl = state.playlists.find((p) => p.id === plId);
  if (!pl) return;

  const exists = pl.tracks.some((t) => t.uid === state.addPlTargetTrack.uid);
  if (exists) {
    removeTrackFromPlaylist(plId, state.addPlTargetTrack.uid);
  } else {
    addTrackToPlaylist(plId, state.addPlTargetTrack);
  }
  renderAddToPlaylistList();
});

els.quickCreatePlForm?.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = els.quickPlNameInput.value.trim();
  if (!name || !state.addPlTargetTrack) return;

  const pl = {
    id: `pl-${Date.now()}`,
    name,
    description: '',
    tracks: [{ ...state.addPlTargetTrack }],
    createdAt: Date.now(),
  };
  state.playlists.unshift(pl);
  saveUserData();
  renderSidebarLibrary();
  els.quickPlNameInput.value = '';
  els.quickPlNameInput.blur();
  renderAddToPlaylistList();
  showToast(`Created "${pl.name}" and added song`, 'success');
});

// ==================== INSTALL APP (PWA + iOS .mobileconfig PROFILE) ====================

const UA = navigator.userAgent || '';
const IS_IOS =
  /iPad|iPhone|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// Chrome/Firefox/Edge/in-app browsers on iOS cannot install configuration profiles
const IS_IOS_NON_SAFARI =
  IS_IOS && /CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|GSA\/|YaBrowser|DuckDuckGo|FBAN|FBAV|Instagram|Line\//.test(UA);
const IS_STANDALONE =
  Boolean(window.matchMedia?.('(display-mode: standalone)').matches) || window.navigator.standalone === true;
const IS_LOCALHOST = ['localhost', '127.0.0.1', '[::1]', ''].includes(window.location.hostname);

// Detected at startup so the profile download can run synchronously inside the tap (iOS needs a user gesture)
let iosProfileServerAvailable = false;
let iosProfileFallbackUrl = '';

function getAppUrl() {
  return window.location.href.split('#')[0].split('?')[0];
}

function buildMobileconfigPlist(appUrl, iconBase64 = '') {
  const xmlSafeUrl = appUrl.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const iconEntry = iconBase64 ? `      <key>Icon</key>\n      <data>${iconBase64}</data>\n` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>FullScreen</key>
      <true/>
${iconEntry}      <key>IsRemovable</key>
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
      <string>${xmlSafeUrl}</string>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>Installs the Budots music app icon onto your iOS Home Screen.</string>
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
</plist>`;
}

function plistToDataUrl(plist) {
  return `data:application/x-apple-aspen-config;base64,${btoa(unescape(encodeURIComponent(plist)))}`;
}

async function prepareIosProfile() {
  // 1) Prefer the Node server endpoint (proper MIME type => iOS Safari opens the profile installer)
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (res.ok && ct.includes('json')) {
      const data = await res.json();
      iosProfileServerAvailable = Boolean(data && data.iosProfile);
    }
  } catch {
    iosProfileServerAvailable = false;
  }
  if (iosProfileServerAvailable) return;

  // 2) Static hosting fallback (Live Server, GitHub Pages...): pre-generate the profile as a data: URL
  let iconBase64 = '';
  try {
    const res = await fetch('./icons/apple-touch-icon.png');
    if (res.ok) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
      iconBase64 = btoa(bin);
    }
  } catch {
    iconBase64 = '';
  }
  iosProfileFallbackUrl = plistToDataUrl(buildMobileconfigPlist(getAppUrl(), iconBase64));
}
prepareIosProfile();

function openInstallModal() {
  if (!els.installModal) return;
  if (IS_STANDALONE) {
    els.btnPwaInstall.textContent = 'Installed';
    els.pwaInstallDesc.textContent = 'Budots is already running as an installed app on this device.';
  } else if (state.deferredInstallPrompt) {
    els.btnPwaInstall.textContent = 'Install Now';
    els.pwaInstallDesc.textContent = 'Ready! Tap Install Now to add Budots to your device.';
  } else if (IS_IOS) {
    els.btnPwaInstall.textContent = 'How to';
    els.pwaInstallDesc.textContent = IS_IOS_NON_SAFARI
      ? 'On iPhone/iPad, open this page in Safari to install Budots.'
      : 'On iPhone/iPad use the iOS Profile or Safari "Add to Home Screen" below.';
  } else {
    els.btnPwaInstall.textContent = 'Install Guide';
    els.pwaInstallDesc.textContent = 'In Chrome/Edge, click the install icon in the address bar or use the browser menu.';
  }
  els.installModal.classList.remove('hidden');
}

function closeInstallModal() {
  els.installModal?.classList.add('hidden');
}

els.btnInstallApp?.addEventListener('click', openInstallModal);
els.btnLoginInstall?.addEventListener('click', openInstallModal);
els.btnCloseInstall?.addEventListener('click', closeInstallModal);
els.installModal?.addEventListener('click', (e) => {
  if (e.target === els.installModal) closeInstallModal();
});

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.deferredInstallPrompt = e;
});

window.addEventListener('appinstalled', () => {
  state.deferredInstallPrompt = null;
  closeInstallModal();
  showToast('Budots installed to your device!', 'success');
});

els.btnPwaInstall?.addEventListener('click', async () => {
  if (IS_STANDALONE) {
    showToast('Budots is already installed', 'success');
    return;
  }
  if (state.deferredInstallPrompt) {
    const promptEvent = state.deferredInstallPrompt;
    state.deferredInstallPrompt = null;
    try {
      promptEvent.prompt();
      const { outcome } = await promptEvent.userChoice;
      if (outcome === 'accepted') closeInstallModal();
    } catch {
      showToast('Install prompt unavailable — use the browser menu → "Install app"');
    }
    return;
  }
  if (IS_IOS) {
    showToast(
      IS_IOS_NON_SAFARI
        ? 'Open this page in Safari, then tap Share → "Add to Home Screen"'
        : 'Tap the Share icon in Safari → "Add to Home Screen" → Add'
    );
    return;
  }
  showToast('Open browser menu → "Install app" or "Add to Home screen"');
});

function downloadIosProfile() {
  if (IS_STANDALONE) {
    showToast('Budots is already installed on this device', 'success');
    return;
  }
  if (IS_IOS_NON_SAFARI) {
    showToast('iOS only installs profiles from Safari — open this page in Safari and tap Download again', 'error');
    return;
  }
  if (IS_IOS && IS_LOCALHOST) {
    showToast("Open Budots with your computer's Wi-Fi IP address (not localhost) on your iPhone", 'error');
    return;
  }

  const appUrl = getAppUrl();
  const doneMsg = IS_IOS
    ? 'Tap "Allow", then open Settings → Profile Downloaded → Install'
    : 'Downloaded Budots.mobileconfig — AirDrop/send it to your iPhone';

  // Navigate synchronously inside the tap — iOS Safari then shows its
  // "This website is trying to download a configuration profile" prompt.
  if (iosProfileServerAvailable) {
    const endpoint = `/api/ios-profile?url=${encodeURIComponent(appUrl)}`;
    if (IS_IOS) {
      window.location.href = endpoint;
    } else {
      const a = document.createElement('a');
      a.href = endpoint;
      a.download = 'Budots.mobileconfig';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    showToast(doneMsg, 'success');
    return;
  }

  const href = iosProfileFallbackUrl || plistToDataUrl(buildMobileconfigPlist(appUrl));
  if (IS_IOS) {
    window.location.href = href;
  } else {
    const a = document.createElement('a');
    a.href = href;
    a.download = 'Budots.mobileconfig';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  showToast(doneMsg, 'success');
}

els.btnDownloadIosProfile?.addEventListener('click', downloadIosProfile);

// Register PWA Service Worker for true offline app shell caching
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

// Network status awareness
window.addEventListener('offline', () => {
  showToast('You are offline — your Offline Downloads are still playable!');
  if (state.currentRoute.name === 'downloads') renderDownloadsView();
});

window.addEventListener('online', () => {
  showToast('Back online', 'success');
  if (state.currentRoute.name === 'downloads') renderDownloadsView();
});

// ==================== STUDIO: LOOP, EQUALIZER, VOLUME, SLEEP TIMER & APPEARANCE ====================

const PREFS_STORAGE_KEY = 'budots_studio_prefs_v1';

const DEFAULT_PREFS = {
  accent: '#1db954',
  surface: 'obsidian',
  density: 'comfortable',
  radius: 'rounded',
  glow: 'soft',
  fontSize: '14px',
  eqPreset: 'flat',
  eqGains: [0, 0, 0, 0, 0],
  bassBoost: false,
  playbackRate: 1,
  loopMode: 'off',
};

const SURFACE_THEMES = {
  obsidian: { black: '#050505', surface: '#0a0c0b', elevated: '#101311', hover: '#171b18' },
  forest: { black: '#030704', surface: '#08120c', elevated: '#0d1b12', hover: '#14261a' },
  midnight: { black: '#05070c', surface: '#0b1019', elevated: '#111826', hover: '#192235' },
  charcoal: { black: '#0a0a0a', surface: '#121212', elevated: '#1a1a1a', hover: '#242424' },
};

function loadStudioPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (raw) return { ...DEFAULT_PREFS, ...JSON.parse(raw) };
  } catch {
    // Ignore storage error
  }
  return { ...DEFAULT_PREFS };
}

let studioPrefs = loadStudioPrefs();

function saveStudioPrefs() {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(studioPrefs));
  } catch {
    // Ignore quota errors
  }
}

function hexToRgb(hex) {
  const clean = String(hex || '#1db954').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const num = parseInt(full, 16);
  if (Number.isNaN(num)) return { r: 29, g: 185, b: 84 };
  return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
}

function lightenHex(hex, amount = 22) {
  const { r, g, b } = hexToRgb(hex);
  const clamp = (v) => Math.max(0, Math.min(255, v));
  return `#${[clamp(r + amount), clamp(g + amount), clamp(b + amount)]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')}`;
}

function applyAppearancePrefs() {
  const root = document.documentElement;
  const accent = studioPrefs.accent || '#1db954';
  const { r, g, b } = hexToRgb(accent);
  root.style.setProperty('--accent-green', accent);
  root.style.setProperty('--accent-green-hover', lightenHex(accent, 18));
  root.style.setProperty('--accent-green-soft', `rgba(${r}, ${g}, ${b}, 0.15)`);

  const surf = SURFACE_THEMES[studioPrefs.surface] || SURFACE_THEMES.obsidian;
  root.style.setProperty('--bg-black', surf.black);
  root.style.setProperty('--bg-surface', surf.surface);
  root.style.setProperty('--bg-elevated', surf.elevated);
  root.style.setProperty('--bg-hover', surf.hover);

  document.body.classList.toggle('density-compact', studioPrefs.density === 'compact');
  document.body.classList.toggle('radius-sharp', studioPrefs.radius === 'sharp');
  document.body.classList.toggle('glow-off', studioPrefs.glow === 'off');
  document.body.classList.toggle('glow-vibrant', studioPrefs.glow === 'vibrant');
  document.body.style.fontSize = studioPrefs.fontSize || '14px';

  if (els.customAccentPicker) els.customAccentPicker.value = accent;
  els.accentSwatchGrid?.querySelectorAll('[data-accent]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.accent.toLowerCase() === accent.toLowerCase());
  });
  els.surfaceThemeGrid?.querySelectorAll('[data-surface]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.surface === studioPrefs.surface);
  });
  els.prefDensityChips?.querySelectorAll('[data-density]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.density === studioPrefs.density);
  });
  els.prefRadiusChips?.querySelectorAll('[data-radius]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.radius === studioPrefs.radius);
  });
  els.prefGlowChips?.querySelectorAll('[data-glow]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.glow === studioPrefs.glow);
  });
  els.prefFontChips?.querySelectorAll('[data-font]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.font === studioPrefs.fontSize);
  });
}

// Loop Mode + A-B Section Loop
function setLoopMode(mode, notify = false) {
  const valid = ['off', 'all', 'one'].includes(mode) ? mode : 'off';
  state.repeat = valid;
  studioPrefs.loopMode = valid;
  saveStudioPrefs();

  els.btnRepeat?.classList.toggle('active', valid !== 'off');
  els.repeatOneBadge?.classList.toggle('hidden', valid !== 'one');
  els.btnFsRepeat?.classList.toggle('active', valid !== 'off');
  els.fsRepeatOneBadge?.classList.toggle('hidden', valid !== 'one');

  const label = valid === 'off' ? 'Loop: Off' : valid === 'all' ? 'Loop: Queue' : 'Loop: Song';
  if (els.btnRepeat) els.btnRepeat.title = label;
  if (els.studioLoopStatus) {
    els.studioLoopStatus.textContent = valid === 'off' ? 'Off' : valid === 'all' ? 'Looping Queue' : 'Looping Song';
  }
  els.studioLoopModes?.querySelectorAll('[data-loop-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.loopMode === valid);
  });

  if (notify) showToast(label, valid !== 'off' ? 'success' : 'default');
}

function updateAbLoopUI(ab) {
  if (!els.studioAbReadout) return;
  if (ab.aMs === null && ab.bMs === null) {
    els.studioAbReadout.textContent = 'Inactive';
  } else if (ab.aMs !== null && ab.bMs === null) {
    els.studioAbReadout.textContent = `A: ${formatMs(ab.aMs)} → Set B`;
  } else {
    els.studioAbReadout.textContent = `${formatMs(ab.aMs)} ↔ ${formatMs(ab.bMs)}`;
  }
}

player.addEventListener('ab-loop', (e) => updateAbLoopUI(e.detail));

// Equalizer & Playback Speed
function applyEqUI() {
  const gains = studioPrefs.eqGains || [0, 0, 0, 0, 0];
  player.setEqGains(gains);
  player.setBassBoost(Boolean(studioPrefs.bassBoost));
  player.setPlaybackRate(studioPrefs.playbackRate || 1);

  gains.forEach((g, i) => {
    const slider = els.eqBandsGrid?.querySelector(`[data-eq-band="${i}"]`);
    const label = els.eqBandsGrid?.querySelector(`[data-eq-val="${i}"]`);
    if (slider) slider.value = String(g);
    if (label) label.textContent = `${g > 0 ? '+' : ''}${g} dB`;
  });

  els.btnBassBoost?.classList.toggle('active', Boolean(studioPrefs.bassBoost));
  els.eqPresetChips?.querySelectorAll('[data-eq-preset]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.eqPreset === studioPrefs.eqPreset);
  });

  const rate = Number(studioPrefs.playbackRate) || 1;
  if (els.studioSpeedVal) els.studioSpeedVal.textContent = `${rate.toFixed(rate % 1 === 0 ? 1 : 2)}×`;
  els.studioSpeedChips?.querySelectorAll('[data-speed]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.speed) === rate);
  });

  updateEqEngineNote();
}

function updateEqEngineNote() {
  if (!els.eqEngineStatus || !els.btnEqSaveOffline) return;
  const eng = player.activeEngine;
  if ((eng === 'offline' || eng === 'stream') && player.currentTrack) {
    els.eqEngineStatus.textContent =
      eng === 'offline'
        ? 'Live 5-Band Web Audio EQ · Offline Background Audio'
        : 'Live 5-Band Web Audio EQ · Full Background Stream';
    els.btnEqSaveOffline.classList.add('hidden');
  } else if (player.currentTrack) {
    els.eqEngineStatus.textContent =
      eng === 'youtube'
        ? 'EQ DSP applies to Offline/Direct audio (YouTube iframe is sandboxed)'
        : 'EQ DSP applies to Offline/Direct audio (SoundCloud iframe is sandboxed)';
    els.btnEqSaveOffline.classList.remove('hidden');
  } else {
    els.eqEngineStatus.textContent = '5-Band Web Audio Equalizer';
    els.btnEqSaveOffline.classList.add('hidden');
  }
}

player.addEventListener('state', updateEqEngineNote);

// Sleep Timer
const sleepState = {
  mode: 'off', // 'off' | 'minutes' | 'track'
  endsAt: 0,
  intervalId: null,
};

function clearSleepTimer(notify = false) {
  if (sleepState.intervalId) clearInterval(sleepState.intervalId);
  sleepState.mode = 'off';
  sleepState.endsAt = 0;
  sleepState.intervalId = null;

  els.sleepTimerBadge?.classList.add('hidden');
  if (els.studioSleepVal) els.studioSleepVal.textContent = 'Off';
  els.studioSleepChips?.querySelectorAll('[data-sleep]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.sleep === '0');
  });
  if (notify) showToast('Sleep timer cancelled');
}

function setSleepTimer(value) {
  if (sleepState.intervalId) clearInterval(sleepState.intervalId);
  sleepState.intervalId = null;

  if (value === '0' || !value) {
    clearSleepTimer(true);
    return;
  }

  els.studioSleepChips?.querySelectorAll('[data-sleep]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.sleep === String(value));
  });

  if (value === 'track') {
    sleepState.mode = 'track';
    if (els.studioSleepVal) els.studioSleepVal.textContent = 'End of Song';
    if (els.sleepTimerBadge) {
      els.sleepTimerBadge.textContent = '1 song';
      els.sleepTimerBadge.classList.remove('hidden');
    }
    showToast('Sleep timer set: pause after current song', 'success');
    return;
  }

  const mins = Number(value);
  if (!Number.isFinite(mins) || mins <= 0) return;

  sleepState.mode = 'minutes';
  sleepState.endsAt = Date.now() + mins * 60 * 1000;

  const tick = () => {
    const remSec = Math.max(0, Math.ceil((sleepState.endsAt - Date.now()) / 1000));
    const formatted = formatTime(remSec);
    if (els.studioSleepVal) els.studioSleepVal.textContent = formatted;
    if (els.sleepTimerBadge) {
      els.sleepTimerBadge.textContent = formatted;
      els.sleepTimerBadge.classList.remove('hidden');
    }
    if (remSec <= 0) {
      clearSleepTimer(false);
      player.pause();
      showToast('Sleep timer ended — playback paused');
    }
  };

  tick();
  sleepState.intervalId = setInterval(tick, 1000);
  showToast(`Sleep timer set for ${mins} minutes`, 'success');
}

// Live Equalizer Visualizer Loop (only animates while Studio Modal is open)
let visualizerRaf = null;
let fakePhase = 0;

function startVisualizerLoop() {
  if (visualizerRaf || !els.eqCanvas) return;
  const ctx = els.eqCanvas.getContext('2d');
  if (!ctx) return;

  const draw = () => {
    if (!els.studioModal || els.studioModal.classList.contains('hidden')) {
      visualizerRaf = null;
      return;
    }

    const w = els.eqCanvas.width;
    const h = els.eqCanvas.height;
    ctx.clearRect(0, 0, w, h);

    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent-green').trim() || '#1db954';
    const realBins = player.getVisualizerData();
    const barCount = 24;
    const gap = 5;
    const barW = (w - gap * (barCount - 1)) / barCount;

    fakePhase += player.isPlaying ? 0.11 : 0.015;

    for (let i = 0; i < barCount; i += 1) {
      let norm = 0.08;
      if (realBins) {
        const binIdx = Math.min(realBins.length - 1, Math.floor((i / barCount) * realBins.length));
        norm = Math.max(0.08, realBins[binIdx] / 255);
      } else if (player.isPlaying) {
        const eqIdx = Math.min(4, Math.floor((i / barCount) * 5));
        const boost = 1 + ((studioPrefs.eqGains?.[eqIdx] || 0) + (studioPrefs.bassBoost && eqIdx === 0 ? 5 : 0)) * 0.03;
        const wave = Math.abs(Math.sin(fakePhase + i * 0.45) * Math.cos(fakePhase * 0.6 + i * 0.18));
        norm = Math.min(0.95, Math.max(0.12, wave * 0.85 * boost));
      }

      const barH = Math.max(4, Math.round(norm * (h - 6)));
      const x = i * (barW + gap);
      const y = h - barH;

      ctx.fillStyle = accent;
      ctx.globalAlpha = player.isPlaying ? 0.85 : 0.3;
      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(x, y, barW, barH, 3);
      } else {
        ctx.rect(x, y, barW, barH);
      }
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    visualizerRaf = requestAnimationFrame(draw);
  };

  visualizerRaf = requestAnimationFrame(draw);
}

function openStudioModal(tab = 'audio') {
  if (!els.studioModal) return;
  els.studioModal.classList.remove('hidden');
  setStudioTab(tab);
  updateEqEngineNote();
  updateVolumeUI({ volume: player.volume, muted: player.muted });
  startVisualizerLoop();
}

function closeStudioModal() {
  els.studioModal?.classList.add('hidden');
  if (visualizerRaf) {
    cancelAnimationFrame(visualizerRaf);
    visualizerRaf = null;
  }
}

function setStudioTab(tab) {
  document.querySelectorAll('[data-studio-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.studioTab === tab);
  });
  document.getElementById('studio-pane-audio')?.classList.toggle('active', tab === 'audio');
  document.getElementById('studio-pane-appearance')?.classList.toggle('active', tab === 'appearance');
}

els.btnOpenStudio?.addEventListener('click', () => openStudioModal('audio'));
els.btnPlayerStudio?.addEventListener('click', () => openStudioModal('audio'));
els.btnCloseStudio?.addEventListener('click', closeStudioModal);
els.studioModal?.addEventListener('click', (e) => {
  if (e.target === els.studioModal) closeStudioModal();
});
document.querySelectorAll('[data-studio-tab]').forEach((btn) => {
  btn.addEventListener('click', () => setStudioTab(btn.dataset.studioTab));
});

// Studio Audio Event Bindings
els.studioVolumeRange?.addEventListener('input', (e) => {
  player.setVolume(Number(e.target.value));
});
els.btnStudioMute?.addEventListener('click', () => player.toggleMute());

els.studioLoopModes?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-loop-mode]');
  if (!btn) return;
  setLoopMode(btn.dataset.loopMode, true);
});

els.btnSetA?.addEventListener('click', () => {
  if (!player.currentTrack) return showToast('Play a song first to set Point A');
  player.setAbPoint('a');
  showToast(`Loop Point A set at ${formatMs(player.abLoop.aMs)}`, 'success');
});
els.btnSetB?.addEventListener('click', () => {
  if (!player.currentTrack) return showToast('Play a song first to set Point B');
  player.setAbPoint('b');
  if (player.abLoop.bMs !== null) {
    showToast(`A-B Loop active: ${formatMs(player.abLoop.aMs)} ↔ ${formatMs(player.abLoop.bMs)}`, 'success');
  } else {
    showToast('Point B must be after Point A');
  }
});
els.btnClearAb?.addEventListener('click', () => {
  player.clearAbLoop(true);
  showToast('Cleared A-B loop');
});

els.eqPresetChips?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-eq-preset]');
  if (!btn) return;
  const key = btn.dataset.eqPreset;
  const preset = EQ_PRESETS[key];
  if (!preset) return;
  studioPrefs.eqPreset = key;
  studioPrefs.eqGains = [...preset.gains];
  saveStudioPrefs();
  applyEqUI();
  showToast(`EQ preset: ${preset.label}`, 'success');
});

els.eqBandsGrid?.addEventListener('input', (e) => {
  const slider = e.target.closest('[data-eq-band]');
  if (!slider) return;
  const idx = Number(slider.dataset.eqBand);
  const val = Number(slider.value);
  studioPrefs.eqPreset = 'custom';
  studioPrefs.eqGains[idx] = val;
  saveStudioPrefs();
  applyEqUI();
});

els.btnBassBoost?.addEventListener('click', () => {
  studioPrefs.bassBoost = !studioPrefs.bassBoost;
  saveStudioPrefs();
  applyEqUI();
  showToast(studioPrefs.bassBoost ? 'Bass Boost ON (+6 dB)' : 'Bass Boost OFF');
});

els.btnEqReset?.addEventListener('click', () => {
  studioPrefs.eqPreset = 'flat';
  studioPrefs.eqGains = [0, 0, 0, 0, 0];
  studioPrefs.bassBoost = false;
  saveStudioPrefs();
  applyEqUI();
  showToast('Equalizer reset to Flat');
});

els.btnEqSaveOffline?.addEventListener('click', () => {
  if (player.currentTrack) {
    downloadTrackOffline(player.currentTrack);
  }
});

els.studioSpeedChips?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-speed]');
  if (!btn) return;
  studioPrefs.playbackRate = Number(btn.dataset.speed);
  saveStudioPrefs();
  applyEqUI();
  showToast(`Playback speed: ${studioPrefs.playbackRate}×`);
});

els.studioSleepChips?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-sleep]');
  if (!btn) return;
  setSleepTimer(btn.dataset.sleep);
});

// Studio Appearance Event Bindings
els.accentSwatchGrid?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-accent]');
  if (!btn) return;
  studioPrefs.accent = btn.dataset.accent;
  saveStudioPrefs();
  applyAppearancePrefs();
});

els.customAccentPicker?.addEventListener('input', (e) => {
  studioPrefs.accent = e.target.value;
  saveStudioPrefs();
  applyAppearancePrefs();
});

els.surfaceThemeGrid?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-surface]');
  if (!btn) return;
  studioPrefs.surface = btn.dataset.surface;
  saveStudioPrefs();
  applyAppearancePrefs();
});

els.prefDensityChips?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-density]');
  if (!btn) return;
  studioPrefs.density = btn.dataset.density;
  saveStudioPrefs();
  applyAppearancePrefs();
});

els.prefRadiusChips?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-radius]');
  if (!btn) return;
  studioPrefs.radius = btn.dataset.radius;
  saveStudioPrefs();
  applyAppearancePrefs();
});

els.prefGlowChips?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-glow]');
  if (!btn) return;
  studioPrefs.glow = btn.dataset.glow;
  saveStudioPrefs();
  applyAppearancePrefs();
});

els.prefFontChips?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-font]');
  if (!btn) return;
  studioPrefs.fontSize = btn.dataset.font;
  saveStudioPrefs();
  applyAppearancePrefs();
});

els.btnResetAppearance?.addEventListener('click', () => {
  studioPrefs = {
    ...studioPrefs,
    accent: DEFAULT_PREFS.accent,
    surface: DEFAULT_PREFS.surface,
    density: DEFAULT_PREFS.density,
    radius: DEFAULT_PREFS.radius,
    glow: DEFAULT_PREFS.glow,
    fontSize: DEFAULT_PREFS.fontSize,
  };
  saveStudioPrefs();
  applyAppearancePrefs();
  showToast('Appearance reset to default Black & Green', 'success');
});

// Apply saved appearance, loop mode & EQ immediately on load
applyAppearancePrefs();
applyEqUI();
setLoopMode(studioPrefs.loopMode || 'off', false);

// ==================== AUTHENTICATION & BOOTSTRAP ====================

let appBootstrapped = false;

function getSavedAuthUser() {
  try {
    return localStorage.getItem(AUTH_STORAGE_KEY) || sessionStorage.getItem(AUTH_STORAGE_KEY);
  } catch {
    return null;
  }
}

function enterBudotsApp(username) {
  const displayName = username || AUTH_CREDENTIALS.username;
  if (els.topbarUsername) els.topbarUsername.textContent = displayName;
  if (els.mobileSidebarUser) els.mobileSidebarUser.textContent = displayName;
  if (els.userAvatarLetter) els.userAvatarLetter.textContent = displayName.charAt(0).toUpperCase();

  els.loginScreen.classList.add('hidden');
  els.appShell.classList.remove('hidden');

  if (!appBootstrapped) {
    appBootstrapped = true;
    updateVolumeUI({ volume: player.volume, muted: player.muted });
    refreshOfflineTracks().then(() => {
      if (!navigator.onLine && state.offlineTracks.length) {
        navigate('downloads');
      }
    });
    renderSidebarLibrary();
    navigate(navigator.onLine ? 'home' : 'downloads');
  }
}

function logoutBudotsApp() {
  player.pause();
  closeFullScreenPlayer();
  setRightPanel(false);
  closeMobileSidebar();
  try {
    localStorage.removeItem(AUTH_STORAGE_KEY);
    sessionStorage.removeItem(AUTH_STORAGE_KEY);
  } catch {
    // Ignore storage error
  }
  els.appShell.classList.add('hidden');
  els.loginScreen.classList.remove('hidden');
  els.loginError.classList.add('d-none');
  els.loginPassword.value = '';
  els.loginUsername.focus();
  showToast('Signed out of BUDOTS');
}

els.btnTogglePassword?.addEventListener('click', () => {
  const isPass = els.loginPassword.type === 'password';
  els.loginPassword.type = isPass ? 'text' : 'password';
  els.eyeOpen.classList.toggle('hidden', isPass);
  els.eyeClosed.classList.toggle('hidden', !isPass);
});

els.loginForm?.addEventListener('submit', (e) => {
  e.preventDefault();
  const userVal = els.loginUsername.value.trim();
  const passVal = els.loginPassword.value;

  if (userVal === AUTH_CREDENTIALS.username && passVal === AUTH_CREDENTIALS.password) {
    els.loginError.classList.add('d-none');
    try {
      if (els.loginRemember?.checked) {
        localStorage.setItem(AUTH_STORAGE_KEY, userVal);
        sessionStorage.removeItem(AUTH_STORAGE_KEY);
      } else {
        sessionStorage.setItem(AUTH_STORAGE_KEY, userVal);
        localStorage.removeItem(AUTH_STORAGE_KEY);
      }
    } catch {
      // Ignore storage error
    }
    enterBudotsApp(userVal);
    showToast(`Welcome to BUDOTS, ${userVal}!`, 'success');
  } else {
    els.loginError.textContent = 'Invalid username or password. Please check your credentials.';
    els.loginError.classList.remove('d-none');
    els.loginCard?.classList.remove('shake');
    void els.loginCard?.offsetWidth;
    els.loginCard?.classList.add('shake');
    els.loginPassword.select();
  }
});

els.btnLogout?.addEventListener('click', logoutBudotsApp);
els.btnMobileLogout?.addEventListener('click', logoutBudotsApp);

// ==================== FULL-SCREEN NOW PLAYING SHEET & SYNCED LYRICS ====================

const fsLyricsState = {
  trackUid: null,
  lines: [], // [{ timeMs: number | null, text: string }]
  plainText: '',
  activeIndex: -1,
};

function parseLrcLyrics(lrc) {
  if (!lrc) return [];
  const out = [];
  const lines = String(lrc).split(/\r?\n/);
  for (const raw of lines) {
    const matches = [...raw.matchAll(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g)];
    const text = raw.replace(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g, '').trim();
    if (!matches.length) continue;
    for (const m of matches) {
      const min = Number(m[1]) || 0;
      const sec = Number(m[2]) || 0;
      const fracStr = (m[3] || '0').padEnd(3, '0').slice(0, 3);
      const ms = (min * 60 + sec) * 1000 + Number(fracStr);
      out.push({ timeMs: ms, text: text || '♪' });
    }
  }
  out.sort((a, b) => a.timeMs - b.timeMs);
  return out;
}

async function loadLyricsForTrack(track) {
  if (!track || !els.fsLyricsBody) return;
  if (fsLyricsState.trackUid === track.uid) return;

  fsLyricsState.trackUid = track.uid;
  fsLyricsState.lines = [];
  fsLyricsState.plainText = '';
  fsLyricsState.activeIndex = -1;
  els.fsLyricsBody.innerHTML = `<p class="fs-lyrics-empty">Loading lyrics...</p>`;

  try {
    const res = await LyricsAPI.getForTrack(track);
    if (fsLyricsState.trackUid !== track.uid) return;

    if (res?.syncedLyrics) {
      const parsed = parseLrcLyrics(res.syncedLyrics);
      if (parsed.length) {
        fsLyricsState.lines = parsed;
        fsLyricsState.plainText = parsed.map((l) => l.text).join('\n');
        renderFsLyrics();
        syncActiveLyricLine(player.positionMs || 0);
        return;
      }
    }

    if (res?.plainLyrics) {
      const plainLines = String(res.plainLyrics)
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      fsLyricsState.lines = plainLines.map((text) => ({ timeMs: null, text }));
      fsLyricsState.plainText = res.plainLyrics;
      renderFsLyrics();
      return;
    }

    els.fsLyricsBody.innerHTML = `<p class="fs-lyrics-empty">Lyrics aren't available for this track yet.</p>`;
  } catch {
    if (fsLyricsState.trackUid !== track.uid) return;
    els.fsLyricsBody.innerHTML = `<p class="fs-lyrics-empty">Could not load lyrics right now.</p>`;
  }
}

function renderFsLyrics() {
  if (!els.fsLyricsBody) return;
  if (!fsLyricsState.lines.length) {
    els.fsLyricsBody.innerHTML = `<p class="fs-lyrics-empty">Lyrics aren't available for this track yet.</p>`;
    return;
  }
  els.fsLyricsBody.innerHTML = fsLyricsState.lines
    .map(
      (line, idx) =>
        `<div class="fs-lyric-line" data-lyric-idx="${idx}" ${line.timeMs !== null ? `data-lyric-ms="${line.timeMs}"` : ''}>${escapeHtml(line.text)}</div>`
    )
    .join('');
}

function syncActiveLyricLine(positionMs) {
  if (!els.fsLyricsBody || !fsLyricsState.lines.length) return;
  if (fsLyricsState.lines[0].timeMs === null) return; // Unsynced plain lyrics

  let activeIdx = -1;
  for (let i = 0; i < fsLyricsState.lines.length; i += 1) {
    if (fsLyricsState.lines[i].timeMs <= positionMs + 250) {
      activeIdx = i;
    } else {
      break;
    }
  }
  if (activeIdx === fsLyricsState.activeIndex) return;
  fsLyricsState.activeIndex = activeIdx;

  const nodes = els.fsLyricsBody.querySelectorAll('.fs-lyric-line');
  nodes.forEach((node, idx) => {
    node.classList.toggle('active', idx === activeIdx);
    node.classList.toggle('past', activeIdx >= 0 && idx < activeIdx);
  });

  if (activeIdx >= 0 && nodes[activeIdx] && els.fsPlayer && !els.fsPlayer.classList.contains('hidden')) {
    // Scroll only inside #fs-lyrics-body so the outer Now Playing sheet never jumps away from the header/art
    const body = els.fsLyricsBody;
    const lineEl = nodes[activeIdx];
    const targetTop = lineEl.offsetTop - body.clientHeight / 2 + lineEl.clientHeight / 2;
    body.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
  }
}

function openFullScreenPlayer() {
  if (!els.fsPlayer || !player.currentTrack) return;
  closeMobileSidebar();
  setRightPanel(false);
  els.fsLyricsCard?.classList.remove('expanded');
  els.fsPlayer.classList.remove('hidden');
  els.fsPlayer.scrollTop = 0;
  syncFullScreenPlayerUI(player.getState());
  loadLyricsForTrack(player.currentTrack);
}

function closeFullScreenPlayer() {
  if (!els.fsPlayer) return;
  els.fsLyricsCard?.classList.remove('expanded');
  els.fsPlayer.classList.add('hidden');
}

function syncFullScreenPlayerUI(pState) {
  if (!els.fsPlayer) return;
  const { track, activeEngine, isPlaying, isLoading, durationMs } = pState;

  // Play/pause/spinner
  const playIcon = els.btnFsPlayPause?.querySelector('.icon-play');
  const pauseIcon = els.btnFsPlayPause?.querySelector('.icon-pause');
  playIcon?.classList.toggle('hidden', isLoading || isPlaying);
  pauseIcon?.classList.toggle('hidden', isLoading || !isPlaying);
  els.fsPlaySpinner?.classList.toggle('hidden', !isLoading);

  // Shuffle & Repeat sync
  els.btnFsShuffle?.classList.toggle('active', Boolean(state.shuffle));
  els.btnFsRepeat?.classList.toggle('active', state.repeat !== 'off');
  els.fsRepeatOneBadge?.classList.toggle('hidden', state.repeat !== 'one');

  if (!track) return;

  if (els.fsContextTitle) {
    els.fsContextTitle.textContent = state.playbackContextLabel || track.album || 'Budots';
  }
  if (els.fsTitle) els.fsTitle.textContent = track.title;
  if (els.fsArtist) els.fsArtist.textContent = track.artist;

  // Album Artwork
  const artSrc = track.cover || track.coverSmall || '';
  if (artSrc) {
    els.fsArt.src = artSrc;
    els.fsArt.classList.remove('hidden');
    els.fsArtEmpty.classList.add('hidden');
  } else {
    els.fsArt.classList.add('hidden');
    els.fsArtEmpty.classList.remove('hidden');
  }

  // Liked check icon (green circle check when saved, matching Spotify)
  const liked = isTrackLiked(track.uid);
  els.btnFsLike?.querySelector('.fs-like-outline')?.classList.toggle('hidden', liked);
  els.btnFsLike?.querySelector('.fs-like-check')?.classList.toggle('hidden', !liked);
  if (els.btnFsLike) {
    els.btnFsLike.title = liked ? 'Remove from Liked Songs' : 'Save to Liked Songs';
  }

  // Offline Download icon state
  if (els.btnFsDownload) {
    const isOff = state.offlineUids.has(track.uid);
    const isDl = state.downloadingUids.has(track.uid);
    els.btnFsDownload.classList.toggle('downloaded', isOff);
    els.btnFsDownload.classList.toggle('downloading', isDl);
    els.btnFsDownload.title = isOff ? 'Saved Offline (tap to export MP3)' : 'Download for Offline';
  }

  // Active engine label (green device pill)
  if (els.fsDeviceLabel) {
    if (activeEngine === 'offline') els.fsDeviceLabel.textContent = 'Offline Storage · Background Ready';
    else if (activeEngine === 'stream') els.fsDeviceLabel.textContent = 'Full Audio · Background Ready';
    else if (activeEngine === 'youtube') els.fsDeviceLabel.textContent = 'YouTube IFrame Fallback';
    else if (activeEngine === 'soundcloud') els.fsDeviceLabel.textContent = 'SoundCloud Widget';
    else els.fsDeviceLabel.textContent = 'Deezer 30s Preview';
  }

  // Remaining time initial sync
  const dur = durationMs || (track.durationSec || 0) * 1000;
  if (dur > 0 && els.fsTimeRemaining && player.positionMs === 0) {
    els.fsTimeRemaining.textContent = `-${formatMs(dur)}`;
  }

  // Fetch lyrics if the full-screen sheet is open and track changed
  if (!els.fsPlayer.classList.contains('hidden') && fsLyricsState.trackUid !== track.uid) {
    loadLyricsForTrack(track);
  }
}

// Full-Screen Player Event Bindings
els.btnFsClose?.addEventListener('click', closeFullScreenPlayer);

els.btnFsMore?.addEventListener('click', (e) => {
  if (!player.currentTrack) return;
  const customPlId = state.currentRoute.name === 'custom-playlist' ? state.currentRoute.params.id : null;
  openTrackContextMenu(e, player.currentTrack, customPlId);
});

els.fsArtist?.addEventListener('click', () => {
  if (player.currentTrack?.artistId) {
    closeFullScreenPlayer();
    navigate('artist', { id: player.currentTrack.artistId });
  }
});

els.btnFsAddPl?.addEventListener('click', () => {
  if (player.currentTrack) openAddToPlaylistModal(player.currentTrack);
});

els.btnFsLike?.addEventListener('click', () => {
  if (player.currentTrack) toggleLikeTrack(player.currentTrack);
});

els.btnFsPlayPause?.addEventListener('click', () => player.togglePlay());
els.btnFsNext?.addEventListener('click', () => playNextTrack(false));
els.btnFsPrev?.addEventListener('click', () => playPrevTrack());

els.btnFsShuffle?.addEventListener('click', () => {
  state.shuffle = !state.shuffle;
  els.btnShuffle?.classList.toggle('active', state.shuffle);
  els.btnFsShuffle?.classList.toggle('active', state.shuffle);
  showToast(state.shuffle ? 'Shuffle on' : 'Shuffle off');
});

els.btnFsRepeat?.addEventListener('click', () => {
  const order = ['off', 'all', 'one'];
  setLoopMode(order[(order.indexOf(state.repeat) + 1) % order.length], true);
});

els.btnFsDevice?.addEventListener('click', openStudioModal);

els.btnFsDownload?.addEventListener('click', () => {
  if (!player.currentTrack) return;
  if (state.offlineUids.has(player.currentTrack.uid)) {
    exportOfflineMp3(player.currentTrack.uid);
  } else {
    downloadTrackOffline(player.currentTrack);
  }
});

els.btnFsShare?.addEventListener('click', async () => {
  const track = player.currentTrack;
  if (!track) return;
  const shareUrl =
    player.activeYouTubeUrl || player.activeSoundCloudUrl || window.location.href;
  const shareText = `${track.title} — ${track.artist}`;
  try {
    if (navigator.share) {
      await navigator.share({ title: track.title, text: shareText, url: shareUrl });
      return;
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(`${shareText}\n${shareUrl}`);
      showToast('Copied track link to clipboard', 'success');
      return;
    }
  } catch {
    // User cancelled share sheet
    return;
  }
  showToast(shareText);
});

els.btnFsQueue?.addEventListener('click', () => {
  closeFullScreenPlayer();
  setRightPanel(true, 'queue');
});

els.btnFsLyricsExpand?.addEventListener('click', () => {
  els.fsLyricsCard?.classList.toggle('expanded');
});

els.btnFsLyricsCopy?.addEventListener('click', async () => {
  if (!fsLyricsState.plainText) {
    showToast('No lyrics to share');
    return;
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(fsLyricsState.plainText);
      showToast('Copied lyrics to clipboard', 'success');
    }
  } catch {
    showToast('Could not copy lyrics', 'error');
  }
});

// Tap a synced lyric line to seek straight to that timestamp
els.fsLyricsBody?.addEventListener('click', (e) => {
  const line = e.target.closest('[data-lyric-ms]');
  if (!line || !player.durationMs) return;
  const targetMs = Number(line.dataset.lyricMs);
  if (Number.isFinite(targetMs)) {
    player.seekToFraction(targetMs / player.durationMs);
  }
});

// Bind Full-Screen Scrubber Slider
if (els.fsProgressSlider) {
  bindSlider(els.fsProgressSlider, {
    onDragStart: () => player.setSeeking(true),
    onChange: (frac) => {
      const dur = player.durationMs || 0;
      updateProgressUI({
        positionMs: Math.round(frac * dur),
        durationMs: dur,
        loadedProgress: player.loadedProgress,
      });
    },
    onDragEnd: (frac) => {
      player.setSeeking(false);
      player.seekToFraction(frac);
    },
  });
}

// Swipe down on header or artwork to minimize on touch screens
let fsTouchStartY = null;
[els.fsDragHandle, els.fsArtWrap].forEach((target) => {
  target?.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length === 1 && els.fsPlayer.scrollTop <= 2) {
        fsTouchStartY = e.touches[0].clientY;
      }
    },
    { passive: true }
  );
  target?.addEventListener(
    'touchend',
    (e) => {
      if (fsTouchStartY === null || !e.changedTouches[0]) return;
      const dy = e.changedTouches[0].clientY - fsTouchStartY;
      fsTouchStartY = null;
      if (dy > 85) closeFullScreenPlayer();
    },
    { passive: true }
  );
});

// Check existing session on load
const activeUser = getSavedAuthUser();
if (activeUser === AUTH_CREDENTIALS.username) {
  enterBudotsApp(activeUser);
} else {
  els.appShell.classList.add('hidden');
  els.loginScreen.classList.remove('hidden');
  els.loginUsername?.focus();
}
