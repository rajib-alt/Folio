/**
 * Folio — GitHub REST API Sync Client
 * Zero-backend integration using Fine-Grained Personal Access Tokens stored in localStorage.
 * Supports:
 *   1. Listing & downloading /decks/*.apkg from a repository
 *   2. Uploading (committing) local .apkg files into /decks/
 *   3. Two-way timestamp-merged sync of progress.json in repo root
 */

const CONFIG_STORAGE_KEY = 'folio_github_config';
const GITHUB_API_BASE = 'https://api.github.com';
const MAX_STORED_LOGS = 10000;

/**
 * Normalizes user-entered GitHub owner/repo/branch/token values.
 * Handles pasted GitHub URLs (e.g. "https://github.com/user/repo") cleanly.
 */
export function normalizeGitHubConfig(raw = {}) {
  let owner = String(raw.owner || '').trim();
  let repo = String(raw.repo || '').trim();
  const branch = sanitizeBranchName(raw.branch || 'main') || 'main';
  const token = typeof raw.token === 'string' ? raw.token.trim() : '';

  const extractFromUrl = (value) => {
    const match = value.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#\s]+)(?:\/([^/?#\s]+))?/i);
    if (!match) return null;
    return {
      owner: match[1] || '',
      repo: (match[2] || '').replace(/\.git$/i, ''),
    };
  };

  const ownerUrl = extractFromUrl(owner);
  if (ownerUrl) {
    owner = ownerUrl.owner;
    if (ownerUrl.repo && (!repo || extractFromUrl(repo))) {
      repo = ownerUrl.repo;
    }
  }

  const repoUrl = extractFromUrl(repo);
  if (repoUrl) {
    if (!owner && repoUrl.owner) owner = repoUrl.owner;
    repo = repoUrl.repo || repo;
  }

  // Also handle "owner/repo" pasted into either field
  if (owner.includes('/') && !owner.includes('://')) {
    const [o, r] = owner.split('/').filter(Boolean);
    owner = o || '';
    if (r && !repo) repo = r.replace(/\.git$/i, '');
  }
  if (repo.includes('/') && !repo.includes('://')) {
    const parts = repo.split('/').filter(Boolean);
    if (!owner && parts.length >= 2) owner = parts[0];
    repo = (parts[parts.length - 1] || '').replace(/\.git$/i, '');
  }

  return {
    owner: sanitizeRepoSegment(owner.replace(/^@+/, '')),
    repo: sanitizeRepoSegment(repo.replace(/\.git$/i, '')),
    branch,
    token,
  };
}

/**
 * Loads saved GitHub repository settings from localStorage.
 */
export function loadGitHubConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) {
      return { owner: '', repo: '', branch: 'main', token: '' };
    }
    return normalizeGitHubConfig(JSON.parse(raw));
  } catch (_) {
    return { owner: '', repo: '', branch: 'main', token: '' };
  }
}

/**
 * Persists GitHub repository settings in localStorage.
 */
export function saveGitHubConfig(config) {
  const clean = normalizeGitHubConfig(config);
  localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(clean));
  return clean;
}

/**
 * Clears stored GitHub credentials from localStorage.
 */
export function clearGitHubConfig() {
  localStorage.removeItem(CONFIG_STORAGE_KEY);
}

/**
 * Returns true if owner, repo, branch, and token are all populated.
 */
export function isGitHubConfigured(config) {
  return Boolean(config && config.owner && config.repo && config.branch && config.token);
}

/**
 * Verifies the GitHub PAT and repository/branch access.
 */
export async function testGitHubConnection(rawConfig) {
  const config = normalizeGitHubConfig(rawConfig);
  assertConfigured(config);
  const { owner, repo, branch } = config;
  const repoUrl = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const repoResp = await githubFetch(repoUrl, config);

  if (repoResp.status === 401) {
    throw new Error('Authentication failed. Check that your Personal Access Token is valid and not expired.');
  }
  if (repoResp.status === 404) {
    throw new Error(`Repository "${owner}/${repo}" was not found or your token lacks access.`);
  }
  if (!repoResp.ok) {
    throw new Error(await extractApiError(repoResp, 'Could not connect to GitHub repository.'));
  }

  const repoData = await repoResp.json();
  const branchUrl = `${repoUrl}/branches/${encodeURIComponent(branch)}`;
  const branchResp = await githubFetch(branchUrl, config);

  if (branchResp.status === 404) {
    throw new Error(`Branch "${branch}" does not exist in ${owner}/${repo}. Default branch is "${repoData.default_branch}".`);
  }
  if (!branchResp.ok) {
    throw new Error(await extractApiError(branchResp, `Unable to read branch "${branch}".`));
  }

  return {
    fullName: repoData.full_name,
    private: Boolean(repoData.private),
    branch,
    canPush: repoData.permissions ? Boolean(repoData.permissions.push) : true,
  };
}

/**
 * Lists all .apkg files inside the repository's /decks folder.
 * Returns [] if /decks does not exist yet.
 */
export async function listRepoDecks(config) {
  assertConfigured(config);
  const { owner, repo, branch } = config;
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/decks?ref=${encodeURIComponent(branch)}`;
  const resp = await githubFetch(url, config);

  if (resp.status === 404) {
    return [];
  }
  if (!resp.ok) {
    throw new Error(await extractApiError(resp, 'Failed to list /decks folder on GitHub.'));
  }

  const items = await resp.json();
  if (!Array.isArray(items)) return [];

  return items
    .filter((item) => item && item.type === 'file' && /\.apkg$/i.test(item.name))
    .map((item) => ({
      name: item.name,
      path: item.path,
      sha: item.sha,
      size: item.size || 0,
    }));
}

/**
 * Downloads a binary .apkg file from the repository as an ArrayBuffer.
 * Uses GitHub's raw media type with git blob fallback for files > 1MB.
 */
export async function downloadRepoDeck(config, deckFile) {
  assertConfigured(config);
  const { owner, repo, branch } = config;
  const encodedPath = encodeRepoPath(deckFile.path);
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;

  const rawResp = await githubFetch(url, config, {
    headers: { Accept: 'application/vnd.github.raw+json' },
    timeoutMs: 90000,
  });

  if (rawResp.ok) {
    return await rawResp.arrayBuffer();
  }

  // Fallback for >1MB files using Git Data Blobs API (supports up to 100MB)
  if (deckFile.sha) {
    const blobUrl = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(deckFile.sha)}`;
    const blobResp = await githubFetch(blobUrl, config, { timeoutMs: 90000 });
    if (blobResp.ok) {
      const blobJson = await blobResp.json();
      if (blobJson && typeof blobJson.content === 'string') {
        return base64ToUint8Array(blobJson.content).buffer;
      }
    }
  }

  throw new Error(await extractApiError(rawResp, `Failed to download ${deckFile.name}.`));
}

/**
 * Commits (PUT) an .apkg file into the repository's /decks/ folder.
 */
export async function uploadApkgToRepo(config, fileName, arrayBuffer) {
  assertConfigured(config);
  const safeName = sanitizeApkgFilename(fileName);
  const repoPath = `decks/${safeName}`;
  const { owner, repo, branch } = config;
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeRepoPath(repoPath)}`;

  // Check if file already exists to obtain its SHA for clean overwrite
  let existingSha = null;
  const headResp = await githubFetch(`${url}?ref=${encodeURIComponent(branch)}`, config);
  if (headResp.ok) {
    const existing = await headResp.json();
    if (existing && existing.sha) {
      existingSha = existing.sha;
    }
  }

  const contentBase64 = uint8ArrayToBase64(new Uint8Array(arrayBuffer));
  const body = {
    message: existingSha ? `Update Anki deck ${safeName}` : `Add Anki deck ${safeName}`,
    content: contentBase64,
    branch,
  };
  if (existingSha) {
    body.sha = existingSha;
  }

  const putResp = await githubFetch(url, config, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: 90000,
  });

  if (!putResp.ok) {
    throw new Error(await extractApiError(putResp, `Failed to commit ${safeName} to /decks/.`));
  }

  const result = await putResp.json();
  return {
    name: safeName,
    path: repoPath,
    sha: result?.content?.sha || null,
  };
}

/**
 * Fetches progress.json from the root of the repository.
 * Supports conditional If-None-Match (ETag) so idle checks on cellular transfer 0 bytes (304).
 * Returns { data: object|null, sha: string|null, etag: string|null, notModified: boolean }.
 */
export async function fetchRemoteProgress(config, { etag = null, timeoutMs = 25000 } = {}) {
  assertConfigured(config);
  const { owner, repo, branch } = config;
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/progress.json?ref=${encodeURIComponent(branch)}`;
  const extraHeaders = {};
  if (etag) {
    extraHeaders['If-None-Match'] = etag;
  }

  const resp = await githubFetch(url, config, { headers: extraHeaders, timeoutMs });

  if (resp.status === 304) {
    return { data: null, sha: null, etag: resp.headers.get('etag') || etag, notModified: true };
  }
  if (resp.status === 404) {
    return { data: null, sha: null, etag: null, notModified: false };
  }
  if (!resp.ok) {
    throw new Error(await extractApiError(resp, 'Failed to read progress.json from GitHub.'));
  }

  const nextEtag = resp.headers.get('etag') || null;
  const json = await resp.json();
  if (!json || typeof json.content !== 'string') {
    return { data: null, sha: json?.sha || null, etag: nextEtag, notModified: false };
  }

  const decodedText = new TextDecoder().decode(base64ToUint8Array(json.content));
  let parsed = null;
  try {
    parsed = JSON.parse(decodedText);
  } catch (_) {
    parsed = null;
  }

  return { data: parsed, sha: json.sha || null, etag: nextEtag, notModified: false };
}

/**
 * Commits minified progress.json to the root of the repository (~50% smaller for cellular data),
 * retrying once with re-merge on 409/422 conflict.
 */
export async function pushProgressToRepo(config, localPayload, existingSha = null, { timeoutMs = 30000 } = {}) {
  assertConfigured(config);
  const { owner, repo, branch } = config;
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/progress.json`;

  const attemptPut = async (payload, sha) => {
    // Minified JSON significantly reduces upload & download data on cellular connections
    const serialized = JSON.stringify(payload);
    const bytes = new TextEncoder().encode(serialized);
    const body = {
      message: `Sync study progress (${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
      content: uint8ArrayToBase64(bytes),
      branch,
    };
    if (sha) {
      body.sha = sha;
    }

    return githubFetch(url, config, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs,
    });
  };

  let resp = await attemptPut(localPayload, existingSha);

  // Handle concurrent device sync conflict cleanly via timestamp merge + single retry
  if (resp.status === 409 || resp.status === 422) {
    const latest = await fetchRemoteProgress(config, { timeoutMs });
    const merged = mergeProgressPayloads(localPayload, latest.data);
    resp = await attemptPut(merged, latest.sha);
    if (resp.ok) {
      const resJson = await resp.json();
      return { merged, sha: resJson?.content?.sha || null };
    }
  }

  if (!resp.ok) {
    throw new Error(await extractApiError(resp, 'Failed to save progress.json to GitHub.'));
  }

  const resJson = await resp.json();
  return { merged: localPayload, sha: resJson?.content?.sha || null };
}

/**
 * Smart timestamp-based merge between local and remote progress.json payloads.
 * Preserves the latest review per card across devices and unions review history.
 */
export function mergeProgressPayloads(localData, remoteData) {
  const local = normalizePayload(localData);
  const remote = normalizePayload(remoteData);

  // 1. Merge FSRS card states by latest review timestamp (falling back to reps)
  const mergedCards = { ...remote.cards };
  for (const [cardId, localCard] of Object.entries(local.cards)) {
    const remoteCard = mergedCards[cardId];
    if (!remoteCard) {
      mergedCards[cardId] = localCard;
      continue;
    }

    const localTs = localCard.lastReview ? Date.parse(localCard.lastReview) : 0;
    const remoteTs = remoteCard.lastReview ? Date.parse(remoteCard.lastReview) : 0;

    if (localTs > remoteTs) {
      mergedCards[cardId] = localCard;
    } else if (localTs === remoteTs && (localCard.reps || 0) >= (remoteCard.reps || 0)) {
      mergedCards[cardId] = localCard;
    }
  }

  // 2. Union review logs deduplicated by (cardId + review timestamp)
  const logMap = new Map();
  for (const log of [...remote.reviewLogs, ...local.reviewLogs]) {
    if (!log || !log.cardId || !log.review) continue;
    const key = `${log.cardId}|${log.review}`;
    if (!logMap.has(key)) {
      logMap.set(key, log);
    }
  }
  const mergedLogs = Array.from(logMap.values())
    .sort((a, b) => Date.parse(a.review) - Date.parse(b.review))
    .slice(-MAX_STORED_LOGS);

  // 3. Merge daily new card counters per date & deck
  const mergedDailyNew = {};
  const allNewDates = new Set([
    ...Object.keys(remote.dailyNewCounts),
    ...Object.keys(local.dailyNewCounts),
  ]);
  for (const dateKey of allNewDates) {
    const lDay = local.dailyNewCounts[dateKey] || {};
    const rDay = remote.dailyNewCounts[dateKey] || {};
    const deckKeys = new Set([...Object.keys(lDay), ...Object.keys(rDay)]);
    mergedDailyNew[dateKey] = {};
    for (const dId of deckKeys) {
      mergedDailyNew[dateKey][dId] = Math.max(Number(lDay[dId] || 0), Number(rDay[dId] || 0));
    }
  }

  // 4. Merge daily review counts (taking max of direct counts and deduplicated log totals)
  const mergedDailyReviews = {};
  const allReviewDates = new Set([
    ...Object.keys(remote.dailyReviews),
    ...Object.keys(local.dailyReviews),
  ]);
  for (const dateKey of allReviewDates) {
    mergedDailyReviews[dateKey] = Math.max(
      Number(local.dailyReviews[dateKey] || 0),
      Number(remote.dailyReviews[dateKey] || 0)
    );
  }
  // Ensure logs are also reflected in daily counts
  const logCountByDate = {};
  for (const log of mergedLogs) {
    const dayKey = String(log.review).slice(0, 10);
    logCountByDate[dayKey] = (logCountByDate[dayKey] || 0) + 1;
  }
  for (const [dayKey, count] of Object.entries(logCountByDate)) {
    mergedDailyReviews[dayKey] = Math.max(mergedDailyReviews[dayKey] || 0, count);
  }

  // 5. Merge settings using settingsUpdatedAt timestamp
  const localSettingsTs = local.settings?.updatedAt ? Date.parse(local.settings.updatedAt) : 0;
  const remoteSettingsTs = remote.settings?.updatedAt ? Date.parse(remote.settings.updatedAt) : 0;
  const primarySettings = localSettingsTs >= remoteSettingsTs ? local.settings : remote.settings;
  const secondarySettings = localSettingsTs >= remoteSettingsTs ? remote.settings : local.settings;

  // Merge custom sections cleanly while preserving order
  const primarySections = Array.isArray(primarySettings.sections) ? primarySettings.sections : null;
  const secondarySections = Array.isArray(secondarySettings.sections) ? secondarySettings.sections : null;
  let mergedSections = primarySections || secondarySections || null;
  if (primarySections && secondarySections) {
    const seenIds = new Set(primarySections.map((s) => s.id));
    mergedSections = [
      ...primarySections,
      ...secondarySections.filter((s) => s && s.id && !seenIds.has(s.id)),
    ];
  }

  const mergedDeckMeta = {
    ...(secondarySettings.deckMeta || {}),
    ...(primarySettings.deckMeta || {}),
  };

  // Merge flagged/bookmarked cards by latest timestamp so flags sync accurately across phone & desktop
  const mergedFlaggedCards = {};
  const rawPrimaryFlags = primarySettings.flaggedCards || {};
  const rawSecondaryFlags = secondarySettings.flaggedCards || {};
  const allFlagIds = new Set([...Object.keys(rawSecondaryFlags), ...Object.keys(rawPrimaryFlags)]);
  for (const cid of allFlagIds) {
    const a = normalizeFlagEntry(rawPrimaryFlags[cid]);
    const b = normalizeFlagEntry(rawSecondaryFlags[cid]);
    let winner = a;
    if (!a) {
      winner = b;
    } else if (b && b.ts > a.ts) {
      winner = b;
    }
    if (winner && (winner.flagged || winner.ts > 0)) {
      mergedFlaggedCards[cid] = { flagged: winner.flagged, updatedAt: winner.updatedAt };
    }
  }

  const mergedReminders =
    primarySettings.reminders && typeof primarySettings.reminders === 'object'
      ? { ...primarySettings.reminders }
      : secondarySettings.reminders && typeof secondarySettings.reminders === 'object'
        ? { ...secondarySettings.reminders }
        : null;

  const mergedSettings = {
    dailyNewLimit: Number.isFinite(primarySettings.dailyNewLimit)
      ? primarySettings.dailyNewLimit
      : 50,
    perDeckLimits: {
      ...(secondarySettings.perDeckLimits || {}),
      ...(primarySettings.perDeckLimits || {}),
    },
    ...(mergedSections ? { sections: mergedSections } : {}),
    deckMeta: mergedDeckMeta,
    flaggedCards: mergedFlaggedCards,
    ...(mergedReminders ? { reminders: mergedReminders } : {}),
    swipeEnabled:
      typeof primarySettings.swipeEnabled === 'boolean' ? primarySettings.swipeEnabled : true,
    autoPlayAudio:
      typeof primarySettings.autoPlayAudio === 'boolean' ? primarySettings.autoPlayAudio : true,
    updatedAt: new Date(Math.max(localSettingsTs, remoteSettingsTs, Date.now())).toISOString(),
  };

  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    settings: mergedSettings,
    cards: mergedCards,
    dailyNewCounts: mergedDailyNew,
    dailyReviews: mergedDailyReviews,
    reviewLogs: mergedLogs,
  };
}

// --- Internal Helpers ---

function normalizeFlagEntry(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') {
    return { flagged: val, updatedAt: new Date(0).toISOString(), ts: 0 };
  }
  if (typeof val === 'object') {
    const updatedAt = typeof val.updatedAt === 'string' ? val.updatedAt : new Date(0).toISOString();
    const ts = Date.parse(updatedAt) || 0;
    return { flagged: Boolean(val.flagged), updatedAt, ts };
  }
  return null;
}

function normalizePayload(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      settings: {
        dailyNewLimit: 50,
        perDeckLimits: {},
        deckMeta: {},
        flaggedCards: {},
        swipeEnabled: true,
        autoPlayAudio: true,
        updatedAt: new Date(0).toISOString(),
      },
      cards: {},
      dailyNewCounts: {},
      dailyReviews: {},
      reviewLogs: [],
    };
  }
  return {
    version: raw.version || 1,
    updatedAt: raw.updatedAt || new Date(0).toISOString(),
    settings: raw.settings || {
      dailyNewLimit: 50,
      perDeckLimits: {},
      deckMeta: {},
      flaggedCards: {},
      swipeEnabled: true,
      autoPlayAudio: true,
      updatedAt: new Date(0).toISOString(),
    },
    cards: raw.cards && typeof raw.cards === 'object' ? raw.cards : {},
    dailyNewCounts:
      raw.dailyNewCounts && typeof raw.dailyNewCounts === 'object' ? raw.dailyNewCounts : {},
    dailyReviews:
      raw.dailyReviews && typeof raw.dailyReviews === 'object' ? raw.dailyReviews : {},
    reviewLogs: Array.isArray(raw.reviewLogs) ? raw.reviewLogs : [],
  };
}

function assertConfigured(config) {
  if (!isGitHubConfigured(config)) {
    throw new Error('GitHub sync is not configured. Open Settings to connect your repository.');
  }
}

async function githubFetch(url, config, options = {}) {
  const { timeoutMs = 25000, headers: customHeaders = {}, ...restOptions } = options;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${config.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    ...customHeaders,
  };

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer = null;
  if (controller && timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }

  try {
    return await fetch(url, {
      ...restOptions,
      headers,
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('Connection timed out on a weak network. Changes remain saved offline.');
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function extractApiError(resp, fallback) {
  try {
    const data = await resp.json();
    if (data && data.message) {
      return `${fallback} (${resp.status}: ${data.message})`;
    }
  } catch (_) {
    // Ignore non-JSON error body
  }
  return `${fallback} (HTTP ${resp.status})`;
}

export function sanitizeRepoSegment(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '');
}

export function sanitizeBranchName(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._/-]/g, '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.\./g, '');
}

export function sanitizeApkgFilename(name) {
  const base = String(name || 'deck.apkg')
    .split(/[\\/]/)
    .pop()
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .trim();
  const safe = base || 'deck.apkg';
  return /\.apkg$/i.test(safe) ? safe : `${safe}.apkg`;
}

function encodeRepoPath(pathStr) {
  return String(pathStr)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/**
 * Chunked base64 encoder safe for large multi-megabyte .apkg archives.
 */
function uint8ArrayToBase64(bytes) {
  const chunkSize = 0x8000; // 32KB chunks
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, /** @type {any} */ (slice));
  }
  return btoa(binary);
}

function base64ToUint8Array(base64Str) {
  const clean = String(base64Str || '').replace(/\s+/g, '');
  const binary = atob(clean);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
