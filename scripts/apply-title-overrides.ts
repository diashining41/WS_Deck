/**
 * Applies hand-verified corrections (data/title-overrides.json) to decks that the
 * text classifier placed wrongly.
 *
 * The classifier reads a 작품 straight out of the tweet text, and a result post
 * names other works all the time: the opponents it beat or lost to ("R3 NIK"), a
 * player whose name contains an alias ("ユウマ" → ウマ, "なのは" → ナノハ), the event's
 * own name. Each entry here was checked against the photo and the text.
 *
 *   { tweetId, titles: [codes] }  decks of the post, ordered by media_index, take
 *                                 these 작품 in order; decks beyond titles.length
 *                                 (the highest media_index ones) are deleted
 *   { tweetId, delete: true }     the post has no deck recipe — remove its decks
 *
 * Idempotent: a second run changes nothing. Dry run by default; --commit to write.
 */
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { existsSync, readFileSync } from 'node:fs';

import { closeDb, db } from '@/db';
import { decks, posts, titles } from '@/db/schema';

const COMMIT = process.argv.includes('--commit');

interface Override {
  tweetId: string;
  titles?: string[];
  delete?: boolean;
  why?: string;
}
const overrides = JSON.parse(readFileSync('data/title-overrides.json', 'utf8')) as Override[];

const codeToId = new Map((await db.select({ id: titles.id, code: titles.code }).from(titles)).map((t) => [t.code, t.id]));

let changed = 0;
let deleted = 0;
let skipped = 0;
let rejected = 0;

// Decks the strict photo screen threw out (data/deck-rejections.json: [{ deckId, why }]):
// the picture is not a complete deck recipe (a few cards, a person, a bracket, another
// game…). Rejected rather than deleted, so the decision is reversible and a settled
// post is never re-classified into the same deck again.
const rejections = existsSync('data/deck-rejections.json')
  ? (JSON.parse(readFileSync('data/deck-rejections.json', 'utf8')) as { deckId: string; why?: string }[])
  : [];
if (rejections.length) {
  const live = await db
    .select({ id: decks.id })
    .from(decks)
    .where(and(inArray(decks.id, rejections.map((r) => r.deckId)), eq(decks.status, 'published')));
  console.log(`- 엄격 검수 탈락 ${rejections.length}개 중 게시 중인 덱 ${live.length}개 → rejected`);
  if (COMMIT && live.length) await db.update(decks).set({ status: 'rejected' }).where(inArray(decks.id, live.map((d) => d.id)));
  rejected = live.length;
}

// Per-deck 작품 corrections (data/deck-titles.json: [{ deckId, code, why }]). A multi-deck result
// post names several works ("優勝 GBF / 準優勝 BD2 / 3位 SPY") and was filed with the first one on
// every photo; the photo-checked answer is set on the deck itself, so photo order never matters.
let retitled = 0;
const retitles = existsSync('data/deck-titles.json')
  ? (JSON.parse(readFileSync('data/deck-titles.json', 'utf8')) as { deckId: string; code: string; why?: string }[])
  : [];
if (retitles.length) {
  const cur = new Map(
    (await db.select({ id: decks.id, titleId: decks.titleId }).from(decks).where(inArray(decks.id, retitles.map((r) => r.deckId)))).map((d) => [d.id, d.titleId]),
  );
  for (const r of retitles) {
    const want = codeToId.get(r.code);
    if (!want) {
      console.log(`- 덱 ${r.deckId.slice(0, 8)}: 작품 코드 ${r.code} 가 마스터에 없음 → 건너뜀`);
      skipped++;
      continue;
    }
    if (!cur.has(r.deckId) || cur.get(r.deckId) === want) continue;
    console.log(`- 덱 ${r.deckId.slice(0, 8)} → ${r.code}  (${r.why ?? ''})`);
    retitled++;
    if (COMMIT) await db.update(decks).set({ titleId: want }).where(eq(decks.id, r.deckId));
  }
}

for (const o of overrides) {
  const [post] = await db.select({ id: posts.id }).from(posts).where(and(eq(posts.source, 'x'), eq(posts.sourceId, o.tweetId))).limit(1);
  if (!post) {
    console.log(`- ${o.tweetId}: 글이 DB에 없음 → 건너뜀`);
    skipped++;
    continue;
  }
  const current = await db
    .select({ id: decks.id, mediaIndex: decks.mediaIndex, titleId: decks.titleId, status: decks.status, imageId: decks.imageId })
    .from(decks)
    .where(eq(decks.postId, post.id))
    .orderBy(asc(decks.mediaIndex));

  if (o.delete) {
    if (current.length === 0) continue;
    console.log(`- ${o.tweetId}: 덱 ${current.length}개 삭제 (${o.why})`);
    if (COMMIT) await db.delete(decks).where(inArray(decks.id, current.map((d) => d.id)));
    deleted += current.length;
    continue;
  }

  const want = (o.titles ?? []).map((c) => codeToId.get(c));
  if (want.length === 0 || want.some((id) => id === undefined)) {
    console.log(`- ${o.tweetId}: 작품 코드 ${JSON.stringify(o.titles)} 중 마스터에 없는 것이 있음 → 건너뜀`);
    skipped++;
    continue;
  }
  if (current.length < want.length) {
    console.log(`- ${o.tweetId}: 덱 ${current.length}개뿐이라 작품 ${want.length}개를 배정할 수 없음 → 건너뜀`);
    skipped++;
    continue;
  }

  const keep = current.slice(0, want.length);
  const drop = current.slice(want.length);
  keep.forEach((d, i) => {
    const code = o.titles![i]!;
    // A deck the strict screen rejected stays rejected, whatever its title.
    if (d.status === 'rejected' || (d.titleId === want[i] && d.status === 'published')) return;
    console.log(`- ${o.tweetId} #${d.mediaIndex}: → ${code}${d.status === 'published' ? '' : ' (게시로 전환)'}  (${o.why})`);
    changed++;
  });
  if (drop.length) {
    console.log(`- ${o.tweetId}: 초과 덱 ${drop.length}개 삭제 (#${drop.map((d) => d.mediaIndex).join(',#')})`);
    deleted += drop.length;
  }
  if (COMMIT) {
    for (const [i, d] of keep.entries()) {
      // A deck with no photo can't be shown — never flip one to published.
      const status = d.status === 'rejected' ? d.status : d.imageId ? 'published' : d.status;
      await db.update(decks).set({ titleId: want[i]!, status }).where(eq(decks.id, d.id));
    }
    if (drop.length) await db.delete(decks).where(inArray(decks.id, drop.map((d) => d.id)));
  }
}

if (COMMIT) {
  await db.execute(sql`
    UPDATE titles SET deck_count = (
      SELECT count(*) FROM decks WHERE decks.title_id = titles.id AND decks.status = 'published'
    )`);
}
console.log(`\n${COMMIT ? '✅ 적용' : '(점검만 — 적용하려면 --commit)'}: 작품 변경 ${changed} · 덱별 작품 교정 ${retitled} · 삭제 ${deleted} · 탈락 처리 ${rejected} · 건너뜀 ${skipped}`);
await closeDb();
process.exit(0);
