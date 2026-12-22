/**
 * Pulls the deck photo for every imported post and stores it locally.
 *
 * This is the one perishable asset in the project: the spreadsheet's links point
 * at tweets that get deleted, and once a tweet is gone its deck recipe is gone
 * with it. Everything else here can be rebuilt at any time; these bytes cannot.
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

import { and, eq, inArray, isNotNull, isNull, ne, notExists, sql } from 'drizzle-orm';

import { db, rows as toRows } from '@/db';
import { decks, images, posts, titleAliases, titles } from '@/db/schema';
import { classifyDecks, type DeckClassification } from '@/lib/classify';
import { guessFormat, guessRegion, guessScale } from '@/lib/heuristics';
import { AliasMatcher } from '@/lib/match';
import { download, storeImage, type ImageKind } from '@/lib/media';
import { classifyReviewed, loadPhotoTitles, loadReviewHints } from '@/lib/reviewed';
import { decklogImageUrl, fetchTweet, RateLimited } from '@/lib/x';

/**
 * Single-instance lock.
 *
 * Two backfills running at once walk the same pending list and race on
 * UNIQUE(post_id, media_index) — that already happened once and turned ~40% of
 * the run into duplicate-key errors and wasted downloads. The lock holds a PID;
 * a lock left behind by a killed run is reclaimed.
 */
/**
 * Sharding: the work is embarrassingly parallel, but two workers must never
 * touch the same post (that races on UNIQUE(post_id, media_index)). So each
 * worker takes a disjoint slice — post #i belongs to shard i % SHARD_TOTAL —
 * and holds its own lock. 4 shards turns a ~17h sequential run into ~4h.
 */
const SHARD_ID = Number(process.env.SHARD_ID ?? 0);
const SHARD_TOTAL = Number(process.env.SHARD_TOTAL ?? 1);

const LOCK = `.data/backfill-${SHARD_ID}of${SHARD_TOTAL}.lock`;
mkdirSync('.data', { recursive: true });
function acquireLock(): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(LOCK, 'wx');
      closeSync(fd);
      writeFileSync(LOCK, String(process.pid));
      return;
    } catch {
      const pid = Number(readFileSync(LOCK, 'utf8').trim());
      let alive = false;
      try {
        process.kill(pid, 0); // signal 0 = existence check
        alive = true;
      } catch {
        alive = false;
      }
      if (alive) {
        console.log(`❌ 백필이 이미 실행 중입니다 (PID ${pid}). 중복 실행은 서로 충돌합니다.`);
        process.exit(1);
      }
      unlinkSync(LOCK); // stale lock from a killed run
    }
  }
}
acquireLock();
const releaseLock = () => {
  try {
    unlinkSync(LOCK);
  } catch {
    /* already gone */
  }
};
process.on('exit', releaseLock);
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

// Title matcher, built once from the DB aliases, to auto-place captured decks.
// Each alias also goes in as its NFKC form: the master spells "ガールズ＆パンツァー"
// with a full-width ＆ while posts and reviewers type "&", and they are the same work.
const aliasRows = (await db.select({ titleId: titleAliases.titleId, alias: titleAliases.alias }).from(titleAliases)).flatMap(
  (r) => {
    const nfkc = r.alias.normalize('NFKC');
    return nfkc === r.alias
      ? [{ key: r.titleId, alias: r.alias }]
      : [
          { key: r.titleId, alias: r.alias },
          { key: r.titleId, alias: nfkc },
        ];
  },
);
const titleMatcher = new AliasMatcher(aliasRows);

// 작품 the review agents read off the photos of browser-discovered posts, keyed by
// tweet id (data/discovered/{inbox,done}). Fills what the tweet text never names.
const reviewHints = loadReviewHints();

// 작품 per PHOTO, decided by a person on the review page (data/photo-titles.json). For the
// posts it lists it beats every automatic source: the text classifier could not say which
// photo is which 작품, or which photos are no deck at all.
const photoTitles = loadPhotoTitles();
const titleRows = await db.select({ id: titles.id, code: titles.code, deckCount: titles.deckCount }).from(titles);
const codeToTitleId = new Map(titleRows.map((t) => [t.code.toUpperCase(), t.id]));

/**
 * A title with few decks has had little chance for a wrong guess to get caught —
 * no verify-published scan, no reader who knows the art well enough to flinch at
 * it. An audit of every ≤10-deck title (2026-12-22) found ~8% of them (18/224)
 * mistagged, almost all from a single AI review-hint guess nobody rechecked
 * (scripts/review/ws-deck-date-review.workflow.js only red-teams the DECK/
 * NOT_DECK verdict, never the title). Until that prompt gap is closed, route a
 * freshly AI-classified deck for a rare title to needs_review instead of
 * auto-publishing it — the image still gets downloaded and the title kept, so a
 * human/판독 pass only has to confirm it, not rediscover it from scratch.
 */
const RARE_TITLE_DECK_CEILING = 10;
const rareTitleIds = new Set(titleRows.filter((t) => t.deckCount <= RARE_TITLE_DECK_CEILING).map((t) => t.id));
if (photoTitles.size > 0) {
  // Posts with NO published deck: whatever the text classifier left on them is replaced by the hand
  // decision — parked decks (needs_review: a title but no WS fingerprint) AND their stored images.
  // The images matter: the pending list below only takes posts that have no image row, so a post
  // that already holds one would be re-opened and then never fetched. The re-fetch stores the same
  // photos again under the same content-hash keys. Nothing live is ever touched.
  const stale = await db
    .select({ id: posts.id })
    .from(posts)
    .where(
      and(
        eq(posts.source, 'x'),
        inArray(posts.sourceId, [...photoTitles.keys()]),
        notExists(db.select({ one: sql`1` }).from(decks).where(and(eq(decks.postId, posts.id), eq(decks.status, 'published')))),
      ),
    );
  if (stale.length) {
    const ids = stale.map((s) => s.id);
    await db.delete(decks).where(and(inArray(decks.postId, ids), ne(decks.status, 'published')));
    await db.delete(images).where(inArray(images.postId, ids));
    await db.update(posts).set({ fetchedAt: null }).where(inArray(posts.id, ids));
    console.log(`사진별 작품 지정이 있는 글 ${ids.length}개를 다시 대기열에 올림 (지정 ${photoTitles.size}건 중)\n`);
  }
}

// One-off recovery: reviewed posts that an earlier run settled as "no 작품 in the
// text" (fetched_at set, no deck) were never given the hint. Re-open them so the
// run below classifies them again. Only touches posts with no deck at all.
if (process.env.REQUEUE_REVIEWED === '1' && reviewHints.size > 0) {
  const reopened = await db
    .update(posts)
    .set({ fetchedAt: null })
    .where(
      and(
        eq(posts.source, 'x'),
        inArray(posts.sourceId, [...reviewHints.keys()]),
        isNotNull(posts.fetchedAt),
        notExists(db.select({ one: sql`1` }).from(decks).where(eq(decks.postId, posts.id))),
      ),
    )
    .returning({ id: posts.id });
  console.log(`검수 통과 후 보류돼 있던 글 ${reopened.length}개를 다시 대기열에 올림 (검수 ${reviewHints.size}건 중)\n`);
}

// Measured: two backfills ran concurrently (~600ms effective spacing) against the
// per-tweet endpoint with zero rate-limit responses, so 800ms sequential is safe.
// RateLimited is still honoured below if the endpoint ever pushes back.
const PACING_MS = Number(process.env.PACING_MS ?? 800);
const LIMIT = Number(process.env.LIMIT ?? Infinity);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A published deck with no image renders an empty card, but this site exists to
 * show deck composition. So hold (needs_review) any of this post's published
 * decks that ended up without an image — the tweet was deleted, had no media, or
 * its photo didn't match this deck. Reversible: a later fetch can still attach an
 * image and republish. (naver never reaches this backfill; a decklog deck always
 * gets its render, so this only ever catches genuinely image-less rows.)
 */
async function holdImagelessDecks(postId: string): Promise<number> {
  const held = toRows<{ id: string }>(
    await db.execute(sql`
      UPDATE decks SET status='needs_review'
      WHERE post_id=${postId} AND status='published' AND image_id IS NULL
      RETURNING id`),
  );
  return held.length;
}

/**
 * What still needs fetching.
 *
 * "Has no image" is the wrong question — most posts without an image will never
 * have one: the tweet was deleted, or it was a text-only post, or it's a naver /
 * wstcg link whose adapter was never written. Asking that question daily meant
 * the cloud job burned its whole budget re-fetching ~700 hopeless posts and
 * never reached the new ones.
 *
 * fetched_at answers it properly: it is set once a post has actually been
 * resolved (image stored, no media, or tweet gone) and left NULL when the fetch
 * threw — so errors are still retried, and settled posts are never touched again.
 */
const allPending = await db
  .select({
    id: posts.id,
    source: posts.source,
    sourceId: posts.sourceId,
    url: posts.urlOriginal,
    postedAt: posts.postedAt,
  })
  .from(posts)
  .leftJoin(images, eq(images.postId, posts.id))
  .where(
    and(
      isNull(images.id),
      isNull(posts.fetchedAt),
      // Sources we can actually fetch images from today.
      inArray(posts.source, ['x', 'decklog']),
    ),
  )
  .groupBy(posts.id)
  // Stable order, so the shard split is deterministic across workers.
  .orderBy(posts.id);

const pending = allPending.filter((_, i) => i % SHARD_TOTAL === SHARD_ID);

console.log(
  `가져올 게시물 ${allPending.length}개` +
    (SHARD_TOTAL > 1 ? ` · 이 샤드(${SHARD_ID}/${SHARD_TOTAL}) 담당 ${pending.length}개` : '') +
    '\n',
);

let done = 0;
let stored = 0;
let gone = 0;
let failed = 0;

for (const post of pending.slice(0, LIMIT)) {
  done++;
  const label = `[${done}/${Math.min(pending.length, LIMIT)}] ${post.source}:${post.sourceId}`;

  try {
    let mediaUrls: string[] = [];
    let kind: ImageKind = 'user_photo';
    let text = '';
    let author: string | null = null;
    let raw: unknown = null;

    if (post.source === 'x') {
      const tweet = await fetchTweet(post.sourceId);
      if (!tweet) {
        gone++;
        const held = await holdImagelessDecks(post.id);
        console.log(`${label} ✗ 삭제됨${held ? ` · 이미지 없는 덱 ${held}개 보류` : ''}`);
        await db.update(posts).set({ fetchedAt: new Date() }).where(eq(posts.id, post.id));
        await sleep(PACING_MS);
        continue;
      }
      text = tweet.text;
      author = tweet.authorHandle || null;
      raw = tweet.raw;

      // A linked decklog render is strictly better than a photo of the table —
      // but in this corpus that link is essentially never present, so the photo
      // is what we almost always end up with.
      if (tweet.decklogCodes.length > 0) {
        mediaUrls = tweet.decklogCodes.map(decklogImageUrl);
        kind = 'decklog_render';
      } else {
        mediaUrls = tweet.media.map((m) => m.url);
        kind = 'user_photo';
      }
    } else if (post.source === 'decklog') {
      mediaUrls = [decklogImageUrl(post.sourceId)];
      kind = 'decklog_render';
    } else {
      console.log(`${label} — ${post.source} 어댑터 미구현, 건너뜀`);
      continue;
    }

    // Idempotent: an interrupted run may already have stored this image, and the
    // pending list is computed once up front. Never let a duplicate abort a post.
    const findExisting = async (mediaIndex: number) => {
      const [row] = await db
        .select({ id: images.id, mediaIndex: images.mediaIndex })
        .from(images)
        .where(and(eq(images.postId, post.id), eq(images.mediaIndex, mediaIndex)))
        .limit(1);
      return row;
    };

    const storeOne = async (mediaIndex: number) => {
      const already = await findExisting(mediaIndex);
      if (already) return already;

      const bytes = await download(mediaUrls[mediaIndex]!);
      const s = await storeImage(bytes, kind);
      const [row] = await db
        .insert(images)
        .values({
          postId: post.id,
          mediaIndex,
          originUrl: mediaUrls[mediaIndex]!,
          origKey: s.origKey,
          thumbKey: s.thumbKey,
          mediumKey: s.mediumKey,
          width: s.width,
          height: s.height,
          sha256: s.sha256,
          blur: s.blur,
          kind,
        })
        .onConflictDoNothing({ target: [images.postId, images.mediaIndex] })
        .returning({ id: images.id, mediaIndex: images.mediaIndex });
      if (row) {
        stored++;
        return row;
      }
      return (await findExisting(mediaIndex))!;
    };

    // Sheet posts already have decks; freshly captured posts don't.
    const postDecks = await db
      .select({ id: decks.id, mediaIndex: decks.mediaIndex })
      .from(decks)
      .where(eq(decks.postId, post.id));

    if (postDecks.length === 0) {
      // Captured post: classify from the TEXT first, and only download images for
      // decks that will actually publish. A held post (no title in the text) would
      // never show anyway, so we keep its link + text but skip the images — that's
      // what stops a cold-start capture from committing hundreds of unused photos.
      // Photo indexes only mean the tweet's own photos — a decklog render list is a different sequence.
      const picked = kind === 'user_photo' ? photoTitles.get(post.sourceId) : undefined;
      const hint = picked ? undefined : reviewHints.get(post.sourceId);
      const mediaIdx = mediaUrls.map((_, i) => i);
      const classified: DeckClassification[] = picked
        ? picked.flatMap((code, i) => {
            const titleId = codeToTitleId.get(code);
            if (!titleId && code && code !== 'NONE') console.log(`${label} ⚠ 작품 코드 ${code} 가 마스터에 없어 #${i + 1} 사진은 건너뜀`);
            return titleId && i < mediaUrls.length ? [{ mediaIndex: i, titleId, climaxes: [], status: 'published' as const }] : [];
          })
        : (hint ? classifyReviewed(text, mediaIdx, titleMatcher, hint) : classifyDecks(text, mediaIdx, titleMatcher)).map((c) =>
            // picked is a person's own photo-by-photo call; this path is not — hold
            // a rare title for a second look rather than trust one AI guess at it.
            c.status === 'published' && c.titleId !== null && rareTitleIds.has(c.titleId) ? { ...c, status: 'needs_review' as const } : c,
          );
      // Store every deck we could resolve a title for — auto-published ones AND
      // held (needs_review) ones that lack a WS fingerprint. The held ones need
      // their IMAGE downloaded so the periodic 판독 (review:vision) can judge
      // whether it's a real WS 50-card recipe. Only a hold with NO title at all
      // is truly unplaceable (would show nowhere) → keep the link, skip images.
      const toStore = classified.filter((c) => c.titleId !== null);
      if (toStore.length === 0) {
        await db
          .update(posts)
          .set({ rawText: text, authorHandle: author, fetchedAt: new Date() })
          .where(eq(posts.id, post.id));
        console.log(
          picked
            ? `${label} — 사진별 지정에 올릴 덱이 없음, 링크만 보존`
            : hint
            ? `${label} — 보류 (검수 작품명 「${hint.title}」을 별칭표가 못 찾음 · 사진 ${mediaUrls.length}장/덱 ${hint.decks}) 링크만 보존`
            : `${label} — 보류 (본문에 작품 없음, 링크만 보존)`,
        );
        await sleep(PACING_MS);
        continue;
      }
      const region = guessRegion(text);
      const scale = guessScale(text);
      const format = guessFormat(text);
      for (const c of toStore) {
        const img = await storeOne(c.mediaIndex);
        await db.insert(decks).values({
          postId: post.id,
          mediaIndex: c.mediaIndex,
          imageId: img.id,
          imageVerified: toStore.length === 1,
          titleId: c.titleId,
          climaxes: c.climaxes,
          region,
          scale,
          format,
          status: c.status, // 'published' (WS fingerprint) or 'needs_review' (awaits 판독)
          provenance: 'ai',
          sortAt: post.postedAt ?? new Date(),
        });
      }
      await db
        .update(posts)
        .set({ rawText: text, rawJson: raw as object, authorHandle: author, fetchedAt: new Date() })
        .where(eq(posts.id, post.id));
      const pubN = toStore.filter((c) => c.status === 'published').length;
      console.log(`${label} ✓ 게시 ${pubN} · 판독대기 ${toStore.length - pubN} (이미지 ${toStore.length}장)`);
      await sleep(PACING_MS);
      continue;
    }

    // Sheet post: download every image and link to the pre-existing decks.
    if (mediaUrls.length === 0) {
      const held = await holdImagelessDecks(post.id);
      await db.update(posts).set({ rawText: text, fetchedAt: new Date() }).where(eq(posts.id, post.id));
      console.log(`${label} — 미디어 없음${held ? ` · 덱 ${held}개 보류` : ''}`);
      await sleep(PACING_MS);
      continue;
    }
    const rows = [];
    for (let i = 0; i < mediaUrls.length; i++) rows.push(await storeOne(i));
    await db
      .update(posts)
      .set({ rawText: text, rawJson: raw as object, authorHandle: author, fetchedAt: new Date() })
      .where(eq(posts.id, post.id));

    // Row order is our only guess for which photo is which deck — certain only
    // for a single-deck, single-image post.
    const certain = postDecks.length === 1 && rows.length === 1;
    for (const d of postDecks) {
      const match = rows.find((r) => r.mediaIndex === d.mediaIndex);
      if (!match) continue;
      await db.update(decks).set({ imageId: match.id, imageVerified: certain }).where(eq(decks.id, d.id));
    }
    // Any deck whose photo never arrived (no matching media_index) is held.
    const held = await holdImagelessDecks(post.id);
    console.log(
      `${label} ✓ 이미지 ${rows.length}장 · 덱 ${postDecks.length}개${certain ? '' : ' (매칭 미확정)'}${held ? ` · 이미지 없는 ${held}개 보류` : ''}`,
    );
  } catch (err) {
    if (err instanceof RateLimited) {
      const waitMs = Math.max(5_000, err.resetAt.getTime() - Date.now() + 2_000);
      console.log(`⏳ 레이트리밋 — ${Math.ceil(waitMs / 1000)}초 대기 (리셋 ${err.resetAt.toISOString()})`);
      await sleep(waitMs);
      done--; // retry this post after the window resets
      pending.splice(pending.indexOf(post), 0, post);
      continue;
    }
    failed++;
    console.log(`${label} ✗ ${err instanceof Error ? err.message : String(err)}`);
  }

  await sleep(PACING_MS);
}

// This run auto-published new decks and held image-less ones; titles.deck_count
// (which the home page reads) must reflect both. Every other ingest script does
// this recompute — backfill was the one that didn't, so counts drifted.
await db.execute(sql`
  UPDATE titles SET deck_count = (
    SELECT count(*) FROM decks WHERE decks.title_id = titles.id AND decks.status = 'published'
  )`);

const [{ n: withImage } = { n: 0 }] = toRows<{ n: number }>(
  await db.execute(sql`SELECT count(*)::int AS n FROM decks WHERE image_id IS NOT NULL`),
);
const [{ n: verified } = { n: 0 }] = toRows<{ n: number }>(
  await db.execute(sql`SELECT count(*)::int AS n FROM decks WHERE image_verified`),
);

console.log('');
// ASCII completion marker: the supervisor distinguishes "ran to the end" from
// "was killed" by this line, and restarts shards that never printed it.
console.log('BACKFILL_DONE');
console.log(`✅ 이미지 ${stored}장 저장`);
console.log(`   덱 ${withImage}개에 이미지 연결 (그중 ${verified}개는 매칭 확정)`);
if (gone) console.log(`   삭제된 트윗 ${gone}건`);
if (failed) console.log(`   실패 ${failed}건`);

process.exit(0);
