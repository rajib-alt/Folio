/**
 * Folio — Client-Side Anki .apkg Parser & Safe Card Renderer
 * Unzips .apkg archives with JSZip, reads SQLite via sql.js@1.17.0,
 * expands Mustache templates & Cloze deletions, extracts media blobs,
 * and sanitizes card HTML/CSS before DOM insertion.
 */

const SQL_WASM_CDN_BASE = 'https://cdn.jsdelivr.net/npm/sql.js@1.17.0/dist/';

let sqlModulePromise = null;

/**
 * Lazily loads the sql.js WebAssembly runtime from CDN.
 */
async function getSqlRuntime() {
  if (!sqlModulePromise) {
    const initFn = globalThis.initSqlJs;
    if (typeof initFn !== 'function') {
      throw new Error('SQLite WebAssembly library (sql.js) has not finished loading yet. Please try again.');
    }
    sqlModulePromise = initFn({
      locateFile: (file) => `${SQL_WASM_CDN_BASE}${file}`,
    });
  }
  return sqlModulePromise;
}

/**
 * Parses an Anki .apkg ArrayBuffer/Uint8Array/Blob into decks, cards, and media blobs.
 * @param {ArrayBuffer|Uint8Array|Blob} input
 * @param {string} sourceFileName
 * @param {(pct: number, label: string) => void} [onProgress]
 */
export async function parseApkg(input, sourceFileName, onProgress = () => {}) {
  const JSZipLib = globalThis.JSZip;
  if (!JSZipLib) {
    throw new Error('JSZip library has not loaded yet. Check your internet connection and retry.');
  }

  onProgress(8, `Unzipping ${sourceFileName}...`);
  const zip = await JSZipLib.loadAsync(input);

  // Locate Anki SQLite collection database
  const dbEntry = zip.file('collection.anki21') || zip.file('collection.anki2');
  if (!dbEntry) {
    if (zip.file('collection.anki21b')) {
      throw new Error(
        'This .apkg uses Anki 23+ Zstandard compression (collection.anki21b) without a legacy database. In Anki Desktop, re-export with "Support older Anki versions" enabled.'
      );
    }
    throw new Error('No collection.anki2 or collection.anki21 database found inside this .apkg file.');
  }

  onProgress(22, 'Loading SQLite WebAssembly engine...');
  const [SQL, dbBytes] = await Promise.all([
    getSqlRuntime(),
    dbEntry.async('uint8array'),
  ]);

  onProgress(40, 'Reading decks, notes, and templates...');
  const db = new SQL.Database(dbBytes);

  try {
    const colMeta = readCollectionMetadata(db);
    const notesMap = readNotes(db);
    const cardRows = readCards(db);

    if (cardRows.length === 0) {
      throw new Error('This .apkg archive contains no cards.');
    }

    // Group cards by Anki deck ID
    const deckBuckets = new Map();
    const safeSourceSlug = slugifySource(sourceFileName);

    for (const row of cardRows) {
      const note = notesMap.get(row.nid);
      if (!note) continue;

      const model = colMeta.models[String(note.mid)];
      if (!model) continue;

      const ankiDeck = colMeta.decks[String(row.did)];
      const rawDeckName = ankiDeck?.name || stripExtension(sourceFileName) || 'Imported Deck';
      const deckId = `apkg:${safeSourceSlug}:${row.did}`;

      if (!deckBuckets.has(deckId)) {
        deckBuckets.set(deckId, {
          id: deckId,
          ankiDeckId: String(row.did),
          name: rawDeckName,
          sourceFile: sourceFileName,
          importedAt: new Date().toISOString(),
          cardCount: 0,
          cards: [],
          mediaReferenced: new Set(),
        });
      }

      const bucket = deckBuckets.get(deckId);
      const rendered = renderAnkiCard(note, model, row.ord);

      // Deterministic card ID across devices importing the same .apkg
      const cardId = `${safeSourceSlug}:${row.id}`;
      const mediaRefs = new Set([
        ...rendered.mediaRefs,
        ...rendered.frontAudio,
        ...rendered.backAudio,
      ]);

      mediaRefs.forEach((m) => bucket.mediaReferenced.add(m));

      bucket.cards.push({
        id: cardId,
        ankiCardId: String(row.id),
        deckId,
        noteId: String(row.nid),
        ord: row.ord,
        isCloze: rendered.isCloze,
        frontHtml: rendered.frontHtml,
        backHtml: rendered.backHtml,
        frontAudio: rendered.frontAudio,
        backAudio: rendered.backAudio,
        css: rendered.scopedCss,
        tags: note.tags,
        mediaRefs: Array.from(mediaRefs),
      });
      bucket.cardCount = bucket.cards.length;
    }

    onProgress(68, 'Extracting embedded images and audio...');
    const mediaMap = await readMediaMap(zip);
    const mediaEntries = [];

    // Extract only referenced media files per deck to keep IndexedDB lean and fast
    const neededNames = new Set();
    for (const bucket of deckBuckets.values()) {
      for (const name of bucket.mediaReferenced) {
        neededNames.add(name);
      }
    }

    // Reverse lookup: filename -> zip entry index key
    const filenameToZipKey = new Map();
    for (const [zipKey, filename] of Object.entries(mediaMap)) {
      if (typeof filename === 'string' && neededNames.has(filename)) {
        filenameToZipKey.set(filename, zipKey);
      }
    }

    const totalMedia = filenameToZipKey.size;
    let extractedCount = 0;
    const blobCache = new Map();

    for (const [filename, zipKey] of filenameToZipKey.entries()) {
      const entry = zip.file(zipKey);
      if (entry) {
        const bytes = await entry.async('uint8array');
        const mimeType = guessMimeType(filename);
        blobCache.set(filename, new Blob([bytes], { type: mimeType }));
      }
      extractedCount += 1;
      if (totalMedia > 0 && extractedCount % 12 === 0) {
        const pct = 68 + Math.round((extractedCount / totalMedia) * 26);
        onProgress(pct, `Extracting media (${extractedCount}/${totalMedia})...`);
      }
    }

    const decks = [];
    const cards = [];

    for (const bucket of deckBuckets.values()) {
      if (bucket.cards.length === 0) continue;

      for (const filename of bucket.mediaReferenced) {
        const blob = blobCache.get(filename);
        if (blob) {
          mediaEntries.push({
            key: `${bucket.id}::${filename}`,
            deckId: bucket.id,
            filename,
            blob,
            mimeType: blob.type,
          });
        }
      }

      decks.push({
        id: bucket.id,
        name: bucket.name,
        sourceFile: bucket.sourceFile,
        cardCount: bucket.cardCount,
        importedAt: bucket.importedAt,
      });

      cards.push(...bucket.cards);
    }

    onProgress(100, `Imported ${cards.length} cards`);
    return { decks, cards, mediaEntries };
  } finally {
    db.close();
  }
}

/**
 * Reads decks and note models from the SQLite `col` table (or modern tables if present).
 */
function readCollectionMetadata(db) {
  const result = db.exec('SELECT decks, models FROM col LIMIT 1');
  if (result.length > 0 && result[0].values.length > 0) {
    const [decksJson, modelsJson] = result[0].values[0];
    const decks = safeJsonParse(decksJson, {});
    const models = safeJsonParse(modelsJson, {});
    if (Object.keys(models).length > 0) {
      return { decks, models };
    }
  }

  // Fallback for newer Anki schemas where decks/notetypes are normalized tables
  const decks = {};
  const models = {};

  try {
    const deckRes = db.exec('SELECT id, name FROM decks');
    if (deckRes.length > 0) {
      for (const [id, name] of deckRes[0].values) {
        decks[String(id)] = { id, name: String(name).replace(/\x1f/g, '::') };
      }
    }
  } catch (_) {
    // Table not present
  }

  try {
    const ntRes = db.exec('SELECT id, name, config FROM notetypes');
    const fldRes = db.exec('SELECT ntid, ord, name FROM fields ORDER BY ntid, ord');
    const tmplRes = db.exec('SELECT ntid, ord, name, config FROM templates ORDER BY ntid, ord');

    if (ntRes.length > 0) {
      for (const [id, name] of ntRes[0].values) {
        models[String(id)] = {
          id,
          name: String(name),
          type: String(name).toLowerCase().includes('cloze') ? 1 : 0,
          css: '',
          flds: [],
          tmpls: [],
        };
      }
    }
    if (fldRes.length > 0) {
      for (const [ntid, ord, name] of fldRes[0].values) {
        const m = models[String(ntid)];
        if (m) m.flds.push({ ord, name: String(name) });
      }
    }
    if (tmplRes.length > 0) {
      for (const [ntid, ord, name] of tmplRes[0].values) {
        const m = models[String(ntid)];
        if (m && m.flds.length > 0) {
          const f0 = m.flds[0]?.name || 'Front';
          const f1 = m.flds[1]?.name || 'Back';
          m.tmpls.push({
            ord,
            name: String(name),
            qfmt: m.type === 1 ? `{{cloze:${f0}}}` : `{{${f0}}}`,
            afmt: m.type === 1 ? `{{cloze:${f0}}}<br>{{${f1}}}` : `{{FrontSide}}<hr id=answer>{{${f1}}}`,
          });
        }
      }
    }
  } catch (_) {
    // Modern tables unavailable
  }

  return { decks, models };
}

function readNotes(db) {
  const map = new Map();
  const res = db.exec('SELECT id, mid, flds, tags FROM notes');
  if (res.length === 0) return map;

  for (const [id, mid, flds, tags] of res[0].values) {
    map.set(Number(id), {
      id: Number(id),
      mid: String(mid),
      fields: String(flds || '').split('\x1f'),
      tags: String(tags || '')
        .trim()
        .split(/\s+/)
        .filter(Boolean),
    });
  }
  return map;
}

function readCards(db) {
  const rows = [];
  const res = db.exec('SELECT id, nid, did, ord FROM cards ORDER BY id ASC');
  if (res.length === 0) return rows;

  for (const [id, nid, did, ord] of res[0].values) {
    rows.push({
      id: Number(id),
      nid: Number(nid),
      did: Number(did),
      ord: Number(ord),
    });
  }
  return rows;
}

async function readMediaMap(zip) {
  const mediaFile = zip.file('media');
  if (!mediaFile) return {};
  try {
    const raw = await mediaFile.async('string');
    if (raw.trim().startsWith('{')) {
      return safeJsonParse(raw, {});
    }
    return {};
  } catch (_) {
    return {};
  }
}

/**
 * Renders an Anki note + model + card ordinal into sanitized Front & Back HTML + media refs.
 */
function renderAnkiCard(note, model, ord) {
  const fieldMap = {};
  const modelFields = Array.isArray(model.flds) ? model.flds : [];

  modelFields.forEach((f, idx) => {
    fieldMap[f.name] = note.fields[idx] ?? '';
  });

  // Fallback generic names if fields are missing
  if (modelFields.length === 0) {
    fieldMap.Front = note.fields[0] ?? '';
    fieldMap.Back = note.fields[1] ?? '';
  }

  const isCloze = Number(model.type) === 1 || (model.tmpls || []).some((t) => /\{\{cloze:/i.test(t.qfmt || ''));
  const templates = Array.isArray(model.tmpls) ? model.tmpls : [];
  const tmpl = isCloze
    ? templates[0] || { qfmt: `{{cloze:${modelFields[0]?.name || 'Text'}}}`, afmt: `{{cloze:${modelFields[0]?.name || 'Text'}}}` }
    : templates[ord] || templates[0] || { qfmt: `{{${modelFields[0]?.name || 'Front'}}}`, afmt: `{{${modelFields[1]?.name || 'Back'}}}` };

  const clozeNum = ord + 1;

  // Render Front template
  const rawFront = renderTemplate(tmpl.qfmt || '', fieldMap, {
    side: 'front',
    clozeNum,
    frontSideHtml: '',
  });

  // Render Back template
  let backTemplate = tmpl.afmt || '';
  const hasFrontSideToken = /\{\{\s*FrontSide\s*\}\}/i.test(backTemplate);

  let rawBack;
  if (hasFrontSideToken && !isCloze) {
    // Strip {{FrontSide}} and leading <hr id=answer> since Folio displays Front + clean divider + Back
    const stripped = backTemplate
      .replace(/\{\{\s*FrontSide\s*\}\}/gi, '')
      .replace(/^\s*<hr\b[^>]*id=["']?answer["']?[^>]*>\s*/i, '');
    rawBack = renderTemplate(stripped, fieldMap, {
      side: 'back',
      clozeNum,
      frontSideHtml: rawFront,
    });
  } else if (isCloze) {
    // For Cloze cards, back shows the full revealed cloze card + extra fields
    rawBack = renderTemplate(backTemplate, fieldMap, {
      side: 'back',
      clozeNum,
      frontSideHtml: rawFront,
    });
  } else {
    rawBack = renderTemplate(backTemplate, fieldMap, {
      side: 'back',
      clozeNum,
      frontSideHtml: rawFront,
    });
  }

  // Extract [sound:filename] markers before sanitization
  const frontSound = extractSounds(rawFront);
  const backSound = extractSounds(rawBack);

  const frontHtml = sanitizeCardHtml(frontSound.cleanedHtml);
  const backHtml = sanitizeCardHtml(backSound.cleanedHtml);

  // Collect all referenced <img src="..."> filenames
  const mediaRefs = new Set([
    ...extractImageSources(frontHtml),
    ...extractImageSources(backHtml),
  ]);

  const scopedCss = scopeAnkiCss(model.css || '', '.anki-card-content');

  return {
    isCloze,
    frontHtml,
    backHtml,
    frontAudio: frontSound.sounds,
    backAudio: backSound.sounds,
    mediaRefs: Array.from(mediaRefs),
    scopedCss,
  };
}

/**
 * Expands Anki Mustache conditionals, field tags, and Cloze deletions.
 */
function renderTemplate(template, fieldMap, ctx) {
  let out = String(template || '');

  // Resolve conditional blocks ({{#Field}}...{{/Field}} and {{^Field}}...{{/Field}})
  for (let pass = 0; pass < 4; pass += 1) {
    const before = out;
    out = out.replace(/\{\{#([^}]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_, fieldName, inner) => {
      const val = getFieldText(fieldMap, fieldName.trim());
      return hasVisibleContent(val) ? inner : '';
    });
    out = out.replace(/\{\{\^([^}]+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_, fieldName, inner) => {
      const val = getFieldText(fieldMap, fieldName.trim());
      return hasVisibleContent(val) ? '' : inner;
    });
    if (out === before) break;
  }

  // Replace {{FrontSide}}
  out = out.replace(/\{\{\s*FrontSide\s*\}\}/gi, ctx.frontSideHtml || '');

  // Replace field placeholders including filters: {{cloze:Field}}, {{type:Field}}, {{text:Field}}, {{hint:Field}}
  out = out.replace(/\{\{([^{}]+)\}\}/g, (match, rawExpr) => {
    const expr = rawExpr.trim();
    if (expr.startsWith('#') || expr.startsWith('^') || expr.startsWith('/')) {
      return '';
    }

    const parts = expr.split(':');
    const fieldName = parts[parts.length - 1].trim();
    const filters = parts.slice(0, -1).map((f) => f.trim().toLowerCase());

    if (fieldName === 'Tags') return '';
    if (!(fieldName in fieldMap)) return '';

    let value = fieldMap[fieldName] ?? '';

    if (filters.includes('cloze')) {
      value = processCloze(value, ctx.clozeNum, ctx.side);
    }
    if (filters.includes('text')) {
      value = stripHtmlTags(value);
    }
    if (filters.includes('hint')) {
      if (!hasVisibleContent(value)) return '';
      return `<details class="anki-hint"><summary>${escapeHtml(fieldName)}</summary><div>${value}</div></details>`;
    }
    if (filters.includes('type')) {
      if (ctx.side === 'front') {
        return '<span class="anki-type-prompt">[Recall answer]</span>';
      }
      return `<div class="anki-type-answer">${value}</div>`;
    }

    // Even without explicit cloze: filter, strip cloze syntax gracefully if present
    if (!filters.includes('cloze') && /\{\{c\d+::/i.test(value)) {
      value = processCloze(value, ctx.clozeNum, ctx.side);
    }

    return value;
  });

  return out.trim();
}

/**
 * Processes Anki Cloze syntax: {{c1::answer}} and {{c1::answer::hint}}
 */
export function processCloze(html, activeOrdinal, side) {
  const regex = /\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/gi;
  return String(html || '').replace(regex, (_, numStr, answer, hint) => {
    const num = Number(numStr);
    if (num === activeOrdinal) {
      if (side === 'front') {
        const label = hint && hint.trim() ? `[${escapeHtml(stripHtmlTags(hint.trim()))}]` : '[...]';
        return `<span class="cloze-blank" aria-label="Hidden cloze deletion">${label}</span>`;
      }
      return `<span class="cloze-reveal">${answer}</span>`;
    }
    // Inactive cloze ordinals render cleanly as normal prose
    return answer;
  });
}

function extractSounds(html) {
  const sounds = [];
  const cleanedHtml = String(html || '').replace(/\[sound:([^\]]+)\]/gi, (_, filename) => {
    const cleanName = filename.trim();
    if (cleanName && !sounds.includes(cleanName)) {
      sounds.push(cleanName);
    }
    return '';
  });
  return { cleanedHtml, sounds };
}

function extractImageSources(html) {
  const refs = [];
  const regex = /<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = regex.exec(html)) !== null) {
    const src = m[1].trim();
    // Ignore external http/https/data/blob URLs; collect local Anki media filenames
    if (src && !/^(https?:|data:|blob:|\/)/i.test(src)) {
      try {
        refs.push(decodeURIComponent(src));
      } catch (_) {
        refs.push(src);
      }
    }
  }
  return refs;
}

/**
 * Sanitizes untrusted Anki card HTML using DOMPurify while preserving safe formatting,
 * tables, Cloze spans, images, ruby annotations, and inline styles.
 */
export function sanitizeCardHtml(html) {
  const purifier = globalThis.DOMPurify;
  if (purifier && typeof purifier.sanitize === 'function') {
    return purifier.sanitize(html, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'input', 'textarea', 'button', 'meta', 'link', 'base'],
      FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur', 'srcdoc', 'formaction'],
      ALLOW_DATA_ATTR: false,
      ADD_TAGS: ['details', 'summary', 'ruby', 'rt', 'rp'],
    });
  }

  // Defensive fallback if DOMPurify CDN hasn't loaded
  const tpl = document.createElement('template');
  tpl.innerHTML = String(html || '');
  tpl.content.querySelectorAll('script, iframe, object, embed, form, link, meta, base').forEach((el) => el.remove());
  tpl.content.querySelectorAll('*').forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      if (name.startsWith('on') || val.startsWith('javascript:') || val.startsWith('vbscript:')) {
        el.removeAttribute(attr.name);
      }
    }
  });
  return tpl.innerHTML;
}

/**
 * Scopes untrusted Anki model CSS strictly inside `.anki-card-content` and strips external fetches.
 */
export function scopeAnkiCss(rawCss, scopeSelector = '.anki-card-content') {
  if (!rawCss || !rawCss.trim()) return '';

  // Remove comments, @import, @charset, @font-face, and external url() calls
  let css = String(rawCss)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@import[^;]+;/gi, '')
    .replace(/@charset[^;]+;/gi, '')
    .replace(/@font-face\s*\{[^}]*\}/gi, '')
    .replace(/url\(\s*['"]?\s*(?:https?:|\/\/|javascript:)[^)]*\)/gi, 'none')
    .replace(/expression\s*\([^)]*\)/gi, 'none');

  // Remove Anki's default white background / fixed font-size overrides on .card so theme shines
  css = css.replace(/([^{}]+)\{([^}]*)\}/g, (match, rawSelectors, body) => {
    const trimmedSelectors = rawSelectors.trim();
    if (!trimmedSelectors || trimmedSelectors.startsWith('@')) {
      return '';
    }

    const cleanedBody = body
      .replace(/\b(background(?:-color)?|color)\s*:\s*(white|#fff|#ffffff|black|#000|#000000)\s*;?/gi, '')
      .replace(/\bposition\s*:\s*fixed\s*;?/gi, 'position: relative;');

    if (!cleanedBody.trim()) return '';

    const scopedSelectors = trimmedSelectors
      .split(',')
      .map((sel) => sel.trim())
      .filter(Boolean)
      .map((sel) => {
        if (sel === '.card' || sel === 'body' || sel === 'html') {
          return scopeSelector;
        }
        return `${scopeSelector} ${sel}`;
      })
      .join(', ');

    return `${scopedSelectors} { ${cleanedBody.trim()} }`;
  });

  return css.trim();
}

/**
 * Generates the built-in Starter Deck demonstrating Basic HTML cards and Cloze deletions.
 */
export function createStarterDeckData() {
  const deckId = 'builtin:folio-starter';
  const nowIso = new Date().toISOString();

  const deck = {
    id: deckId,
    name: 'Memory & Active Recall (Starter)',
    sourceFile: 'builtin:starter',
    cardCount: 5,
    importedAt: nowIso,
  };

  const cloze1 = 'Spaced repetition relies on the {{c1::spacing effect::cognitive principle}}, where reviewing material just before forgetting strengthens long-term memory traces.';
  const cloze2 = 'In FSRS-4.5, memory is modeled with three variables: {{c1::Stability}} (days until recall drops to 90%), {{c2::Difficulty}} (inherent complexity), and Retrievability.';

  const cards = [
    {
      id: `${deckId}:1`,
      deckId,
      noteId: 'starter-1',
      ord: 0,
      isCloze: false,
      frontHtml: sanitizeCardHtml(
        '<p>What is the <strong>testing effect</strong> in cognitive psychology?</p>'
      ),
      backHtml: sanitizeCardHtml(
        '<p>Actively retrieving information from memory strengthens recall far more effectively than passively re-reading or highlighting the same material.</p><p class="starter-note">Tip: Press <code>1–4</code> on desktop or tap the rating bar below to schedule your next review.</p>'
      ),
      frontAudio: [],
      backAudio: [],
      css: '',
      tags: ['starter', 'basic'],
      mediaRefs: [],
    },
    {
      id: `${deckId}:2`,
      deckId,
      noteId: 'starter-2',
      ord: 0,
      isCloze: true,
      frontHtml: sanitizeCardHtml(`<p>${processCloze(cloze1, 1, 'front')}</p>`),
      backHtml: sanitizeCardHtml(
        `<p>${processCloze(cloze1, 1, 'back')}</p><p class="starter-note">Cloze hints like <code>{{c1::text::hint}}</code> appear inside brackets before reveal.</p>`
      ),
      frontAudio: [],
      backAudio: [],
      css: '',
      tags: ['starter', 'cloze'],
      mediaRefs: [],
    },
    {
      id: `${deckId}:3`,
      deckId,
      noteId: 'starter-3',
      ord: 0,
      isCloze: true,
      frontHtml: sanitizeCardHtml(`<p>${processCloze(cloze2, 1, 'front')}</p>`),
      backHtml: sanitizeCardHtml(`<p>${processCloze(cloze2, 1, 'back')}</p>`),
      frontAudio: [],
      backAudio: [],
      css: '',
      tags: ['starter', 'cloze'],
      mediaRefs: [],
    },
    {
      id: `${deckId}:4`,
      deckId,
      noteId: 'starter-3',
      ord: 1,
      isCloze: true,
      frontHtml: sanitizeCardHtml(`<p>${processCloze(cloze2, 2, 'front')}</p>`),
      backHtml: sanitizeCardHtml(`<p>${processCloze(cloze2, 2, 'back')}</p>`),
      frontAudio: [],
      backAudio: [],
      css: '',
      tags: ['starter', 'cloze'],
      mediaRefs: [],
    },
    {
      id: `${deckId}:5`,
      deckId,
      noteId: 'starter-5',
      ord: 0,
      isCloze: false,
      frontHtml: sanitizeCardHtml(
        '<p>How do you sync your own Anki <code>.apkg</code> decks across phone and laptop in Folio?</p>'
      ),
      backHtml: sanitizeCardHtml(
        '<p>Open <strong>Settings</strong>, enter your GitHub username, repository, branch, and a Fine-Grained Personal Access Token. Any <code>.apkg</code> uploaded here is committed to <code>/decks/</code> and study states merge automatically via <code>progress.json</code>.</p>'
      ),
      frontAudio: [],
      backAudio: [],
      css: '',
      tags: ['starter', 'basic'],
      mediaRefs: [],
    },
  ];

  return { deck, cards };
}

// --- Helpers ---

function getFieldText(fieldMap, name) {
  return fieldMap[name] ?? '';
}

function hasVisibleContent(val) {
  if (!val) return false;
  if (/<img\b|\[sound:/i.test(val)) return true;
  return stripHtmlTags(val).trim().length > 0;
}

function stripHtmlTags(str) {
  return String(str || '').replace(/<[^>]+>/g, '');
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch (_) {
    return fallback;
  }
}

function stripExtension(name) {
  return String(name || '').replace(/\.apkg$/i, '');
}

export function slugifySource(name) {
  return String(name || 'deck')
    .toLowerCase()
    .replace(/\.apkg$/i, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'deck';
}

function guessMimeType(filename) {
  const ext = String(filename || '').split('.').pop()?.toLowerCase() || '';
  const map = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
    avif: 'image/avif',
    mp3: 'audio/mpeg',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    mp4: 'audio/mp4',
    webm: 'audio/webm',
    flac: 'audio/flac',
    aac: 'audio/aac',
  };
  return map[ext] || 'application/octet-stream';
}
