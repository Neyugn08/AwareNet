// content.js — MVP shell: extract page text, ask the background worker to
// classify it, show a small debug badge with the result. No risk-scoring,
// no exposure tracking, no intervention tiers yet — this step is only
// about proving the detection pipeline works end to end on a real page.

// Zero-shot NLI scores are unreliable on short, low-information strings
// (e.g. a UI label like "Pre-Communicator" scored 0.83 on "gambling ad" —
// see improvements.txt), so segments below this word count never reach the
// classifier at all.
const MIN_SEGMENT_WORDS = 4;
// Container elements whose text is UI chrome, not page content — nav
// labels, buttons, footers — and shouldn't be classified either.
const EXCLUDED_ANCESTOR_SELECTOR = 'nav, header, footer, button, aside, [role="button"]';

function isSubstantial(text) {
  return text.split(/\s+/).filter(Boolean).length >= MIN_SEGMENT_WORDS;
}

function extractSegments() {
  const parts = [];
  const title = document.title && document.title.trim();

  // Headings are short by nature, and zero-shot NLI scores on short text
  // are unreliable regardless of topic — even a blatant gambling h1 gets a
  // compressed, unreliable margin classified alone (see improvements.txt:
  // "NEUTRAL_MARGIN doesn't cleanly separate short/title-style text").
  // Rather than classify a heading by itself, pair it with the paragraph
  // that immediately follows it (in document order, skipping excluded UI
  // chrome) into one combined segment — it then gets the same clean,
  // well-separated signal the paragraph gets on its own, plus the
  // heading's own words as extra context. A heading with no immediately-
  // following paragraph (e.g. followed by another heading, or nothing)
  // still falls back to being classified alone, still word-count-gated.
  const contentEls = Array.from(document.querySelectorAll('h1, h2, h3, p')).filter(
    (el) => !el.closest(EXCLUDED_ANCESTOR_SELECTOR)
  );
  const consumed = new Set();
  // document.title suffers the exact same short-text unreliability as a
  // standalone heading (see improvements.txt P12) — instead of classifying
  // it alone, fold it into whichever unit comes first in document order
  // (a heading+paragraph pair becomes title+heading+paragraph; a lone
  // paragraph becomes title+paragraph), the same way a heading folds into
  // its following paragraph above. Chosen over the cheaper "title+heading
  // only" variant because chaining all three gives the title the most
  // grounding, which is the actual point of folding it in at all. Only the
  // very first unit gets the title prepended.
  let titleUsed = !title;
  contentEls.forEach((el, i) => {
    if (consumed.has(i)) return;
    const text = el.innerText.trim();
    if (!text) return;

    let combined = text;
    if (el.tagName !== 'P') {
      const next = contentEls[i + 1];
      if (next && next.tagName === 'P') {
        const nextText = next.innerText.trim();
        combined = nextText ? `${text} ${nextText}` : text;
        consumed.add(i + 1);
      }
    }
    if (!titleUsed) {
      combined = `${title} ${combined}`;
      titleUsed = true;
    }
    if (isSubstantial(combined)) parts.push(combined);
  });

  // Title existed but there were no headings/paragraphs to fold it into.
  if (!titleUsed && isSubstantial(title)) parts.push(title);

  // Fallback for pages with no headings/paragraphs: split body text into
  // rough sentence-sized chunks instead of sending it as one long blob.
  if (parts.length <= 1 && document.body) {
    const bodyText = document.body.innerText || '';
    bodyText.split(/(?<=[.!?])\s+/).forEach((s) => {
      const t = s.trim();
      if (t.length > 15 && isSubstantial(t)) parts.push(t);
    });
  }
  return parts.slice(0, 20); // cap for MVP — keep per-page latency reasonable
}

// Must match the neutral label hardcoded in offscreen.js's CANDIDATE_LABELS.
// Excluded from "top gambling label" bookkeeping below; also used, via its
// own independently-scored value (multi_label: true), as the explicit
// "did this actually beat neutral" gate — see NEUTRAL_MARGIN.
const NEUTRAL_LABEL = 'general content unrelated to gambling or casino games';
// Placeholder, not tuned against a real labeled test set — see
// improvements.txt. Calibrated for multi_label: true's independent
// sigmoid(entailment vs. contradiction) scores (the scale that produced
// the original 0.83/0.72 bug report), not for softmax-across-labels scores.
const FLAG_THRESHOLD = 0.75;
// A single segment scoring at least this high can flag the page on its
// own; anything below it needs corroboration (see decideFlag below).
const HIGH_CONFIDENCE_THRESHOLD = 0.85;
// A gambling label's score must beat this segment's own NEUTRAL_LABEL
// score by at least this much to qualify on model confidence ALONE
// (segmentQualifies() path (a) below). Restores, explicitly, the "must
// beat neutral" check that multi_label: false was supposed to give us for
// free via softmax — that backfired (see improvements.txt), so this does
// it directly against neutral's own independently-scored value instead.
// It's unconditional on THAT path, but see path (b): a keyword match is
// independent evidence NEUTRAL_MARGIN can't see, so it bypasses this
// entirely rather than being blocked by it (improvements.txt P8) — e.g.
// "Lucky Coins - Free Social Casino Game ... win free coins!" scored
// social: 0.881, ad: 0.868, neutral: 0.787 (margin only 0.094, below this
// threshold) despite clearing HIGH_CONFIDENCE_THRESHOLD outright and
// containing "casino" — path (a) alone rendered that "no risk detected —
// top: 88%", which is the false negative path (b) exists to close.
const NEUTRAL_MARGIN = 0.15;
// Lexical co-signal, used two ways in segmentQualifies() below: as a
// required corroborator for scores between FLAG_THRESHOLD and
// HIGH_CONFIDENCE_THRESHOLD (a high-but-not-extreme score on
// surface-level-unrelated text isn't enough by itself), and as a
// NEUTRAL_MARGIN bypass for scores that already clear FLAG_THRESHOLD (see
// NEUTRAL_MARGIN's comment and P8). "odds" and "vip rewards" were dropped
// (see improvements.txt P14a): both have common non-gambling uses (odds
// in the sense of "likelihood," VIP-rewards loyalty programs unrelated to
// gambling), and the model is prone to scoring ordinary
// promotional/feature-list copy surprisingly high on "gambling ad" by
// tone alone (root cause D) — this keyword list is the only thing
// standing between that and a false positive, so it shouldn't contain
// words that benign promotional copy can trip incidentally.
const GAMBLING_KEYWORDS =
  /\b(bet|betting|casino|slots?|jackpot|wager|free spins?|deposit bonus|poker|roulette|blackjack|sportsbook|no deposit)\b/i;
// Translation paths that mean the classified text is less trustworthy than
// clean English (see improvements.txt P13a): 'local' is the small opus-mt
// fallback model, documented in the README as noticeably lower quality
// than the built-in Chrome API and shown (root cause E) to sometimes
// produce length-preserving but semantically garbled output; 'original'
// means every translation attempt failed/looked degenerate and the
// original (still non-English) text was classified as-is — worse still.
const LOW_CONFIDENCE_TRANSLATION_PATHS = new Set(['local', 'original']);

function aggregate(results) {
  // results: one {sequence, labels, scores} per segment. Take the MAX
  // score per label across all segments — one strongly-worded gambling
  // sentence should count on its own, even buried in an otherwise
  // unrelated page, rather than being averaged down by everything else.
  const best = {};
  for (const r of results) {
    if (!r) continue;
    r.labels.forEach((label, i) => {
      if (label === NEUTRAL_LABEL) return;
      const score = r.scores[i];
      if (!best[label] || score > best[label].score) {
        best[label] = { score, sequence: r.sequence };
      }
    });
  }
  return best;
}

function neutralScoreOf(result) {
  const i = result.labels.indexOf(NEUTRAL_LABEL);
  return i === -1 ? 0 : result.scores[i];
}

// Two independent paths to qualify (improvements.txt P8), not one gate
// with an OR tacked on the end — NEUTRAL_MARGIN applies to path (a) only:
//   (a) score >= HIGH_CONFIDENCE_THRESHOLD AND clears NEUTRAL_MARGIN over
//       this segment's own neutral score — pure model confidence, for
//       text with no keyword hit to corroborate it.
//   (b) GAMBLING_KEYWORDS matches — lexical corroboration the compressed
//       NLI margin can't supply for short/high-neutral text, so this path
//       does NOT require clearing NEUTRAL_MARGIN. (Only reachable once
//       score > FLAG_THRESHOLD, enforced by the guard clause below.)
function segmentQualifies(score, sequence, neutralScore) {
  if (score <= FLAG_THRESHOLD) return false;
  if (score >= HIGH_CONFIDENCE_THRESHOLD && score - neutralScore >= NEUTRAL_MARGIN) return true;
  return GAMBLING_KEYWORDS.test(sequence);
}

// Don't let one noisy segment decide the whole page: a label is only
// flagged if at least two qualifying segments agree, unless a single
// segment is confident enough on its own (>= HIGH_CONFIDENCE_THRESHOLD).
function decideFlag(results) {
  const byLabel = {};
  for (const r of results) {
    if (!r) continue;
    const neutralScore = neutralScoreOf(r);
    r.labels.forEach((label, i) => {
      if (label === NEUTRAL_LABEL) return;
      const score = r.scores[i];
      if (!segmentQualifies(score, r.sequence, neutralScore)) return;
      (byLabel[label] = byLabel[label] || []).push({ score, sequence: r.sequence });
    });
  }

  let winner = null;
  for (const [label, segments] of Object.entries(byLabel)) {
    const hasSoloConfidence = segments.some((s) => s.score >= HIGH_CONFIDENCE_THRESHOLD);
    if (segments.length < 2 && !hasSoloConfidence) continue;
    const top = segments.reduce((a, b) => (b.score > a.score ? b : a));
    if (!winner || top.score > winner.score) {
      winner = { label, score: top.score, sequence: top.sequence };
    }
  }
  return winner; // null if nothing qualifies as a page-level flag
}

function renderBadge(best, flag, lowConfidenceCount) {
  const existing = document.getElementById('__risk_ext_badge');
  if (existing) existing.remove();
  if (!best) return;

  let topLabel = null;
  let topScore = -1;
  for (const [label, info] of Object.entries(best)) {
    if (info.score > topScore) {
      topScore = info.score;
      topLabel = label;
    }
  }
  if (topLabel === null) return;

  const isFlagged = !!flag;
  const displayLabel = isFlagged ? flag.label : topLabel;
  const displayScore = isFlagged ? flag.score : topScore;

  const badge = document.createElement('div');
  badge.id = '__risk_ext_badge';
  badge.textContent = isFlagged
    ? `\u26A0\uFE0F ${displayLabel} \u2014 ${(displayScore * 100).toFixed(0)}%`
    : `\u2713 no risk detected \u2014 top: ${(displayScore * 100).toFixed(0)}%`;
  // Surface translation-quality confidence (improvements.txt P13a) instead
  // of treating a result built on fallback/failed translation identically
  // to one built on clean English or the built-in API \u2014 most important for
  // a "no risk detected" outcome, since that's the direction a missed,
  // translation-garbled gambling ad (root cause E) would fail silently in.
  if (lowConfidenceCount > 0) {
    badge.textContent += ` (${lowConfidenceCount} segment${
      lowConfidenceCount > 1 ? 's' : ''
    } used lower-confidence translation — click the toolbar icon to enable on-device translation)`;
  }

  Object.assign(badge.style, {
    position: 'fixed',
    bottom: '12px',
    right: '12px',
    zIndex: 2147483647,
    background: isFlagged ? '#fee2e2' : '#dcfce7',
    color: isFlagged ? '#991b1b' : '#166534',
    border: `1px solid ${isFlagged ? '#fca5a5' : '#86efac'}`,
    borderRadius: '8px',
    padding: '6px 10px',
    fontSize: '12px',
    fontFamily: 'system-ui, sans-serif',
    boxShadow: '0 2px 8px rgba(0,0,0,0.15)'
  });
  document.body.appendChild(badge);
}

(function main() {
  const segments = extractSegments();
  if (segments.length === 0) return;

  chrome.runtime.sendMessage({ target: 'background', type: 'ENSURE_OFFSCREEN' }, (ack) => {
    if (chrome.runtime.lastError || !ack || !ack.ok) {
      console.warn(
        '[risk-ext] could not set up offscreen document:',
        (chrome.runtime.lastError && chrome.runtime.lastError.message) || (ack && ack.error)
      );
      return;
    }

    chrome.runtime.sendMessage(
      { target: 'offscreen', type: 'CLASSIFY_TEXT', payload: { segments } },
      (response) => {
        if (chrome.runtime.lastError) {
          console.warn('[risk-ext] no response from offscreen:', chrome.runtime.lastError.message);
          return;
        }
        if (!response || !response.ok) {
          console.warn('[risk-ext] classification failed:', response && response.error);
          return;
        }
        console.log('[risk-ext] per-segment results:', response.results);
        const lowConfidenceCount = response.results.filter(
          (r) => r && LOW_CONFIDENCE_TRANSLATION_PATHS.has(r.translationPath)
        ).length;
        renderBadge(aggregate(response.results), decideFlag(response.results), lowConfidenceCount);
      }
    );
  });
})();
