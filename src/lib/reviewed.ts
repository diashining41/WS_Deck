/**
 * Reviewer-confirmed 작품 for posts found by browser discovery.
 *
 * A browser-discovered post reaches the DB with its tweet text only — but its
 * inbox file also carries what the review agents read off the PHOTOS: that the
 * post is a real Weiß Schwarz recipe (two independent DECK verdicts) and which
 * 작품 it is. Tweets that never name the 작품 in their text ("優勝 / 3-1 / 使用
 * デッキ" and a photo) are the majority, and the text-only classifier can only
 * hold them as link-only — so ~65% of a reviewed batch would never be shown.
 *
 * This hands that photo-derived 작품 to the classifier as a hint. The text still
 * wins whenever it names a 작품 itself; the hint only fills what the text cannot.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { classifyDecks, type DeckClassification } from '@/lib/classify';
import type { TitleMatcher } from '@/lib/match';

export interface ReviewHint {
  /** The reviewer's free-text 작품 ("推しの子", "勝利の女神：NIKKE / 負けヒロインが多すぎる"). */
  title: string;
  /** Number of distinct deck recipes the reviewer saw across the post's photos. */
  decks: number;
}

/** inbox = not yet ingested; done = ingested (the cloud job moves files there). */
const DIRS = ['data/discovered/inbox', 'data/discovered/done'];

interface ReviewRef {
  id?: string;
  review?: { verdict?: string; title?: string; decks?: number };
}

function* reviewRefs(root: string): Generator<ReviewRef> {
  for (const d of DIRS) {
    const dir = join(root, d);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
      try {
        yield* (JSON.parse(readFileSync(join(dir, f), 'utf8')) as { refs?: ReviewRef[] }).refs ?? [];
      } catch {
        // A malformed file must not take the whole backfill down with it.
      }
    }
  }
}

/** tweet id → hint, for every post whose DECK verdict carries a 작품. */
export function loadReviewHints(root = process.cwd()): Map<string, ReviewHint> {
  const out = new Map<string, ReviewHint>();
  for (const r of reviewRefs(root)) {
    if (r.id && r.review?.verdict === 'DECK' && r.review.title?.trim()) {
      out.set(String(r.id), { title: r.review.title.trim(), decks: Number(r.review.decks) || 1 });
    }
  }
  return out;
}

/**
 * tweet id → one 작품 code per photo, hand-decided in data/photo-titles.json
 * ("" = leave this photo out, "NONE" = not a deck). Written from the review page where a
 * person looked at each photo; it wins over every automatic source for the posts it lists.
 */
export function loadPhotoTitles(root = process.cwd()): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const file = join(root, 'data/photo-titles.json');
  if (!existsSync(file)) return out;
  try {
    for (const e of JSON.parse(readFileSync(file, 'utf8')) as { id?: string; photos?: string[] }[]) {
      if (e.id && Array.isArray(e.photos)) out.set(String(e.id), e.photos.map((c) => String(c ?? '').trim().toUpperCase()));
    }
  } catch {
    // A malformed file must not take the whole backfill down with it.
  }
  return out;
}

/** Every tweet id that went through review, whatever the verdict or title — the browser-discovered set. */
export function loadReviewedIds(root = process.cwd()): Set<string> {
  const out = new Set<string>();
  for (const r of reviewRefs(root)) if (r.id) out.add(String(r.id));
  return out;
}

/**
 * 작품 ids named by a reviewer's title, in order of appearance.
 *
 * Reviewers write "ガールズ&パンツァー" and "ガールズ＆パンツァー" for the same
 * work, so both the raw and the NFKC form are matched. A hit whose alias sits
 * inside a longer hit's alias is dropped ("アイドルマスター シンデレラガールズ"
 * would otherwise also name アイドルマスター) — that is what keeps a one-work title
 * from reading as two.
 */
export function titlesFromHint(hintTitle: string, matcher: TitleMatcher): number[] {
  const hits = new Map<number, { start: number; end: number }>();
  for (const form of new Set([hintTitle, hintTitle.normalize('NFKC')])) {
    const lower = form.toLowerCase();
    for (const m of matcher.findAll(form)) {
      if (hits.has(m.key)) continue;
      const start = lower.indexOf(m.alias.toLowerCase());
      if (start >= 0) hits.set(m.key, { start, end: start + m.alias.length });
    }
  }
  const all = [...hits.entries()];
  return all
    .filter(([id, a]) => !all.some(([other, b]) => other !== id && b.start <= a.start && a.end <= b.end && b.end - b.start > a.end - a.start))
    .sort((x, y) => x[1].start - y[1].start)
    .map(([id]) => id);
}

/**
 * classifyDecks, with the reviewer's 작품 filling what the text cannot.
 *
 * - The text names every deck's 작품 → keep the text's answer, but publish: the
 *   reviewers already confirmed the photo is a WS recipe (the "WS fingerprint" the
 *   text-only path would otherwise be waiting on 판독 for).
 * - Otherwise one photo needs exactly one hinted 작품, and N photos need exactly N,
 *   bound in order of appearance (the same rule classifyDecks applies to a trio).
 *   Anything else stays held — never guess a placement.
 */
export function classifyReviewed(
  text: string,
  mediaIndexes: number[],
  matcher: TitleMatcher,
  hint: ReviewHint,
): DeckClassification[] {
  const base = classifyDecks(text, mediaIndexes, matcher);
  if (base.every((c) => c.titleId !== null)) {
    return base.map((c) => ({ ...c, status: 'published' as const }));
  }
  const ids = titlesFromHint(hint.title, matcher);
  // N photos, one 작품: only when the reviewer counted exactly N recipes — otherwise
  // some photos are winner selfies / prizes and we cannot tell which are the decks.
  const sameTitle = ids.length === 1 && mediaIndexes.length > 1 && hint.decks === mediaIndexes.length;
  if (ids.length !== mediaIndexes.length && !sameTitle) return base;
  return mediaIndexes.map((mediaIndex, i) => ({
    mediaIndex,
    titleId: sameTitle ? ids[0]! : ids[i]!,
    climaxes: base[i]?.climaxes ?? [],
    status: 'published' as const,
  }));
}
