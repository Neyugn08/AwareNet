// exposure-log.js — the exposure log's update rule, shared by background.js (importScripts; the
// normal writer since P153) and content.js (fallback writer when the background does not answer).
// PURE: no chrome.*, no DOM; the caller passes the clock. Read by popup.js and risk-score.js.
//
// Shape: exposureLog[hostname][YYYY-MM-DD local] = { flagged, adsRemoved, flaggedVisibleMs }.
// Counts only (P96); flaggedVisibleMs since P142; 'flagged' is one per tab+host per 30 min since
// P152 (deduped by background.js before it gets here); 'flagged' and flaggedVisibleMs come from
// the page's content flags only, not ads, since R117.

const EXPOSURE_LOG_STORAGE_KEY = 'exposureLog'; // must match popup.js's constant of the same name
// Bounds storage growth; placeholder.
const EXPOSURE_LOG_RETENTION_DAYS = 30;

// YYYY-MM-DD in the user's LOCAL time zone (P138). Was UTC, which in Vietnam (UTC+7) started a
// new "day" at 07:00 local; the temporal risk score counts days. Entries written before the change
// keep their UTC key (at most one day shifted; counts unaffected).
function exposureDateKey(now) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Returns the updated origin log for `hostname`: adds `count` to today's `kind` ('flagged',
// 'adsRemoved' or 'flaggedVisibleMs') and prunes that origin's days older than the retention
// window. Does not mutate `log`; the caller stores { ...log, [hostname]: result }.
function applyExposure(log, hostname, kind, count, now) {
  const originLog = { ...((log && log[hostname]) || {}) };
  const cutoff = now - EXPOSURE_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  for (const dateKey of Object.keys(originLog)) {
    if (new Date(`${dateKey}T00:00:00`).getTime() < cutoff) delete originLog[dateKey]; // no Z: local midnight
  }
  const today = exposureDateKey(now);
  const todayCounts = { ...(originLog[today] || { flagged: 0, adsRemoved: 0 }) };
  todayCounts[kind] = (todayCounts[kind] || 0) + count;
  originLog[today] = todayCounts;
  return originLog;
}

// Node (tests) only; in the content-script / worker world `module` is undefined and these stay globals.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { EXPOSURE_LOG_STORAGE_KEY, EXPOSURE_LOG_RETENTION_DAYS, exposureDateKey, applyExposure };
}
