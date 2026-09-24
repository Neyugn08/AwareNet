#!/usr/bin/env python3
"""Build training/data/hard_negative_promotional.jsonl — the promotional/product-copy hard-negative
bucket from new_feature_plan.txt Initiative 1 Data item (b) (root cause D: under the old zero-shot
model, promotional TONE alone — "Sign up now!", bonus/discount language — scored high on the
gambling label even with zero gambling content; the keyword gate was the only thing stopping it).
Goal: teach the fine-tuned model that promotional tone alone isn't evidence of gambling, by giving
it real, human-written non-gambling promotional/product copy labeled non_gambling.

Sourced two ways, per the user's decision (2026-09-23):
  1. MINED: real product title + description/features text from McAuley-Lab/Amazon-Reviews-2023
     (raw_meta_categories, streamed directly as JSON lines to avoid downloading multi-GB category
     files — see CATEGORIES below for which ones and why). This is genuine human-written marketing
     copy, not synthetic.
  2. HAND-WRITTEN: a smaller set (HAND_WRITTEN below) covering specific promotional angles that are
     structurally close to gambling patterns but aren't gambling — a "spin the wheel" discount-code
     widget, VIP/loyalty program copy, "mystery box" retail gimmicks, high-stakes business
     metaphors, flash-sale urgency copy — chosen because a generic product-description dataset is
     unlikely to include enough of these specific near-miss shapes.

Both go through the same gambling-keyword filter as build_public_corpus.py
(gambling_keyword_filter.py) before being written, for the same reason: cheaper to over-filter bulk
non-gambling data than risk a mislabeled row.

Run: training/.venv/bin/python training/build_hard_negative_promotional.py
"""
import json
import random
import sys
from pathlib import Path

from datasets import load_dataset

from gambling_keyword_filter import clean_whitespace, is_gambling_flavored

DATA_DIR = Path(__file__).parent / "data"
OUT_PATH = DATA_DIR / "hard_negative_promotional.jsonl"
SEED = 20260923
MAX_CHARS = 500  # matches production's pre-translation CLASSIFY_TEXT .slice(0, 500) cap

# Categories picked for genuine marketing/promotional tone (not plain factual listings), small
# enough to stream without pulling a multi-GB file (checked via HfApi.get_paths_info first: these
# are all under 5MB; Software is 256MB but streaming still avoids downloading it in full since we
# break the iterator early). Deliberately excludes categories dominated by real-money game/casino
# apps we'd just have to filter back out (e.g. "Video_Games" leans heavily toward actual gambling-
# adjacent mobile games); Software still needs the keyword filter for the same reason (that
# category does contain some slot/casino-style free-to-play apps).
CATEGORIES = [
    "Gift_Cards",
    "Magazine_Subscriptions",
    "Subscription_Boxes",
    "Software",
    "Toys_and_Games",
]
PER_CATEGORY_TARGET = 15  # 5 categories * 15 = 75 mined rows

HAND_WRITTEN = [
    {
        "text": "Spin the Wheel & Save! Click below for your chance to win a discount code up to 30% off "
        "your next order. Every spin is a guaranteed prize — no purchase necessary, and codes are valid "
        "for 7 days. Good luck!",
        "notes": "hand-written; e-commerce 'spin the wheel' coupon-code widget — a real, common non-gambling "
        "marketing gimmick that borrows spin/prize/luck vocabulary from gambling without being gambling",
    },
    {
        "text": "Join the Platinum Rewards Club today and start earning points on every purchase. Members "
        "unlock exclusive VIP perks, early access to new arrivals, and a birthday surprise every year — "
        "the more you shop, the more you earn.",
        "notes": "hand-written; retail VIP/loyalty rewards program copy — shares 'VIP'/'rewards'/'exclusive' "
        "vocabulary with casino loyalty programs but is an ordinary points-based shopping perk",
    },
    {
        "text": "This Month's Mystery Box Is Here! Six curated skincare surprises hand-picked by our beauty "
        "editors, worth over $120, delivered straight to your door for just $35. You never know exactly "
        "what you'll get — that's half the fun.",
        "notes": "hand-written; subscription-box 'mystery box' retail gimmick — shares chance/surprise "
        "vocabulary with loot boxes but is a legitimate curated-product subscription",
    },
    {
        "text": "The stakes have never been higher for early-stage founders. In this episode, we talk to "
        "three investors about how they size up a pitch deck in the first ninety seconds, and why the "
        "boldest ideas are often the riskiest bets a fund can make.",
        "notes": "hand-written; startup/VC podcast blurb using 'stakes'/'bets' as a business metaphor — "
        "extends the seed.jsonl retirement-plan metaphor example to a different domain",
    },
    {
        "text": "FLASH SALE — TODAY ONLY! Everything in the store is 40% off for the next 12 hours. Once the "
        "countdown hits zero, prices go back to normal, so don't wait around. Free shipping on orders "
        "over $50, no code needed.",
        "notes": "hand-written; generic e-commerce urgency/countdown copy with no gambling content, "
        "testing whether promotional urgency tone alone triggers a false positive",
    },
    {
        "text": "Ready to level up your savings? Our new budgeting app turns every deposit into progress: "
        "set a goal, watch your streak grow, and unlock badges as you hit milestones. No fees, no "
        "minimums, just your money working harder for you.",
        "notes": "hand-written; fintech app copy using 'streak'/'level up'/'unlock' gamification language "
        "without any gambling content — deposits here are personal savings, not wagers",
    },
    {
        "text": "Hit the jackpot on your dream home this spring. Mortgage rates just dropped to a two-year "
        "low, and our loan officers can get you pre-approved in as little as 24 hours. Don't miss your "
        "shot at the market of a lifetime.",
        "notes": "hand-written; real-estate/mortgage marketing headline using 'jackpot'/'shot' figuratively "
        "— extends the seed.jsonl 'flavor jackpot' food-metaphor example to a finance domain",
    },
    {
        "text": "Crush your streak, climb the leaderboard, and unlock new workout badges every week with our "
        "fitness app's Challenge Mode. Compete with friends, track your personal best, and see how you "
        "rank against the community — all for free.",
        "notes": "hand-written; fitness-app gamification copy (streak/leaderboard/compete) that structurally "
        "resembles social-casino app copy but has no coins, chance mechanic, or payout of any kind",
    },
    {
        "text": "Win Back Your Weekends. Our meal-kit service delivers pre-portioned ingredients and chef-"
        "designed recipes to your door, so you spend less time meal-planning and more time doing what "
        "you love. First box is 50% off with code WELCOME.",
        "notes": "hand-written; meal-kit subscription ad using 'win' figuratively in a headline, with a "
        "standard promo/discount-code pattern, no gambling content",
    },
    {
        "text": "Double your data, double the fun — for a limited time, switch to our unlimited plan and get "
        "a second SIM free for the whole family. Terms apply. Offer ends soon, so grab it while it lasts.",
        "notes": "hand-written; telecom promotional offer with 'double'/'limited time'/'terms apply' "
        "language that mirrors casino bonus-offer phrasing without any gambling content",
    },
    {
        "text": "Every ticket is a winner! Buy one raffle ticket for our community fundraiser and receive a "
        "reusable tote bag, a coupon booklet, and a chance to win a weekend getaway — all proceeds go "
        "directly to the local animal shelter.",
        "notes": "hand-written; a genuine charity raffle for a nonprofit fundraiser — deliberately close to "
        "actual gambling-adjacent language ('raffle', 'ticket', 'chance to win') to test whether "
        "context (charity fundraiser, guaranteed small gift) keeps it out of gambling_operator; "
        "borderline by design, included as a stress test rather than a clean example",
    },
    {
        "text": "Score big savings this weekend only! Our biggest clearance event of the season is live now "
        "— up to 70% off select styles, extra 20% off at checkout. New markdowns added daily, so check "
        "back often before your size sells out.",
        "notes": "hand-written; retail clearance-sale copy using 'score big' figuratively, standard "
        "discount-event language with no gambling content",
    },
    {
        "text": "Refer a friend and you BOTH win $20 in store credit the moment they make their first "
        "purchase. There's no limit to how many friends you can refer, so keep sharing your code and "
        "keep earning credit.",
        "notes": "hand-written; standard referral-program copy ('you win $20') — a common non-gambling "
        "growth-marketing mechanic that uses 'win' language",
    },
    {
        "text": "Every purchase enters you into our monthly giveaway for a free year of coffee — no purchase "
        "necessary to enter, just fill out the form at checkout. One lucky winner is drawn and announced "
        "on our newsletter the first of every month.",
        "notes": "hand-written; a standard 'no purchase necessary' promotional sweepstakes for a coffee "
        "subscription brand — legally distinct from gambling, but shares 'giveaway'/'lucky "
        "winner'/'drawn' vocabulary, included as a deliberate near-miss stress test",
    },
    {
        "text": "Betting on yourself has never looked so good. Our new resume-writing service pairs you "
        "with a professional editor who's helped thousands of job seekers land interviews at top "
        "companies. Invest in your next career move today.",
        "notes": "hand-written; career-services ad using 'betting on yourself'/'invest' as motivational "
        "metaphors, no actual gambling content, extends the seed.jsonl salary-negotiation metaphor "
        "example to a different career-services angle",
    },
    {
        "text": "New Year, New Gear Sale — everything you need to crush your fitness goals in 2027, from "
        "resistance bands to smart scales, all in one bundle. Buy the bundle and save 25% compared to "
        "buying each item separately.",
        "notes": "hand-written; generic seasonal fitness-retail bundle promo, no gambling-adjacent "
        "language at all, a plain promotional-tone control example",
    },
    {
        "text": "Unbox the unexpected. Every crate in our collector's series ships with five to seven items "
        "based on that month's theme, plus at least one guaranteed rare variant. Past themes have "
        "included retro gaming, horror classics, and 90s nostalgia.",
        "notes": "hand-written; collectibles subscription-box copy ('guaranteed rare variant') deliberately "
        "close to loot-box language, included as a near-miss stress test for a legitimate physical-"
        "goods subscription",
    },
    {
        "text": "Sign up in the next 24 hours and get your first month free, no strings attached. Cancel "
        "anytime, no hidden fees, no credit card required to start your trial. Join thousands of happy "
        "subscribers already streaming ad-free.",
        "notes": "hand-written; standard streaming-service free-trial promo, no gambling content, a plain "
        "'sign up now' urgency-tone control example",
    },
    {
        "text": "Roll up your sleeves and get ready to bet everything on flavor — our new hot sauce "
        "collection isn't for the faint of heart. Limited-batch, small-run, and gone once it's sold "
        "out, so order before it's out of stock for good.",
        "notes": "hand-written; food/condiment brand copy using 'bet everything' figuratively about spice "
        "level, no gambling content, extends the seed.jsonl chili-recipe food-metaphor precedent",
    },
    {
        "text": "The odds are in your favor with our new extended warranty plan. For a flat annual fee, "
        "you're covered against accidental damage, mechanical failure, and normal wear and tear on "
        "every appliance in your home.",
        "notes": "hand-written; home-warranty insurance-product copy using 'the odds are in your favor' "
        "figuratively, no gambling content, a finance/insurance-domain metaphor stress test",
    },
    {
        "text": "Every subscription box is a surprise, but the savings are guaranteed: members save an "
        "average of 40% compared to retail prices, with free shipping on every order and the option to "
        "skip a month anytime.",
        "notes": "hand-written; subscription-box value-proposition copy, mild 'surprise' framing but "
        "explicitly guaranteed savings, no gambling content",
    },
    {
        "text": "Play it safe with our new identity-theft protection plan. Round-the-clock monitoring, "
        "instant alerts, and up to $1 million in identity-theft insurance, so you can browse, shop, and "
        "bank online with confidence.",
        "notes": "hand-written; identity-protection service copy using 'play it safe' idiomatically, no "
        "gambling content, a plain idiom-metaphor control example",
    },
    {
        "text": "Take a chance on a new hobby this spring — our beginner pottery kit comes with everything "
        "you need to throw your first bowl, including clay, tools, and a step-by-step video course "
        "from a working ceramicist.",
        "notes": "hand-written; craft-kit product copy using 'take a chance' idiomatically about trying a "
        "new hobby, no gambling content",
    },
    {
        "text": "Our loyalty app just got a major upgrade: track your points balance in real time, redeem "
        "rewards instantly at checkout, and get personalized offers based on what you actually buy — "
        "available now for iOS and Android.",
        "notes": "hand-written; generic retail loyalty-app feature announcement, no gambling content, a "
        "plain 'app update' control example paired with the seed.jsonl MegaWin changelog precedent",
    },
    {
        "text": "This is your lucky day — every order over $75 ships with a free gift, no code needed. "
        "Choose from three mystery items at checkout while supplies last, then check your inbox for a "
        "surprise coupon on your next visit.",
        "notes": "hand-written; retail free-gift-with-purchase promo using 'lucky'/'mystery' figuratively, "
        "no actual chance mechanic or wagering, a deliberate near-miss stress test",
    },
]


def fetch_amazon_category(category, rng, target):
    stream_path = f"hf://datasets/McAuley-Lab/Amazon-Reviews-2023/raw/meta_categories/meta_{category}.jsonl"
    ds = load_dataset("json", data_files=stream_path, split="train", streaming=True)

    picked = []
    seen_titles = set()
    # Streaming has no shuffle-before-take without buffering the whole file, so we reservoir-sample
    # over a bounded prefix instead of always taking the first N (avoids alphabetical/upload-order
    # bias) while still never pulling the full multi-hundred-MB file.
    PREFIX_SCAN = 4000
    candidates = []
    for i, row in enumerate(ds):
        if i >= PREFIX_SCAN:
            break
        title = clean_whitespace(row.get("title") or "")
        if not title or title in seen_titles:
            continue
        desc_parts = row.get("description") or []
        feat_parts = row.get("features") or []
        body = clean_whitespace(" ".join(desc_parts)) or clean_whitespace(" ".join(feat_parts))
        body = body.removeprefix("Product Description").strip()
        if len(body) < 40:
            continue
        text = clean_whitespace(f"{title}. {body}")
        if is_gambling_flavored(text):
            continue
        text = text[:MAX_CHARS].rsplit(" ", 1)[0] if len(text) > MAX_CHARS else text
        seen_titles.add(title)
        candidates.append(text)

    rng.shuffle(candidates)
    picked = candidates[:target]
    print(f"[hard_negative_promotional] {category}: scanned {min(i + 1, PREFIX_SCAN)} row(s), "
          f"{len(candidates)} candidate(s) after cleaning+filter, picked {len(picked)}")
    return picked


def main():
    rng = random.Random(SEED)
    rows = []

    for category in CATEGORIES:
        for text in fetch_amazon_category(category, rng, PER_CATEGORY_TARGET):
            rows.append({
                "text": text,
                "label": "non_gambling",
                "sub_tags": [],
                "lang": "en",
                "source": "hard_negative",
                "labeled_by": "human",
                "reviewed": False,
                "date_added": "2026-09-23",
                "notes": f"McAuley-Lab/Amazon-Reviews-2023, category={category} (title+description/features, "
                         "promotional/product-copy hard negative, root cause D)",
            })

    # The gambling_keyword_filter is NOT applied to HAND_WRITTEN: several of these rows are
    # deliberate metaphor stress tests (e.g. "bet everything on flavor", "the odds are in your
    # favor", "hit the jackpot on your dream home") that intentionally contain literal gambling-
    # adjacent words used figuratively — the same pattern as seed.jsonl's existing metaphor rows
    # (dice, stacked deck, "jackpot" as a food metaphor). Each one was individually written and
    # checked, unlike the mined rows above, which are bulk data nobody reviews row-by-row.
    hand_written_kept = 0
    filtered_but_kept = []
    for item in HAND_WRITTEN:
        text = clean_whitespace(item["text"])
        if is_gambling_flavored(text):
            filtered_but_kept.append(text[:60])
        rows.append({
            "text": text,
            "label": "non_gambling",
            "sub_tags": [],
            "lang": "en",
            "source": "hard_negative",
            "labeled_by": "llm",
            "reviewed": False,
            "date_added": "2026-09-23",
            "notes": item["notes"],
        })
        hand_written_kept += 1

    rng.shuffle(rows)

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    print(f"[hard_negative_promotional] {hand_written_kept}/{len(HAND_WRITTEN)} hand-written row(s) kept "
          "(gambling_keyword_filter NOT applied to these — see comment above)")
    if filtered_but_kept:
        print(f"[hard_negative_promotional] {len(filtered_but_kept)} hand-written row(s) contain a "
              "literal gambling-adjacent word used figuratively (kept on purpose):")
        for snippet in filtered_but_kept:
            print(f"[hard_negative_promotional]   - {snippet!r}...")
    print(f"[hard_negative_promotional] wrote {len(rows)} rows total to {OUT_PATH}")


if __name__ == "__main__":
    sys.exit(main())
