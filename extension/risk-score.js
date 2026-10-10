// risk-score.js — temporal risk score for ONE origin's exposure log (Initiative 2, P143;
// docs/new_feature_plan.txt). PURE: no DOM, no chrome.*, no clock reads except the `now` argument,
// so it is unit-tested in Node (tests/risk-score.test.js). Loaded as a content script before
// content.js, which only logs the result (shadow mode — no UI, gates nothing yet).
// Every weight, cap and tier bound below is a PLACEHOLDER, not tuned: check the shadow-mode logs
// against real browsing before any tier becomes visible.

const RISK_SCORE_WEIGHTS = { freq: 0.4, duration: 0.3, trend: 0.3 };
// Flagged page loads in the last 7 days at which freqScore saturates.
const RISK_FREQ_CAP_LOADS = 5;
// Flagged visible time in the last 7 days at which durationScore saturates.
const RISK_DURATION_CAP_MS = 30 * 60 * 1000;
// Windows, in LOCAL calendar days counted back from `now` (today = day 1):
//   last7    = days 1-7  (today and the 6 days before it)
//   baseline = days 8-30 (the 23 days before that; matches the log's 30-day retention)
const RISK_LAST_DAYS = 7;
const RISK_BASELINE_FIRST_DAY = 8;
const RISK_BASELINE_LAST_DAY = 30;
// Floor for the baseline per-day rate, so an empty baseline does not divide by zero. Side effect
// (placeholder formula, kept as designed): with NO baseline history, a single flagged load in the
// last 7 days already saturates trendScore — every new install starts at trend 1.
const RISK_BASELINE_RATE_FLOOR = 0.01;
// Tier lower bounds: tier 0 < 25 <= tier 1 < 60 <= tier 2 < 85 <= tier 3.
const RISK_TIER_BOUNDS = [25, 60, 85];

// YYYY-MM-DD in local time, the same format exposure-log.js's exposureDateKey() writes (P138).
function riskLocalDateKey(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Non-numbers, NaN and negatives read as 0 (entries written before P142 have no flaggedVisibleMs).
function riskCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function tierForScore(score) {
  let tier = 0;
  for (const bound of RISK_TIER_BOUNDS) if (score >= bound) tier++;
  return tier;
}

// originLog: exposureLog[hostname] = {YYYY-MM-DD: {flagged, adsRemoved, flaggedVisibleMs}}.
// Days are looked up by key, so entries outside the 30-day window and malformed keys are ignored.
// Pre-P138 entries are UTC-keyed; they are read as if local (at most one day shifted).
// Trend compares FLAGGED LOADS (not visible time): a load count is defined for every entry,
// while visible time only exists from P142 on, so a time-based trend would read as a spike for
// weeks after the upgrade. adsRemoved is not an input: it counts elements, not exposures.
function computeRiskScore(originLog, now) {
  const log = originLog && typeof originLog === 'object' ? originLog : {};
  let flaggedLoadsLast7 = 0;
  let flaggedMsLast7 = 0;
  let baselineFlaggedLoads = 0;
  for (let day = 1; day <= RISK_BASELINE_LAST_DAY; day++) {
    // Calendar arithmetic, not "minus N x 24 h", so DST shifts cannot skip or repeat a day.
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (day - 1));
    const entry = log[riskLocalDateKey(date)];
    if (!entry || typeof entry !== 'object') continue;
    if (day <= RISK_LAST_DAYS) {
      flaggedLoadsLast7 += riskCount(entry.flagged);
      flaggedMsLast7 += riskCount(entry.flaggedVisibleMs);
    } else if (day >= RISK_BASELINE_FIRST_DAY) {
      baselineFlaggedLoads += riskCount(entry.flagged);
    }
  }

  const baselineDays = RISK_BASELINE_LAST_DAY - RISK_BASELINE_FIRST_DAY + 1;
  const last7PerDay = flaggedLoadsLast7 / RISK_LAST_DAYS;
  const baselinePerDay = baselineFlaggedLoads / baselineDays;
  const freqScore = Math.min(1, flaggedLoadsLast7 / RISK_FREQ_CAP_LOADS);
  const durationScore = Math.min(1, flaggedMsLast7 / RISK_DURATION_CAP_MS);
  const trendRatio = last7PerDay / Math.max(baselinePerDay, RISK_BASELINE_RATE_FLOOR);
  const trendScore = Math.min(1, Math.max(0, (trendRatio - 1) / 2));
  const rawScore =
    100 *
    (RISK_SCORE_WEIGHTS.freq * freqScore +
      RISK_SCORE_WEIGHTS.duration * durationScore +
      RISK_SCORE_WEIGHTS.trend * trendScore);
  // Rounded to 2 decimals so float noise in the weighted sum cannot land a hair below an exact
  // tier bound (e.g. 24.999999999999996 instead of 25).
  const score = Math.round(rawScore * 100) / 100;

  return {
    score,
    tier: tierForScore(score),
    breakdown: {
      components: { freqScore, durationScore, trendScore },
      weights: { ...RISK_SCORE_WEIGHTS },
      inputs: { flaggedLoadsLast7, flaggedMsLast7, baselineFlaggedLoads, last7PerDay, baselinePerDay },
      windows: { today: riskLocalDateKey(now), last7Days: RISK_LAST_DAYS, baselineDays }
    }
  };
}

// Node (tests) only; in the content-script world `module` is undefined and these stay globals.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { computeRiskScore, tierForScore, riskLocalDateKey, RISK_TIER_BOUNDS };
}
