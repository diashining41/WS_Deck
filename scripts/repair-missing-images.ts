/**
 * Puts back browser-discovered posts whose images never reached R2.
 *
 * backfill:images writes the image + deck rows as it goes, but the files live on
 * the ephemeral runner until upload:r2 runs at the END of the job. A run that is
 * cancelled (or dies) in between leaves decks whose thumbnails exist nowhere: they
 * render broken, and backfill never revisits them because they already have an
 * image row.
 *
 * Scope is deliberately narrow — only posts that went through review (the
 * browser-discovered set in data/discovered/{inbox,done}) — so the ~13k older decks
 * are never touched. For those posts, every thumb/medium object is checked in R2;
 * a post with any object definitively missing (404) has its decks + images deleted
 * and fetched_at cleared, so the next backfill downloads and classifies it afresh.
 * Any other R2 error is NOT treated as "missing" — nothing is deleted on a doubt.
 *
 * Dry run by default; --commit to write.
 */
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { and, eq, inArray, sql } from 'drizzle-orm';

import { closeDb, db } from '@/db';
import { decks, images, posts } from '@/db/schema';
import { loadEnv } from '@/lib/env';
import { loadReviewedIds } from '@/lib/reviewed';

loadEnv();

const COMMIT = process.argv.includes('--commit');
const CONCURRENCY = Number(process.env.R2_CONCURRENCY ?? 24);

const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET } = process.env;
if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET) {
  console.log('❌ R2 자격증명이 없습니다.');
  process.exit(1);
}
const s3 = new S3Client({
  region: 'auto',
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
  maxAttempts: 5,
});

// Every reviewed post — including the ones with no 작품 in their review (blank title,
// UNSURE): they are browser-discovered too and just as exposed to a cancelled run.
const hintIds = [...loadReviewedIds()];
if (hintIds.length === 0) {
  console.log('검수 목록이 없어 대상 없음');
  process.exit(0);
}

const found = await db
  .select({ postId: images.postId, thumbKey: images.thumbKey, mediumKey: images.mediumKey })
  .from(images)
  .innerJoin(posts, eq(images.postId, posts.id))
  .where(and(eq(posts.source, 'x'), inArray(posts.sourceId, hintIds)));

// R2 keys mirror the on-disk path under public/, i.e. the DB key minus its leading slash.
const jobs = found.flatMap((r) =>
  [r.thumbKey, r.mediumKey].filter((k): k is string => !!k).map((k) => ({ postId: r.postId, key: k.replace(/^\/+/, '') })),
);
console.log(`검수 대상 글의 이미지 ${found.length}장 · R2 객체 ${jobs.length}개 확인 (동시 ${CONCURRENCY})`);

const missingPosts = new Set<string>();
let missing = 0;
let errors = 0;
let cursor = 0;
async function worker(): Promise<void> {
  for (;;) {
    const j = jobs[cursor++];
    if (!j) return;
    try {
      await s3.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: j.key }));
    } catch (err) {
      const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) {
        missing++;
        missingPosts.add(j.postId);
      } else {
        errors++;
        if (errors <= 3) console.log(`  ⚠ ${j.key}: ${e.name ?? String(err)} (삭제 대상에서 제외)`);
      }
    }
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

console.log(`\nR2에 없음 ${missing}개 → 영향 글 ${missingPosts.size}개${errors ? ` · 확인 실패 ${errors}개(보존)` : ''}`);

// Too many unreadable answers means R2 itself is the problem, not the data.
if (errors > jobs.length * 0.05) {
  console.log('❌ R2 응답 오류가 너무 많아 중단 (아무것도 지우지 않음)');
  process.exit(1);
}
if (missingPosts.size === 0) {
  console.log('✅ 복구할 것 없음');
  await closeDb();
  process.exit(0);
}
if (!COMMIT) {
  console.log('\n(점검만 했습니다 — 실제로 정리하려면 --commit)');
  await closeDb();
  process.exit(0);
}

const ids = [...missingPosts];
await db.delete(decks).where(inArray(decks.postId, ids));
await db.delete(images).where(inArray(images.postId, ids));
await db.update(posts).set({ fetchedAt: null }).where(inArray(posts.id, ids));
await db.execute(sql`
  UPDATE titles SET deck_count = (
    SELECT count(*) FROM decks WHERE decks.title_id = titles.id AND decks.status = 'published'
  )`);
console.log(`✅ 글 ${ids.length}개의 덱·이미지 행을 지우고 다시 받을 대기열로 되돌림`);
await closeDb();
process.exit(0);
