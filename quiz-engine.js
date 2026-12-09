/**
 * Folio — Offline MCQ Quiz Engine & Card Text Extractor
 * Builds balanced cross-subject Full Review quizzes (e.g. up to 10 studied questions
 * per subject: Bangla, English, GK, Math, custom sections, and Others) as well as
 * single-subject, Weak/Missed, and Flagged MCQ quizzes — 100% offline.
 */

import { State } from './fsrs.js';

const SOUND_TAG_RE = /\[sound:[^\]]+\]/gi;

/**
 * Strips HTML tags and Anki sound tags into clean single-line text for MCQ options & search.
 */
export function htmlToPlainText(html) {
  if (!html) return '';
  const cleaned = String(html)
    .replace(SOUND_TAG_RE, '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, ' ');

  const tmp = document.createElement('div');
  tmp.innerHTML = cleaned;
  return (tmp.textContent || tmp.innerText || '').replace(/\s+/g, ' ').trim();
}

/**
 * Extracts clean question & concise answer text from either Basic or Cloze cards.
 */
export function extractCardTextPair(card) {
  const frontHtml = card?.frontHtml || '';
  const backHtml = card?.backHtml || '';

  const questionText = htmlToPlainText(frontHtml);

  // For Cloze cards, extract the revealed cloze span(s) so MCQ options are crisp & accurate!
  let answerText = '';
  if (card?.isCloze && backHtml) {
    const tmp = document.createElement('div');
    tmp.innerHTML = backHtml;
    const clozeEls = Array.from(tmp.querySelectorAll('.cloze-reveal'));
    if (clozeEls.length > 0) {
      const parts = clozeEls
        .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      if (parts.length > 0) {
        answerText = parts.join(' / ');
      }
    }
  }

  // Fallback for Basic cards (or cloze without .cloze-reveal class):
  // If back repeats the front at the top, extract just the answer portion.
  if (!answerText) {
    const tmp = document.createElement('div');
    tmp.innerHTML = backHtml.replace(SOUND_TAG_RE, '');
    // Remove starter-note or hr-prefixed duplicated front if clean back exists
    const fullBackText = htmlToPlainText(backHtml);
    if (questionText && fullBackText.startsWith(questionText) && fullBackText.length > questionText.length + 2) {
      answerText = fullBackText.slice(questionText.length).replace(/^[\s\-–—:·]+/, '').trim();
    } else {
      answerText = fullBackText;
    }
  }

  // Keep MCQ option text readable if a card back has a very long note
  const shortAnswer = answerText.length > 160 ? `${answerText.slice(0, 157).trim()}…` : answerText;

  return {
    questionHtml: frontHtml.replace(SOUND_TAG_RE, ''),
    questionText,
    answerText: shortAnswer,
    fullAnswerText: htmlToPlainText(backHtml),
  };
}

/**
 * Returns true if the user has read/reviewed this card at least once.
 */
export function isCardStudied(card, progressMap) {
  if (!card) return false;
  const p = progressMap.get(card.id);
  if (!p) return false;
  return (p.reps || 0) > 0 || p.state !== State.New || Boolean(p.lastReview);
}

/**
 * Builds a map of cardId -> latest rating (1..4) from reviewLogs for fast weak-card lookup.
 */
export function buildLatestRatingMap(reviewLogs) {
  const map = new Map();
  if (!Array.isArray(reviewLogs)) return map;
  for (const log of reviewLogs) {
    if (!log || !log.cardId) continue;
    map.set(log.cardId, Number(log.rating || 0));
  }
  return map;
}

/**
 * Returns true if a card has been missed (lapsed, relearning, high difficulty, or rated Again/Hard last).
 */
export function isCardWeak(card, progressMap, latestRatingMap) {
  if (!card) return false;
  const p = progressMap.get(card.id);
  const lastRating = latestRatingMap.get(card.id) || 0;
  if (lastRating === 1 || lastRating === 2) return true;
  if (!p) return false;
  if ((p.lapses || 0) > 0) return true;
  if (p.state === State.Relearning) return true;
  if ((p.reps || 0) > 0 && Number(p.difficulty || 0) >= 7.2) return true;
  return false;
}

/**
 * Filters a list of cards by pool ('studied' | 'weak' | 'flagged' | 'all').
 */
export function filterCardsByPool(cards, { pool, progressMap, latestRatingMap, isFlaggedFn }) {
  if (pool === 'all') return cards;
  if (pool === 'studied') return cards.filter((c) => isCardStudied(c, progressMap));
  if (pool === 'weak') return cards.filter((c) => isCardWeak(c, progressMap, latestRatingMap));
  if (pool === 'flagged') return cards.filter((c) => isFlaggedFn(c.id));
  return cards;
}

/**
 * Groups all decks/cards into ordered subject buckets:
 * [Bangla, English, GK, Math, ...customSections, (Others if any unassigned cards exist)].
 */
export function buildSubjectBuckets({ allCards, sections, getDeckSectionId }) {
  const buckets = sections.map((s) => ({
    id: s.id,
    name: s.name,
    cards: [],
  }));
  const bucketMap = new Map(buckets.map((b) => [b.id, b]));
  const othersBucket = { id: 'others', name: 'Others', cards: [] };

  for (const card of allCards) {
    const secId = getDeckSectionId(card.deckId);
    if (secId && bucketMap.has(secId)) {
      bucketMap.get(secId).cards.push(card);
    } else {
      othersBucket.cards.push(card);
    }
  }

  if (othersBucket.cards.length > 0) {
    buckets.push(othersBucket);
  }
  return buckets;
}

/**
 * Computes how many eligible questions exist per subject and how many will be picked.
 */
export function computeQuizPoolSummary({
  allCards,
  sections,
  getDeckSectionId,
  progressMap,
  reviewLogs,
  isFlaggedFn,
  scope,
  pool,
  countPerSubject,
}) {
  const latestRatingMap = buildLatestRatingMap(reviewLogs);
  const buckets = buildSubjectBuckets({ allCards, sections, getDeckSectionId });

  const targetBuckets =
    scope === 'full-review' ? buckets : buckets.filter((b) => b.id === scope);

  const rows = [];
  let totalWillPick = 0;
  let totalAvailable = 0;

  for (const bucket of targetBuckets) {
    const eligible = filterCardsByPool(bucket.cards, {
      pool,
      progressMap,
      latestRatingMap,
      isFlaggedFn,
    }).filter((c) => {
      const pair = extractCardTextPair(c);
      return Boolean(pair.questionText && pair.answerText);
    });

    const cap = countPerSubject === 'all' ? eligible.length : Number(countPerSubject) || 10;
    const willPick = Math.min(eligible.length, cap);
    totalAvailable += eligible.length;
    totalWillPick += willPick;

    rows.push({
      id: bucket.id,
      name: bucket.name,
      totalInSubject: bucket.cards.length,
      available: eligible.length,
      willPick,
      eligibleCards: eligible,
    });
  }

  return {
    rows,
    totalAvailable,
    totalWillPick,
  };
}

/**
 * Generates an MCQ quiz array from either Full Review (up to N questions per subject)
 * or a specific subject tab, OR directly from an explicit card list (e.g. Search / Retry Missed).
 */
export function generateMcqQuiz({
  allCards,
  sections,
  getDeckSectionId,
  getDeckDisplayName,
  decksById,
  progressMap,
  reviewLogs,
  isFlaggedFn,
  scope = 'full-review',
  pool = 'studied',
  countPerSubject = 10,
  explicitCards = null,
}) {
  // Precompute answer text pool for smart distractors
  const answerCache = new Map();
  const getPair = (card) => {
    if (!answerCache.has(card.id)) {
      answerCache.set(card.id, extractCardTextPair(card));
    }
    return answerCache.get(card.id);
  };

  const validAllCards = allCards.filter((c) => {
    const p = getPair(c);
    return Boolean(p.questionText && p.answerText);
  });

  // Group candidate distractor answers by deck & by section for realistic options
  const answersByDeck = new Map();
  const answersBySection = new Map();
  const globalAnswers = [];

  for (const card of validAllCards) {
    const ans = getPair(card).answerText;
    if (!ans) continue;
    globalAnswers.push({ cardId: card.id, text: ans });

    if (!answersByDeck.has(card.deckId)) answersByDeck.set(card.deckId, []);
    answersByDeck.get(card.deckId).push({ cardId: card.id, text: ans });

    const secId = getDeckSectionId(card.deckId) || 'others';
    if (!answersBySection.has(secId)) answersBySection.set(secId, []);
    answersBySection.get(secId).push({ cardId: card.id, text: ans });
  }

  const sectionNameMap = new Map(sections.map((s) => [s.id, s.name]));
  sectionNameMap.set('others', 'Others');

  let chosenCards = [];

  if (Array.isArray(explicitCards) && explicitCards.length > 0) {
    chosenCards = shuffleArray(
      explicitCards.filter((c) => {
        const p = getPair(c);
        return Boolean(p.questionText && p.answerText);
      })
    );
  } else {
    const summary = computeQuizPoolSummary({
      allCards,
      sections,
      getDeckSectionId,
      progressMap,
      reviewLogs,
      isFlaggedFn,
      scope,
      pool,
      countPerSubject,
    });

    for (const row of summary.rows) {
      if (row.willPick <= 0) continue;
      const sampled = shuffleArray(row.eligibleCards).slice(0, row.willPick);
      chosenCards.push(...sampled);
    }

    // Shuffle across subjects for a true mixed-subject government exam feel
    chosenCards = shuffleArray(chosenCards);
  }

  const questions = [];

  for (const card of chosenCards) {
    const pair = getPair(card);
    const secId = getDeckSectionId(card.deckId) || 'others';
    const subjectName = sectionNameMap.get(secId) || 'Others';
    const deck = decksById.get(card.deckId);
    const deckName = deck ? getDeckDisplayName(deck) : 'Deck';

    const correctNorm = pair.answerText.toLowerCase();
    const seen = new Set([correctNorm]);
    const distractors = [];

    const tryPickFrom = (sourceList) => {
      if (!sourceList || distractors.length >= 3) return;
      const shuffled = shuffleArray(sourceList);
      for (const item of shuffled) {
        if (distractors.length >= 3) break;
        if (item.cardId === card.id) continue;
        const norm = item.text.toLowerCase();
        if (seen.has(norm)) continue;
        seen.add(norm);
        distractors.push(item.text);
      }
    };

    // Priority: 1) Same deck -> 2) Same subject section -> 3) Global library
    tryPickFrom(answersByDeck.get(card.deckId));
    tryPickFrom(answersBySection.get(secId));
    tryPickFrom(globalAnswers);

    const options = shuffleArray([
      { text: pair.answerText, isCorrect: true },
      ...distractors.map((t) => ({ text: t, isCorrect: false })),
    ]);

    questions.push({
      card,
      cardId: card.id,
      deckId: card.deckId,
      deckName,
      subjectId: secId,
      subjectName,
      questionHtml: pair.questionHtml,
      questionText: pair.questionText,
      correctAnswer: pair.answerText,
      fullAnswerText: pair.fullAnswerText,
      options,
    });
  }

  return questions;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
