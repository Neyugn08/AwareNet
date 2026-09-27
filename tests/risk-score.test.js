// Node-only unit test for extension/risk-score.js (Initiative 2 PR-2, P143): windows, caps,
// trend, tiers, malformed/old entries. No browser. Run: node tests/risk-score.test.js
const path = require('path');
const { computeRiskScore, tierForScore, riskLocalDateKey } = require(path.join(__dirname, '..', 'extension', 'risk-score.js'));

let failures = 0;
const chk = (n, c, x) => { if (!c) failures++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x !== undefined ? '  ' + x : ''}`); };
const near = (a, b) => Math.abs(a - b) < 1e-9;

const NOW = new Date(2026, 8, 26, 14, 30); // local 2026-09-26 14:30
// Local date key for "day N" (today = day 1).
const day = (n) => riskLocalDateKey(new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - (n - 1)));
const MIN = 60 * 1000;

let r = computeRiskScore({}, NOW);
chk('R1 empty log -> score 0, tier 0, all components 0', r.score === 0 && r.tier === 0 && r.breakdown.components.freqScore === 0 && r.breakdown.components.trendScore === 0, JSON.stringify(r.breakdown.components));
r = computeRiskScore(undefined, NOW);
chk('R2 undefined log is treated as empty', r.score === 0 && r.tier === 0);
chk('R3 today key is local', r.breakdown.windows.today === '2026-09-26' && day(1) === '2026-09-26' && day(7) === '2026-09-20' && day(8) === '2026-09-19' && day(30) === '2026-08-28', [day(1), day(7), day(8), day(30)].join(','));

r = computeRiskScore({ [day(1)]: { flagged: 10, adsRemoved: 50 } }, NOW);
chk('R4 freqScore caps at 1 (10 loads > 5); adsRemoved is not an input', r.breakdown.components.freqScore === 1 && r.breakdown.inputs.flaggedLoadsLast7 === 10);

r = computeRiskScore({ [day(2)]: { flagged: 0, adsRemoved: 0, flaggedVisibleMs: 60 * MIN } }, NOW);
chk('R5 durationScore caps at 1 (60 min > 30 min)', r.breakdown.components.durationScore === 1 && near(r.score, 30), r.score);

r = computeRiskScore({ [day(3)]: { flagged: 2, adsRemoved: 0, flaggedVisibleMs: 15 * MIN } }, NOW);
chk('R6 exact formula: freq .4, duration .5, zero baseline -> trend 1 -> 100*(.16+.15+.3)=61, tier 2', near(r.score, 61) && r.tier === 2, r.score);

r = computeRiskScore({ [day(1)]: { flagged: 1 } }, NOW);
chk('R7 zero baseline + one load: trend saturates at 1 (documented floor side effect)', r.breakdown.components.trendScore === 1 && r.breakdown.inputs.baselinePerDay === 0);

// Baseline 23 loads over days 8-30 = 1/day; last7 7 loads = 1/day -> ratio 1 -> trend 0.
const flat = {};
for (let d = 8; d <= 30; d++) flat[day(d)] = { flagged: 1, adsRemoved: 0 };
for (let d = 1; d <= 7; d++) flat[day(d)] = { flagged: 1, adsRemoved: 0 };
r = computeRiskScore(flat, NOW);
chk('R8 last7 rate == baseline rate -> trendScore 0', r.breakdown.components.trendScore === 0 && r.breakdown.inputs.baselineFlaggedLoads === 23, r.breakdown.components.trendScore);
for (let d = 1; d <= 7; d++) flat[day(d)] = { flagged: 2, adsRemoved: 0 };
r = computeRiskScore(flat, NOW);
chk('R9 last7 rate 2x baseline -> trendScore 0.5', near(r.breakdown.components.trendScore, 0.5), r.breakdown.components.trendScore);
for (let d = 1; d <= 7; d++) flat[day(d)] = { flagged: 0, adsRemoved: 0 };
r = computeRiskScore(flat, NOW);
chk('R10 falling usage clamps trendScore at 0 (never negative)', r.breakdown.components.trendScore === 0);

r = computeRiskScore({ [day(7)]: { flagged: 1, flaggedVisibleMs: MIN }, [day(8)]: { flagged: 4, flaggedVisibleMs: 99 * MIN } }, NOW);
chk('R11 window edge: day 7 counts in last7, day 8 only in the baseline (and its time is ignored)', r.breakdown.inputs.flaggedLoadsLast7 === 1 && r.breakdown.inputs.baselineFlaggedLoads === 4 && r.breakdown.inputs.flaggedMsLast7 === MIN);

r = computeRiskScore({ [day(31)]: { flagged: 50, flaggedVisibleMs: 99 * MIN }, '2025-01-01': { flagged: 9 }, garbage: { flagged: 9 } }, NOW);
chk('R12 entries older than day 30 and malformed keys are ignored', r.score === 0 && r.breakdown.inputs.baselineFlaggedLoads === 0);

r = computeRiskScore({ [day(1)]: { flagged: 3, adsRemoved: 1 } }, NOW);
chk('R13 pre-P142 entry (no flaggedVisibleMs) reads as 0 ms', r.breakdown.inputs.flaggedMsLast7 === 0 && r.breakdown.components.durationScore === 0);

r = computeRiskScore({ [day(1)]: { flagged: 'x', flaggedVisibleMs: -500 }, [day(2)]: null, [day(3)]: 7 }, NOW);
chk('R14 non-numeric / negative / non-object values read as 0', r.score === 0, r.score);

// Pre-P138 entries are UTC-keyed; they are just date strings and are read as local days.
r = computeRiskScore({ [day(2)]: { flagged: 1, adsRemoved: 0 } }, NOW);
chk('R15 an old UTC-keyed entry for yesterday still counts in last7', r.breakdown.inputs.flaggedLoadsLast7 === 1);

const tiers = [[0, 0], [24.99, 0], [25, 1], [59.99, 1], [60, 2], [84.99, 2], [85, 3], [100, 3]];
chk('R16 tier boundaries (<25, 25-59, 60-84, >=85)', tiers.every(([s, t]) => tierForScore(s) === t), tiers.map(([s]) => `${s}->${tierForScore(s)}`).join(' '));

r = computeRiskScore({ [day(1)]: { flagged: 50, flaggedVisibleMs: 999 * MIN } }, NOW);
chk('R17 everything saturated -> 100, tier 3', near(r.score, 100) && r.tier === 3, r.score);

// A score exactly on a tier bound: 25 min of time and nothing else = 100*0.3*(25/30) = 25.
r = computeRiskScore({ [day(1)]: { flagged: 0, flaggedVisibleMs: 25 * MIN } }, NOW);
chk('R19 score exactly on a tier bound (25) is tier 1', r.score === 25 && r.tier === 1, r.score);

// A DST-style month boundary: windows are calendar days, not 24 h steps.
const mar = new Date(2026, 2, 30, 1, 0);
const k = riskLocalDateKey(new Date(mar.getFullYear(), mar.getMonth(), mar.getDate() - 29));
r = computeRiskScore({ [k]: { flagged: 5 } }, mar);
chk('R18 day 30 across a month (and EU DST) boundary is found by calendar arithmetic', r.breakdown.inputs.baselineFlaggedLoads === 5, k);

console.log(failures ? `${failures} FAILED` : 'ALL PASS');
process.exit(failures ? 1 : 0);
