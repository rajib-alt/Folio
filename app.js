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

// ============================================================================
// 1. IndexedDB Offline Storage Wrapper
// ============================================================================

const DB_NAME = 'folio_anki_db';
const DB_VERSION = 1;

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

const RESERVED_SECTION_NAMES = new Set(['all', 'all decks', 'recent activity', 'recent-activity', 'unassigned']);

const appState = {
  view: 'home', // 'home' | 'study'
  activeSection: 'recent-activity', // 'recent-activity' (landing page with All Decks + Activity graph) | sectionId
  activityRange: 7, // 7 | 14 | 30
  selectedChartDay: null,
  theme: document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark',
  decks: [],
  cardsByDeck: new Map(),
  progressMap: new Map(), // cardId -> FSRS state
  reviewLogs: [],
  dailyNewCounts: {}, // { 'YYYY-MM-DD': { [deckId]: number } }
  dailyReviews: {}, // { 'YYYY-MM-DD': number }
  syncedRepoFiles: {}, // { [filename]: sha }
  lastSyncedAt: null,
  syncStatus: 'offline', // 'offline' | 'idle' | 'syncing' | 'synced' | 'error'
  settings: {
    dailyNewLimit: 50,
    perDeckLimits: {},
    sections: DEFAULT_SECTIONS.map((s) => ({ ...s })),
    deckMeta: {}, // { [deckId]: { name?: string, sectionId?: string } }
    swipeEnabled: true,
    autoPlayAudio: true,
    updatedAt: new Date(0).toISOString(),
  },
  githubConfig: loadGitHubConfig(),

  // Study Session state
  session: {
    deckId: null,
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
  viewStudy: document.getElementById('view-study'),

  // Topbar
  btnBrandHome: document.getElementById('btn-brand-home'),
  sectionNavDesktop: document.getElementById('section-nav-desktop'),
  sectionNavMobile: document.getElementById('section-nav-mobile'),
  btnSyncHeader: document.getElementById('btn-sync-header'),
  syncStatusLabel: document.getElementById('sync-status-label'),
  btnThemeToggle: document.getElementById('btn-theme-toggle'),
  iconThemeSun: document.getElementById('icon-theme-sun'),
  iconThemeMoon: document.getElementById('icon-theme-moon'),
  btnOpenSettings: document.getElementById('btn-open-settings'),

  // Home
  decksHeading: document.getElementById('decks-heading'),
  decksSummaryMeta: document.getElementById('decks-summary-meta'),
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
  btnAsideConnect: document.getElementById('btn-aside-connect'),
  btnAsideSync: document.getElementById('btn-aside-sync'),

  // Study
  studyProgressFill: document.getElementById('study-progress-fill'),
  btnStudyBack: document.getElementById('btn-study-back'),
  studyDeckName: document.getElementById('study-deck-name'),
  countNew: document.getElementById('count-new'),
  countLearning: document.getElementById('count-learning'),
  countReview: document.getElementById('count-review'),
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
  inputGlobalNewLimit: document.getElementById('input-global-new-limit'),
  toggleSwipe: document.getElementById('toggle-swipe'),
  toggleAutoplay: document.getElementById('toggle-autoplay'),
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

  toastRegion: document.getElementById('toast-region'),
};

// ============================================================================
// 4. Bootstrapping & Data Hydration
// ============================================================================

async function init() {
  applyTheme(appState.theme, false);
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

  // Auto-load decks & merge progress from GitHub on startup if connected & online
  if (isGitHubConfigured(appState.githubConfig) && navigator.onLine) {
    syncWithGitHub({ silent: true, pullDecks: true });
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
  const [decks, allCards, progressRows, logs, savedSettings, dailyNew, dailyRev, syncedFiles, lastSync] =
    await Promise.all([
      db.getAll('decks'),
      db.getAll('cards'),
      db.getAll('progress'),
      db.getAll('reviewLogs'),
      db.getMeta('settings', null),
      db.getMeta('dailyNewCounts', {}),
      db.getMeta('dailyReviews', {}),
      db.getMeta('syncedRepoFiles', {}),
      db.getMeta('lastSyncedAt', null),
    ]);

  if (savedSettings) {
    appState.settings = {
      ...appState.settings,
      ...savedSettings,
      perDeckLimits: savedSettings.perDeckLimits || {},
      sections: ensureSections(savedSettings.sections),
      deckMeta: savedSettings.deckMeta || {},
    };
  } else {
    appState.settings.sections = ensureSections(appState.settings.sections);
    appState.settings.deckMeta = appState.settings.deckMeta || {};
  }

  appState.decks = decks.sort((a, b) => getDeckDisplayName(a).localeCompare(getDeckDisplayName(b)));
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
      btn.className = `nav-link${appState.activeSection === item.id && appState.view !== 'study' ? ' is-active' : ''}`;
      btn.textContent = item.label;
      btn.setAttribute('aria-current', appState.activeSection === item.id ? 'page' : 'false');
      btn.addEventListener('click', () => selectSection(item.id));
      navEl.appendChild(btn);
    }
  }
}

function selectSection(sectionId) {
  if (appState.view === 'study') {
    cleanupStudyResources();
    dom.topbar.classList.remove('is-studying');
    dom.viewStudy.classList.add('hidden');
  }

  appState.activeSection = sectionId;
  appState.view = 'home';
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

    // Auto-commit to GitHub /decks/ if connected & online
    if (isGitHubConfigured(appState.githubConfig) && navigator.onLine) {
      const safeName = sanitizeApkgFilename(file.name);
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
        hideImportProgress();
        showToast(`Imported locally (${cards.length} cards), but GitHub commit failed: ${ghErr.message}`, 'error');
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
  dom.viewStudy.classList.remove('hidden');
  dom.studyDeckName.textContent = getDeckDisplayName(deck);
  dom.btnStudyUndo.disabled = true;

  await loadNextStudyCard();
}

function exitStudySession() {
  cleanupStudyResources();
  dom.topbar.classList.remove('is-studying');
  dom.viewStudy.classList.add('hidden');
  appState.view = 'home';
  dom.viewHome.classList.remove('hidden');
  renderSectionNav();
  renderHome();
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
  const nextCard =
    forcedCard ||
    stats.dueLearning[0] ||
    stats.dueReviews[0] ||
    stats.availableNew[0] ||
    stats.learnAhead[0] ||
    null;

  if (!nextCard) {
    showStudyComplete(stats.counts.remainingUnseenBeyondCap);
    return;
  }

  appState.session.currentCard = nextCard;
  appState.session.revealed = false;
  appState.session.projections = null;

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

  // Persist to IndexedDB immediately
  await Promise.all([
    db.put('progress', nextProgress),
    db.put('reviewLogs', logEntry),
    db.setMeta('dailyReviews', appState.dailyReviews),
    db.setMeta('dailyNewCounts', appState.dailyNewCounts),
  ]);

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

  await Promise.all([
    db.setMeta('dailyReviews', appState.dailyReviews),
    db.setMeta('dailyNewCounts', appState.dailyNewCounts),
  ]);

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

  // Automatically sync progress.json on session completion if GitHub is connected
  if (
    appState.session.reviewedThisSession > 0 &&
    isGitHubConfigured(appState.githubConfig) &&
    navigator.onLine
  ) {
    syncWithGitHub({ silent: true, pullDecks: false });
  }
}

async function hydrateCardImages(container, deckId) {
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
      appState.session.activeBlobUrls.push(blobUrl);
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

async function syncWithGitHub({ silent = false, pullDecks = true } = {}) {
  if (!isGitHubConfigured(appState.githubConfig)) {
    refreshSyncIndicators();
    if (!silent) openSettingsModal();
    return;
  }

  if (!navigator.onLine) {
    setSyncStatus('offline');
    if (!silent) showToast('You appear to be offline. Changes are saved locally.', 'error');
    return;
  }

  if (appState.syncStatus === 'syncing') return;
  setSyncStatus('syncing');

  try {
    let importedDecksCount = 0;

    // 1. Auto-load any new or updated .apkg files from /decks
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
      hideImportProgress();
    }

    // 2. Fetch, timestamp-merge, and push progress.json
    const remote = await fetchRemoteProgress(appState.githubConfig);
    const localPayload = buildLocalProgressPayload();
    const merged = mergeProgressPayloads(localPayload, remote.data);

    const { merged: finalMerged } = await pushProgressToRepo(
      appState.githubConfig,
      merged,
      remote.sha
    );

    await applyMergedProgressPayload(finalMerged);

    appState.lastSyncedAt = new Date().toISOString();
    await db.setMeta('lastSyncedAt', appState.lastSyncedAt);

    setSyncStatus('synced');
    renderSectionNav();
    if (appState.view === 'home') {
      renderHome();
    }

    if (!silent) {
      const msg =
        importedDecksCount > 0
          ? `Synced progress & loaded ${importedDecksCount} new ${importedDecksCount === 1 ? 'deck' : 'decks'} from GitHub`
          : 'Synced progress with GitHub';
      showToast(msg, 'success');
    } else if (importedDecksCount > 0) {
      showToast(`Auto-loaded ${importedDecksCount} ${importedDecksCount === 1 ? 'deck' : 'decks'} from GitHub /decks`, 'success');
    }
  } catch (err) {
    hideImportProgress();
    setSyncStatus('error');
    if (!silent) {
      showToast(err?.message || 'GitHub sync failed.', 'error');
    }
  }
}

function setSyncStatus(status) {
  appState.syncStatus = status;
  refreshSyncIndicators();
}

function refreshSyncIndicators() {
  const configured = isGitHubConfigured(appState.githubConfig);
  const online = navigator.onLine;
  const trigger = dom.btnSyncHeader;

  trigger.classList.remove('is-syncing', 'is-synced', 'is-error');

  if (!online) {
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
    dom.syncStatusLabel.textContent = 'Sync Error';
    dom.asideSyncState.textContent = 'Sync error';
    dom.asideSyncState.classList.remove('is-connected');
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

  // Update Home Aside GitHub summary
  if (configured) {
    const { owner, repo, branch } = appState.githubConfig;
    const syncTime = appState.lastSyncedAt
      ? `Last synced ${formatRelativeTime(appState.lastSyncedAt)}.`
      : 'Ready to sync /decks and progress.json.';
    dom.asideRepoInfo.textContent = `${owner}/${repo} (${branch}) — ${syncTime}`;
    dom.btnAsideConnect.textContent = 'Settings';
    dom.btnAsideSync.classList.remove('hidden');
  } else {
    dom.asideRepoInfo.innerHTML =
      'Connect a GitHub repository to auto-load <code>/decks/*.apkg</code>, commit uploads, and sync <code>progress.json</code> across devices.';
    dom.btnAsideConnect.textContent = 'Connect GitHub';
    dom.btnAsideSync.classList.add('hidden');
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

  dom.inputGlobalNewLimit.value = String(appState.settings.dailyNewLimit ?? 50);
  dom.toggleSwipe.setAttribute('aria-checked', String(Boolean(appState.settings.swipeEnabled)));
  dom.toggleAutoplay.setAttribute('aria-checked', String(Boolean(appState.settings.autoPlayAudio)));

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
  renderSectionNav();
  if (appState.view === 'home') {
    renderHome();
  }
}

// ============================================================================
// 11. Event Bindings & Keyboard Shortcuts
// ============================================================================

function bindEvents() {
  // Topbar navigation & theme
  dom.btnBrandHome.addEventListener('click', () => {
    selectSection('recent-activity');
  });

  dom.btnSyncHeader.addEventListener('click', () => {
    if (isGitHubConfigured(appState.githubConfig)) {
      syncWithGitHub({ silent: false, pullDecks: true });
    } else {
      openSettingsModal();
    }
  });

  dom.btnThemeToggle.addEventListener('click', () => {
    applyTheme(appState.theme === 'dark' ? 'light' : 'dark', true);
  });

  dom.btnOpenSettings.addEventListener('click', openSettingsModal);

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
  dom.btnAsideSync.addEventListener('click', () => syncWithGitHub({ silent: false, pullDecks: true }));

  // Study View Controls
  dom.btnStudyBack.addEventListener('click', exitStudySession);
  dom.btnCompleteHome.addEventListener('click', exitStudySession);
  dom.btnStudyUndo.addEventListener('click', undoLastRating);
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

  // Online / Offline listeners
  window.addEventListener('online', () => {
    refreshSyncIndicators();
    if (isGitHubConfigured(appState.githubConfig)) {
      syncWithGitHub({ silent: true, pullDecks: false });
    }
  });
  window.addEventListener('offline', refreshSyncIndicators);

  // Global Keyboard Shortcuts (PC-friendly Study Controls)
  document.addEventListener('keydown', (e) => {
    // Close modals on Escape
    if (e.key === 'Escape') {
      if (!dom.modalSettings.classList.contains('hidden')) {
        closeSettingsModal();
        return;
      }
      if (!dom.modalDeck.classList.contains('hidden')) {
        closeDeckModal();
        return;
      }
    }

    // Ignore shortcuts when typing in inputs or when a modal is open
    const activeTag = document.activeElement?.tagName;
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
    if (
      !dom.modalSettings.classList.contains('hidden') ||
      !dom.modalDeck.classList.contains('hidden')
    ) {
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
