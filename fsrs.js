/**
 * Folio — Built-in FSRS-4.5 Spaced Repetition Scheduler
 * Zero-dependency ES6 module for offline GitHub Pages deployment.
 * Implements the FSRS-4.5 19-parameter memory model with short-term learning steps.
 */

export const State = Object.freeze({
  New: 0,
  Learning: 1,
  Review: 2,
  Relearning: 3,
});

export const Rating = Object.freeze({
  Again: 1,
  Hard: 2,
  Good: 3,
  Easy: 4,
});

// Standard FSRS-4.5 default 19 weights
const DEFAULT_WEIGHTS = [
  0.4072, 1.1829, 3.1262, 15.4722,
  7.2102, 0.5316, 1.0651, 0.0234,
  1.616, 0.1544, 1.0824, 1.9813,
  0.0953, 0.2975, 2.2042, 0.2407,
  2.9466, 0.5034, 0.6567,
];

const DEFAULT_PARAMS = {
  w: DEFAULT_WEIGHTS,
  requestRetention: 0.9,
  maximumInterval: 36500,
  learningStepsMinutes: [1, 10],
  relearningStepsMinutes: [10],
};

// FSRS-4.5 power-law forgetting curve constants
const DECAY = -0.5;
const FACTOR = Math.pow(0.9, 1 / DECAY) - 1; // 19 / 81

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Creates a fresh FSRS card state for an unstudied card.
 * @param {Date|string|number} [now]
 */
export function createEmptyCard(now = new Date()) {
  const ts = toDate(now).toISOString();
  return {
    state: State.New,
    due: ts,
    stability: 0,
    difficulty: 0,
    elapsedDays: 0,
    scheduledDays: 0,
    reps: 0,
    lapses: 0,
    learningStep: 0,
    lastReview: null,
  };
}

/**
 * Ensures any partial/deserialized card state has valid FSRS fields.
 * @param {object|null|undefined} raw
 */
export function normalizeCardState(raw) {
  if (!raw || typeof raw !== 'object') {
    return createEmptyCard();
  }
  return {
    state: Number.isInteger(raw.state) ? raw.state : State.New,
    due: raw.due ? toDate(raw.due).toISOString() : new Date().toISOString(),
    stability: Number.isFinite(raw.stability) ? raw.stability : 0,
    difficulty: Number.isFinite(raw.difficulty) ? raw.difficulty : 0,
    elapsedDays: Number.isFinite(raw.elapsedDays) ? raw.elapsedDays : 0,
    scheduledDays: Number.isFinite(raw.scheduledDays) ? raw.scheduledDays : 0,
    reps: Number.isInteger(raw.reps) ? raw.reps : 0,
    lapses: Number.isInteger(raw.lapses) ? raw.lapses : 0,
    learningStep: Number.isInteger(raw.learningStep) ? raw.learningStep : 0,
    lastReview: raw.lastReview ? toDate(raw.lastReview).toISOString() : null,
  };
}

/**
 * Computes next-state previews for all 4 ratings (Again, Hard, Good, Easy).
 * @param {object} cardState
 * @param {Date} [now]
 * @param {object} [customParams]
 */
export function scheduleCard(cardState, now = new Date(), customParams = {}) {
  const p = { ...DEFAULT_PARAMS, ...customParams };
  const current = normalizeCardState(cardState);
  const nowDate = toDate(now);
  const nowMs = nowDate.getTime();

  const elapsedDays = current.lastReview
    ? Math.max(0, (nowMs - toDate(current.lastReview).getTime()) / DAY_MS)
    : 0;

  const base = {
    ...current,
    elapsedDays: round2(elapsedDays),
    reps: current.reps + 1,
    lastReview: nowDate.toISOString(),
  };

  /** @type {Record<number, { card: object, log: object, intervalLabel: string }>} */
  const results = {};

  if (current.state === State.New) {
    // Initial stability & difficulty for each rating
    const sAgain = initStability(Rating.Again, p.w);
    const sHard = initStability(Rating.Hard, p.w);
    const sGood = initStability(Rating.Good, p.w);
    const sEasy = initStability(Rating.Easy, p.w);

    const dAgain = initDifficulty(Rating.Again, p.w);
    const dHard = initDifficulty(Rating.Hard, p.w);
    const dGood = initDifficulty(Rating.Good, p.w);
    const dEasy = initDifficulty(Rating.Easy, p.w);

    const step1 = p.learningStepsMinutes[0] || 1;
    const step2 = p.learningStepsMinutes[1] || 10;
    const hardMin = Math.max(step1 + 1, Math.round((step1 + step2) / 2));
    const easyDays = Math.max(1, nextInterval(sEasy, p.requestRetention, p.maximumInterval));

    results[Rating.Again] = buildOutcome(current, {
      ...base,
      state: State.Learning,
      stability: round4(sAgain),
      difficulty: round4(dAgain),
      learningStep: 0,
      scheduledDays: 0,
      due: new Date(nowMs + step1 * MINUTE_MS).toISOString(),
    }, Rating.Again, nowDate);

    results[Rating.Hard] = buildOutcome(current, {
      ...base,
      state: State.Learning,
      stability: round4(sHard),
      difficulty: round4(dHard),
      learningStep: 0,
      scheduledDays: 0,
      due: new Date(nowMs + hardMin * MINUTE_MS).toISOString(),
    }, Rating.Hard, nowDate);

    results[Rating.Good] = buildOutcome(current, {
      ...base,
      state: State.Learning,
      stability: round4(sGood),
      difficulty: round4(dGood),
      learningStep: 1,
      scheduledDays: 0,
      due: new Date(nowMs + step2 * MINUTE_MS).toISOString(),
    }, Rating.Good, nowDate);

    results[Rating.Easy] = buildOutcome(current, {
      ...base,
      state: State.Review,
      stability: round4(sEasy),
      difficulty: round4(dEasy),
      learningStep: 0,
      scheduledDays: easyDays,
      due: new Date(nowMs + easyDays * DAY_MS).toISOString(),
    }, Rating.Easy, nowDate);

    return results;
  }

  if (current.state === State.Learning || current.state === State.Relearning) {
    const steps =
      current.state === State.Learning
        ? p.learningStepsMinutes
        : p.relearningStepsMinutes;

    const sAgain = shortTermStability(Math.max(0.1, current.stability), Rating.Again, p.w);
    const sHard = shortTermStability(Math.max(0.1, current.stability), Rating.Hard, p.w);
    const sGood = shortTermStability(Math.max(0.1, current.stability), Rating.Good, p.w);
    const sEasy = shortTermStability(Math.max(0.1, current.stability), Rating.Easy, p.w);

    const dAgain = nextDifficulty(current.difficulty || 5, Rating.Again, p.w);
    const dHard = nextDifficulty(current.difficulty || 5, Rating.Hard, p.w);
    const dGood = nextDifficulty(current.difficulty || 5, Rating.Good, p.w);
    const dEasy = nextDifficulty(current.difficulty || 5, Rating.Easy, p.w);

    const firstStep = steps[0] || 1;
    const nextStepIdx = (current.learningStep || 0) + 1;

    // Again: reset to first step
    results[Rating.Again] = buildOutcome(current, {
      ...base,
      state: current.state,
      stability: round4(sAgain),
      difficulty: round4(dAgain),
      learningStep: 0,
      scheduledDays: 0,
      due: new Date(nowMs + firstStep * MINUTE_MS).toISOString(),
    }, Rating.Again, nowDate);

    // Hard: repeat current step (or midpoint between steps)
    const curStepMin = steps[Math.min(current.learningStep || 0, steps.length - 1)] || firstStep;
    const hardMin =
      steps.length > 1 && (current.learningStep || 0) === 0
        ? Math.max(firstStep + 1, Math.round((steps[0] + steps[1]) / 2))
        : Math.max(firstStep, Math.round(curStepMin * 1.2));

    results[Rating.Hard] = buildOutcome(current, {
      ...base,
      state: current.state,
      stability: round4(sHard),
      difficulty: round4(dHard),
      learningStep: current.learningStep || 0,
      scheduledDays: 0,
      due: new Date(nowMs + hardMin * MINUTE_MS).toISOString(),
    }, Rating.Hard, nowDate);

    // Good: advance step or graduate to Review
    if (nextStepIdx < steps.length) {
      const nextMin = steps[nextStepIdx];
      results[Rating.Good] = buildOutcome(current, {
        ...base,
        state: current.state,
        stability: round4(sGood),
        difficulty: round4(dGood),
        learningStep: nextStepIdx,
        scheduledDays: 0,
        due: new Date(nowMs + nextMin * MINUTE_MS).toISOString(),
      }, Rating.Good, nowDate);
    } else {
      const goodDays = Math.max(1, nextInterval(sGood, p.requestRetention, p.maximumInterval));
      results[Rating.Good] = buildOutcome(current, {
        ...base,
        state: State.Review,
        stability: round4(sGood),
        difficulty: round4(dGood),
        learningStep: 0,
        scheduledDays: goodDays,
        due: new Date(nowMs + goodDays * DAY_MS).toISOString(),
      }, Rating.Good, nowDate);
    }

    // Easy: immediately graduate to Review with interval >= Good + 1 day
    const goodRefDays = results[Rating.Good].card.scheduledDays || 1;
    const easyDays = Math.max(
      goodRefDays + 1,
      nextInterval(sEasy, p.requestRetention, p.maximumInterval)
    );
    results[Rating.Easy] = buildOutcome(current, {
      ...base,
      state: State.Review,
      stability: round4(sEasy),
      difficulty: round4(dEasy),
      learningStep: 0,
      scheduledDays: easyDays,
      due: new Date(nowMs + easyDays * DAY_MS).toISOString(),
    }, Rating.Easy, nowDate);

    return results;
  }

  // Review state
  const prevS = Math.max(0.1, current.stability || 1);
  const prevD = clamp(current.difficulty || 5, 1, 10);
  const retrievability = forgettingCurve(elapsedDays, prevS);

  const dAgain = nextDifficulty(prevD, Rating.Again, p.w);
  const dHard = nextDifficulty(prevD, Rating.Hard, p.w);
  const dGood = nextDifficulty(prevD, Rating.Good, p.w);
  const dEasy = nextDifficulty(prevD, Rating.Easy, p.w);

  const sAgain = nextForgetStability(prevD, prevS, retrievability, p.w);
  const sHard = nextRecallStability(prevD, prevS, retrievability, Rating.Hard, p.w);
  const sGood = nextRecallStability(prevD, prevS, retrievability, Rating.Good, p.w);
  const sEasy = nextRecallStability(prevD, prevS, retrievability, Rating.Easy, p.w);

  let hardDays = nextInterval(sHard, p.requestRetention, p.maximumInterval);
  let goodDays = nextInterval(sGood, p.requestRetention, p.maximumInterval);
  let easyDays = nextInterval(sEasy, p.requestRetention, p.maximumInterval);

  // Enforce strictly monotonic intervals across Hard <= Good < Easy
  hardDays = Math.max(1, Math.min(hardDays, goodDays));
  goodDays = Math.max(hardDays + (hardDays === goodDays ? 1 : 0), goodDays);
  easyDays = Math.max(goodDays + 1, easyDays);

  const relearnMin = p.relearningStepsMinutes[0] || 10;

  results[Rating.Again] = buildOutcome(current, {
    ...base,
    state: State.Relearning,
    stability: round4(sAgain),
    difficulty: round4(dAgain),
    lapses: current.lapses + 1,
    learningStep: 0,
    scheduledDays: 0,
    due: new Date(nowMs + relearnMin * MINUTE_MS).toISOString(),
  }, Rating.Again, nowDate);

  results[Rating.Hard] = buildOutcome(current, {
    ...base,
    state: State.Review,
    stability: round4(sHard),
    difficulty: round4(dHard),
    learningStep: 0,
    scheduledDays: hardDays,
    due: new Date(nowMs + hardDays * DAY_MS).toISOString(),
  }, Rating.Hard, nowDate);

  results[Rating.Good] = buildOutcome(current, {
    ...base,
    state: State.Review,
    stability: round4(sGood),
    difficulty: round4(dGood),
    learningStep: 0,
    scheduledDays: goodDays,
    due: new Date(nowMs + goodDays * DAY_MS).toISOString(),
  }, Rating.Good, nowDate);

  results[Rating.Easy] = buildOutcome(current, {
    ...base,
    state: State.Review,
    stability: round4(sEasy),
    difficulty: round4(dEasy),
    learningStep: 0,
    scheduledDays: easyDays,
    due: new Date(nowMs + easyDays * DAY_MS).toISOString(),
  }, Rating.Easy, nowDate);

  return results;
}

/**
 * Formats the time span between now and a due timestamp into Anki-style compact labels.
 * Examples: "1m", "10m", "12h", "4d", "1.5mo", "1.2y"
 */
export function formatInterval(dueIso, now = new Date()) {
  const diffMs = Math.max(0, toDate(dueIso).getTime() - toDate(now).getTime());
  const minutes = Math.round(diffMs / MINUTE_MS);

  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;

  const hours = diffMs / (60 * MINUTE_MS);
  if (hours < 23.5) {
    return `${Math.round(hours)}h`;
  }

  const days = Math.max(1, Math.round(diffMs / DAY_MS));
  if (days < 30) return `${days}d`;
  if (days < 365) {
    const months = days / 30;
    return months >= 10 ? `${Math.round(months)}mo` : `${round1(months)}mo`;
  }

  const years = days / 365;
  return years >= 10 ? `${Math.round(years)}y` : `${round1(years)}y`;
}

// --- FSRS-4.5 Core Equations ---

function initStability(rating, w) {
  return Math.max(0.1, w[rating - 1]);
}

function initDifficulty(rating, w) {
  return clamp(w[4] - Math.exp(w[5] * (rating - 1)) + 1, 1, 10);
}

function forgettingCurve(elapsedDays, stability) {
  return Math.pow(1 + (FACTOR * elapsedDays) / stability, DECAY);
}

function nextInterval(stability, requestRetention, maxInterval) {
  const raw = (stability / FACTOR) * (Math.pow(requestRetention, 1 / DECAY) - 1);
  return clamp(Math.round(raw), 1, maxInterval);
}

function nextDifficulty(d, rating, w) {
  const deltaD = -w[6] * (rating - 3);
  const nextD = d + deltaD * ((10 - d) / 9);
  const d0Easy = initDifficulty(Rating.Easy, w);
  return clamp(w[7] * d0Easy + (1 - w[7]) * nextD, 1, 10);
}

function shortTermStability(s, rating, w) {
  return Math.max(0.1, s * Math.exp(w[17] * (rating - 3 + w[18])));
}

function nextRecallStability(d, s, r, rating, w) {
  const hardPenalty = rating === Rating.Hard ? w[15] : 1;
  const easyBonus = rating === Rating.Easy ? w[16] : 1;
  const factor =
    Math.exp(w[8]) *
    (11 - d) *
    Math.pow(s, -w[9]) *
    (Math.exp((1 - r) * w[10]) - 1) *
    hardPenalty *
    easyBonus;
  return Math.max(0.1, s * (1 + factor));
}

function nextForgetStability(d, s, r, w) {
  const newS =
    w[11] *
    Math.pow(d, -w[12]) *
    (Math.pow(s + 1, w[13]) - 1) *
    Math.exp((1 - r) * w[14]);
  return Math.max(0.1, Math.min(newS, s));
}

function buildOutcome(prevCard, nextCard, rating, nowDate) {
  return {
    card: nextCard,
    intervalLabel: formatInterval(nextCard.due, nowDate),
    log: {
      rating,
      state: prevCard.state,
      due: nextCard.due,
      stability: nextCard.stability,
      difficulty: nextCard.difficulty,
      elapsedDays: nextCard.elapsedDays,
      scheduledDays: nextCard.scheduledDays,
      review: nowDate.toISOString(),
    },
  };
}

function toDate(value) {
  if (value instanceof Date) return value;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function clamp(val, min, max) {
  return Math.min(Math.max(val, min), max);
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}
