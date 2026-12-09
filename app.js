/**
 * Folio — Main Application Controller & IndexedDB Store
 * Zero-build ES6 module powering Home Library, Study Session, FSRS-4.5 scheduling,
 * IndexedDB offline persistence, and GitHub sync.
 */

import { State, Rating, createEmptyCard, normalizeCardState, scheduleCard } from './fsrs.js';
import {
  parseApkg,
  sanitizeCardHtml,
  createStarterDeckData,
} from './anki-parser.js';
import {
  normalizeGitHubConfig,
  loadGitHubConfig,
  saveGitHubConfig,
  clearGitHubConfig,
  isGitHubConfigured,
  testGitHubConnection,
  listRepoDecks,
  downloadRepoDeck,
  uploadApkgToRepo,
  fetchRemoteProgress,
  pushProgressToRepo,
  mergeProgressPayloads,
  sanitizeApkgFilename,
} from './github-sync.js';
import {
  extractCardTextPair,
  isCardStudied,
  buildLatestRatingMap,
  isCardWeak,
  buildSubjectBuckets,
  computeQuizPoolSummary,
  generateMcqQuiz,
} from './quiz-engine.js';
import {
  DEFAULT_REMINDER_SETTINGS,
  normalizeReminderSettings,
  getSlotKey,
  getReminderWindow,
  formatReminderDate,
  formatSlotMinute,
  buildReminderIcs,
} from './reminders.js';

// ============================================================================
// 1. IndexedDB Offline Storage Wrapper
// ============================================================================

const DB_NAME = 'folio_anki_db';
const DB_VERSION = 2;
const SYNC_POLICY_STORAGE_KEY = 'folio_sync_policy';
const REMINDER_LAST_SLOT_KEY = 'folio_last_reminder_slot';

class FolioDB {
  constructor() {
    /** @type {IDBDatabase | null} */
    this.db = null;
  }

  async open() {
    if (this.db) return this.db;
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('decks')) {
          db.createObjectStore('decks', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('cards')) {
          const cardsStore = db.createObjectStore('cards', { keyPath: 'id' });
          cardsStore.createIndex('by_deck', 'deckId', { unique: false });
        }
        if (!db.objectStoreNames.contains('media')) {
          const mediaStore = db.createObjectStore('media', { keyPath: 'key' });
          mediaStore.createIndex('by_deck', 'deckId', { unique: false });
        }
        if (!db.objectStoreNames.contains('progress')) {
          db.createObjectStore('progress', { keyPath: 'cardId' });
        }
        if (!db.objectStoreNames.contains('reviewLogs')) {
          const logsStore = db.createObjectStore('reviewLogs', { keyPath: 'id' });
          logsStore.createIndex('by_review', 'review', { unique: false });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('pendingUploads')) {
          db.createObjectStore('pendingUploads', { keyPath: 'name' });
        }
      };
      req.onsuccess = () => {
        this.db = req.result;
        resolve(this.db);
      };
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB.'));
    });
  }

  async getAll(storeName) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async get(storeName, key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  }

  async getByIndex(storeName, indexName, key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).index(indexName).getAll(key);
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async put(storeName, value) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async putMany(storeName, items) {
    if (!items || items.length === 0) return;
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      for (const item of items) {
        store.put(item);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async delete(storeName, key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async deleteDeckCascade(deckId) {
    const db = await this.open();
    const cards = await this.getByIndex('cards', 'by_deck', deckId);
    const media = await this.getByIndex('media', 'by_deck', deckId);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['decks', 'cards', 'media'], 'readwrite');
      tx.objectStore('decks').delete(deckId);
      const cardStore = tx.objectStore('cards');
      for (const c of cards) cardStore.delete(c.id);
      const mediaStore = tx.objectStore('media');
      for (const m of media) mediaStore.delete(m.key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async getMeta(key, fallback = null) {
    const row = await this.get('meta', key);
    return row ? row.value : fallback;
  }

  async setMeta(key, value) {
    return this.put('meta', { key, value });
  }
}

const db = new FolioDB();

// ============================================================================
// 2. Application State
// ============================================================================

const LEARN_AHEAD_MS = 20 * 60 * 1000; // 20 min Anki-style learn-ahead window

const DEFAULT_SECTIONS = [
  { id: 'bangla', name: 'Bangla', builtin: true },
  { id: 'english', name: 'English', builtin: true },
  { id: 'gk', name: 'GK', builtin: true },
  { id: 'math', name: 'Math', builtin: true },
];

const RESERVED_SECTION_NAMES = new Set([
  'all',
  'all decks',
  'recent activity',
  'recent-activity',
  'quiz',
  'others',
  'unassigned',
]);

const appState = {
  view: 'home', // 'home' | 'quiz' | 'study'
  activeSection: 'recent-activity', // 'recent-activity' | sectionId | 'quiz'
  activityRange: 7, // 7 | 14 | 30
  selectedChartDay: null,
  theme: document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark',
  decks: [],
  allCards: [],
  cardsByDeck: new Map(),
  progressMap: new Map(), // cardId -> FSRS state
  reviewLogs: [],
  dailyNewCounts: {}, // { 'YYYY-MM-DD': { [deckId]: number } }
  dailyReviews: {}, // { 'YYYY-MM-DD': number }
  syncedRepoFiles: {}, // { [filename]: sha }
  pendingUploadNames: [], // filenames queued in IndexedDB pendingUploads for Wi-Fi
  hasUnsyncedProgress: false,
  remoteProgressEtag: null,
  deferredDecksOnCellular: false,
  lastSyncedAt: null,
  lastSyncAttemptMs: 0,
  syncStatus: 'offline', // 'offline' | 'idle' | 'syncing' | 'synced' | 'error'
  syncPolicy: loadSyncPolicy(), // 'auto' | 'wifi-only' | 'always-full'
  deferredInstallPrompt: null,
  isStandalonePWA: false,
  isIOSDevice: false,
  debouncedSyncTimer: null,
  reminderTimer: null,
  settings: {
    dailyNewLimit: 50,
    perDeckLimits: {},
    sections: DEFAULT_SECTIONS.map((s) => ({ ...s })),
    deckMeta: {}, // { [deckId]: { name?: string, sectionId?: string } }
    flaggedCards: {}, // { [cardId]: { flagged: boolean, updatedAt: string } }
    reminders: { ...DEFAULT_REMINDER_SETTINGS },
    swipeEnabled: true,
    autoPlayAudio: true,
    updatedAt: new Date(0).toISOString(),
  },
  githubConfig: loadGitHubConfig(),

  // Study Session state (supports standard deck queue OR custom filtered Flagged/Weak queue)
  session: {
    deckId: null,
    customTitle: null,
    customQueue: null, // Card[] | null
    extraNewAllowance: 0,
    currentCard: null,
    revealed: false,
    projections: null,
    reviewedThisSession: 0,
    initialQueueSize: 0,
    undoStack: [],
    activeBlobUrls: [],
    activeAudio: null,
    currentSideAudioUrls: [],
  },

  // Quiz Mode state
  quiz: {
    scope: 'full-review', // 'full-review' | sectionId | 'others'
    pool: 'studied', // 'studied' | 'weak' | 'flagged' | 'all'
    countPerSubject: 10, // 5 | 10 | 15 | 20 | 'all'
    active: false,
    finished: false,
    questions: [],
    index: 0,
    answered: false,
    correctCount: 0,
    missed: [],
    subjectStats: {},
    startedAtMs: 0,
    activeBlobUrls: [],
  },

  // Offline Card Search & Bookmark Browser state
  search: {
    query: '',
    filter: 'all', // 'all' | 'flagged' | 'weak'
    section: 'all',
    matchedCards: [],
  },

  // Deck & Section modal state
  activeDeckModalId: null,
  confirmResetPending: false,
  confirmDeletePending: false,
  confirmDeleteSectionId: null,
};

// ============================================================================
// 3. DOM References
// ============================================================================

const dom = {
  topbar: document.getElementById('app-topbar'),
  viewHome: document.getElementById('view-home'),
  homeActivityOverview: document.getElementById('home-activity-overview'),
  homeActivityDetails: document.getElementById('home-activity-details'),
  viewQuiz: document.getElementById('view-quiz'),
  viewStudy: document.getElementById('view-study'),

  // Topbar & Offline Banner
  btnBrandHome: document.getElementById('btn-brand-home'),
  sectionNavDesktop: document.getElementById('section-nav-desktop'),
  sectionNavMobile: document.getElementById('section-nav-mobile'),
  btnInstallHeader: document.getElementById('btn-install-header'),
  btnOpenSearch: document.getElementById('btn-open-search'),
  btnSyncHeader: document.getElementById('btn-sync-header'),
  syncStatusLabel: document.getElementById('sync-status-label'),
  btnThemeToggle: document.getElementById('btn-theme-toggle'),
  iconThemeSun: document.getElementById('icon-theme-sun'),
  iconThemeMoon: document.getElementById('icon-theme-moon'),
  btnOpenSettings: document.getElementById('btn-open-settings'),
  offlineBanner: document.getElementById('offline-banner'),
  offlineBannerText: document.getElementById('offline-banner-text'),
  reminderBanner: document.getElementById('reminder-banner'),
  reminderBannerText: document.getElementById('reminder-banner-text'),
  btnReminderBannerStudy: document.getElementById('btn-reminder-banner-study'),
  btnReminderBannerQuiz: document.getElementById('btn-reminder-banner-quiz'),
  btnReminderBannerDismiss: document.getElementById('btn-reminder-banner-dismiss'),

  // Home
  decksHeading: document.getElementById('decks-heading'),
  decksSummaryMeta: document.getElementById('decks-summary-meta'),
  btnQuizSection: document.getElementById('btn-quiz-section'),
  apkgFileInput: document.getElementById('apkg-file-input'),
  btnUploadApkg: document.getElementById('btn-upload-apkg'),
  importProgressBar: document.getElementById('import-progress-bar'),
  importProgressText: document.getElementById('import-progress-text'),
  importProgressPct: document.getElementById('import-progress-pct'),
  importProgressFill: document.getElementById('import-progress-fill'),
  deckList: document.getElementById('deck-list'),
  deckEmptyState: document.getElementById('deck-empty-state'),
  deckEmptyTitle: document.getElementById('deck-empty-title'),
  deckEmptyBody: document.getElementById('deck-empty-body'),
  btnEmptyUpload: document.getElementById('btn-empty-upload'),
  btnEmptyViewAll: document.getElementById('btn-empty-view-all'),
  btnEmptyStarter: document.getElementById('btn-empty-starter'),
  dropzone: document.getElementById('dropzone'),
  dropzoneLabel: document.getElementById('dropzone-label'),

  // Recent Activity View
  activitySubtitle: document.getElementById('activity-subtitle'),
  activityTotalPeriod: document.getElementById('activity-total-period'),
  activityTotalLabel: document.getElementById('activity-total-label'),
  activityDailyAvg: document.getElementById('activity-daily-avg'),
  activityRetentionRate: document.getElementById('activity-retention-rate'),
  activityStreak: document.getElementById('activity-streak'),
  activityChartDetail: document.getElementById('activity-chart-detail'),
  activityChartContainer: document.getElementById('activity-chart-container'),
  activityBySection: document.getElementById('activity-by-section'),
  activityRatingBreakdown: document.getElementById('activity-rating-breakdown'),
  activityRecentList: document.getElementById('activity-recent-list'),

  // Home Aside
  statStudiedToday: document.getElementById('stat-studied-today'),
  statStreakDays: document.getElementById('stat-streak-days'),
  statDailyQuota: document.getElementById('stat-daily-quota'),
  asideSyncState: document.getElementById('aside-sync-state'),
  asideRepoInfo: document.getElementById('aside-repo-info'),
  asideNetworkHint: document.getElementById('aside-network-hint'),
  btnAsideConnect: document.getElementById('btn-aside-connect'),
  btnAsideSync: document.getElementById('btn-aside-sync'),
  btnAsideSyncFull: document.getElementById('btn-aside-sync-full'),
  asideInstallBlock: document.getElementById('aside-install-block'),
  asideInstallNote: document.getElementById('aside-install-note'),
  btnAsideInstall: document.getElementById('btn-aside-install'),
  asideRevisionMeta: document.getElementById('aside-revision-meta'),
  btnAsideFlagged: document.getElementById('btn-aside-flagged'),
  btnAsideWeak: document.getElementById('btn-aside-weak'),
  btnAsideSearch: document.getElementById('btn-aside-search'),

  // Quiz Mode
  quizHeaderBlock: document.getElementById('quiz-header-block'),
  quizSubtitle: document.getElementById('quiz-subtitle'),
  quizScopeTabs: document.getElementById('quiz-scope-tabs'),
  quizSetup: document.getElementById('quiz-setup'),
  quizCountLabel: document.getElementById('quiz-count-label'),
  quizCountGroup: document.getElementById('quiz-count-group'),
  quizSetupNote: document.getElementById('quiz-setup-note'),
  btnStartQuiz: document.getElementById('btn-start-quiz'),
  btnQuizStudyDrill: document.getElementById('btn-quiz-study-drill'),
  btnQuizSwitchAll: document.getElementById('btn-quiz-switch-all'),
  quizPoolHeading: document.getElementById('quiz-pool-heading'),
  quizPoolList: document.getElementById('quiz-pool-list'),
  quizStage: document.getElementById('quiz-stage'),
  quizProgressFill: document.getElementById('quiz-progress-fill'),
  btnQuizQuit: document.getElementById('btn-quiz-quit'),
  quizCounter: document.getElementById('quiz-counter'),
  quizQuestionSubject: document.getElementById('quiz-question-subject'),
  quizLiveScore: document.getElementById('quiz-live-score'),
  btnQuizFlag: document.getElementById('btn-quiz-flag'),
  quizQuestionDeck: document.getElementById('quiz-question-deck'),
  quizQuestionPrompt: document.getElementById('quiz-question-prompt'),
  quizOptions: document.getElementById('quiz-options'),
  quizFeedback: document.getElementById('quiz-feedback'),
  quizFeedbackStatus: document.getElementById('quiz-feedback-status'),
  quizFeedbackAnswer: document.getElementById('quiz-feedback-answer'),
  btnQuizNext: document.getElementById('btn-quiz-next'),
  quizNextLabel: document.getElementById('quiz-next-label'),
  quizResults: document.getElementById('quiz-results'),
  quizResultsSummary: document.getElementById('quiz-results-summary'),
  quizFinalScore: document.getElementById('quiz-final-score'),
  quizFinalPct: document.getElementById('quiz-final-pct'),
  quizFinalTime: document.getElementById('quiz-final-time'),
  btnQuizRetryMissed: document.getElementById('btn-quiz-retry-missed'),
  btnQuizFlagMissed: document.getElementById('btn-quiz-flag-missed'),
  btnQuizNew: document.getElementById('btn-quiz-new'),
  quizSubjectScoresWrap: document.getElementById('quiz-subject-scores-wrap'),
  quizSubjectScores: document.getElementById('quiz-subject-scores'),
  quizMissedWrap: document.getElementById('quiz-missed-wrap'),
  quizMissedList: document.getElementById('quiz-missed-list'),

  // Study
  studyProgressFill: document.getElementById('study-progress-fill'),
  btnStudyBack: document.getElementById('btn-study-back'),
  studyDeckName: document.getElementById('study-deck-name'),
  countNew: document.getElementById('count-new'),
  countLearning: document.getElementById('count-learning'),
  countReview: document.getElementById('count-review'),
  btnStudyFlag: document.getElementById('btn-study-flag'),
  btnStudyUndo: document.getElementById('btn-study-undo'),
  flashcard: document.getElementById('flashcard'),
  swipeLeft: document.getElementById('swipe-indicator-left'),
  swipeRight: document.getElementById('swipe-indicator-right'),
  cardScopedStyleHost: document.getElementById('card-scoped-style-host'),
  cardFront: document.getElementById('card-front'),
  cardAudioFront: document.getElementById('card-audio-front'),
  cardDivider: document.getElementById('card-divider'),
  cardBack: document.getElementById('card-back'),
  cardAudioBack: document.getElementById('card-audio-back'),
  cardTapHint: document.getElementById('card-tap-hint'),
  studyComplete: document.getElementById('study-complete'),
  completeSummary: document.getElementById('complete-summary'),
  completeReviewedCount: document.getElementById('complete-reviewed-count'),
  completeStreakCount: document.getElementById('complete-streak-count'),
  btnCompleteHome: document.getElementById('btn-complete-home'),
  btnStudyExtraNew: document.getElementById('btn-study-extra-new'),
  studyFooter: document.getElementById('study-footer'),
  btnShowAnswer: document.getElementById('btn-show-answer'),
  ratingBar: document.getElementById('rating-bar'),

  // Settings Modal
  modalSettings: document.getElementById('modal-settings'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  formGithub: document.getElementById('form-github'),
  inputGhOwner: document.getElementById('input-gh-owner'),
  inputGhRepo: document.getElementById('input-gh-repo'),
  inputGhBranch: document.getElementById('input-gh-branch'),
  inputGhToken: document.getElementById('input-gh-token'),
  btnToggleToken: document.getElementById('btn-toggle-token'),
  githubFormStatus: document.getElementById('github-form-status'),
  githubTestFeedback: document.getElementById('github-test-feedback'),
  btnGhSave: document.getElementById('btn-gh-save'),
  btnGhSyncNow: document.getElementById('btn-gh-sync-now'),
  btnGhDisconnect: document.getElementById('btn-gh-disconnect'),
  selectSyncPolicy: document.getElementById('select-sync-policy'),
  settingsNetworkSummary: document.getElementById('settings-network-summary'),
  settingsInstallRow: document.getElementById('settings-install-row'),
  btnSettingsInstall: document.getElementById('btn-settings-install'),
  installGuideBox: document.getElementById('install-guide-box'),
  inputGlobalNewLimit: document.getElementById('input-global-new-limit'),
  toggleSwipe: document.getElementById('toggle-swipe'),
  toggleAutoplay: document.getElementById('toggle-autoplay'),
  reminderPermissionLabel: document.getElementById('reminder-permission-label'),
  toggleReminders: document.getElementById('toggle-reminders'),
  inputReminderTime: document.getElementById('input-reminder-time'),
  selectReminderInterval: document.getElementById('select-reminder-interval'),
  toggleReminderQuiet: document.getElementById('toggle-reminder-quiet'),
  toggleReminderSkipDone: document.getElementById('toggle-reminder-skip-done'),
  reminderStatusBox: document.getElementById('reminder-status-box'),
  btnReminderPermission: document.getElementById('btn-reminder-permission'),
  btnTestReminder: document.getElementById('btn-test-reminder'),
  btnExportReminderIcs: document.getElementById('btn-export-reminder-ics'),
  btnThemeDark: document.getElementById('btn-theme-dark'),
  btnThemeLight: document.getElementById('btn-theme-light'),
  btnExportProgress: document.getElementById('btn-export-progress'),
  btnRestoreStarter: document.getElementById('btn-restore-starter'),

  // Deck Options Modal
  modalDeck: document.getElementById('modal-deck'),
  btnCloseDeckModal: document.getElementById('btn-close-deck-modal'),
  deckModalTitle: document.getElementById('deck-modal-title'),
  deckModalMeta: document.getElementById('deck-modal-meta'),
  inputDeckName: document.getElementById('input-deck-name'),
  selectDeckSection: document.getElementById('select-deck-section'),
  deckGlobalLimitRef: document.getElementById('deck-global-limit-ref'),
  inputDeckNewLimit: document.getElementById('input-deck-new-limit'),
  btnSaveDeckOptions: document.getElementById('btn-save-deck-options'),
  btnResetDeckProgress: document.getElementById('btn-reset-deck-progress'),
  btnDeleteDeck: document.getElementById('btn-delete-deck'),

  // Manage Sections (inside Settings Modal)
  formAddSection: document.getElementById('form-add-section'),
  inputNewSectionName: document.getElementById('input-new-section-name'),
  sectionFormFeedback: document.getElementById('section-form-feedback'),
  sectionManageList: document.getElementById('section-manage-list'),

  // Card Search & Bookmark Modal
  modalSearch: document.getElementById('modal-search'),
  btnCloseSearch: document.getElementById('btn-close-search'),
  inputCardSearch: document.getElementById('input-card-search'),
  selectSearchSection: document.getElementById('select-search-section'),
  searchResultsCount: document.getElementById('search-results-count'),
  btnSearchStudyFiltered: document.getElementById('btn-search-study-filtered'),
  btnSearchQuizFiltered: document.getElementById('btn-search-quiz-filtered'),
  searchResultsList: document.getElementById('search-results-list'),

  toastRegion: document.getElementById('toast-region'),
};

// ============================================================================
// 4. Bootstrapping & Data Hydration
// ============================================================================

function loadSyncPolicy() {
  try {
    const val = localStorage.getItem(SYNC_POLICY_STORAGE_KEY);
    if (val === 'wifi-only' || val === 'always-full' || val === 'auto') return val;
  } catch (_) {}
  return 'auto';
}

function saveSyncPolicy(policy) {
  const clean = policy === 'wifi-only' || policy === 'always-full' ? policy : 'auto';
  appState.syncPolicy = clean;
  try {
    localStorage.setItem(SYNC_POLICY_STORAGE_KEY, clean);
  } catch (_) {}
  refreshSyncIndicators();
}

function getNetworkProfile() {
  const nav = /** @type {any} */ (navigator);
  const conn = nav.connection || nav.mozConnection || nav.webkitConnection || null;
  const online = navigator.onLine && conn?.type !== 'none';

  if (!online) {
    return { online: false, tier: 'offline', label: 'Offline', saveData: false, effectiveType: 'none' };
  }

  const saveData = Boolean(conn?.saveData);
  const rawType = typeof conn?.type === 'string' ? conn.type.toLowerCase() : '';
  const effectiveType = typeof conn?.effectiveType === 'string' ? conn.effectiveType.toLowerCase() : '';

  const isCellular =
    saveData ||
    rawType === 'cellular' ||
    effectiveType === 'slow-2g' ||
    effectiveType === '2g' ||
    effectiveType === '3g';

  if (isCellular) {
    const detail = saveData ? 'Data Saver' : effectiveType ? effectiveType.toUpperCase() : 'Cellular';
    return {
      online: true,
      tier: 'cellular',
      label: `Cellular (${detail})`,
      saveData,
      effectiveType,
    };
  }

  return {
    online: true,
    tier: 'wifi',
    label: rawType === 'ethernet' ? 'Ethernet' : 'Wi-Fi / Broadband',
    saveData: false,
    effectiveType: effectiveType || '4g',
  };
}

function shouldAllowProgressSync({ manual = false } = {}) {
  const net = getNetworkProfile();
  if (!net.online) return false;
  if (manual) return true;
  if (appState.syncPolicy === 'wifi-only' && net.tier !== 'wifi') return false;
  return true;
}

function shouldTransferHeavyDecks({ forceHeavy = false } = {}) {
  const net = getNetworkProfile();
  if (!net.online) return false;
  if (forceHeavy) return true;
  if (appState.syncPolicy === 'always-full') return true;
  return net.tier === 'wifi';
}

function setupPWA() {
  // Detect standalone installed mode (Android TWA/PWA or iOS Home Screen)
  const nav = /** @type {any} */ (navigator);
  appState.isStandalonePWA =
    window.matchMedia('(display-mode: standalone)').matches || nav.standalone === true;
  appState.isIOSDevice = /iphone|ipad|ipod/i.test(navigator.userAgent || '');

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    appState.deferredInstallPrompt = e;
    refreshInstallUI();
  });

  window.addEventListener('appinstalled', () => {
    appState.isStandalonePWA = true;
    appState.deferredInstallPrompt = null;
    refreshInstallUI();
    showToast('Folio installed for offline study', 'success');
  });

  // Register zero-build offline Service Worker
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
        // Ignore registration error in restricted preview contexts
      });
    });
  }

  // Ask Android Chrome to keep IndexedDB persistent so offline decks are never auto-evicted
  if (navigator.storage && typeof navigator.storage.persist === 'function') {
    navigator.storage.persist().catch(() => {});
  }

  refreshInstallUI();
}

function refreshInstallUI() {
  const installed = appState.isStandalonePWA;
  const hasNativePrompt = Boolean(appState.deferredInstallPrompt);

  // Header button only appears when native one-tap install is ready & not yet installed
  dom.btnInstallHeader.classList.toggle('hidden', installed || !hasNativePrompt);

  // Aside & Settings install controls auto-hide once installed as a standalone app
  dom.asideInstallBlock.classList.toggle('hidden', installed);
  dom.settingsInstallRow.classList.toggle('hidden', installed);

  if (!installed) {
    if (hasNativePrompt) {
      dom.btnAsideInstall.textContent = 'Install App';
      dom.btnSettingsInstall.textContent = 'Install App on Phone';
    } else if (appState.isIOSDevice) {
      dom.btnAsideInstall.textContent = 'Install on iPhone / iPad';
      dom.btnSettingsInstall.textContent = 'How to Install on iOS';
    } else {
      dom.btnAsideInstall.textContent = 'Install on Android';
      dom.btnSettingsInstall.textContent = 'Install App on Phone';
    }
  }
}

async function handleInstallClick({ fromSettings = false } = {}) {
  if (appState.isStandalonePWA) return;

  if (appState.deferredInstallPrompt) {
    try {
      await appState.deferredInstallPrompt.prompt();
      const { outcome } = await appState.deferredInstallPrompt.userChoice;
      if (outcome === 'accepted') {
        appState.isStandalonePWA = true;
        appState.deferredInstallPrompt = null;
        refreshInstallUI();
      }
      return;
    } catch (_) {
      // Fall through to manual browser instructions
    }
  }

  // Guided instructions for Android Chrome / Firefox / iOS Safari when prompt isn't available yet
  const guideMsg = appState.isIOSDevice
    ? 'In Safari: tap the Share button at the bottom, then choose "Add to Home Screen".'
    : 'In Android Chrome: tap the ⋮ menu in the top-right corner, then tap "Install app" or "Add to Home screen".';

  if (!fromSettings) {
    openSettingsModal();
  }
  dom.installGuideBox.textContent = guideMsg;
  dom.installGuideBox.classList.remove('hidden', 'is-error', 'is-success');
  dom.installGuideBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function recoverFromStaleShellIfNeeded() {
  // If an older Service Worker served a stale cached index.html alongside newer app.js,
  // clear old shell caches and reload once so the DOM matches the current app shell cleanly.
  const isDomStale = !dom.toggleReminders || !dom.btnOpenSearch || !dom.reminderBanner;
  if (!isDomStale) {
    try {
      sessionStorage.removeItem('folio_shell_recovered');
    } catch (_) {}
    return false;
  }

  let alreadyTried = false;
  try {
    alreadyTried = sessionStorage.getItem('folio_shell_recovered') === '1';
  } catch (_) {}
  if (alreadyTried) return false;

  try {
    sessionStorage.setItem('folio_shell_recovered', '1');
  } catch (_) {}

  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k.startsWith('folio-shell-')).map((k) => caches.delete(k))
      );
    }
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.update().catch(() => null)));
    }
  } catch (_) {}

  window.location.reload();
  return true;
}

async function init() {
  if (await recoverFromStaleShellIfNeeded()) return;

  applyTheme(appState.theme, false);
  setupPWA();
  bindEvents();

  await db.open();
  await loadStateFromDB();

  // Seed built-in starter deck on very first launch
  const starterSeeded = await db.getMeta('starterSeeded', false);
  if (!starterSeeded && appState.decks.length === 0) {
    await seedStarterDeck();
    await db.setMeta('starterSeeded', true);
  }

  refreshSyncIndicators();
  renderSectionNav();
  renderHome();
  scheduleStudyReminders({ checkCatchUp: true });

  // Smart startup sync: Full on Wi-Fi, lightweight ETag-checked progress-only on Cellular
  if (isGitHubConfigured(appState.githubConfig) && shouldAllowProgressSync({ manual: false })) {
    syncWithGitHub({ silent: true, pullDecks: true, manual: false });
  }
}

function ensureSections(rawSections) {
  const result = DEFAULT_SECTIONS.map((s) => ({ ...s }));
  const seen = new Set(result.map((s) => s.id));

  if (Array.isArray(rawSections)) {
    for (const s of rawSections) {
      if (!s || typeof s.id !== 'string' || typeof s.name !== 'string') continue;
      const cleanName = s.name.trim();
      const cleanId = s.id.trim();
      if (!cleanName || !cleanId || seen.has(cleanId)) continue;
      if (RESERVED_SECTION_NAMES.has(cleanName.toLowerCase()) || cleanId === 'recent-activity' || cleanId === 'all') {
        continue;
      }
      seen.add(cleanId);
      result.push({ id: cleanId, name: cleanName, builtin: false });
    }
  }
  return result;
}

function getDeckDisplayName(deck) {
  const custom = appState.settings.deckMeta?.[deck.id]?.name;
  return custom && custom.trim() ? custom.trim() : deck.name;
}

function getDeckSectionId(deckId) {
  const secId = appState.settings.deckMeta?.[deckId]?.sectionId;
  if (!secId || secId === 'recent-activity' || secId === 'all') return '';
  return appState.settings.sections.some((s) => s.id === secId) ? secId : '';
}

function getSectionName(sectionId) {
  const found = appState.settings.sections.find((s) => s.id === sectionId);
  return found ? found.name : '';
}

async function loadStateFromDB() {
  const [
    decks,
    allCards,
    progressRows,
    logs,
    savedSettings,
    dailyNew,
    dailyRev,
    syncedFiles,
    lastSync,
    hasUnsynced,
    savedEtag,
    pendingUploads,
  ] = await Promise.all([
    db.getAll('decks'),
    db.getAll('cards'),
    db.getAll('progress'),
    db.getAll('reviewLogs'),
    db.getMeta('settings', null),
    db.getMeta('dailyNewCounts', {}),
    db.getMeta('dailyReviews', {}),
    db.getMeta('syncedRepoFiles', {}),
    db.getMeta('lastSyncedAt', null),
    db.getMeta('hasUnsyncedProgress', false),
    db.getMeta('remoteProgressEtag', null),
    db.getAll('pendingUploads').catch(() => []),
  ]);

  if (savedSettings) {
    appState.settings = {
      ...appState.settings,
      ...savedSettings,
      perDeckLimits: savedSettings.perDeckLimits || {},
      sections: ensureSections(savedSettings.sections),
      deckMeta: savedSettings.deckMeta || {},
      flaggedCards: savedSettings.flaggedCards || {},
      reminders: normalizeReminderSettings(savedSettings.reminders),
    };
  } else {
    appState.settings.sections = ensureSections(appState.settings.sections);
    appState.settings.deckMeta = appState.settings.deckMeta || {};
    appState.settings.flaggedCards = appState.settings.flaggedCards || {};
    appState.settings.reminders = normalizeReminderSettings(appState.settings.reminders);
  }

  appState.decks = decks.sort((a, b) => getDeckDisplayName(a).localeCompare(getDeckDisplayName(b)));
  appState.allCards = allCards;
  appState.cardsByDeck = new Map();
  for (const card of allCards) {
    if (!appState.cardsByDeck.has(card.deckId)) {
      appState.cardsByDeck.set(card.deckId, []);
    }
    appState.cardsByDeck.get(card.deckId).push(card);
  }

  appState.progressMap = new Map();
  for (const row of progressRows) {
    if (row && row.cardId) {
      appState.progressMap.set(row.cardId, normalizeCardState(row));
    }
  }

  appState.reviewLogs = logs.sort((a, b) => Date.parse(a.review) - Date.parse(b.review));
  appState.dailyNewCounts = dailyNew || {};
  appState.dailyReviews = dailyRev || {};
  appState.syncedRepoFiles = syncedFiles || {};
  appState.lastSyncedAt = lastSync || null;
  appState.hasUnsyncedProgress = Boolean(hasUnsynced);
  appState.remoteProgressEtag = savedEtag || null;
  appState.pendingUploadNames = (pendingUploads || []).map((u) => u.name).filter(Boolean);
}

async function seedStarterDeck() {
  const { deck, cards } = createStarterDeckData();
  await db.put('decks', deck);
  await db.putMany('cards', cards);
  await loadStateFromDB();
}

// ============================================================================
// 5. Home View Rendering & Deck Due Calculations
// ============================================================================

function getTodayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getEffectiveDailyNewLimit(deckId) {
  const override = appState.settings.perDeckLimits?.[deckId];
  if (override !== undefined && override !== null && override !== '' && Number.isFinite(Number(override))) {
    return Math.max(0, Number(override));
  }
  return Math.max(0, Number(appState.settings.dailyNewLimit ?? 50));
}

function getDeckQueueStats(deckId, extraNewAllowance = 0) {
  const cards = appState.cardsByDeck.get(deckId) || [];
  const nowMs = Date.now();
  const todayKey = getTodayKey();
  const newUsedToday = Number(appState.dailyNewCounts[todayKey]?.[deckId] || 0);
  const dailyCap = getEffectiveDailyNewLimit(deckId) + extraNewAllowance;
  const newRemainingQuota = Math.max(0, dailyCap - newUsedToday);

  const dueLearning = [];
  const learnAhead = [];
  const dueReviews = [];
  const unseenNew = [];

  for (const card of cards) {
    const p = appState.progressMap.get(card.id);
    if (!p || p.state === State.New) {
      unseenNew.push(card);
    } else if (p.state === State.Learning || p.state === State.Relearning) {
      const dueMs = Date.parse(p.due);
      if (dueMs <= nowMs) {
        dueLearning.push({ card, dueMs });
      } else if (dueMs <= nowMs + LEARN_AHEAD_MS) {
        learnAhead.push({ card, dueMs });
      }
    } else if (p.state === State.Review) {
      const dueMs = Date.parse(p.due);
      if (dueMs <= nowMs) {
        dueReviews.push({ card, dueMs });
      }
    }
  }

  dueLearning.sort((a, b) => a.dueMs - b.dueMs);
  learnAhead.sort((a, b) => a.dueMs - b.dueMs);
  dueReviews.sort((a, b) => a.dueMs - b.dueMs);

  const availableNew = unseenNew.slice(0, newRemainingQuota);
  const totalUnseenNew = unseenNew.length;

  return {
    dueLearning: dueLearning.map((x) => x.card),
    learnAhead: learnAhead.map((x) => x.card),
    dueReviews: dueReviews.map((x) => x.card),
    availableNew,
    counts: {
      newCount: availableNew.length,
      learningCount: dueLearning.length + learnAhead.length,
      reviewCount: dueReviews.length,
      totalDue: availableNew.length + dueLearning.length + learnAhead.length + dueReviews.length,
      totalCards: cards.length,
      remainingUnseenBeyondCap: Math.max(0, totalUnseenNew - availableNew.length),
    },
  };
}

function calculateDailyStreak() {
  const reviews = appState.dailyReviews || {};
  const today = new Date();
  const todayKey = getTodayKey(today);

  let streak = 0;
  const cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate());

  // If nothing studied today yet, check starting from yesterday so streak stays alive until midnight
  if (!(reviews[todayKey] > 0)) {
    cursor.setDate(cursor.getDate() - 1);
  }

  while (true) {
    const key = getTodayKey(cursor);
    if (Number(reviews[key] || 0) > 0) {
      streak += 1;
      cursor.setDate(cursor.getDate() - 1);
    } else {
      break;
    }
  }
  return streak;
}

// ============================================================================
// 5B. Top Navigation Bar Sections & Recent Activity View
// ============================================================================

function renderSectionNav() {
  const containers = [dom.sectionNavDesktop, dom.sectionNavMobile].filter(Boolean);
  const subjectItems = appState.settings.sections.map((s) => ({ id: s.id, label: s.name }));

  for (const navEl of containers) {
    navEl.textContent = '';

    // Landing page: Recent Activity (Activity graph + All Decks)
    const activityBtn = document.createElement('button');
    activityBtn.type = 'button';
    activityBtn.className = `nav-link${appState.activeSection === 'recent-activity' && appState.view !== 'study' ? ' is-active' : ''}`;
    activityBtn.textContent = 'Recent Activity';
    activityBtn.setAttribute('aria-current', appState.activeSection === 'recent-activity' ? 'page' : 'false');
    activityBtn.addEventListener('click', () => selectSection('recent-activity'));
    navEl.appendChild(activityBtn);

    const divider = document.createElement('span');
    divider.className = 'nav-divider';
    divider.setAttribute('aria-hidden', 'true');
    navEl.appendChild(divider);

    // Subject sections (Bangla, English, GK, Math, + user custom sections)
    for (const item of subjectItems) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `nav-link${appState.activeSection === item.id && appState.view === 'home' ? ' is-active' : ''}`;
      btn.textContent = item.label;
      btn.setAttribute('aria-current', appState.activeSection === item.id ? 'page' : 'false');
      btn.addEventListener('click', () => selectSection(item.id));
      navEl.appendChild(btn);
    }

    const quizDivider = document.createElement('span');
    quizDivider.className = 'nav-divider';
    quizDivider.setAttribute('aria-hidden', 'true');
    navEl.appendChild(quizDivider);

    // Quiz Mode tab (Full Review + per-subject MCQ tabs)
    const quizBtn = document.createElement('button');
    quizBtn.type = 'button';
    quizBtn.className = `nav-link${appState.activeSection === 'quiz' && appState.view === 'quiz' ? ' is-active' : ''}`;
    quizBtn.textContent = 'Quiz';
    quizBtn.setAttribute('aria-current', appState.activeSection === 'quiz' ? 'page' : 'false');
    quizBtn.addEventListener('click', () => selectSection('quiz'));
    navEl.appendChild(quizBtn);
  }
}

function selectSection(sectionId, { quizScope = null } = {}) {
  if (appState.view === 'study') {
    cleanupStudyResources();
    dom.topbar.classList.remove('is-studying');
    dom.viewStudy.classList.add('hidden');
  }

  if (appState.quiz.active && sectionId !== 'quiz') {
    cleanupQuizResources();
    appState.quiz.active = false;
    appState.quiz.finished = false;
  }

  appState.activeSection = sectionId;

  if (sectionId === 'quiz') {
    appState.view = 'quiz';
    if (quizScope) {
      appState.quiz.scope = quizScope;
      appState.quiz.active = false;
      appState.quiz.finished = false;
    }
    dom.viewHome.classList.add('hidden');
    dom.viewQuiz.classList.remove('hidden');
    renderSectionNav();
    renderQuizView();
    return;
  }

  appState.view = 'home';
  dom.viewQuiz.classList.add('hidden');
  dom.viewHome.classList.remove('hidden');
  renderSectionNav();
  renderHome();
}

function renderActivityView() {
  const range = appState.activityRange || 7;
  const days = buildRecentDaysSeries(range);

  // Sync active range button styles
  document.querySelectorAll('button[data-activity-range]').forEach((btn) => {
    const val = Number(btn.getAttribute('data-activity-range'));
    btn.classList.toggle('active', val === range);
  });

  const totalReviews = days.reduce((sum, d) => sum + d.total, 0);
  const dailyAvg = Math.round((totalReviews / range) * 10) / 10;
  const streak = calculateDailyStreak();

  // Compute recall accuracy & rating breakdown from logs in this period
  const cutoffMs = days[0].startMs;
  const periodLogs = appState.reviewLogs.filter((l) => {
    const ts = Date.parse(l.review);
    return Number.isFinite(ts) && ts >= cutoffMs;
  });

  const ratingCounts = { 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const log of periodLogs) {
    const r = Number(log.rating);
    if (r >= 1 && r <= 4) ratingCounts[r] += 1;
  }
  const loggedTotal = ratingCounts[1] + ratingCounts[2] + ratingCounts[3] + ratingCounts[4];
  const passedCount = ratingCounts[2] + ratingCounts[3] + ratingCounts[4];
  const retentionText = loggedTotal > 0 ? `${Math.round((passedCount / loggedTotal) * 100)}%` : '—';

  dom.activityTotalPeriod.textContent = String(totalReviews);
  dom.activityTotalLabel.textContent = `Reviews (${range} days)`;
  dom.activityDailyAvg.textContent = String(dailyAvg);
  dom.activityRetentionRate.textContent = retentionText;
  dom.activityStreak.textContent = String(streak);
  dom.activitySubtitle.textContent =
    totalReviews > 0
      ? `${totalReviews} ${totalReviews === 1 ? 'review' : 'reviews'} across the last ${range} days`
      : 'Study a few cards to populate your daily review chart';

  renderActivitySvgChart(days, range);
  renderSectionBreakdown(periodLogs);
  renderRatingBreakdown(ratingCounts, loggedTotal);
  renderRecentSessionsFeed();
}

function buildRecentDaysSeries(rangeDays) {
  const today = new Date();
  const series = [];
  const dayMap = new Map();

  for (let i = rangeDays - 1; i >= 0; i -= 1) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const key = getTodayKey(d);
    const entry = {
      key,
      date: d,
      startMs: d.getTime(),
      shortLabel: d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
      weekday: d.toLocaleDateString(undefined, { weekday: 'short' }),
      total: Number(appState.dailyReviews[key] || 0),
      ratings: { 1: 0, 2: 0, 3: 0, 4: 0 },
    };
    series.push(entry);
    dayMap.set(key, entry);
  }

  for (const log of appState.reviewLogs) {
    if (!log || !log.review) continue;
    const d = new Date(log.review);
    if (Number.isNaN(d.getTime())) continue;
    const key = getTodayKey(d);
    const bucket = dayMap.get(key);
    if (!bucket) continue;
    const r = Number(log.rating);
    if (r >= 1 && r <= 4) bucket.ratings[r] += 1;
  }

  for (const bucket of series) {
    const fromLogs = bucket.ratings[1] + bucket.ratings[2] + bucket.ratings[3] + bucket.ratings[4];
    bucket.total = Math.max(bucket.total, fromLogs);
  }

  return series;
}

function renderActivitySvgChart(days, range) {
  dom.activityChartContainer.textContent = '';

  const width = 680;
  const height = 216;
  const padLeft = 36;
  const padRight = 14;
  const padTop = 18;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const maxVal = Math.max(...days.map((d) => d.total), 0);
  const yMax = maxVal <= 4 ? 4 : Math.ceil(maxVal / 5) * 5;

  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('class', 'activity-svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `Daily cards reviewed over the last ${range} days`);

  // Horizontal grid lines & Y axis labels (0, mid, max)
  const ticks = [0, Math.round(yMax / 2), yMax];
  for (const val of ticks) {
    const y = padTop + plotH - (val / yMax) * plotH;
    const line = document.createElementNS(svgNS, 'line');
    line.setAttribute('x1', String(padLeft));
    line.setAttribute('x2', String(width - padRight));
    line.setAttribute('y1', String(y));
    line.setAttribute('y2', String(y));
    line.setAttribute('class', 'chart-grid-line');
    svg.appendChild(line);

    const lbl = document.createElementNS(svgNS, 'text');
    lbl.setAttribute('x', String(padLeft - 8));
    lbl.setAttribute('y', String(y + 4));
    lbl.setAttribute('text-anchor', 'end');
    lbl.setAttribute('class', 'chart-axis-label');
    lbl.textContent = String(val);
    svg.appendChild(lbl);
  }

  const slotW = plotW / days.length;
  const barW = Math.max(6, Math.min(34, slotW * 0.62));
  const labelEvery = range <= 7 ? 1 : range <= 14 ? 2 : 5;

  const updateDetailText = (day) => {
    appState.selectedChartDay = day.key;
    const hasRatings = day.ratings[1] + day.ratings[2] + day.ratings[3] + day.ratings[4] > 0;
    if (day.total === 0) {
      dom.activityChartDetail.textContent = `${day.weekday}, ${day.shortLabel} — No reviews`;
    } else if (hasRatings) {
      dom.activityChartDetail.textContent = `${day.weekday}, ${day.shortLabel} — ${day.total} ${day.total === 1 ? 'review' : 'reviews'} (Good: ${day.ratings[3]} · Easy: ${day.ratings[4]} · Hard: ${day.ratings[2]} · Again: ${day.ratings[1]})`;
    } else {
      dom.activityChartDetail.textContent = `${day.weekday}, ${day.shortLabel} — ${day.total} ${day.total === 1 ? 'review' : 'reviews'}`;
    }
  };

  days.forEach((day, idx) => {
    const cx = padLeft + idx * slotW + slotW / 2;
    const x = cx - barW / 2;
    const barH = day.total > 0 ? Math.max(4, (day.total / yMax) * plotH) : 0;
    const y = padTop + plotH - barH;

    const g = document.createElementNS(svgNS, 'g');
    g.setAttribute('class', `chart-bar-group${appState.selectedChartDay === day.key ? ' is-selected' : ''}`);
    g.setAttribute('tabindex', '0');
    g.setAttribute('role', 'button');
    g.setAttribute('aria-label', `${day.shortLabel}: ${day.total} reviews`);

    // Subtle full-height bar track for clean hover hitbox
    const bgRect = document.createElementNS(svgNS, 'rect');
    bgRect.setAttribute('x', String(x));
    bgRect.setAttribute('y', String(padTop));
    bgRect.setAttribute('width', String(barW));
    bgRect.setAttribute('height', String(plotH));
    bgRect.setAttribute('class', 'chart-bar-bg');
    g.appendChild(bgRect);

    if (barH > 0) {
      const fillRect = document.createElementNS(svgNS, 'rect');
      fillRect.setAttribute('x', String(x));
      fillRect.setAttribute('y', String(y));
      fillRect.setAttribute('width', String(barW));
      fillRect.setAttribute('height', String(barH));
      fillRect.setAttribute('class', 'chart-bar-fill');
      g.appendChild(fillRect);
    }

    const selectBar = () => {
      svg.querySelectorAll('.chart-bar-group.is-selected').forEach((el) => el.classList.remove('is-selected'));
      g.classList.add('is-selected');
      updateDetailText(day);
    };

    g.addEventListener('mouseenter', selectBar);
    g.addEventListener('click', selectBar);
    g.addEventListener('focus', selectBar);
    g.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectBar();
      }
    });

    svg.appendChild(g);

    // X-axis date label
    if (idx % labelEvery === 0 || idx === days.length - 1) {
      const xLbl = document.createElementNS(svgNS, 'text');
      xLbl.setAttribute('x', String(cx));
      xLbl.setAttribute('y', String(height - 10));
      xLbl.setAttribute('text-anchor', 'middle');
      xLbl.setAttribute('class', 'chart-axis-label');
      xLbl.textContent = range <= 7 ? day.weekday : day.shortLabel;
      svg.appendChild(xLbl);
    }
  });

  dom.activityChartContainer.appendChild(svg);

  // Set default detail text to today or most recent active day
  const latestActive = [...days].reverse().find((d) => d.total > 0) || days[days.length - 1];
  if (latestActive) {
    updateDetailText(latestActive);
  }

  if (maxVal === 0) {
    const emptyNote = document.createElement('p');
    emptyNote.className = 'chart-empty-note';
    emptyNote.textContent = 'No reviews logged in this timeframe yet. Complete a card in any deck to see your progress graph.';
    dom.activityChartContainer.appendChild(emptyNote);
  }
}

function renderSectionBreakdown(periodLogs) {
  dom.activityBySection.textContent = '';

  const countsBySection = new Map();
  for (const s of appState.settings.sections) {
    countsBySection.set(s.id, { name: s.name, count: 0 });
  }
  countsBySection.set('unassigned', { name: 'Unassigned', count: 0 });

  for (const log of periodLogs) {
    const secId = log.deckId ? getDeckSectionId(log.deckId) : '';
    const key = secId && countsBySection.has(secId) ? secId : 'unassigned';
    countsBySection.get(key).count += 1;
  }

  const rows = Array.from(countsBySection.values()).filter((r) => r.count > 0 || r.name !== 'Unassigned');
  const maxCount = Math.max(...rows.map((r) => r.count), 1);

  for (const row of rows) {
    const item = document.createElement('div');
    item.className = 'breakdown-item';

    const top = document.createElement('div');
    top.className = 'breakdown-top';

    const nameEl = document.createElement('span');
    nameEl.className = 'breakdown-name';
    nameEl.textContent = row.name;

    const valEl = document.createElement('span');
    valEl.className = 'breakdown-val mono-num';
    valEl.textContent = `${row.count} ${row.count === 1 ? 'review' : 'reviews'}`;

    top.appendChild(nameEl);
    top.appendChild(valEl);

    const track = document.createElement('div');
    track.className = 'breakdown-track';
    const fill = document.createElement('div');
    fill.className = 'breakdown-fill';
    fill.style.width = `${row.count > 0 ? Math.max(4, Math.round((row.count / maxCount) * 100)) : 0}%`;
    track.appendChild(fill);

    item.appendChild(top);
    item.appendChild(track);
    dom.activityBySection.appendChild(item);
  }
}

function renderRatingBreakdown(ratingCounts, total) {
  dom.activityRatingBreakdown.textContent = '';
  const defs = [
    { key: 3, label: 'Good', cls: 'is-good' },
    { key: 4, label: 'Easy', cls: 'is-easy' },
    { key: 2, label: 'Hard', cls: 'is-hard' },
    { key: 1, label: 'Again', cls: 'is-again' },
  ];

  for (const def of defs) {
    const count = ratingCounts[def.key] || 0;
    const pct = total > 0 ? Math.round((count / total) * 100) : 0;

    const item = document.createElement('div');
    item.className = 'breakdown-item';

    const top = document.createElement('div');
    top.className = 'breakdown-top';

    const nameEl = document.createElement('span');
    nameEl.className = 'breakdown-name';
    nameEl.textContent = def.label;

    const valEl = document.createElement('span');
    valEl.className = 'breakdown-val mono-num';
    valEl.textContent = `${count} (${pct}%)`;

    top.appendChild(nameEl);
    top.appendChild(valEl);

    const track = document.createElement('div');
    track.className = 'breakdown-track';
    const fill = document.createElement('div');
    fill.className = `breakdown-fill ${def.cls}`;
    fill.style.width = `${pct}%`;
    track.appendChild(fill);

    item.appendChild(top);
    item.appendChild(track);
    dom.activityRatingBreakdown.appendChild(item);
  }
}

function renderRecentSessionsFeed() {
  dom.activityRecentList.textContent = '';

  if (appState.reviewLogs.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'meta-line';
    empty.textContent = 'No study sessions recorded yet.';
    dom.activityRecentList.appendChild(empty);
    return;
  }

  // Group recent logs by (dayKey + deckId)
  const deckMap = new Map(appState.decks.map((d) => [d.id, d]));
  const groups = new Map();

  for (let i = appState.reviewLogs.length - 1; i >= 0; i -= 1) {
    const log = appState.reviewLogs[i];
    if (!log || !log.review) continue;
    const d = new Date(log.review);
    if (Number.isNaN(d.getTime())) continue;
    const dayKey = getTodayKey(d);
    const deckId = log.deckId || 'unknown';
    const groupKey = `${dayKey}::${deckId}`;

    if (!groups.has(groupKey)) {
      if (groups.size >= 12) continue;
      groups.set(groupKey, {
        deckId,
        dayKey,
        lastReview: log.review,
        count: 0,
        passed: 0,
      });
    }
    const g = groups.get(groupKey);
    g.count += 1;
    if (Number(log.rating) >= 2) g.passed += 1;
  }

  for (const g of groups.values()) {
    const deck = deckMap.get(g.deckId);
    const deckTitle = deck ? getDeckDisplayName(deck) : 'Archived Deck';
    const secName = deck ? getSectionName(getDeckSectionId(deck.id)) : '';
    const accuracy = Math.round((g.passed / Math.max(1, g.count)) * 100);

    const row = document.createElement('div');
    row.className = 'activity-feed-row';

    const main = document.createElement('div');
    main.className = 'activity-feed-main';

    const titleEl = document.createElement('span');
    titleEl.className = 'activity-feed-deck';
    titleEl.textContent = deckTitle;

    const metaEl = document.createElement('span');
    metaEl.className = 'activity-feed-meta';
    const metaParts = [];
    if (secName) metaParts.push(secName);
    metaParts.push(`${accuracy}% recall`);
    metaParts.push(formatRelativeTime(g.lastReview));
    metaEl.textContent = metaParts.join(' · ');

    main.appendChild(titleEl);
    main.appendChild(metaEl);

    const countEl = document.createElement('span');
    countEl.className = 'activity-feed-count mono-num';
    countEl.textContent = `${g.count} ${g.count === 1 ? 'card' : 'cards'}`;

    row.appendChild(main);
    row.appendChild(countEl);
    dom.activityRecentList.appendChild(row);
  }
}

function renderHome() {
  const todayKey = getTodayKey();
  const studiedToday = Number(appState.dailyReviews[todayKey] || 0);
  const streak = calculateDailyStreak();

  dom.statStudiedToday.textContent = String(studiedToday);
  dom.statStreakDays.textContent = String(streak);
  dom.statDailyQuota.textContent = `New card limit: ${appState.settings.dailyNewLimit}/day · Reviews: unlimited`;

  const isRecentActivity = appState.activeSection === 'recent-activity';
  const isFilteredSection = !isRecentActivity;
  const activeSectionName = isFilteredSection ? getSectionName(appState.activeSection) : '';

  // Toggle Recent Activity graph + breakdown panels on the merged landing page
  dom.homeActivityOverview.classList.toggle('hidden', !isRecentActivity);
  dom.homeActivityDetails.classList.toggle('hidden', !isRecentActivity);
  if (isRecentActivity) {
    renderActivityView();
  }

  dom.decksHeading.textContent = isFilteredSection && activeSectionName ? activeSectionName : 'All Decks';
  dom.decksHeading.classList.toggle('is-sub', isRecentActivity);
  dom.btnQuizSection.classList.toggle('hidden', !isFilteredSection || !activeSectionName);
  if (isFilteredSection && activeSectionName) {
    dom.btnQuizSection.textContent = `Quiz ${activeSectionName}`;
  }

  refreshQuickRevisionAside();

  // Update dropzone text depending on GitHub connection & active section
  const ghReady = isGitHubConfigured(appState.githubConfig);
  if (isFilteredSection && activeSectionName) {
    dom.dropzoneLabel.textContent = ghReady
      ? `Drop .apkg files to import into ${activeSectionName} & commit to GitHub /decks`
      : `Drop .apkg deck files here to import directly into ${activeSectionName}`;
  } else {
    dom.dropzoneLabel.innerHTML = ghReady
      ? 'Drop <code>.apkg</code> files to import locally &amp; commit to GitHub <code>/decks</code>'
      : 'Drop <code>.apkg</code> deck files here to import locally';
  }

  // Filter decks by active section (Recent Activity shows all decks)
  const visibleDecks = isFilteredSection
    ? appState.decks.filter((d) => getDeckSectionId(d.id) === appState.activeSection)
    : appState.decks;

  // Render deck rows safely via DOM construction
  dom.deckList.textContent = '';

  if (visibleDecks.length === 0) {
    dom.deckEmptyState.classList.remove('hidden');
    if (isFilteredSection && activeSectionName) {
      dom.deckEmptyTitle.textContent = `No decks in ${activeSectionName} yet`;
      dom.deckEmptyBody.textContent = `Upload a new .apkg file below to add it directly to ${activeSectionName}, or assign an existing deck from Recent Activity using its menu.`;
      dom.btnEmptyViewAll.classList.remove('hidden');
      dom.btnEmptyStarter.classList.add('hidden');
      dom.decksSummaryMeta.textContent = `0 decks assigned to ${activeSectionName}`;
    } else {
      dom.deckEmptyTitle.textContent = 'No decks loaded yet';
      dom.deckEmptyBody.innerHTML =
        'Drop an Anki <code>.apkg</code> archive below, or connect a GitHub repository to auto-load decks from <code>/decks</code>.';
      dom.btnEmptyViewAll.classList.add('hidden');
      dom.btnEmptyStarter.classList.remove('hidden');
      dom.decksSummaryMeta.textContent = 'No decks cached on this device';
    }
    return;
  }

  dom.deckEmptyState.classList.add('hidden');

  let totalDueAll = 0;
  let totalCardsAll = 0;

  for (const deck of visibleDecks) {
    const { counts } = getDeckQueueStats(deck.id);
    const displayName = getDeckDisplayName(deck);
    const deckSecId = getDeckSectionId(deck.id);
    const deckSecName = deckSecId ? getSectionName(deckSecId) : '';

    totalDueAll += counts.totalDue;
    totalCardsAll += counts.totalCards;

    const row = document.createElement('div');
    row.className = 'deck-row';
    row.setAttribute('role', 'listitem');

    // Main clickable area to start studying
    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'deck-row-main';
    mainBtn.addEventListener('click', () => startStudySession(deck.id));

    const titleEl = document.createElement('span');
    titleEl.className = 'deck-row-title';
    titleEl.textContent = displayName;
    mainBtn.appendChild(titleEl);

    const countsEl = document.createElement('span');
    countsEl.className = 'deck-row-counts';

    const parts = [];
    if (!isFilteredSection && deckSecName) {
      parts.push({ cls: 'deck-section-tag', text: deckSecName, mono: false });
    }

    if (counts.totalDue === 0) {
      parts.push({ cls: 'due-done', text: `Caught up · ${counts.totalCards} cards`, mono: false });
    } else {
      parts.push({ cls: 'due-new', text: `${counts.newCount} New`, mono: true });
      if (counts.learningCount > 0) {
        parts.push({ cls: 'due-learning', text: `${counts.learningCount} Learning`, mono: true });
      }
      parts.push({ cls: 'due-review', text: `${counts.reviewCount} Review`, mono: true });
    }

    parts.forEach((part, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'meta-sep';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = '·';
        countsEl.appendChild(sep);
      }
      const span = document.createElement('span');
      span.className = `${part.cls}${part.mono ? ' mono-num' : ''}`;
      span.textContent = part.text;
      countsEl.appendChild(span);
    });

    mainBtn.appendChild(countsEl);

    // Right controls: Study button + Deck edit/options menu
    const controls = document.createElement('div');
    controls.className = 'deck-row-controls';

    const studyBtn = document.createElement('button');
    studyBtn.type = 'button';
    studyBtn.className = `deck-study-cta${counts.totalDue === 0 ? ' is-caught-up' : ''}`;
    studyBtn.textContent = counts.totalDue > 0 ? 'Study' : 'Open';
    studyBtn.addEventListener('click', () => startStudySession(deck.id));

    const optBtn = document.createElement('button');
    optBtn.type = 'button';
    optBtn.className = 'icon-btn';
    optBtn.setAttribute('aria-label', `Edit or assign ${displayName}`);
    optBtn.title = 'Rename, assign section, or edit deck';
    optBtn.innerHTML =
      '<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/><circle cx="5" cy="12" r="1.5"/></svg>';
    optBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openDeckModal(deck.id);
    });

    controls.appendChild(studyBtn);
    controls.appendChild(optBtn);

    row.appendChild(mainBtn);
    row.appendChild(controls);
    dom.deckList.appendChild(row);
  }

  dom.decksSummaryMeta.textContent =
    totalDueAll > 0
      ? `${totalDueAll} due across ${visibleDecks.length} ${visibleDecks.length === 1 ? 'deck' : 'decks'} · ${totalCardsAll} cards`
      : `All caught up · ${visibleDecks.length} ${visibleDecks.length === 1 ? 'deck' : 'decks'} (${totalCardsAll} cards)`;
}

// ============================================================================
// 6. Importing .apkg Files (Local + Automatic GitHub Commit)
// ============================================================================

async function handleApkgFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => /\.apkg$/i.test(f.name) || f.type === 'application/zip');
  if (files.length === 0) {
    showToast('Please choose a valid Anki .apkg file.', 'error');
    return;
  }

  for (const file of files) {
    await importSingleApkg(file);
  }
}

async function importSingleApkg(file) {
  showImportProgress(2, `Reading ${file.name}...`);

  try {
    const arrayBuffer = await file.arrayBuffer();
    const { decks, cards, mediaEntries } = await parseApkg(
      arrayBuffer,
      file.name,
      (pct, label) => showImportProgress(Math.min(pct, 88), label)
    );

    showImportProgress(92, 'Caching deck and media in IndexedDB...');
    await db.putMany('decks', decks);
    await db.putMany('cards', cards);
    await db.putMany('media', mediaEntries);

    // If user uploaded while inside a subject section (not All / Recent Activity), auto-assign deck(s) to it
    if (
      appState.activeSection !== 'all' &&
      appState.activeSection !== 'recent-activity' &&
      appState.settings.sections.some((s) => s.id === appState.activeSection)
    ) {
      for (const d of decks) {
        const existingMeta = appState.settings.deckMeta[d.id] || {};
        if (!existingMeta.sectionId) {
          appState.settings.deckMeta[d.id] = { ...existingMeta, sectionId: appState.activeSection };
        }
      }
      await persistSettings();
    }

    await loadStateFromDB();
    renderHome();

    // Auto-commit to GitHub /decks/ on Wi-Fi, or queue in IndexedDB on Cellular/Offline
    if (isGitHubConfigured(appState.githubConfig)) {
      const safeName = sanitizeApkgFilename(file.name);
      if (shouldTransferHeavyDecks({ forceHeavy: false })) {
        showImportProgress(96, `Committing ${safeName} to GitHub /decks/...`);
        try {
          const uploaded = await uploadApkgToRepo(appState.githubConfig, safeName, arrayBuffer);
          if (uploaded.sha) {
            appState.syncedRepoFiles[uploaded.name] = uploaded.sha;
            await db.setMeta('syncedRepoFiles', appState.syncedRepoFiles);
          }
          hideImportProgress();
          showToast(`Imported ${cards.length} cards & saved to GitHub /decks/${uploaded.name}`, 'success');
        } catch (ghErr) {
          // Queue for automatic retry when connection stabilizes
          await db.put('pendingUploads', {
            name: safeName,
            buffer: arrayBuffer.slice(0),
            addedAt: new Date().toISOString(),
          });
          await loadStateFromDB();
          refreshSyncIndicators();
          hideImportProgress();
          showToast(`Imported locally (${cards.length} cards). Queued for GitHub upload when connection improves.`, 'error');
        }
      } else {
        await db.put('pendingUploads', {
          name: safeName,
          buffer: arrayBuffer.slice(0),
          addedAt: new Date().toISOString(),
        });
        await loadStateFromDB();
        refreshSyncIndicators();
        hideImportProgress();
        const reason = navigator.onLine ? 'Wi-Fi connects (saving mobile data)' : 'back online';
        showToast(`Imported ${cards.length} cards locally. Will upload to GitHub when ${reason}.`, 'success');
      }
    } else {
      hideImportProgress();
      showToast(`Imported ${cards.length} cards from ${file.name}`, 'success');
    }
  } catch (err) {
    hideImportProgress();
    showToast(err?.message || 'Could not parse .apkg archive.', 'error');
  }
}

function showImportProgress(pct, label) {
  dom.importProgressBar.classList.remove('hidden');
  dom.importProgressText.textContent = label;
  dom.importProgressPct.textContent = `${Math.round(pct)}%`;
  dom.importProgressFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
}

function hideImportProgress() {
  dom.importProgressBar.classList.add('hidden');
}

// ============================================================================
// 7. Study Session Flow, Card Rendering, Media, Audio, Swipe & Undo
// ============================================================================

async function startStudySession(deckId) {
  const deck = appState.decks.find((d) => d.id === deckId);
  if (!deck) return;

  cleanupStudyResources();

  const { counts } = getDeckQueueStats(deckId, 0);
  appState.view = 'study';
  appState.session = {
    deckId,
    customTitle: null,
    customQueue: null,
    extraNewAllowance: 0,
    currentCard: null,
    revealed: false,
    projections: null,
    reviewedThisSession: 0,
    initialQueueSize: Math.max(1, counts.totalDue),
    undoStack: [],
    activeBlobUrls: [],
    activeAudio: null,
    currentSideAudioUrls: [],
  };

  dom.topbar.classList.add('is-studying');
  dom.viewHome.classList.add('hidden');
  dom.viewQuiz.classList.add('hidden');
  dom.viewStudy.classList.remove('hidden');
  dom.studyDeckName.textContent = getDeckDisplayName(deck);
  dom.btnStudyUndo.disabled = true;

  await loadNextStudyCard();
}

async function startCustomStudySession(title, cards) {
  if (!Array.isArray(cards) || cards.length === 0) {
    showToast('No matching cards available to study.', 'error');
    return;
  }

  cleanupStudyResources();
  closeSearchModal();

  appState.view = 'study';
  appState.session = {
    deckId: null,
    customTitle: title,
    customQueue: [...cards],
    extraNewAllowance: 0,
    currentCard: null,
    revealed: false,
    projections: null,
    reviewedThisSession: 0,
    initialQueueSize: cards.length,
    undoStack: [],
    activeBlobUrls: [],
    activeAudio: null,
    currentSideAudioUrls: [],
  };

  dom.topbar.classList.add('is-studying');
  dom.viewHome.classList.add('hidden');
  dom.viewQuiz.classList.add('hidden');
  dom.viewStudy.classList.remove('hidden');
  dom.studyDeckName.textContent = title;
  dom.btnStudyUndo.disabled = true;

  await loadNextStudyCard();
}

function exitStudySession() {
  const reviewedCount = appState.session.reviewedThisSession;
  cleanupStudyResources();
  dom.topbar.classList.remove('is-studying');
  dom.viewStudy.classList.add('hidden');

  if (appState.activeSection === 'quiz') {
    appState.view = 'quiz';
    dom.viewQuiz.classList.remove('hidden');
    renderSectionNav();
    renderQuizView();
  } else {
    appState.view = 'home';
    dom.viewHome.classList.remove('hidden');
    renderSectionNav();
    renderHome();
  }

  // Push lightweight progress update when leaving study session if reviews happened
  if (
    reviewedCount > 0 &&
    appState.hasUnsyncedProgress &&
    isGitHubConfigured(appState.githubConfig) &&
    shouldAllowProgressSync({ manual: false })
  ) {
    syncWithGitHub({ silent: true, pullDecks: false, manual: false });
  }
}

function cleanupStudyResources() {
  stopActiveAudio();
  if (appState.session.activeBlobUrls.length > 0) {
    for (const url of appState.session.activeBlobUrls) {
      URL.revokeObjectURL(url);
    }
    appState.session.activeBlobUrls = [];
  }
  appState.session.currentSideAudioUrls = [];
}

async function loadNextStudyCard(forcedCard = null) {
  cleanupStudyResources();
  resetSwipeTransform();

  const isCustom = Array.isArray(appState.session.customQueue);
  let nextCard = null;
  let remainingUnseenBeyondCap = 0;

  if (isCustom) {
    const remaining = appState.session.customQueue;
    let newC = 0;
    let learnC = 0;
    let revC = 0;
    for (const c of remaining) {
      const p = appState.progressMap.get(c.id);
      if (!p || p.state === State.New) newC += 1;
      else if (p.state === State.Learning || p.state === State.Relearning) learnC += 1;
      else revC += 1;
    }
    dom.countNew.textContent = String(newC);
    dom.countLearning.textContent = String(learnC);
    dom.countReview.textContent = String(revC);

    const doneCount = appState.session.reviewedThisSession;
    const totalEst = Math.max(doneCount + remaining.length, appState.session.initialQueueSize, 1);
    dom.studyProgressFill.style.width = `${Math.min(100, Math.round((doneCount / totalEst) * 100))}%`;

    nextCard = forcedCard || remaining[0] || null;
  } else {
    const { deckId, extraNewAllowance } = appState.session;
    const stats = getDeckQueueStats(deckId, extraNewAllowance);

    // Update top study queue counters
    dom.countNew.textContent = String(stats.counts.newCount);
    dom.countLearning.textContent = String(stats.counts.learningCount);
    dom.countReview.textContent = String(stats.counts.reviewCount);

    // Update subtle progress bar
    const doneCount = appState.session.reviewedThisSession;
    const totalEst = Math.max(doneCount + stats.counts.totalDue, appState.session.initialQueueSize, 1);
    const progressPct = Math.min(100, Math.round((doneCount / totalEst) * 100));
    dom.studyProgressFill.style.width = `${progressPct}%`;

    // Pick next card priority: due Learning -> due Review -> available New -> learn-ahead
    nextCard =
      forcedCard ||
      stats.dueLearning[0] ||
      stats.dueReviews[0] ||
      stats.availableNew[0] ||
      stats.learnAhead[0] ||
      null;
    remainingUnseenBeyondCap = stats.counts.remainingUnseenBeyondCap;
  }

  if (!nextCard) {
    showStudyComplete(remainingUnseenBeyondCap);
    return;
  }

  appState.session.currentCard = nextCard;
  appState.session.revealed = false;
  appState.session.projections = null;

  updateFlagButtonState(dom.btnStudyFlag, isCardFlagged(nextCard.id));

  dom.studyComplete.classList.add('hidden');
  dom.flashcard.classList.remove('hidden');
  dom.flashcard.classList.add('is-front');
  dom.studyFooter.classList.remove('hidden');
  dom.btnShowAnswer.classList.remove('hidden');
  dom.ratingBar.classList.add('hidden');
  dom.cardDivider.classList.add('hidden');
  dom.cardBack.classList.add('hidden');
  dom.cardAudioBack.classList.add('hidden');
  dom.cardTapHint.classList.remove('hidden');
  dom.btnStudyUndo.disabled = appState.session.undoStack.length === 0;

  // Inject scoped Anki model CSS safely
  dom.cardScopedStyleHost.textContent = '';
  if (nextCard.css) {
    const styleEl = document.createElement('style');
    styleEl.textContent = nextCard.css;
    dom.cardScopedStyleHost.appendChild(styleEl);
  }

  // Render Front HTML (sanitized) & hydrate embedded media blobs
  dom.cardFront.innerHTML = sanitizeCardHtml(nextCard.frontHtml || '<p>(Empty front)</p>');
  await hydrateCardImages(dom.cardFront, nextCard.deckId);

  // Render Back HTML (prepared hidden)
  dom.cardBack.innerHTML = sanitizeCardHtml(nextCard.backHtml || '<p>(No back content)</p>');
  await hydrateCardImages(dom.cardBack, nextCard.deckId);

  // Hydrate front & back audio buttons
  const frontAudioUrls = await renderAudioControls(dom.cardAudioFront, nextCard.deckId, nextCard.frontAudio || []);
  await renderAudioControls(dom.cardAudioBack, nextCard.deckId, nextCard.backAudio || []);

  appState.session.currentSideAudioUrls = frontAudioUrls;
  if (appState.settings.autoPlayAudio && frontAudioUrls.length > 0) {
    playAudioUrl(frontAudioUrls[0]);
  }
}

async function revealAnswer() {
  if (appState.view !== 'study' || !appState.session.currentCard || appState.session.revealed) {
    return;
  }

  const card = appState.session.currentCard;
  appState.session.revealed = true;

  // Compute FSRS-4.5 next intervals for all 4 ratings
  const currentState = appState.progressMap.get(card.id) || createEmptyCard();
  const projections = scheduleCard(currentState, new Date());
  appState.session.projections = projections;

  for (const r of [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy]) {
    const el = document.getElementById(`interval-${r}`);
    if (el) el.textContent = projections[r].intervalLabel;
  }

  dom.flashcard.classList.remove('is-front');
  dom.cardTapHint.classList.add('hidden');

  if (card.isCloze) {
    // For Cloze cards, replace front blank cleanly with revealed back prose
    dom.cardFront.classList.add('hidden');
    dom.cardDivider.classList.add('hidden');
  } else {
    dom.cardFront.classList.remove('hidden');
    dom.cardDivider.classList.remove('hidden');
  }

  dom.cardBack.classList.remove('hidden');
  if (dom.cardAudioBack.children.length > 0) {
    dom.cardAudioBack.classList.remove('hidden');
  }

  dom.btnShowAnswer.classList.add('hidden');
  dom.ratingBar.classList.remove('hidden');

  // Auto-play back audio if present
  const backBtns = Array.from(dom.cardAudioBack.querySelectorAll('button[data-audio-url]'));
  const backUrls = backBtns.map((b) => b.getAttribute('data-audio-url')).filter(Boolean);
  if (backUrls.length > 0) {
    appState.session.currentSideAudioUrls = backUrls;
    if (appState.settings.autoPlayAudio) {
      playAudioUrl(backUrls[0], backBtns[0]);
    }
  }
}

async function submitRating(rating) {
  if (appState.view !== 'study' || !appState.session.currentCard || !appState.session.revealed) {
    return;
  }

  const card = appState.session.currentCard;
  const projections = appState.session.projections;
  if (!projections || !projections[rating]) return;

  const prevProgress = appState.progressMap.get(card.id)
    ? { ...appState.progressMap.get(card.id) }
    : null;
  const wasNew = !prevProgress || prevProgress.state === State.New;

  const outcome = projections[rating];
  const nextProgress = {
    cardId: card.id,
    ...outcome.card,
  };

  const logEntry = {
    id: `${card.id}|${outcome.log.review}`,
    cardId: card.id,
    deckId: card.deckId,
    ...outcome.log,
  };

  const todayKey = getTodayKey();

  // Save Undo snapshot before mutating
  appState.session.undoStack.push({
    card,
    prevProgress,
    logId: logEntry.id,
    todayKey,
    wasNew,
    deckId: card.deckId,
  });

  // Update in-memory state
  appState.progressMap.set(card.id, normalizeCardState(nextProgress));
  appState.reviewLogs.push(logEntry);
  appState.dailyReviews[todayKey] = Number(appState.dailyReviews[todayKey] || 0) + 1;

  if (wasNew) {
    if (!appState.dailyNewCounts[todayKey]) {
      appState.dailyNewCounts[todayKey] = {};
    }
    appState.dailyNewCounts[todayKey][card.deckId] =
      Number(appState.dailyNewCounts[todayKey][card.deckId] || 0) + 1;
  }

  appState.session.reviewedThisSession += 1;

  // Advance custom filtered queue (re-queue at end if rated Again so you master it!)
  if (Array.isArray(appState.session.customQueue)) {
    const idx = appState.session.customQueue.findIndex((c) => c.id === card.id);
    if (idx !== -1) appState.session.customQueue.splice(idx, 1);
    if (rating === Rating.Again) {
      appState.session.customQueue.push(card);
    }
  }

  // Persist to IndexedDB immediately & mark dirty for smart batched sync
  await Promise.all([
    db.put('progress', nextProgress),
    db.put('reviewLogs', logEntry),
    db.setMeta('dailyReviews', appState.dailyReviews),
    db.setMeta('dailyNewCounts', appState.dailyNewCounts),
  ]);
  await markProgressDirty({ scheduleBatch: true });

  // Ensure cardFront visibility resets before loading next card
  dom.cardFront.classList.remove('hidden');

  await loadNextStudyCard();
}

async function undoLastRating() {
  if (appState.view !== 'study' || appState.session.undoStack.length === 0) {
    return;
  }

  const snap = appState.session.undoStack.pop();
  if (!snap) return;

  // Restore previous progress
  if (snap.prevProgress) {
    appState.progressMap.set(snap.card.id, normalizeCardState(snap.prevProgress));
    await db.put('progress', { cardId: snap.card.id, ...snap.prevProgress });
  } else {
    appState.progressMap.delete(snap.card.id);
    await db.delete('progress', snap.card.id);
  }

  // Remove review log
  appState.reviewLogs = appState.reviewLogs.filter((l) => l.id !== snap.logId);
  await db.delete('reviewLogs', snap.logId);

  // Decrement daily counters
  const curRev = Number(appState.dailyReviews[snap.todayKey] || 0);
  appState.dailyReviews[snap.todayKey] = Math.max(0, curRev - 1);
  if (snap.wasNew && appState.dailyNewCounts[snap.todayKey]) {
    const curNew = Number(appState.dailyNewCounts[snap.todayKey][snap.deckId] || 0);
    appState.dailyNewCounts[snap.todayKey][snap.deckId] = Math.max(0, curNew - 1);
  }

  appState.session.reviewedThisSession = Math.max(0, appState.session.reviewedThisSession - 1);

  if (Array.isArray(appState.session.customQueue)) {
    appState.session.customQueue = appState.session.customQueue.filter((c) => c.id !== snap.card.id);
    appState.session.customQueue.unshift(snap.card);
  }

  await Promise.all([
    db.setMeta('dailyReviews', appState.dailyReviews),
    db.setMeta('dailyNewCounts', appState.dailyNewCounts),
  ]);
  await markProgressDirty({ scheduleBatch: true });

  dom.cardFront.classList.remove('hidden');
  await loadNextStudyCard(snap.card);
  showToast('Undid last rating');
}

function showStudyComplete(remainingUnseenBeyondCap) {
  dom.flashcard.classList.add('hidden');
  dom.studyFooter.classList.add('hidden');
  dom.studyComplete.classList.remove('hidden');
  dom.studyProgressFill.style.width = '100%';

  dom.completeReviewedCount.textContent = String(appState.session.reviewedThisSession);
  dom.completeStreakCount.textContent = String(calculateDailyStreak());

  if (remainingUnseenBeyondCap > 0) {
    dom.completeSummary.textContent = `You reached your daily limit for this deck. ${remainingUnseenBeyondCap} unseen new cards remain for future days.`;
    dom.btnStudyExtraNew.classList.remove('hidden');
  } else {
    dom.completeSummary.textContent = 'You finished all due cards in this deck for today.';
    dom.btnStudyExtraNew.classList.add('hidden');
  }

  // Automatically sync compact progress.json on session completion if allowed by network policy
  if (
    appState.session.reviewedThisSession > 0 &&
    isGitHubConfigured(appState.githubConfig) &&
    shouldAllowProgressSync({ manual: false })
  ) {
    syncWithGitHub({ silent: true, pullDecks: false, manual: false });
  }
}

async function hydrateCardImages(container, deckId, blobBucket = appState.session.activeBlobUrls) {
  const imgs = Array.from(container.querySelectorAll('img'));
  for (const img of imgs) {
    img.referrerPolicy = 'no-referrer';
    if (!img.alt) img.alt = 'Flashcard illustration';

    const rawSrc = (img.getAttribute('src') || '').trim();
    if (!rawSrc) continue;

    // Block unsafe schemes defensively
    if (/^(javascript:|vbscript:)/i.test(rawSrc)) {
      img.remove();
      continue;
    }

    if (/^(https?:|blob:)/i.test(rawSrc)) {
      attachImageFallback(img);
      continue;
    }

    // Lookup local Anki media filename in IndexedDB
    let decoded = rawSrc;
    try {
      decoded = decodeURIComponent(rawSrc);
    } catch (_) {
      decoded = rawSrc;
    }

    const mediaRow = await db.get('media', `${deckId}::${decoded}`);
    if (mediaRow && mediaRow.blob) {
      const blobUrl = URL.createObjectURL(mediaRow.blob);
      blobBucket.push(blobUrl);
      img.src = blobUrl;
      attachImageFallback(img);
    } else {
      replaceWithMediaFallback(img, decoded);
    }
  }
}

function attachImageFallback(img) {
  img.addEventListener(
    'error',
    () => replaceWithMediaFallback(img, img.alt || 'Image unavailable'),
    { once: true }
  );
}

function replaceWithMediaFallback(img, label) {
  const box = document.createElement('span');
  box.className = 'meta-line';
  box.textContent = `[Media: ${label}]`;
  img.replaceWith(box);
}

async function renderAudioControls(container, deckId, filenames) {
  container.textContent = '';
  const urls = [];

  if (!filenames || filenames.length === 0) {
    container.classList.add('hidden');
    return urls;
  }

  for (const name of filenames) {
    const mediaRow = await db.get('media', `${deckId}::${name}`);
    if (!mediaRow || !mediaRow.blob) continue;

    const url = URL.createObjectURL(mediaRow.blob);
    appState.session.activeBlobUrls.push(url);
    urls.push(url);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'audio-play-btn';
    btn.setAttribute('data-audio-url', url);
    btn.innerHTML =
      '<svg class="icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';

    const labelSpan = document.createElement('span');
    labelSpan.textContent = filenames.length > 1 ? `Play (${urls.length})` : 'Play Audio';
    btn.appendChild(labelSpan);

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      playAudioUrl(url, btn);
    });

    container.appendChild(btn);
  }

  if (urls.length > 0 && container === dom.cardAudioFront) {
    container.classList.remove('hidden');
  } else if (urls.length === 0) {
    container.classList.add('hidden');
  }

  return urls;
}

function stopActiveAudio() {
  if (appState.session.activeAudio) {
    try {
      appState.session.activeAudio.pause();
      appState.session.activeAudio.currentTime = 0;
    } catch (_) {}
    appState.session.activeAudio = null;
  }
  document.querySelectorAll('.audio-play-btn.is-playing').forEach((b) => b.classList.remove('is-playing'));
}

function playAudioUrl(url, buttonEl = null) {
  stopActiveAudio();
  const audio = new Audio(url);
  appState.session.activeAudio = audio;
  if (buttonEl) buttonEl.classList.add('is-playing');

  audio.addEventListener('ended', () => {
    if (buttonEl) buttonEl.classList.remove('is-playing');
    if (appState.session.activeAudio === audio) {
      appState.session.activeAudio = null;
    }
  });

  audio.play().catch(() => {
    if (buttonEl) buttonEl.classList.remove('is-playing');
  });
}

function replayCurrentAudio() {
  const urls = appState.session.currentSideAudioUrls;
  if (!urls || urls.length === 0) return;
  const activeBtn = document.querySelector(`button[data-audio-url="${CSS.escape(urls[0])}"]`);
  playAudioUrl(urls[0], activeBtn);
}

// ============================================================================
// 7B. Bookmarks/Flagging, MCQ Quiz Mode & Offline Card Search
// ============================================================================

function isCardFlagged(cardId) {
  return Boolean(appState.settings.flaggedCards?.[cardId]?.flagged);
}

function updateFlagButtonState(btnEl, flagged) {
  if (!btnEl) return;
  btnEl.classList.toggle('is-flagged', Boolean(flagged));
  btnEl.setAttribute('aria-pressed', flagged ? 'true' : 'false');
  btnEl.title = flagged ? 'Remove flag (F)' : 'Flag card (F)';
}

function createFlagIconElement() {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('class', 'icon-sm');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const p1 = document.createElementNS(svgNS, 'path');
  p1.setAttribute('d', 'M5 3v18');
  const p2 = document.createElementNS(svgNS, 'path');
  p2.setAttribute('d', 'M5 4h11l-2.5 5L16 14H5');
  svg.appendChild(p1);
  svg.appendChild(p2);
  return svg;
}

async function toggleCardFlag(cardId, { silent = false } = {}) {
  if (!cardId) return false;
  if (!appState.settings.flaggedCards || typeof appState.settings.flaggedCards !== 'object') {
    appState.settings.flaggedCards = {};
  }
  const next = !isCardFlagged(cardId);
  appState.settings.flaggedCards[cardId] = {
    flagged: next,
    updatedAt: new Date().toISOString(),
  };

  await persistSettings();
  if (!silent) {
    showToast(next ? 'Card flagged for revision' : 'Removed flag from card');
  }
  return next;
}

async function setCardsFlagged(cardIds, flagged = true) {
  if (!Array.isArray(cardIds) || cardIds.length === 0) return 0;
  if (!appState.settings.flaggedCards || typeof appState.settings.flaggedCards !== 'object') {
    appState.settings.flaggedCards = {};
  }
  const nowIso = new Date().toISOString();
  let changed = 0;
  for (const id of cardIds) {
    if (!id) continue;
    if (isCardFlagged(id) !== flagged) {
      appState.settings.flaggedCards[id] = { flagged, updatedAt: nowIso };
      changed += 1;
    }
  }
  if (changed > 0) {
    await persistSettings();
  }
  return changed;
}

function getFlaggedCards() {
  return appState.allCards.filter((c) => isCardFlagged(c.id));
}

function getWeakCards() {
  const latestRatingMap = buildLatestRatingMap(appState.reviewLogs);
  return appState.allCards.filter((c) => isCardWeak(c, appState.progressMap, latestRatingMap));
}

function refreshQuickRevisionAside() {
  const flaggedCount = getFlaggedCards().length;
  const weakCount = getWeakCards().length;
  const studiedCount = appState.allCards.filter((c) => isCardStudied(c, appState.progressMap)).length;

  dom.btnAsideFlagged.textContent = `Flagged (${flaggedCount})`;
  dom.btnAsideWeak.textContent = `Weak Cards (${weakCount})`;

  if (appState.allCards.length === 0) {
    dom.asideRevisionMeta.textContent =
      'Import decks to search facts offline, bookmark tricky cards, or take MCQ quizzes.';
  } else if (flaggedCount > 0 || weakCount > 0) {
    dom.asideRevisionMeta.textContent = `${studiedCount} studied · ${flaggedCount} flagged · ${weakCount} weak cards ready for revision.`;
  } else {
    dom.asideRevisionMeta.textContent = `${studiedCount} of ${appState.allCards.length} cards studied. Press F while studying to bookmark tricky facts.`;
  }
}

function cleanupQuizResources() {
  if (appState.quiz.activeBlobUrls.length > 0) {
    for (const url of appState.quiz.activeBlobUrls) {
      URL.revokeObjectURL(url);
    }
    appState.quiz.activeBlobUrls = [];
  }
}

function getQuizScopes() {
  const buckets = buildSubjectBuckets({
    allCards: appState.allCards,
    sections: appState.settings.sections,
    getDeckSectionId,
  });
  return [{ id: 'full-review', name: 'Full Review' }, ...buckets.map((b) => ({ id: b.id, name: b.name }))];
}

function renderQuizView() {
  const scopes = getQuizScopes();
  if (!scopes.some((s) => s.id === appState.quiz.scope)) {
    appState.quiz.scope = 'full-review';
  }

  const isRunning = appState.quiz.active;
  const isFinished = !isRunning && appState.quiz.finished;
  const isSetup = !isRunning && !isFinished;

  dom.quizHeaderBlock.classList.toggle('hidden', isRunning);
  dom.quizScopeTabs.classList.toggle('hidden', isRunning);
  dom.quizSetup.classList.toggle('hidden', !isSetup);
  dom.quizStage.classList.toggle('hidden', !isRunning);
  dom.quizResults.classList.toggle('hidden', !isFinished);

  if (isSetup) {
    renderQuizScopeTabs(scopes);
    renderQuizSetup(scopes);
  } else if (isRunning) {
    renderActiveQuizQuestion();
  } else if (isFinished) {
    renderQuizScopeTabs(scopes);
    renderQuizResults();
  }
}

function renderQuizScopeTabs(scopes) {
  dom.quizScopeTabs.textContent = '';

  for (const tab of scopes) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.role = 'tab';
    const active = appState.quiz.scope === tab.id;
    btn.className = `nav-link${active ? ' is-active' : ''}`;
    btn.textContent = tab.name;
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.addEventListener('click', () => {
      appState.quiz.scope = tab.id;
      appState.quiz.active = false;
      appState.quiz.finished = false;
      if (tab.id === 'full-review') {
        if (![5, 10, 15, 20].includes(Number(appState.quiz.countPerSubject))) {
          appState.quiz.countPerSubject = 10;
        }
      } else {
        if (
          appState.quiz.countPerSubject !== 'all' &&
          ![10, 20, 30].includes(Number(appState.quiz.countPerSubject))
        ) {
          appState.quiz.countPerSubject = 10;
        }
      }
      renderQuizView();
    });
    dom.quizScopeTabs.appendChild(btn);
  }
}

function renderQuizSetup(scopes) {
  const isFullReview = appState.quiz.scope === 'full-review';
  const activeScopeObj = scopes.find((s) => s.id === appState.quiz.scope) || {
    id: 'full-review',
    name: 'Full Review',
  };

  dom.quizSubtitle.textContent = isFullReview
    ? 'Mixed-subject MCQ review sampling studied questions from every subject'
    : `${activeScopeObj.name} multiple-choice quiz from your cards`;

  // Sync pool segmented buttons
  document.querySelectorAll('button[data-quiz-pool]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-quiz-pool') === appState.quiz.pool);
  });

  // Render count options dynamically (5/10/15/20 per subject for Full Review; 10/20/30/All for single subject)
  dom.quizCountLabel.textContent = isFullReview ? 'Questions per Subject' : 'Number of Questions';
  const countChoices = isFullReview
    ? [
        { val: 5, label: '5' },
        { val: 10, label: '10' },
        { val: 15, label: '15' },
        { val: 20, label: '20' },
      ]
    : [
        { val: 10, label: '10' },
        { val: 20, label: '20' },
        { val: 30, label: '30' },
        { val: 'all', label: 'All' },
      ];

  if (!countChoices.some((c) => String(c.val) === String(appState.quiz.countPerSubject))) {
    appState.quiz.countPerSubject = 10;
  }

  dom.quizCountGroup.textContent = '';
  for (const choice of countChoices) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `segmented-btn${String(appState.quiz.countPerSubject) === String(choice.val) ? ' active' : ''}`;
    btn.setAttribute('data-quiz-count', String(choice.val));
    btn.textContent = choice.label;
    btn.addEventListener('click', () => {
      appState.quiz.countPerSubject = choice.val === 'all' ? 'all' : Number(choice.val);
      renderQuizSetup(getQuizScopes());
    });
    dom.quizCountGroup.appendChild(btn);
  }

  const summary = computeQuizPoolSummary({
    allCards: appState.allCards,
    sections: appState.settings.sections,
    getDeckSectionId,
    progressMap: appState.progressMap,
    reviewLogs: appState.reviewLogs,
    isFlaggedFn: isCardFlagged,
    scope: appState.quiz.scope,
    pool: appState.quiz.pool,
    countPerSubject: appState.quiz.countPerSubject,
  });

  const poolNames = {
    studied: 'studied',
    weak: 'weak/missed',
    flagged: 'flagged',
    all: 'available',
  };
  const poolWord = poolNames[appState.quiz.pool] || 'available';

  if (isFullReview) {
    dom.quizPoolHeading.textContent = `Subjects Included (Up to ${appState.quiz.countPerSubject} Each)`;
  } else {
    dom.quizPoolHeading.textContent = `${activeScopeObj.name} Question Pool`;
  }

  dom.quizPoolList.textContent = '';
  if (summary.rows.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'meta-line';
    empty.textContent = 'No decks in this section yet.';
    dom.quizPoolList.appendChild(empty);
  } else {
    for (const row of summary.rows) {
      const item = document.createElement('div');
      item.className = 'quiz-pool-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'quiz-pool-name';
      nameEl.textContent = row.name;

      const metaEl = document.createElement('span');
      metaEl.className = `quiz-pool-meta mono-num${row.willPick > 0 ? ' is-ready' : ''}`;
      if (row.totalInSubject === 0) {
        metaEl.textContent = 'No decks';
      } else if (row.available === 0) {
        metaEl.textContent = `0 ${poolWord}`;
      } else {
        metaEl.textContent = `${row.willPick} picked (${row.available} ${poolWord})`;
      }

      item.appendChild(nameEl);
      item.appendChild(metaEl);
      dom.quizPoolList.appendChild(item);
    }
  }

  const canStart = summary.totalWillPick > 0;
  dom.btnStartQuiz.disabled = !canStart;
  dom.btnQuizStudyDrill.disabled = !canStart;
  dom.btnStartQuiz.textContent = canStart
    ? `Start MCQ Quiz (${summary.totalWillPick} ${summary.totalWillPick === 1 ? 'Question' : 'Questions'})`
    : 'Start MCQ Quiz';

  const showSwitchAll = appState.quiz.pool !== 'all' && !canStart && appState.allCards.length > 0;
  dom.btnQuizSwitchAll.classList.toggle('hidden', !showSwitchAll);

  if (canStart) {
    const subjectsWithCards = summary.rows.filter((r) => r.willPick > 0).length;
    if (isFullReview) {
      dom.quizSetupNote.textContent = `Ready: ${summary.totalWillPick} ${poolWord} questions sampled across ${subjectsWithCards} ${subjectsWithCards === 1 ? 'subject' : 'subjects'}, shuffled for exam-style recall.`;
    } else {
      dom.quizSetupNote.textContent = `Ready: ${summary.totalWillPick} of ${summary.totalAvailable} ${poolWord} questions in ${activeScopeObj.name}.`;
    }
  } else if (appState.allCards.length === 0) {
    dom.quizSetupNote.textContent =
      'Import at least one Anki .apkg deck first, then come back here for exam quizzes.';
  } else if (appState.quiz.pool === 'studied') {
    dom.quizSetupNote.textContent =
      'No studied cards in this selection yet. Study a few flashcards first, or switch to All Cards to quiz immediately.';
  } else if (appState.quiz.pool === 'weak') {
    dom.quizSetupNote.textContent =
      'No weak or missed cards in this selection right now — great retention!';
  } else if (appState.quiz.pool === 'flagged') {
    dom.quizSetupNote.textContent =
      'No flagged cards in this selection yet. Tap the flag icon (or press F) while studying to bookmark important facts.';
  } else {
    dom.quizSetupNote.textContent = 'No cards with readable question & answer text in this section yet.';
  }
}

function startQuizSession({ explicitCards = null, label = null } = {}) {
  const decksById = new Map(appState.decks.map((d) => [d.id, d]));

  const questions = generateMcqQuiz({
    allCards: appState.allCards,
    sections: appState.settings.sections,
    getDeckSectionId,
    getDeckDisplayName,
    decksById,
    progressMap: appState.progressMap,
    reviewLogs: appState.reviewLogs,
    isFlaggedFn: isCardFlagged,
    scope: appState.quiz.scope,
    pool: appState.quiz.pool,
    countPerSubject: appState.quiz.countPerSubject,
    explicitCards,
  });

  if (questions.length === 0) {
    showToast('No quiz questions available for this selection.', 'error');
    return;
  }

  closeSearchModal();
  cleanupQuizResources();

  if (appState.view === 'study') {
    cleanupStudyResources();
    dom.topbar.classList.remove('is-studying');
    dom.viewStudy.classList.add('hidden');
  }

  appState.activeSection = 'quiz';
  appState.view = 'quiz';
  dom.viewHome.classList.add('hidden');
  dom.viewQuiz.classList.remove('hidden');

  appState.quiz.active = true;
  appState.quiz.finished = false;
  appState.quiz.questions = questions;
  appState.quiz.index = 0;
  appState.quiz.answered = false;
  appState.quiz.correctCount = 0;
  appState.quiz.missed = [];
  appState.quiz.subjectStats = {};
  appState.quiz.startedAtMs = Date.now();
  appState.quiz.customLabel = label || null;

  renderSectionNav();
  renderQuizView();
}

async function renderActiveQuizQuestion() {
  cleanupQuizResources();

  const q = appState.quiz.questions[appState.quiz.index];
  if (!q) {
    appState.quiz.active = false;
    appState.quiz.finished = true;
    renderQuizView();
    return;
  }

  appState.quiz.answered = false;

  const total = appState.quiz.questions.length;
  const pct = Math.round((appState.quiz.index / Math.max(total, 1)) * 100);
  dom.quizProgressFill.style.width = `${pct}%`;
  dom.quizCounter.textContent = `${appState.quiz.index + 1} / ${total}`;
  dom.quizQuestionSubject.textContent = q.subjectName;
  dom.quizLiveScore.textContent = `${appState.quiz.correctCount} correct`;
  dom.quizQuestionDeck.textContent = q.deckName;

  updateFlagButtonState(dom.btnQuizFlag, isCardFlagged(q.cardId));

  dom.quizQuestionPrompt.innerHTML = sanitizeCardHtml(q.questionHtml);
  await hydrateCardImages(dom.quizQuestionPrompt, q.deckId, appState.quiz.activeBlobUrls);

  dom.quizOptions.textContent = '';
  q.options.forEach((opt, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'quiz-option-btn';
    btn.setAttribute('data-option-index', String(idx));

    const keyEl = document.createElement('span');
    keyEl.className = 'quiz-option-key';
    keyEl.textContent = String(idx + 1);

    const textEl = document.createElement('span');
    textEl.className = 'quiz-option-text';
    textEl.textContent = opt.text;

    btn.appendChild(keyEl);
    btn.appendChild(textEl);
    btn.addEventListener('click', () => handleQuizOptionSelect(idx));
    dom.quizOptions.appendChild(btn);
  });

  dom.quizFeedback.classList.add('hidden');
  dom.btnQuizNext.classList.add('hidden');
}

function handleQuizOptionSelect(optIdx) {
  if (!appState.quiz.active || appState.quiz.answered) return;
  const q = appState.quiz.questions[appState.quiz.index];
  if (!q || !q.options[optIdx]) return;

  appState.quiz.answered = true;
  const chosen = q.options[optIdx];
  const isCorrect = Boolean(chosen.isCorrect);

  if (!appState.quiz.subjectStats[q.subjectName]) {
    appState.quiz.subjectStats[q.subjectName] = { correct: 0, total: 0 };
  }
  appState.quiz.subjectStats[q.subjectName].total += 1;

  if (isCorrect) {
    appState.quiz.correctCount += 1;
    appState.quiz.subjectStats[q.subjectName].correct += 1;
  } else {
    appState.quiz.missed.push({
      card: q.card,
      cardId: q.cardId,
      subjectName: q.subjectName,
      deckName: q.deckName,
      questionText: q.questionText,
      pickedText: chosen.text,
      correctAnswer: q.correctAnswer,
    });
  }

  const buttons = Array.from(dom.quizOptions.querySelectorAll('button.quiz-option-btn'));
  buttons.forEach((btn, idx) => {
    const opt = q.options[idx];
    btn.disabled = true;
    if (opt.isCorrect) {
      btn.classList.add('is-correct');
    } else if (idx === optIdx && !isCorrect) {
      btn.classList.add('is-wrong');
    } else {
      btn.classList.add('is-dimmed');
    }
  });

  dom.quizLiveScore.textContent = `${appState.quiz.correctCount} correct`;

  dom.quizFeedbackStatus.textContent = isCorrect ? 'Correct' : 'Incorrect';
  dom.quizFeedbackStatus.classList.toggle('is-correct', isCorrect);
  dom.quizFeedbackStatus.classList.toggle('is-wrong', !isCorrect);

  const detailText =
    q.fullAnswerText && q.fullAnswerText.length > q.correctAnswer.length + 6
      ? q.fullAnswerText
      : q.correctAnswer;
  dom.quizFeedbackAnswer.textContent = isCorrect
    ? detailText !== q.correctAnswer
      ? `Note: ${detailText}`
      : 'Nice recall.'
    : `Correct answer: ${detailText}`;
  dom.quizFeedback.classList.remove('hidden');

  const isLast = appState.quiz.index >= appState.quiz.questions.length - 1;
  dom.quizNextLabel.textContent = isLast ? 'See Results' : 'Next Question';
  dom.btnQuizNext.classList.remove('hidden');
}

function advanceQuizQuestion() {
  if (!appState.quiz.active || !appState.quiz.answered) return;
  appState.quiz.index += 1;
  if (appState.quiz.index >= appState.quiz.questions.length) {
    cleanupQuizResources();
    appState.quiz.active = false;
    appState.quiz.finished = true;
    dom.quizProgressFill.style.width = '100%';
    renderQuizView();
  } else {
    renderActiveQuizQuestion();
  }
}

function renderQuizResults() {
  const total = appState.quiz.questions.length;
  const correct = appState.quiz.correctCount;
  const pct = total > 0 ? Math.round((correct / total) * 100) : 0;
  const elapsedSec = Math.max(1, Math.round((Date.now() - (appState.quiz.startedAtMs || Date.now())) / 1000));
  const mins = Math.floor(elapsedSec / 60);
  const secs = elapsedSec % 60;
  const timeStr = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;

  dom.quizFinalScore.textContent = `${correct} / ${total}`;
  dom.quizFinalPct.textContent = `${pct}%`;
  dom.quizFinalTime.textContent = timeStr;

  const missedCount = appState.quiz.missed.length;
  if (missedCount === 0) {
    dom.quizResultsSummary.textContent = 'Perfect score! Every question answered correctly.';
  } else if (pct >= 80) {
    dom.quizResultsSummary.textContent = `Strong exam readiness — ${missedCount} ${missedCount === 1 ? 'question' : 'questions'} to review below.`;
  } else {
    dom.quizResultsSummary.textContent = `You missed ${missedCount} ${missedCount === 1 ? 'question' : 'questions'}. Retry missed items or flag them for quick revision.`;
  }

  dom.btnQuizRetryMissed.classList.toggle('hidden', missedCount === 0);
  dom.btnQuizFlagMissed.classList.toggle('hidden', missedCount === 0);

  // Per-subject score breakdown (shown when >= 2 subjects participated)
  const subjectEntries = Object.entries(appState.quiz.subjectStats || {});
  dom.quizSubjectScoresWrap.classList.toggle('hidden', subjectEntries.length <= 1);
  dom.quizSubjectScores.textContent = '';

  if (subjectEntries.length > 1) {
    subjectEntries.sort((a, b) => a[0].localeCompare(b[0]));
    for (const [subName, st] of subjectEntries) {
      const subPct = st.total > 0 ? Math.round((st.correct / st.total) * 100) : 0;
      const item = document.createElement('div');
      item.className = 'breakdown-item';

      const top = document.createElement('div');
      top.className = 'breakdown-top';
      const nameEl = document.createElement('span');
      nameEl.className = 'breakdown-name';
      nameEl.textContent = subName;
      const valEl = document.createElement('span');
      valEl.className = 'breakdown-val mono-num';
      valEl.textContent = `${st.correct} / ${st.total} (${subPct}%)`;
      top.appendChild(nameEl);
      top.appendChild(valEl);

      const track = document.createElement('div');
      track.className = 'breakdown-track';
      const fill = document.createElement('div');
      const tone = subPct >= 75 ? 'is-good' : subPct >= 50 ? 'is-hard' : 'is-again';
      fill.className = `breakdown-fill ${tone}`;
      fill.style.width = `${Math.max(4, subPct)}%`;
      track.appendChild(fill);

      item.appendChild(top);
      item.appendChild(track);
      dom.quizSubjectScores.appendChild(item);
    }
  }

  // Missed questions review list
  dom.quizMissedWrap.classList.toggle('hidden', missedCount === 0);
  dom.quizMissedList.textContent = '';

  for (const m of appState.quiz.missed) {
    const row = document.createElement('div');
    row.className = 'quiz-missed-item';

    const top = document.createElement('div');
    top.className = 'quiz-missed-top';

    const qEl = document.createElement('div');
    qEl.className = 'quiz-missed-q';
    qEl.textContent = m.questionText;

    const flagBtn = document.createElement('button');
    flagBtn.type = 'button';
    flagBtn.className = 'icon-btn flag-btn';
    flagBtn.appendChild(createFlagIconElement());
    updateFlagButtonState(flagBtn, isCardFlagged(m.cardId));
    flagBtn.addEventListener('click', async () => {
      const flagged = await toggleCardFlag(m.cardId);
      updateFlagButtonState(flagBtn, flagged);
    });

    top.appendChild(qEl);
    top.appendChild(flagBtn);

    const meta = document.createElement('div');
    meta.className = 'search-result-meta';
    meta.textContent = `${m.subjectName} · ${m.deckName}`;

    const answers = document.createElement('div');
    answers.className = 'quiz-missed-answers';
    const pickedEl = document.createElement('span');
    pickedEl.className = 'quiz-missed-picked';
    pickedEl.textContent = `Your answer: ${m.pickedText}`;
    const correctEl = document.createElement('span');
    correctEl.className = 'quiz-missed-correct';
    correctEl.textContent = `Correct: ${m.correctAnswer}`;
    answers.appendChild(pickedEl);
    answers.appendChild(correctEl);

    row.appendChild(top);
    row.appendChild(meta);
    row.appendChild(answers);
    dom.quizMissedList.appendChild(row);
  }
}

function exitActiveQuiz() {
  cleanupQuizResources();
  appState.quiz.active = false;
  appState.quiz.finished = false;
  renderQuizView();
}

// --- Offline Card Search & Bookmark Browser ---

function openSearchModal({ filter = null, section = null } = {}) {
  if (filter) appState.search.filter = filter;
  if (section) appState.search.section = section;

  // Populate section dropdown
  dom.selectSearchSection.textContent = '';
  const allOpt = document.createElement('option');
  allOpt.value = 'all';
  allOpt.textContent = 'All Sections';
  dom.selectSearchSection.appendChild(allOpt);

  for (const sec of appState.settings.sections) {
    const opt = document.createElement('option');
    opt.value = sec.id;
    opt.textContent = sec.name;
    dom.selectSearchSection.appendChild(opt);
  }

  const hasOthers = appState.allCards.some((c) => !getDeckSectionId(c.deckId));
  if (hasOthers) {
    const othersOpt = document.createElement('option');
    othersOpt.value = 'others';
    othersOpt.textContent = 'Others';
    dom.selectSearchSection.appendChild(othersOpt);
  }

  const validSecValues = Array.from(dom.selectSearchSection.options).map((o) => o.value);
  if (!validSecValues.includes(appState.search.section)) {
    appState.search.section = 'all';
  }
  dom.selectSearchSection.value = appState.search.section;
  dom.inputCardSearch.value = appState.search.query;

  dom.modalSearch.classList.remove('hidden');
  renderSearchResults();
  setTimeout(() => dom.inputCardSearch.focus(), 30);
}

function closeSearchModal() {
  dom.modalSearch.classList.add('hidden');
}

function renderSearchResults() {
  document.querySelectorAll('button[data-search-filter]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-search-filter') === appState.search.filter);
  });

  const query = (appState.search.query || '').trim().toLowerCase();
  const filter = appState.search.filter;
  const sectionFilter = appState.search.section;

  const decksById = new Map(appState.decks.map((d) => [d.id, d]));
  const latestRatingMap = buildLatestRatingMap(appState.reviewLogs);

  const matched = [];
  for (const card of appState.allCards) {
    const flagged = isCardFlagged(card.id);
    const weak = isCardWeak(card, appState.progressMap, latestRatingMap);

    if (filter === 'flagged' && !flagged) continue;
    if (filter === 'weak' && !weak) continue;

    const secId = getDeckSectionId(card.deckId) || 'others';
    if (sectionFilter !== 'all' && secId !== sectionFilter) continue;

    const deck = decksById.get(card.deckId);
    const deckName = deck ? getDeckDisplayName(deck) : 'Deck';
    const sectionName = secId === 'others' ? 'Others' : getSectionName(secId) || 'Others';
    const pair = extractCardTextPair(card);

    if (query) {
      const hay = `${pair.questionText} ${pair.fullAnswerText} ${deckName} ${sectionName}`.toLowerCase();
      if (!hay.includes(query)) continue;
    }

    matched.push({ card, pair, deckName, sectionName, flagged, weak });
  }

  appState.search.matchedCards = matched.map((m) => m.card);

  const total = matched.length;
  const limit = 80;
  dom.searchResultsCount.textContent =
    total > limit
      ? `Showing first ${limit} of ${total} matching cards`
      : `${total} ${total === 1 ? 'card' : 'cards'}`;

  dom.btnSearchStudyFiltered.classList.toggle('hidden', total === 0);
  dom.btnSearchQuizFiltered.classList.toggle('hidden', total === 0);

  dom.searchResultsList.textContent = '';

  if (total === 0) {
    const empty = document.createElement('p');
    empty.className = 'meta-line';
    if (appState.allCards.length === 0) {
      empty.textContent = 'No cards loaded yet. Import an .apkg deck to search offline.';
    } else if (filter === 'flagged') {
      empty.textContent = 'No flagged cards match this filter. Tap the flag icon (or press F) while studying.';
    } else if (filter === 'weak') {
      empty.textContent = 'No weak cards match this filter right now.';
    } else {
      empty.textContent = 'No cards match your search.';
    }
    dom.searchResultsList.appendChild(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const item of matched.slice(0, limit)) {
    const row = document.createElement('div');
    row.className = 'search-result-row';
    row.setAttribute('role', 'listitem');

    const main = document.createElement('div');
    main.className = 'search-result-main';

    const frontEl = document.createElement('div');
    frontEl.className = 'search-result-front';
    frontEl.textContent = item.pair.questionText || '(Media card)';

    const backEl = document.createElement('div');
    backEl.className = 'search-result-back';
    const answerPreview = item.pair.answerText || item.pair.fullAnswerText || '';
    backEl.textContent =
      answerPreview.length > 180 ? `${answerPreview.slice(0, 177).trim()}…` : answerPreview;

    const metaEl = document.createElement('div');
    metaEl.className = 'search-result-meta';
    metaEl.textContent = `${item.sectionName} · ${item.deckName}`;
    if (item.weak) {
      const sep = document.createTextNode(' · ');
      const weakSpan = document.createElement('span');
      weakSpan.className = 'is-weak';
      weakSpan.textContent = 'Weak';
      metaEl.appendChild(sep);
      metaEl.appendChild(weakSpan);
    }

    main.appendChild(frontEl);
    if (answerPreview) main.appendChild(backEl);
    main.appendChild(metaEl);

    const flagBtn = document.createElement('button');
    flagBtn.type = 'button';
    flagBtn.className = 'icon-btn flag-btn';
    flagBtn.appendChild(createFlagIconElement());
    updateFlagButtonState(flagBtn, item.flagged);
    flagBtn.addEventListener('click', async () => {
      const next = await toggleCardFlag(item.card.id, { silent: true });
      updateFlagButtonState(flagBtn, next);
      if (appState.search.filter === 'flagged' && !next) {
        renderSearchResults();
      }
    });

    row.appendChild(main);
    row.appendChild(flagBtn);
    fragment.appendChild(row);
  }

  dom.searchResultsList.appendChild(fragment);
}

// ============================================================================
// 8. Optional Mobile Swipe Gestures (with Vertical Scroll Guard)
// ============================================================================

const swipe = {
  active: false,
  locked: false, // true once confirmed horizontal swipe
  startX: 0,
  startY: 0,
  dx: 0,
};

function setupSwipeGestures() {
  const card = dom.flashcard;

  card.addEventListener(
    'touchstart',
    (e) => {
      if (!appState.settings.swipeEnabled || !appState.session.revealed || e.touches.length !== 1) {
        return;
      }
      swipe.active = true;
      swipe.locked = false;
      swipe.startX = e.touches[0].clientX;
      swipe.startY = e.touches[0].clientY;
      swipe.dx = 0;
    },
    { passive: true }
  );

  card.addEventListener(
    'touchmove',
    (e) => {
      if (!swipe.active || e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - swipe.startX;
      const dy = e.touches[0].clientY - swipe.startY;

      if (!swipe.locked) {
        // Cancel swipe if user is scrolling vertically
        if (Math.abs(dy) > 12 && Math.abs(dy) >= Math.abs(dx)) {
          swipe.active = false;
          resetSwipeTransform();
          return;
        }
        if (Math.abs(dx) > 16 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          swipe.locked = true;
          card.classList.add('is-dragging');
        } else {
          return;
        }
      }

      swipe.dx = dx;
      const clamped = Math.max(-160, Math.min(160, dx));
      const rot = clamped * 0.03;
      card.style.transform = `translate3d(${clamped}px, 0, 0) rotate(${rot}deg)`;

      const progress = Math.min(1, Math.abs(clamped) / 88);
      if (clamped < 0) {
        dom.swipeLeft.style.opacity = String(progress);
        dom.swipeRight.style.opacity = '0';
      } else {
        dom.swipeRight.style.opacity = String(progress);
        dom.swipeLeft.style.opacity = '0';
      }
    },
    { passive: true }
  );

  const finishSwipe = () => {
    if (!swipe.active) return;
    const dx = swipe.dx;
    const wasLocked = swipe.locked;
    swipe.active = false;
    swipe.locked = false;
    swipe.dx = 0;
    card.classList.remove('is-dragging');

    if (wasLocked && Math.abs(dx) >= 88) {
      const rating = dx > 0 ? Rating.Good : Rating.Again;
      resetSwipeTransform();
      submitRating(rating);
    } else {
      resetSwipeTransform();
    }
  };

  card.addEventListener('touchend', finishSwipe, { passive: true });
  card.addEventListener('touchcancel', finishSwipe, { passive: true });
}

function resetSwipeTransform() {
  dom.flashcard.style.transform = '';
  dom.flashcard.classList.remove('is-dragging');
  dom.swipeLeft.style.opacity = '0';
  dom.swipeRight.style.opacity = '0';
}

// ============================================================================
// 9. GitHub Two-Way Sync (Auto-load /decks + Timestamp-Merged progress.json)
// ============================================================================

function buildLocalProgressPayload() {
  const cardsObj = {};
  for (const [cardId, state] of appState.progressMap.entries()) {
    cardsObj[cardId] = state;
  }

  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    settings: { ...appState.settings },
    cards: cardsObj,
    dailyNewCounts: appState.dailyNewCounts,
    dailyReviews: appState.dailyReviews,
    reviewLogs: appState.reviewLogs.slice(-10000),
  };
}

async function applyMergedProgressPayload(merged) {
  const progressRows = Object.entries(merged.cards || {}).map(([cardId, state]) => ({
    cardId,
    ...normalizeCardState(state),
  }));

  const logRows = (merged.reviewLogs || []).map((l) => ({
    id: l.id || `${l.cardId}|${l.review}`,
    ...l,
  }));

  await Promise.all([
    db.putMany('progress', progressRows),
    db.putMany('reviewLogs', logRows),
    db.setMeta('dailyNewCounts', merged.dailyNewCounts || {}),
    db.setMeta('dailyReviews', merged.dailyReviews || {}),
    db.setMeta('settings', merged.settings || appState.settings),
  ]);

  await loadStateFromDB();
}

async function markProgressDirty({ scheduleBatch = false } = {}) {
  appState.hasUnsyncedProgress = true;
  await db.setMeta('hasUnsyncedProgress', true);
  refreshSyncIndicators();

  if (!scheduleBatch) return;
  if (!isGitHubConfigured(appState.githubConfig)) return;
  if (!shouldAllowProgressSync({ manual: false })) return;

  // Coalesce multiple reviews into a single low-data push (45s on Cellular, 12s on Wi-Fi)
  if (appState.debouncedSyncTimer) {
    clearTimeout(appState.debouncedSyncTimer);
  }
  const net = getNetworkProfile();
  const delayMs = net.tier === 'cellular' ? 45000 : 12000;
  appState.debouncedSyncTimer = setTimeout(() => {
    appState.debouncedSyncTimer = null;
    if (appState.hasUnsyncedProgress && shouldAllowProgressSync({ manual: false })) {
      syncWithGitHub({ silent: true, pullDecks: false, manual: false });
    }
  }, delayMs);
}

async function syncWithGitHub({
  silent = false,
  pullDecks = true,
  forceHeavy = false,
  manual = !silent,
} = {}) {
  if (!isGitHubConfigured(appState.githubConfig)) {
    refreshSyncIndicators();
    if (!silent) openSettingsModal();
    return;
  }

  const net = getNetworkProfile();
  if (!net.online) {
    setSyncStatus('offline');
    if (!silent) showToast('Offline — changes are saved locally and will sync when connected.', 'error');
    return;
  }

  if (!shouldAllowProgressSync({ manual })) {
    refreshSyncIndicators();
    return;
  }

  if (appState.syncStatus === 'syncing') return;
  if (appState.debouncedSyncTimer) {
    clearTimeout(appState.debouncedSyncTimer);
    appState.debouncedSyncTimer = null;
  }

  appState.lastSyncAttemptMs = Date.now();
  setSyncStatus('syncing');

  try {
    let importedDecksCount = 0;
    let uploadedDecksCount = 0;
    const allowHeavy = shouldTransferHeavyDecks({ forceHeavy });

    // 1. Heavy .apkg transfers (Wi-Fi / Broadband or explicit user override only)
    if (allowHeavy) {
      appState.deferredDecksOnCellular = false;

      // 1a. Flush any .apkg uploads queued while offline or on cellular
      const pendingUploads = await db.getAll('pendingUploads').catch(() => []);
      for (const item of pendingUploads) {
        if (!item || !item.name || !item.buffer) continue;
        showImportProgress(50, `Uploading queued deck ${item.name} to GitHub...`);
        const uploaded = await uploadApkgToRepo(appState.githubConfig, item.name, item.buffer);
        if (uploaded.sha) {
          appState.syncedRepoFiles[uploaded.name] = uploaded.sha;
          await db.setMeta('syncedRepoFiles', appState.syncedRepoFiles);
        }
        await db.delete('pendingUploads', item.name);
        uploadedDecksCount += 1;
      }

      // 1b. Auto-load any new or updated .apkg files from /decks
      if (pullDecks) {
        const repoFiles = await listRepoDecks(appState.githubConfig);
        for (const fileMeta of repoFiles) {
          const cachedSha = appState.syncedRepoFiles[fileMeta.name];
          if (cachedSha && cachedSha === fileMeta.sha) {
            continue; // Already cached locally in IndexedDB
          }

          showImportProgress(15, `Downloading ${fileMeta.name} from GitHub...`);
          const buffer = await downloadRepoDeck(appState.githubConfig, fileMeta);
          const { decks, cards, mediaEntries } = await parseApkg(
            buffer,
            fileMeta.name,
            (pct, label) => showImportProgress(pct, label)
          );

          await db.putMany('decks', decks);
          await db.putMany('cards', cards);
          await db.putMany('media', mediaEntries);

          appState.syncedRepoFiles[fileMeta.name] = fileMeta.sha;
          await db.setMeta('syncedRepoFiles', appState.syncedRepoFiles);
          importedDecksCount += decks.length;
        }
      }
      hideImportProgress();
    } else if (pullDecks) {
      // On Cellular in Smart mode: skip heavy .apkg downloads & uploads to preserve mobile data
      appState.deferredDecksOnCellular = true;
    }

    // 2. Lightweight progress.json sync with ETag (304 Not Modified transfers 0 bytes when unchanged)
    const timeoutMs = net.tier === 'cellular' ? 22000 : 30000;
    const useConditionalEtag = !appState.hasUnsyncedProgress ? appState.remoteProgressEtag : null;
    const remote = await fetchRemoteProgress(appState.githubConfig, {
      etag: useConditionalEtag,
      timeoutMs,
    });

    if (remote.notModified && !appState.hasUnsyncedProgress) {
      // Zero bytes downloaded & zero bytes uploaded — already in sync with desktop!
      appState.lastSyncedAt = new Date().toISOString();
      await db.setMeta('lastSyncedAt', appState.lastSyncedAt);
      if (uploadedDecksCount > 0 || importedDecksCount > 0) {
        await loadStateFromDB();
      }
      setSyncStatus('synced');
      if (appState.view === 'home') {
        renderHome();
      } else if (appState.view === 'quiz' && !appState.quiz.active && !appState.quiz.finished) {
        renderQuizView();
      }

      if (!silent) {
        const msg =
          net.tier === 'cellular' && !allowHeavy
            ? 'Progress up to date (low-data cellular mode; decks wait for Wi-Fi)'
            : 'Already up to date with GitHub';
        showToast(msg, 'success');
      }
      return;
    }

    const localPayload = buildLocalProgressPayload();
    const merged = mergeProgressPayloads(localPayload, remote.data);

    // Push back to GitHub if we have local changes or remote file didn't exist yet
    const needsPush = appState.hasUnsyncedProgress || !remote.data || !remote.sha;
    let finalMerged = merged;

    if (needsPush) {
      const pushRes = await pushProgressToRepo(appState.githubConfig, merged, remote.sha, {
        timeoutMs,
      });
      finalMerged = pushRes.merged;
      // Clear ETag so next conditional check gets the new server ETag cleanly
      appState.remoteProgressEtag = null;
      await db.setMeta('remoteProgressEtag', null);
    } else if (remote.etag) {
      appState.remoteProgressEtag = remote.etag;
      await db.setMeta('remoteProgressEtag', remote.etag);
    }

    await applyMergedProgressPayload(finalMerged);

    appState.hasUnsyncedProgress = false;
    appState.lastSyncedAt = new Date().toISOString();
    await Promise.all([
      db.setMeta('hasUnsyncedProgress', false),
      db.setMeta('lastSyncedAt', appState.lastSyncedAt),
    ]);

    setSyncStatus('synced');
    renderSectionNav();
    refreshQuickRevisionAside();
    scheduleStudyReminders({ checkCatchUp: false });
    if (appState.view === 'home') {
      renderHome();
    } else if (appState.view === 'quiz' && !appState.quiz.active && !appState.quiz.finished) {
      renderQuizView();
    }

    if (!silent) {
      const parts = [];
      if (importedDecksCount > 0) {
        parts.push(`loaded ${importedDecksCount} ${importedDecksCount === 1 ? 'deck' : 'decks'}`);
      }
      if (uploadedDecksCount > 0) {
        parts.push(`uploaded ${uploadedDecksCount} queued ${uploadedDecksCount === 1 ? 'deck' : 'decks'}`);
      }
      if (parts.length > 0) {
        showToast(`Synced progress & ${parts.join(', ')}`, 'success');
      } else if (net.tier === 'cellular' && !allowHeavy) {
        showToast('Synced compact progress (low-data cellular mode; decks wait for Wi-Fi)', 'success');
      } else {
        showToast('Synced progress with GitHub', 'success');
      }
    } else if (importedDecksCount > 0 || uploadedDecksCount > 0) {
      const bits = [];
      if (importedDecksCount > 0) bits.push(`loaded ${importedDecksCount} new ${importedDecksCount === 1 ? 'deck' : 'decks'}`);
      if (uploadedDecksCount > 0) bits.push(`uploaded ${uploadedDecksCount} queued ${uploadedDecksCount === 1 ? 'deck' : 'decks'}`);
      showToast(`Wi-Fi sync: ${bits.join(' & ')}`, 'success');
    }
  } catch (err) {
    hideImportProgress();
    setSyncStatus(navigator.onLine ? 'error' : 'offline');
    if (!silent) {
      showToast(err?.message || 'GitHub sync failed. Data remains safely cached offline.', 'error');
    }
  }
}

function setSyncStatus(status) {
  appState.syncStatus = status;
  refreshSyncIndicators();
}

function refreshSyncIndicators() {
  const configured = isGitHubConfigured(appState.githubConfig);
  const net = getNetworkProfile();
  const trigger = dom.btnSyncHeader;
  const queuedUploads = appState.pendingUploadNames.length;

  trigger.classList.remove('is-syncing', 'is-synced', 'is-error');

  // Toggle non-intrusive offline banner
  dom.offlineBanner.classList.toggle('hidden', net.online);
  if (!net.online) {
    const pendingBits = [];
    if (appState.hasUnsyncedProgress) pendingBits.push('activity pending');
    if (queuedUploads > 0) pendingBits.push(`${queuedUploads} deck ${queuedUploads === 1 ? 'upload' : 'uploads'} queued`);
    dom.offlineBannerText.textContent =
      pendingBits.length > 0
        ? `Offline mode — ${pendingBits.join(' · ')}. Will sync automatically when connected.`
        : 'Offline mode — studying from local cache. Progress will sync automatically when connected.';
  }

  if (!net.online) {
    dom.syncStatusLabel.textContent = 'Offline';
    dom.asideSyncState.textContent = 'Offline';
    dom.asideSyncState.classList.remove('is-connected');
  } else if (!configured) {
    dom.syncStatusLabel.textContent = 'Connect';
    dom.asideSyncState.textContent = 'Not connected';
    dom.asideSyncState.classList.remove('is-connected');
  } else if (appState.syncStatus === 'syncing') {
    trigger.classList.add('is-syncing');
    dom.syncStatusLabel.textContent = 'Syncing';
    dom.asideSyncState.textContent = 'Syncing...';
    dom.asideSyncState.classList.add('is-connected');
  } else if (appState.syncStatus === 'error') {
    trigger.classList.add('is-error');
    dom.syncStatusLabel.textContent = 'Retry';
    dom.asideSyncState.textContent = 'Sync paused';
    dom.asideSyncState.classList.remove('is-connected');
  } else if (appState.hasUnsyncedProgress || queuedUploads > 0) {
    dom.syncStatusLabel.textContent = net.tier === 'cellular' && appState.syncPolicy === 'wifi-only' ? 'Wi-Fi Wait' : 'Pending';
    dom.asideSyncState.textContent = 'Pending sync';
    dom.asideSyncState.classList.add('is-connected');
  } else if (appState.syncStatus === 'synced' || appState.lastSyncedAt) {
    trigger.classList.add('is-synced');
    dom.syncStatusLabel.textContent = 'Synced';
    dom.asideSyncState.textContent = 'Synced';
    dom.asideSyncState.classList.add('is-connected');
  } else {
    dom.syncStatusLabel.textContent = 'Sync';
    dom.asideSyncState.textContent = 'Connected';
    dom.asideSyncState.classList.add('is-connected');
  }

  // Update Home Aside GitHub summary + Smart Network Hint
  if (configured) {
    const { owner, repo, branch } = appState.githubConfig;
    const syncTime = appState.lastSyncedAt
      ? `Last synced ${formatRelativeTime(appState.lastSyncedAt)}.`
      : 'Ready to sync /decks and progress.json.';
    dom.asideRepoInfo.textContent = `${owner}/${repo} (${branch}) — ${syncTime}`;
    dom.btnAsideConnect.textContent = 'Settings';
    dom.btnAsideSync.classList.remove('hidden');

    const hintParts = [net.label];
    if (!net.online) {
      hintParts.push('Changes queued locally');
    } else if (appState.syncPolicy === 'wifi-only' && net.tier !== 'wifi') {
      hintParts.push('Wi-Fi only mode (0 cellular data)');
    } else if (appState.syncPolicy === 'auto' && net.tier === 'cellular') {
      hintParts.push('Low-data progress only; .apkg waits for Wi-Fi');
    } else {
      hintParts.push('Full deck & progress sync');
    }
    if (queuedUploads > 0) {
      hintParts.push(`${queuedUploads} deck ${queuedUploads === 1 ? 'upload' : 'uploads'} waiting for Wi-Fi`);
    }
    dom.asideNetworkHint.textContent = hintParts.join(' · ');
    dom.asideNetworkHint.classList.remove('hidden');

    // Offer one-tap override if user wants to transfer large decks over cellular right now
    const showForceDeckBtn =
      net.online &&
      !shouldTransferHeavyDecks({ forceHeavy: false }) &&
      (appState.deferredDecksOnCellular || queuedUploads > 0);
    dom.btnAsideSyncFull.classList.toggle('hidden', !showForceDeckBtn);
  } else {
    dom.asideRepoInfo.innerHTML =
      'Connect a GitHub repository to auto-load <code>/decks/*.apkg</code>, commit uploads, and sync <code>progress.json</code> across devices.';
    dom.asideNetworkHint.textContent = '';
    dom.asideNetworkHint.classList.add('hidden');
    dom.btnAsideConnect.textContent = 'Connect GitHub';
    dom.btnAsideSync.classList.add('hidden');
    dom.btnAsideSyncFull.classList.add('hidden');
  }

  // Keep Settings live summary fresh when modal is open
  if (dom.settingsNetworkSummary) {
    const modeDesc =
      appState.syncPolicy === 'wifi-only'
        ? 'Wi-Fi Only: uses 0 cellular data and syncs automatically as soon as Wi-Fi connects.'
        : appState.syncPolicy === 'always-full'
          ? 'Always Full: syncs both progress and .apkg decks over cellular and Wi-Fi.'
          : 'Smart: syncs tiny progress updates on cellular (0 bytes if unchanged) and waits for Wi-Fi before downloading or uploading large .apkg decks.';
    const queueNote =
      queuedUploads > 0 ? ` (${queuedUploads} queued ${queuedUploads === 1 ? 'deck' : 'decks'} waiting for Wi-Fi.)` : '';
    dom.settingsNetworkSummary.textContent = `Current network: ${net.label}. ${modeDesc}${queueNote}`;
  }
}

// ============================================================================
// 10. Theme, Settings Modal & Per-Deck Options Modal
// ============================================================================

function applyTheme(theme, persist = true) {
  const clean = theme === 'light' ? 'light' : 'dark';
  appState.theme = clean;
  document.documentElement.setAttribute('data-theme', clean);

  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', clean === 'light' ? '#F7F4EE' : '#141210');

  if (clean === 'light') {
    dom.iconThemeSun.classList.add('hidden');
    dom.iconThemeMoon.classList.remove('hidden');
    dom.btnThemeLight.classList.add('active');
    dom.btnThemeDark.classList.remove('active');
  } else {
    dom.iconThemeSun.classList.remove('hidden');
    dom.iconThemeMoon.classList.add('hidden');
    dom.btnThemeDark.classList.add('active');
    dom.btnThemeLight.classList.remove('active');
  }

  if (persist) {
    try {
      localStorage.setItem('folio_theme', clean);
    } catch (_) {}
  }
}

function openSettingsModal() {
  const cfg = appState.githubConfig;
  dom.inputGhOwner.value = cfg.owner || '';
  dom.inputGhRepo.value = cfg.repo || '';
  dom.inputGhBranch.value = cfg.branch || 'main';
  dom.inputGhToken.value = cfg.token || '';
  dom.inputGhToken.type = 'password';
  dom.btnToggleToken.textContent = 'Show';

  const configured = isGitHubConfigured(cfg);
  dom.btnGhDisconnect.classList.toggle('hidden', !configured);
  dom.githubFormStatus.textContent = configured
    ? `Connected to ${cfg.owner}/${cfg.repo}`
    : 'Stored locally in browser';
  dom.githubTestFeedback.classList.add('hidden');

  dom.selectSyncPolicy.value = appState.syncPolicy;
  dom.installGuideBox.classList.add('hidden');
  refreshInstallUI();
  refreshSyncIndicators();

  dom.inputGlobalNewLimit.value = String(appState.settings.dailyNewLimit ?? 50);
  dom.toggleSwipe.setAttribute('aria-checked', String(Boolean(appState.settings.swipeEnabled)));
  dom.toggleAutoplay.setAttribute('aria-checked', String(Boolean(appState.settings.autoPlayAudio)));
  refreshReminderUI();

  appState.confirmDeleteSectionId = null;
  dom.inputNewSectionName.value = '';
  dom.sectionFormFeedback.classList.add('hidden');
  renderSectionManageList();

  dom.modalSettings.classList.remove('hidden');
}

function closeSettingsModal() {
  dom.modalSettings.classList.add('hidden');
  appState.confirmDeleteSectionId = null;
}

function openDeckModal(deckId) {
  const deck = appState.decks.find((d) => d.id === deckId);
  if (!deck) return;

  appState.activeDeckModalId = deckId;
  appState.confirmResetPending = false;
  appState.confirmDeletePending = false;

  const displayName = getDeckDisplayName(deck);
  const currentSecId = getDeckSectionId(deckId);

  dom.deckModalTitle.textContent = 'Edit Deck';
  dom.deckModalMeta.textContent = `${deck.cardCount} cards · Source: ${deck.sourceFile}`;
  dom.inputDeckName.value = displayName;
  dom.deckGlobalLimitRef.textContent = String(appState.settings.dailyNewLimit ?? 50);

  // Populate assignable sections (Bangla, English, GK, Math, + custom — strictly excluding Recent Activity)
  dom.selectDeckSection.textContent = '';
  const unassignedOpt = document.createElement('option');
  unassignedOpt.value = '';
  unassignedOpt.textContent = 'Unassigned (Recent Activity only)';
  dom.selectDeckSection.appendChild(unassignedOpt);

  for (const sec of appState.settings.sections) {
    const opt = document.createElement('option');
    opt.value = sec.id;
    opt.textContent = sec.name;
    dom.selectDeckSection.appendChild(opt);
  }
  dom.selectDeckSection.value = currentSecId;

  const override = appState.settings.perDeckLimits?.[deckId];
  dom.inputDeckNewLimit.value =
    override !== undefined && override !== null && override !== '' ? String(override) : '';

  dom.btnResetDeckProgress.textContent = 'Reset';
  dom.btnDeleteDeck.textContent = 'Remove';

  dom.modalDeck.classList.remove('hidden');
}

function closeDeckModal() {
  dom.modalDeck.classList.add('hidden');
  appState.activeDeckModalId = null;
  appState.confirmResetPending = false;
  appState.confirmDeletePending = false;
}

function renderSectionManageList() {
  dom.sectionManageList.textContent = '';

  for (const sec of appState.settings.sections) {
    const assignedCount = appState.decks.filter((d) => getDeckSectionId(d.id) === sec.id).length;

    const row = document.createElement('div');
    row.className = 'section-manage-row';

    const left = document.createElement('div');
    const nameEl = document.createElement('div');
    nameEl.className = 'section-manage-name';
    nameEl.textContent = sec.name;
    const metaEl = document.createElement('div');
    metaEl.className = 'section-manage-meta';
    metaEl.textContent = `${assignedCount} ${assignedCount === 1 ? 'deck' : 'decks'}${sec.builtin ? ' · Built-in' : ''}`;
    left.appendChild(nameEl);
    left.appendChild(metaEl);

    row.appendChild(left);

    if (!sec.builtin) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-danger-ghost';
      delBtn.textContent = appState.confirmDeleteSectionId === sec.id ? 'Confirm Remove' : 'Remove';
      delBtn.addEventListener('click', async () => {
        if (appState.confirmDeleteSectionId !== sec.id) {
          appState.confirmDeleteSectionId = sec.id;
          renderSectionManageList();
          return;
        }
        await removeCustomSection(sec.id);
      });
      row.appendChild(delBtn);
    }

    dom.sectionManageList.appendChild(row);
  }
}

async function addCustomSection(rawName) {
  const name = String(rawName || '').trim().replace(/\s+/g, ' ');
  if (!name) {
    showSectionFeedback('Enter a section name.', 'error');
    return;
  }
  if (RESERVED_SECTION_NAMES.has(name.toLowerCase())) {
    showSectionFeedback(`"${name}" is a reserved view name. Choose a different section name.`, 'error');
    return;
  }
  const duplicate = appState.settings.sections.some(
    (s) => s.name.toLowerCase() === name.toLowerCase()
  );
  if (duplicate) {
    showSectionFeedback(`Section "${name}" already exists.`, 'error');
    return;
  }

  const baseSlug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'section';
  let id = `sec-${baseSlug}`;
  let counter = 2;
  while (appState.settings.sections.some((s) => s.id === id)) {
    id = `sec-${baseSlug}-${counter}`;
    counter += 1;
  }

  appState.settings.sections.push({ id, name, builtin: false });
  await persistSettings();
  dom.inputNewSectionName.value = '';
  showSectionFeedback(`Added "${name}" to the top bar.`, 'success');
  renderSectionNav();
  renderSectionManageList();
  showToast(`Created section "${name}"`, 'success');
}

async function removeCustomSection(sectionId) {
  const sec = appState.settings.sections.find((s) => s.id === sectionId && !s.builtin);
  if (!sec) return;

  appState.settings.sections = appState.settings.sections.filter((s) => s.id !== sectionId);
  for (const [dId, meta] of Object.entries(appState.settings.deckMeta || {})) {
    if (meta && meta.sectionId === sectionId) {
      appState.settings.deckMeta[dId] = { ...meta, sectionId: '' };
    }
  }

  appState.confirmDeleteSectionId = null;
  if (appState.activeSection === sectionId) {
    appState.activeSection = 'recent-activity';
  }

  await persistSettings();
  renderSectionNav();
  renderSectionManageList();
  if (appState.view === 'home') renderHome();
  showToast(`Removed section "${sec.name}"`);
}

function showSectionFeedback(message, tone = 'neutral') {
  dom.sectionFormFeedback.textContent = message;
  dom.sectionFormFeedback.classList.remove('hidden', 'is-success', 'is-error');
  if (tone === 'success') dom.sectionFormFeedback.classList.add('is-success');
  if (tone === 'error') dom.sectionFormFeedback.classList.add('is-error');
}

async function persistSettings() {
  appState.settings.updatedAt = new Date().toISOString();
  await db.setMeta('settings', appState.settings);
  await markProgressDirty({ scheduleBatch: true });
  renderSectionNav();
  refreshQuickRevisionAside();
  scheduleStudyReminders({ checkCatchUp: false });
  if (appState.view === 'home') {
    renderHome();
  } else if (appState.view === 'quiz' && !appState.quiz.active && !appState.quiz.finished) {
    renderQuizView();
  }
}

// ============================================================================
// 10B. Local Study Reminders & Notifications (7:00 PM + Every 3 Hours)
// ============================================================================

function getNotificationPermissionState() {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return Notification.permission;
}

function getDueSummaryForReminder() {
  let totalDue = 0;
  let firstDueDeckId = null;
  for (const deck of appState.decks) {
    const q = buildDeckQueue(deck.id);
    if (q.counts.totalDue > 0) {
      totalDue += q.counts.totalDue;
      if (!firstDueDeckId) firstDueDeckId = deck.id;
    }
  }
  const studiedToday = Number(appState.dailyReviews[getTodayKey()] || 0);
  const streak = calculateDailyStreak();
  return { totalDue, firstDueDeckId, studiedToday, streak };
}

function refreshReminderUI() {
  const cfg = normalizeReminderSettings(appState.settings.reminders);
  appState.settings.reminders = cfg;

  if (!dom.toggleReminders || !dom.reminderStatusBox) return;

  dom.toggleReminders.setAttribute('aria-checked', String(cfg.enabled));
  if (dom.inputReminderTime) dom.inputReminderTime.value = cfg.startTime;
  if (dom.selectReminderInterval) dom.selectReminderInterval.value = String(cfg.intervalHours);
  dom.toggleReminderQuiet?.setAttribute('aria-checked', String(cfg.quietHours));
  dom.toggleReminderSkipDone?.setAttribute('aria-checked', String(cfg.skipIfAllDone));

  const perm = getNotificationPermissionState();
  const showPermBtn = cfg.enabled && perm === 'default';
  dom.btnReminderPermission?.classList.toggle('hidden', !showPermBtn);

  dom.reminderStatusBox.classList.remove('is-success', 'is-error');

  if (!cfg.enabled) {
    if (dom.reminderPermissionLabel) dom.reminderPermissionLabel.textContent = 'Off';
    dom.reminderStatusBox.textContent =
      'Reminders are off. Turn them on to get daily 7:00 PM government exam review prompts repeating every 3 hours.';
    return;
  }

  const now = new Date();
  const { next, slots } = getReminderWindow(cfg, now);
  const nextLabel = formatReminderDate(next, now);
  const slotLabels = slots.map(formatSlotMinute).join(', ');
  const intervalDesc =
    cfg.intervalHours > 0 ? `every ${cfg.intervalHours} hours` : 'once daily';

  if (perm === 'granted') {
    if (dom.reminderPermissionLabel) dom.reminderPermissionLabel.textContent = 'Notifications allowed';
    dom.reminderStatusBox.classList.add('is-success');
    dom.reminderStatusBox.textContent = `Next reminder: ${nextLabel} (${intervalDesc}). Daily schedule: ${slotLabels}.`;
  } else if (perm === 'denied') {
    if (dom.reminderPermissionLabel) dom.reminderPermissionLabel.textContent = 'In-app only (blocked)';
    dom.reminderStatusBox.classList.add('is-error');
    dom.reminderStatusBox.textContent = `System notifications are blocked in browser settings — in-app banners will still appear (${nextLabel}), or tap "Add to Phone Calendar (.ics)" for guaranteed Android alarms.`;
  } else if (perm === 'default') {
    if (dom.reminderPermissionLabel) dom.reminderPermissionLabel.textContent = 'Permission needed';
    dom.reminderStatusBox.textContent = `Next reminder: ${nextLabel} (${intervalDesc}). Tap "Allow Notifications" below for phone/desktop alerts, or export to Calendar (.ics).`;
  } else {
    if (dom.reminderPermissionLabel) dom.reminderPermissionLabel.textContent = 'In-app banners';
    dom.reminderStatusBox.textContent = `Next in-app reminder: ${nextLabel} (${intervalDesc}). Tap "Add to Phone Calendar (.ics)" for device alarms on this browser.`;
  }
}

function clearReminderTimer() {
  if (appState.reminderTimer) {
    clearTimeout(appState.reminderTimer);
    appState.reminderTimer = null;
  }
}

function getLastFiredReminderSlot() {
  try {
    return localStorage.getItem(REMINDER_LAST_SLOT_KEY) || '';
  } catch (_) {
    return '';
  }
}

function setLastFiredReminderSlot(slotKey) {
  try {
    localStorage.setItem(REMINDER_LAST_SLOT_KEY, slotKey);
  } catch (_) {}
}

function scheduleStudyReminders({ checkCatchUp = false } = {}) {
  clearReminderTimer();
  const cfg = normalizeReminderSettings(appState.settings.reminders);
  appState.settings.reminders = cfg;
  refreshReminderUI();

  if (!cfg.enabled) return;

  const now = new Date();
  const { previous, next } = getReminderWindow(cfg, now);

  // Catch up if a scheduled slot passed within the last 30 minutes while the phone slept or tab was closed
  if (checkCatchUp && previous) {
    const ageMs = now.getTime() - previous.getTime();
    const prevKey = getSlotKey(previous);
    if (ageMs >= 0 && ageMs <= 30 * 60 * 1000 && getLastFiredReminderSlot() !== prevKey) {
      triggerStudyReminder({ isTest: false, slotKey: prevKey });
    }
  }

  if (!next) return;
  const remainingMs = Math.max(1000, next.getTime() - Date.now() + 500);
  // Cap single timeout to 15 minutes so mobile/browser timer sleep drift is corrected automatically
  const delayMs = Math.min(remainingMs, 15 * 60 * 1000);

  appState.reminderTimer = setTimeout(() => {
    appState.reminderTimer = null;
    scheduleStudyReminders({ checkCatchUp: true });
  }, delayMs);
}

async function triggerStudyReminder({ isTest = false, slotKey = null } = {}) {
  const cfg = normalizeReminderSettings(appState.settings.reminders);
  const { totalDue, studiedToday, streak } = getDueSummaryForReminder();

  if (!isTest) {
    if (slotKey) {
      if (getLastFiredReminderSlot() === slotKey) return;
      setLastFiredReminderSlot(slotKey);
    }
    if (cfg.skipIfAllDone && totalDue === 0 && studiedToday > 0) {
      return;
    }
  }

  const title = isTest
    ? 'Folio · Test Study Reminder'
    : 'Folio · Daily Government Job Review';

  let body = '';
  if (totalDue > 0) {
    const streakText = streak > 0 ? ` Keep your ${streak}-day streak alive!` : ' Open Folio to review Bangla, English, GK & Math.';
    body = `${totalDue} ${totalDue === 1 ? 'card is' : 'cards are'} due for review today.${streakText}`;
  } else {
    body = 'All due cards are clear — try a 10-question Full Review MCQ quiz to lock in your memory!';
  }

  // Show in-app reminder banner unless already studying/quizzing (always show for manual test)
  if ((isTest || appState.view === 'home') && dom.reminderBanner && dom.reminderBannerText) {
    dom.reminderBannerText.textContent = body;
    dom.reminderBanner.classList.remove('hidden');
  }

  // Dispatch OS/Android PWA notification if permission is granted
  const perm = getNotificationPermissionState();
  if (perm === 'granted') {
    const options = {
      body,
      icon: './icons/pwa-192x192.png',
      badge: './icons/pwa-192x192.png',
      tag: isTest ? 'folio-study-reminder-test' : 'folio-study-reminder',
      renotify: true,
      data: { url: './' },
    };

    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.ready;
        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(title, options);
          return;
        }
      }
      // Desktop fallback when service worker is not active
      const notif = new Notification(title, options);
      notif.onclick = () => {
        window.focus();
        notif.close();
      };
    } catch (_) {
      // Fallback already visible via in-app banner
    }
  }
}

async function requestReminderPermission() {
  const perm = getNotificationPermissionState();
  if (perm === 'unsupported') {
    showToast('This browser uses in-app banners. Export .ics for phone calendar alarms.');
    refreshReminderUI();
    return perm;
  }
  if (perm === 'granted') {
    refreshReminderUI();
    return 'granted';
  }
  if (perm === 'denied') {
    showToast('Notifications are blocked in your browser site settings.', 'error');
    refreshReminderUI();
    return 'denied';
  }

  try {
    const result = await Notification.requestPermission();
    refreshReminderUI();
    if (result === 'granted') {
      showToast('Study notifications enabled!', 'success');
    } else if (result === 'denied') {
      showToast('Notifications blocked — in-app reminders and .ics calendar export still work.', 'error');
    }
    return result;
  } catch (_) {
    refreshReminderUI();
    return getNotificationPermissionState();
  }
}

function downloadReminderIcs() {
  const cfg = normalizeReminderSettings(appState.settings.reminders);
  const icsContent = buildReminderIcs(cfg, new Date());
  const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'folio-study-reminders.ics';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('Downloaded calendar reminders (.ics) — open it to add to your phone calendar', 'success');
}

// ============================================================================
// 11. Event Bindings & Keyboard Shortcuts
// ============================================================================

function bindEvents() {
  // Topbar navigation, search, install & theme
  dom.btnBrandHome.addEventListener('click', () => {
    selectSection('recent-activity');
  });

  dom.btnOpenSearch.addEventListener('click', () => openSearchModal({ filter: 'all' }));
  dom.btnInstallHeader.addEventListener('click', () => handleInstallClick({ fromSettings: false }));
  dom.btnAsideInstall.addEventListener('click', () => handleInstallClick({ fromSettings: false }));
  dom.btnSettingsInstall.addEventListener('click', () => handleInstallClick({ fromSettings: true }));

  dom.btnSyncHeader.addEventListener('click', () => {
    if (isGitHubConfigured(appState.githubConfig)) {
      syncWithGitHub({ silent: false, pullDecks: true, manual: true });
    } else {
      openSettingsModal();
    }
  });

  dom.btnThemeToggle.addEventListener('click', () => {
    applyTheme(appState.theme === 'dark' ? 'light' : 'dark', true);
  });

  dom.btnOpenSettings.addEventListener('click', openSettingsModal);

  // Subject section shortcut to Quiz Mode
  dom.btnQuizSection.addEventListener('click', () => {
    const scope =
      appState.activeSection && appState.activeSection !== 'recent-activity' && appState.activeSection !== 'quiz'
        ? appState.activeSection
        : 'full-review';
    selectSection('quiz', { quizScope: scope });
  });

  // Home Aside Quick Revision (Flagged / Weak / Search)
  dom.btnAsideFlagged.addEventListener('click', () =>
    openSearchModal({ filter: 'flagged', section: 'all' })
  );
  dom.btnAsideWeak.addEventListener('click', () =>
    openSearchModal({ filter: 'weak', section: 'all' })
  );
  dom.btnAsideSearch.addEventListener('click', () =>
    openSearchModal({ filter: 'all', section: 'all' })
  );

  // Quiz Mode Controls
  document.querySelectorAll('button[data-quiz-pool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pool = btn.getAttribute('data-quiz-pool');
      if (['studied', 'weak', 'flagged', 'all'].includes(pool)) {
        appState.quiz.pool = pool;
        renderQuizSetup(getQuizScopes());
      }
    });
  });

  dom.btnStartQuiz.addEventListener('click', () => startQuizSession());

  dom.btnQuizStudyDrill.addEventListener('click', () => {
    const summary = computeQuizPoolSummary({
      allCards: appState.allCards,
      sections: appState.settings.sections,
      getDeckSectionId,
      progressMap: appState.progressMap,
      reviewLogs: appState.reviewLogs,
      isFlaggedFn: isCardFlagged,
      scope: appState.quiz.scope,
      pool: appState.quiz.pool,
      countPerSubject: appState.quiz.countPerSubject,
    });
    const cards = [];
    for (const row of summary.rows) {
      if (row.willPick > 0) {
        cards.push(...row.eligibleCards.slice(0, row.willPick));
      }
    }
    const scopes = getQuizScopes();
    const scopeLabel = scopes.find((s) => s.id === appState.quiz.scope)?.name || 'Quiz';
    startCustomStudySession(`${scopeLabel} Drill`, cards);
  });

  dom.btnQuizSwitchAll.addEventListener('click', () => {
    appState.quiz.pool = 'all';
    renderQuizSetup(getQuizScopes());
  });

  dom.btnQuizQuit.addEventListener('click', exitActiveQuiz);
  dom.btnQuizNext.addEventListener('click', advanceQuizQuestion);

  dom.btnQuizFlag.addEventListener('click', async () => {
    const q = appState.quiz.questions[appState.quiz.index];
    if (!q) return;
    const flagged = await toggleCardFlag(q.cardId);
    updateFlagButtonState(dom.btnQuizFlag, flagged);
  });

  dom.btnQuizRetryMissed.addEventListener('click', () => {
    const missedCards = appState.quiz.missed.map((m) => m.card).filter(Boolean);
    if (missedCards.length > 0) {
      startQuizSession({ explicitCards: missedCards, label: 'Missed Retry' });
    }
  });

  dom.btnQuizFlagMissed.addEventListener('click', async () => {
    const ids = appState.quiz.missed.map((m) => m.cardId).filter(Boolean);
    const added = await setCardsFlagged(ids, true);
    renderQuizResults();
    showToast(
      added > 0
        ? `Flagged ${added} missed ${added === 1 ? 'card' : 'cards'} for revision`
        : 'All missed cards are already flagged',
      'success'
    );
  });

  dom.btnQuizNew.addEventListener('click', exitActiveQuiz);

  // Offline Card Search & Bookmark Modal Controls
  dom.btnCloseSearch.addEventListener('click', closeSearchModal);
  dom.modalSearch.addEventListener('click', (e) => {
    if (e.target === dom.modalSearch) closeSearchModal();
  });

  dom.inputCardSearch.addEventListener('input', () => {
    appState.search.query = dom.inputCardSearch.value;
    renderSearchResults();
  });

  document.querySelectorAll('button[data-search-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = btn.getAttribute('data-search-filter');
      if (['all', 'flagged', 'weak'].includes(f)) {
        appState.search.filter = f;
        renderSearchResults();
      }
    });
  });

  dom.selectSearchSection.addEventListener('change', () => {
    appState.search.section = dom.selectSearchSection.value || 'all';
    renderSearchResults();
  });

  dom.btnSearchStudyFiltered.addEventListener('click', () => {
    const cards = appState.search.matchedCards || [];
    const labelMap = { all: 'Search Results', flagged: 'Flagged Cards', weak: 'Weak Cards' };
    startCustomStudySession(labelMap[appState.search.filter] || 'Filtered Study', cards);
  });

  dom.btnSearchQuizFiltered.addEventListener('click', () => {
    const cards = appState.search.matchedCards || [];
    startQuizSession({ explicitCards: cards, label: 'Filtered Quiz' });
  });

  // Home Upload & Dropzone
  const triggerFilePicker = () => {
    dom.apkgFileInput.value = '';
    dom.apkgFileInput.click();
  };

  dom.btnUploadApkg.addEventListener('click', triggerFilePicker);
  dom.btnEmptyUpload.addEventListener('click', triggerFilePicker);
  dom.dropzone.addEventListener('click', triggerFilePicker);
  dom.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      triggerFilePicker();
    }
  });

  dom.apkgFileInput.addEventListener('change', (e) => {
    const input = /** @type {HTMLInputElement} */ (e.target);
    if (input.files && input.files.length > 0) {
      handleApkgFiles(input.files);
    }
  });

  // Drag-and-drop on both dropzone and home view
  ['dragenter', 'dragover'].forEach((evt) => {
    dom.dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dom.dropzone.classList.add('is-dragover');
    });
  });

  ['dragleave', 'drop'].forEach((evt) => {
    dom.dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dom.dropzone.classList.remove('is-dragover');
    });
  });

  dom.dropzone.addEventListener('drop', (e) => {
    if (e.dataTransfer?.files?.length) {
      handleApkgFiles(e.dataTransfer.files);
    }
  });

  // Home Empty & Aside Actions
  dom.btnEmptyViewAll.addEventListener('click', () => selectSection('recent-activity'));

  dom.btnEmptyStarter.addEventListener('click', async () => {
    await seedStarterDeck();
    renderHome();
    showToast('Starter deck loaded', 'success');
  });

  // Activity Timeframe Controls (7 / 14 / 30 Days)
  document.querySelectorAll('button[data-activity-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const range = Number(btn.getAttribute('data-activity-range'));
      if ([7, 14, 30].includes(range)) {
        appState.activityRange = range;
        appState.selectedChartDay = null;
        renderActivityView();
      }
    });
  });

  dom.btnAsideConnect.addEventListener('click', openSettingsModal);
  dom.btnAsideSync.addEventListener('click', () =>
    syncWithGitHub({ silent: false, pullDecks: true, manual: true })
  );
  dom.btnAsideSyncFull.addEventListener('click', () =>
    syncWithGitHub({ silent: false, pullDecks: true, forceHeavy: true, manual: true })
  );

  dom.selectSyncPolicy.addEventListener('change', () => {
    saveSyncPolicy(dom.selectSyncPolicy.value);
    showToast('Updated mobile sync data mode');
    if (isGitHubConfigured(appState.githubConfig) && shouldAllowProgressSync({ manual: false })) {
      syncWithGitHub({ silent: true, pullDecks: true, manual: false });
    }
  });

  // Study View Controls
  dom.btnStudyBack.addEventListener('click', exitStudySession);
  dom.btnCompleteHome.addEventListener('click', exitStudySession);
  dom.btnStudyUndo.addEventListener('click', undoLastRating);
  dom.btnStudyFlag.addEventListener('click', async () => {
    const card = appState.session.currentCard;
    if (!card) return;
    const flagged = await toggleCardFlag(card.id);
    updateFlagButtonState(dom.btnStudyFlag, flagged);
  });
  dom.btnShowAnswer.addEventListener('click', revealAnswer);

  dom.btnStudyExtraNew.addEventListener('click', async () => {
    appState.session.extraNewAllowance += 10;
    await loadNextStudyCard();
  });

  // Tap anywhere on front card to flip (except interactive children or text selection)
  dom.flashcard.addEventListener('click', (e) => {
    if (appState.session.revealed) return;
    const target = /** @type {HTMLElement | null} */ (e.target);
    if (target?.closest('button, a, summary, details')) return;
    if (window.getSelection && window.getSelection().toString().length > 0) return;
    revealAnswer();
  });

  // 4-Button Rating Bar
  dom.ratingBar.addEventListener('click', (e) => {
    const target = /** @type {HTMLElement | null} */ (e.target);
    const btn = target?.closest('button[data-rating]');
    if (!btn) return;
    const rating = Number(btn.getAttribute('data-rating'));
    if (rating >= 1 && rating <= 4) {
      submitRating(rating);
    }
  });

  setupSwipeGestures();

  // Settings Modal Controls
  dom.btnCloseSettings.addEventListener('click', closeSettingsModal);
  dom.modalSettings.addEventListener('click', (e) => {
    if (e.target === dom.modalSettings) closeSettingsModal();
  });

  dom.btnToggleToken.addEventListener('click', () => {
    const showing = dom.inputGhToken.type === 'text';
    dom.inputGhToken.type = showing ? 'password' : 'text';
    dom.btnToggleToken.textContent = showing ? 'Show' : 'Hide';
  });

  dom.formGithub.addEventListener('submit', async (e) => {
    e.preventDefault();
    const candidate = normalizeGitHubConfig({
      owner: dom.inputGhOwner.value,
      repo: dom.inputGhRepo.value,
      branch: dom.inputGhBranch.value || 'main',
      token: dom.inputGhToken.value,
    });

    // Reflect cleaned owner/repo/branch back in the inputs if a full URL was pasted
    dom.inputGhOwner.value = candidate.owner;
    dom.inputGhRepo.value = candidate.repo;
    dom.inputGhBranch.value = candidate.branch;

    if (!candidate.owner || !candidate.repo || !candidate.token) {
      showInlineFeedback('Enter your GitHub username, repository name, and Personal Access Token.', 'error');
      return;
    }

    dom.btnGhSave.disabled = true;
    dom.btnGhSave.textContent = 'Connecting...';
    showInlineFeedback('Testing GitHub API access...', 'neutral');

    try {
      const verified = await testGitHubConnection(candidate);
      appState.githubConfig = saveGitHubConfig(candidate);
      dom.btnGhDisconnect.classList.remove('hidden');
      dom.githubFormStatus.textContent = `Connected to ${verified.fullName}`;
      showInlineFeedback(`Connected to ${verified.fullName} (${verified.branch}). Syncing decks & progress...`, 'success');
      refreshSyncIndicators();
      await syncWithGitHub({ silent: false, pullDecks: true });
      showInlineFeedback(`Connected & synced with ${verified.fullName} (${verified.branch}).`, 'success');
    } catch (err) {
      showInlineFeedback(err?.message || 'Could not connect to GitHub.', 'error');
    } finally {
      dom.btnGhSave.disabled = false;
      dom.btnGhSave.textContent = 'Save & Connect';
    }
  });

  dom.btnGhSyncNow.addEventListener('click', async () => {
    if (!isGitHubConfigured(appState.githubConfig)) {
      showInlineFeedback('Save your GitHub repository credentials first.', 'error');
      return;
    }
    await syncWithGitHub({ silent: false, pullDecks: true });
  });

  dom.btnGhDisconnect.addEventListener('click', () => {
    clearGitHubConfig();
    appState.githubConfig = loadGitHubConfig();
    dom.inputGhToken.value = '';
    dom.btnGhDisconnect.classList.add('hidden');
    dom.githubFormStatus.textContent = 'Disconnected';
    showInlineFeedback('GitHub credentials removed from this browser.', 'neutral');
    setSyncStatus('idle');
    renderHome();
  });

  dom.inputGlobalNewLimit.addEventListener('change', async () => {
    const val = Math.max(0, Math.min(999, Math.floor(Number(dom.inputGlobalNewLimit.value) || 0)));
    dom.inputGlobalNewLimit.value = String(val);
    appState.settings.dailyNewLimit = val;
    await persistSettings();
    showToast(`Daily new card limit set to ${val}/day`);
  });

  dom.toggleSwipe.addEventListener('click', async () => {
    const next = !appState.settings.swipeEnabled;
    appState.settings.swipeEnabled = next;
    dom.toggleSwipe.setAttribute('aria-checked', String(next));
    await persistSettings();
  });

  dom.toggleAutoplay.addEventListener('click', async () => {
    const next = !appState.settings.autoPlayAudio;
    appState.settings.autoPlayAudio = next;
    dom.toggleAutoplay.setAttribute('aria-checked', String(next));
    await persistSettings();
  });

  // Study Reminders Controls (Settings Modal + In-App Reminder Banner)
  dom.toggleReminders?.addEventListener('click', async () => {
    const cfg = normalizeReminderSettings(appState.settings.reminders);
    const nextEnabled = !cfg.enabled;
    appState.settings.reminders = { ...cfg, enabled: nextEnabled };
    if (nextEnabled && getNotificationPermissionState() === 'default') {
      await requestReminderPermission();
    }
    await persistSettings();
    if (nextEnabled) {
      const { next } = getReminderWindow(appState.settings.reminders, new Date());
      showToast(`Study reminders active — next at ${formatReminderDate(next)}`, 'success');
    } else {
      dom.reminderBanner?.classList.add('hidden');
      showToast('Study reminders paused');
    }
  });

  dom.inputReminderTime?.addEventListener('change', async () => {
    const cfg = normalizeReminderSettings(appState.settings.reminders);
    appState.settings.reminders = normalizeReminderSettings({
      ...cfg,
      startTime: dom.inputReminderTime.value || '19:00',
    });
    await persistSettings();
    showToast(`Daily reminder start time set to ${formatSlotMinute(Number(appState.settings.reminders.startTime.slice(0, 2)) * 60 + Number(appState.settings.reminders.startTime.slice(3, 5)))}`);
  });

  dom.selectReminderInterval?.addEventListener('change', async () => {
    const cfg = normalizeReminderSettings(appState.settings.reminders);
    const val = Number(dom.selectReminderInterval.value);
    appState.settings.reminders = normalizeReminderSettings({
      ...cfg,
      intervalHours: Number.isFinite(val) ? val : 3,
    });
    await persistSettings();
    showToast(
      appState.settings.reminders.intervalHours > 0
        ? `Reminders will repeat every ${appState.settings.reminders.intervalHours} hours`
        : 'Reminders set to once daily'
    );
  });

  dom.toggleReminderQuiet?.addEventListener('click', async () => {
    const cfg = normalizeReminderSettings(appState.settings.reminders);
    appState.settings.reminders = { ...cfg, quietHours: !cfg.quietHours };
    await persistSettings();
  });

  dom.toggleReminderSkipDone?.addEventListener('click', async () => {
    const cfg = normalizeReminderSettings(appState.settings.reminders);
    appState.settings.reminders = { ...cfg, skipIfAllDone: !cfg.skipIfAllDone };
    await persistSettings();
  });

  dom.btnReminderPermission?.addEventListener('click', async () => {
    await requestReminderPermission();
    scheduleStudyReminders({ checkCatchUp: false });
  });

  dom.btnTestReminder?.addEventListener('click', async () => {
    if (getNotificationPermissionState() === 'default') {
      await requestReminderPermission();
    }
    await triggerStudyReminder({ isTest: true });
    showToast('Sent test study reminder', 'success');
  });

  dom.btnExportReminderIcs?.addEventListener('click', downloadReminderIcs);

  dom.btnReminderBannerDismiss?.addEventListener('click', () => {
    dom.reminderBanner?.classList.add('hidden');
  });

  dom.btnReminderBannerStudy?.addEventListener('click', () => {
    dom.reminderBanner?.classList.add('hidden');
    const { firstDueDeckId } = getDueSummaryForReminder();
    if (firstDueDeckId) {
      startStudySession(firstDueDeckId);
    } else if (appState.decks.length > 0) {
      startStudySession(appState.decks[0].id);
    } else {
      selectSection('recent-activity');
    }
  });

  dom.btnReminderBannerQuiz?.addEventListener('click', () => {
    dom.reminderBanner?.classList.add('hidden');
    selectSection('quiz', { quizScope: 'full-review' });
  });

  dom.btnThemeDark.addEventListener('click', () => applyTheme('dark', true));
  dom.btnThemeLight.addEventListener('click', () => applyTheme('light', true));

  dom.btnExportProgress.addEventListener('click', () => {
    const payload = buildLocalProgressPayload();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `folio-progress-${getTodayKey()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Exported progress.json', 'success');
  });

  dom.btnRestoreStarter.addEventListener('click', async () => {
    await seedStarterDeck();
    renderHome();
    closeSettingsModal();
    showToast('Starter deck restored', 'success');
  });

  // Per-Deck Options Modal Controls
  dom.btnCloseDeckModal.addEventListener('click', closeDeckModal);
  dom.modalDeck.addEventListener('click', (e) => {
    if (e.target === dom.modalDeck) closeDeckModal();
  });

  dom.btnSaveDeckOptions.addEventListener('click', async () => {
    const deckId = appState.activeDeckModalId;
    if (!deckId) return;
    const deck = appState.decks.find((d) => d.id === deckId);
    if (!deck) return;

    const newName = dom.inputDeckName.value.trim() || getDeckDisplayName(deck);
    const selectedSection = dom.selectDeckSection.value || '';
    const safeSection =
      selectedSection && appState.settings.sections.some((s) => s.id === selectedSection)
        ? selectedSection
        : '';

    // Persist renamed deck locally in IndexedDB and in synced deckMeta
    deck.name = newName;
    await db.put('decks', deck);
    appState.settings.deckMeta[deckId] = {
      name: newName,
      sectionId: safeSection,
    };

    const raw = dom.inputDeckNewLimit.value.trim();
    if (raw === '') {
      delete appState.settings.perDeckLimits[deckId];
    } else {
      appState.settings.perDeckLimits[deckId] = Math.max(0, Math.min(999, Math.floor(Number(raw) || 0)));
    }

    appState.decks.sort((a, b) => getDeckDisplayName(a).localeCompare(getDeckDisplayName(b)));
    await persistSettings();
    closeDeckModal();
    const secLabel = safeSection ? ` · ${getSectionName(safeSection)}` : '';
    showToast(`Saved "${newName}"${secLabel}`, 'success');
  });

  dom.btnResetDeckProgress.addEventListener('click', async () => {
    const deckId = appState.activeDeckModalId;
    if (!deckId) return;
    if (!appState.confirmResetPending) {
      appState.confirmResetPending = true;
      dom.btnResetDeckProgress.textContent = 'Confirm Reset';
      return;
    }

    const cards = appState.cardsByDeck.get(deckId) || [];
    for (const c of cards) {
      appState.progressMap.delete(c.id);
      await db.delete('progress', c.id);
    }
    closeDeckModal();
    renderHome();
    showToast('Deck progress reset to New');
  });

  dom.btnDeleteDeck.addEventListener('click', async () => {
    const deckId = appState.activeDeckModalId;
    if (!deckId) return;
    if (!appState.confirmDeletePending) {
      appState.confirmDeletePending = true;
      dom.btnDeleteDeck.textContent = 'Confirm Remove';
      return;
    }

    await db.deleteDeckCascade(deckId);
    delete appState.settings.perDeckLimits[deckId];
    delete appState.settings.deckMeta[deckId];
    await persistSettings();
    await loadStateFromDB();
    closeDeckModal();
    renderHome();
    showToast('Deck removed from local cache');
  });

  // Manage / Add Sections (inside Settings Modal)
  dom.formAddSection.addEventListener('submit', async (e) => {
    e.preventDefault();
    await addCustomSection(dom.inputNewSectionName.value);
  });

  // Smart Online / Offline, Wi-Fi <-> Cellular Transition & App Resume/Background Sync
  const handleConnectivityChange = () => {
    refreshSyncIndicators();
    if (!isGitHubConfigured(appState.githubConfig)) return;
    if (!shouldAllowProgressSync({ manual: false })) return;

    const allowHeavy = shouldTransferHeavyDecks({ forceHeavy: false });
    // On Wi-Fi: pull new decks & push queued uploads + progress; on Cellular: lightweight progress only
    syncWithGitHub({ silent: true, pullDecks: allowHeavy, manual: false });
  };

  window.addEventListener('online', handleConnectivityChange);
  window.addEventListener('offline', refreshSyncIndicators);

  const navAny = /** @type {any} */ (navigator);
  const conn = navAny.connection || navAny.mozConnection || navAny.webkitConnection;
  if (conn && typeof conn.addEventListener === 'function') {
    conn.addEventListener('change', handleConnectivityChange);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      scheduleStudyReminders({ checkCatchUp: true });
    }

    if (!isGitHubConfigured(appState.githubConfig)) return;
    if (!shouldAllowProgressSync({ manual: false })) return;

    if (document.visibilityState === 'hidden') {
      // Flush local progress right when leaving the phone/desktop tab so the other device stays current
      if (appState.hasUnsyncedProgress) {
        syncWithGitHub({ silent: true, pullDecks: false, manual: false });
      }
      return;
    }

    // Returning to app: check for updates from other device (ETag 304 = 0 bytes if nothing changed!)
    const net = getNetworkProfile();
    const minIntervalMs = net.tier === 'cellular' ? 5 * 60 * 1000 : 2 * 60 * 1000;
    if (Date.now() - appState.lastSyncAttemptMs >= minIntervalMs || appState.hasUnsyncedProgress) {
      syncWithGitHub({
        silent: true,
        pullDecks: shouldTransferHeavyDecks({ forceHeavy: false }),
        manual: false,
      });
    }
  });

  window.addEventListener('focus', () => {
    scheduleStudyReminders({ checkCatchUp: true });
  });

  // Global Keyboard Shortcuts (PC-friendly Study, Quiz & Search Controls)
  document.addEventListener('keydown', (e) => {
    // Close modals on Escape
    if (e.key === 'Escape') {
      if (!dom.modalSearch.classList.contains('hidden')) {
        closeSearchModal();
        return;
      }
      if (!dom.modalSettings.classList.contains('hidden')) {
        closeSettingsModal();
        return;
      }
      if (!dom.modalDeck.classList.contains('hidden')) {
        closeDeckModal();
        return;
      }
    }

    // Ctrl/Cmd + K opens Offline Card Search from anywhere outside Settings/Deck modals
    if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
      if (
        dom.modalSettings.classList.contains('hidden') &&
        dom.modalDeck.classList.contains('hidden')
      ) {
        e.preventDefault();
        openSearchModal();
        return;
      }
    }

    // Ignore shortcuts when typing in inputs or when a modal is open
    const activeTag = document.activeElement?.tagName;
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
    if (
      !dom.modalSettings.classList.contains('hidden') ||
      !dom.modalDeck.classList.contains('hidden') ||
      !dom.modalSearch.classList.contains('hidden')
    ) {
      return;
    }

    // Quick Search shortcut `/`
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      openSearchModal();
      return;
    }

    // Active Quiz Mode keyboard controls (1-4 answer, Enter/Space next, F flag)
    if (appState.view === 'quiz' && appState.quiz.active) {
      if (!appState.quiz.answered && ['1', '2', '3', '4'].includes(e.key)) {
        e.preventDefault();
        handleQuizOptionSelect(Number(e.key) - 1);
        return;
      }
      if (appState.quiz.answered && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        advanceQuizQuestion();
        return;
      }
      if (e.key === 'f' || e.key === 'F') {
        const q = appState.quiz.questions[appState.quiz.index];
        if (q) {
          e.preventDefault();
          toggleCardFlag(q.cardId).then((flagged) =>
            updateFlagButtonState(dom.btnQuizFlag, flagged)
          );
        }
      }
      return;
    }

    if (appState.view !== 'study') return;

    if ((e.key === ' ' || e.key === 'Enter') && !appState.session.revealed && appState.session.currentCard) {
      e.preventDefault();
      revealAnswer();
      return;
    }

    if (appState.session.revealed && ['1', '2', '3', '4'].includes(e.key)) {
      e.preventDefault();
      submitRating(Number(e.key));
      return;
    }

    if (e.key === 'f' || e.key === 'F') {
      if (appState.session.currentCard) {
        e.preventDefault();
        toggleCardFlag(appState.session.currentCard.id).then((flagged) =>
          updateFlagButtonState(dom.btnStudyFlag, flagged)
        );
      }
      return;
    }

    if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      replayCurrentAudio();
      return;
    }

    if ((e.key === 'z' || e.key === 'Z') && !e.altKey) {
      e.preventDefault();
      undoLastRating();
    }
  });
}

// ============================================================================
// 12. UI Utilities
// ============================================================================

function showInlineFeedback(message, tone = 'neutral') {
  dom.githubTestFeedback.textContent = message;
  dom.githubTestFeedback.classList.remove('hidden', 'is-success', 'is-error');
  if (tone === 'success') dom.githubTestFeedback.classList.add('is-success');
  if (tone === 'error') dom.githubTestFeedback.classList.add('is-error');
}

function showToast(message, tone = 'neutral') {
  const toast = document.createElement('div');
  toast.className = `toast${tone === 'success' ? ' is-success' : tone === 'error' ? ' is-error' : ''}`;
  toast.textContent = message;
  dom.toastRegion.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 180ms ease';
    setTimeout(() => toast.remove(), 200);
  }, 3400);
}

function formatRelativeTime(isoStr) {
  const diffSec = Math.max(0, Math.round((Date.now() - Date.parse(isoStr)) / 1000));
  if (diffSec < 60) return 'just now';
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

// Boot the app once DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
