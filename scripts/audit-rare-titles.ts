/**
 * Builds the input batches for a recurring scripts/review/ws-title-verify.workflow.js
 * pass, scoped to RARE titles (deckCount <= CEILING).
 *
 * Why this scope: a full re-verify of every ≤10-deck title on 2026-12-22 found 18 of
 * 224 decks (~8%) mistagged — almost all a single AI title-guess from
 * ws-deck-date-review.workflow.js that nobody rechecked (that workflow's red team
 * only re-derives the DECK/NOT_DECK verdict, never the title; see its 2026-12-22
 * TITLE TRAP note). A rare title has no verify-published scan and few readers
 * familiar enough with its art to flinch at a wrong one, so errors there sit
 * unnoticed — exactly the ones a recurring pass should prioritise re-checking.
 *
 * Usage:
 *   npx tsx scripts/audit-rare-titles.ts                 # CEILING=15, writes batches
 *   RARE_CEILING=10 npx tsx scripts/audit-rare-titles.ts  # narrower/wider scope
 *
 * Then run the workflow:
 *   Workflow({ name: 'ws-title-verify', args: { batches: <printed args.batches> } })
 *
 * Verified findings go to data/deck-titles.json (correction) or
 * data/deck-rejections.json (not actually this game), same as any other
 * hand-verified fix — then `gh workflow run accumulate -f apply_overrides=true`.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';

import { closeDb, db } from '@/db';
import { decks, images, posts, titles } from '@/db/schema';

const CEILING = Number(process.env.RARE_CEILING ?? 15);
const BATCH_SIZE = Number(process.env.BATCH_SIZE ?? 20);
const MEDIA_BASE = process.env.NEXT_PUBLIC_MEDIA_BASE_URL ?? 'https://pub-2ac92abab6a244bd9dfe73f8e5607c88.r2.dev';

const OUT = resolve('.data/title-verify-rare');
mkdirSync(join(OUT, 'img'), { recursive: true });

const rareTitles = await db
  .select({ id: titles.id, code: titles.code, nameKo: titles.nameKo, deckCount: titles.deckCount })
  .from(titles)
  .where(and(eq(titles.game, 'WS'), sql`${titles.deckCount} <= ${CEILING}`));

// Every valid code, for the workflow's "return codes ONLY from this list" guardrail.
// Path is the one ws-title-verify.workflow.js hardcodes (.data/all-titles.json), so
// this script is the only step needed to refresh it before each run.
mkdirSync('.data', { recursive: true });
writeFileSync('.data/all-titles.json', JSON.stringify((await db.select({ code: titles.code, name: titles.nameKo }).from(titles)).map((t) => ({ code: t.code, name: t.name }))));

if (rareTitles.length === 0) {
  console.log(`덱 ${CEILING}개 이하 작품이 없습니다.`);
  await closeDb();
  process.exit(0);
}

const rareIds = rareTitles.map((t) => t.id);
const rows = await db
  .select({
    deckId: decks.id,
    postId: decks.postId,
    url: posts.urlOriginal,
    text: posts.rawText,
    code: titles.code,
    nameKo: titles.nameKo,
    mediumKey: images.mediumKey,
    originUrl: images.originUrl,
  })
  .from(decks)
  .innerJoin(posts, eq(posts.id, decks.postId))
  .innerJoin(titles, eq(titles.id, decks.titleId))
  .leftJoin(images, eq(images.id, decks.imageId))
  .where(and(eq(decks.status, 'published'), inArray(decks.titleId, rareIds)))
  .orderBy(asc(titles.code), asc(decks.id));

const noImage = rows.filter((r) => !r.mediumKey && !r.originUrl);
const withImage = rows.filter((r) => r.mediumKey || r.originUrl);
console.log(`덱 ${CEILING}개 이하 작품 ${rareTitles.length}종 · 덱 ${rows.length}개 (이미지 없음 ${noImage.length}건 제외 → 재검수 대상 ${withImage.length}건)`);

async function grab(r: (typeof withImage)[number]): Promise<Buffer | null> {
  const local = r.mediumKey ? join('public', r.mediumKey.replace(/^\//, '')) : null;
  if (local && existsSync(local)) return readFileSync(local);
  const remote = r.mediumKey ? MEDIA_BASE + r.mediumKey : r.originUrl;
  if (!remote) return null;
  try {
    const res = await fetch(remote);
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

// One entry per post (a trio post's sibling decks ride together), each carrying
// only the rare-title candidate decks from that post — a non-rare sibling isn't
// fetched, since it already has the herd-validated deck count that keeps it safe.
const byPost = new Map<string, typeof withImage>();
for (const r of withImage) {
  if (!byPost.has(r.postId)) byPost.set(r.postId, []);
  byPost.get(r.postId)!.push(r);
}

let fetched = 0;
let failed = 0;
const posts_: { postId: string; url: string; text: string; decks: { deckId: string; siteCode: string; siteName: string; candidate: boolean; photo: string }[] }[] = [];
for (const [postId, deckRows] of byPost) {
  const entry = { postId, url: deckRows[0]!.url, text: deckRows[0]!.text, decks: [] as (typeof posts_)[number]['decks'] };
  for (const r of deckRows) {
    const buf = await grab(r);
    if (!buf) {
      failed++;
      continue;
    }
    const ext = r.mediumKey?.endsWith('.webp') ? 'webp' : 'jpg';
    const rel = `img/${r.deckId}.${ext}`;
    writeFileSync(join(OUT, rel), buf);
    fetched++;
    entry.decks.push({ deckId: r.deckId, siteCode: r.code, siteName: r.nameKo, candidate: true, photo: join(OUT, rel) });
  }
  if (entry.decks.length) posts_.push(entry);
}
console.log(`이미지 ${fetched}장 받음 · 실패 ${failed}건`);

// Chunk posts (not decks) into batches of roughly BATCH_SIZE deck photos each, so
// no agent's Read budget runs over regardless of how trio posts cluster.
const batches: { id: string; posts: number; n: number; file: string }[] = [];
let cur: typeof posts_ = [];
let curN = 0;
let idx = 0;
function flush() {
  if (!cur.length) return;
  idx++;
  const file = join(OUT, `batch-${idx}.json`);
  writeFileSync(file, JSON.stringify(cur));
  batches.push({ id: String(idx), posts: cur.length, n: curN, file });
  cur = [];
  curN = 0;
}
for (const p of posts_) {
  if (curN && curN + p.decks.length > BATCH_SIZE) flush();
  cur.push(p);
  curN += p.decks.length;
}
flush();

const argsFile = join(OUT, 'args.json');
writeFileSync(argsFile, JSON.stringify({ batches }));
console.log(`청크 ${batches.length}개 → ${argsFile}`);
console.log(`\n다음: Workflow({ name: 'ws-title-verify', args: { batches: ${JSON.stringify(batches)} } })`);

await closeDb();
process.exit(0);
