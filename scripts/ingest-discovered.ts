/**
 * Loads tweets discovered OUTSIDE the cloud job into posts.
 *
 * Discovery from the runner is dead (nitter gone, X API credits depleted), but a
 * logged-in browser on the owner's machine can still search X. That machine runs
 * scripts/browser/discover-x.mjs → `npm run discover:pack`, and pushes the result
 * as data/discovered/inbox/*.json. This step turns those files into post shells
 * exactly the way poll-x does (same WS gate, same prefilter, fetchedAt=null so
 * backfill-images completes them), then moves each file to data/discovered/done/
 * so the next run doesn't re-read it. The workflow commits that move.
 *
 * Idempotent: the posts unique index dedupes, so a file that is re-ingested
 * (a run that died before committing the move) costs nothing.
 *
 *   npm run ingest:discovered                    ingest inbox → posts
 *   npm run ingest:discovered -- --check-fresh 3 only check: exit 1 if the newest
 *                                                discovery is older than 3 days
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import path from 'node:path';

import { closeDb, db } from '@/db';
import { posts } from '@/db/schema';
import { gameFromText } from '@/lib/game';
import { prefilter } from '@/lib/prefilter';

export interface DiscoveredRef {
  id: string;
  authorHandle: string;
  text: string;
  createdAt: string;
  url: string;
  media: number;
}

export interface DiscoveredFile {
  discoveredAt: string;
  since: string;
  until: string;
  source: string;
  refs: DiscoveredRef[];
}

const ROOT = 'data/discovered';
const INBOX = path.join(ROOT, 'inbox');
const DONE = path.join(ROOT, 'done');

const listJson = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : []);

const freshIdx = process.argv.indexOf('--check-fresh');
if (freshIdx >= 0) {
  // The runner can't discover by itself, so a stale inbox means the archive is
  // quietly going stale again — the exact failure health:x exists to surface.
  const days = Number(process.argv[freshIdx + 1] ?? 3);
  let newest = 0;
  for (const dir of [INBOX, DONE]) {
    for (const f of listJson(dir)) {
      const j = JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as DiscoveredFile;
      newest = Math.max(newest, new Date(j.discoveredAt).getTime() || 0);
    }
  }
  const age = (Date.now() - newest) / 86_400_000;
  if (!newest || age > days) {
    console.log(
      `::error::X 수집 경로가 모두 죽어 있습니다 — API 실패 + 브라우저 발견분 ${newest ? `${age.toFixed(1)}일 전` : '없음'}. ` +
        '로컬에서 scripts/browser/discover-x.mjs → npm run discover:pack 후 push 하세요.',
    );
    process.exit(1);
  }
  console.log(`브라우저 발견분 최신 ${age.toFixed(1)}일 전 — OK`);
  process.exit(0);
}

const files = listJson(INBOX);
console.log(`발견 파일 ${files.length}개\n`);

let saved = 0;
let dup = 0;
let parked = 0;
let variant = 0;

for (const f of files) {
  const file = JSON.parse(readFileSync(path.join(INBOX, f), 'utf8')) as DiscoveredFile;
  let here = 0;
  for (const t of file.refs) {
    // Same two gates as poll-x — see the comments there.
    if (gameFromText(t.text) !== 'WS') {
      variant++;
      continue;
    }
    if (!prefilter({ text: t.text, hasImage: t.media > 0 }).pass) {
      parked++;
      continue;
    }
    const res = await db
      .insert(posts)
      .values({
        source: 'x',
        sourceId: t.id,
        urlCanonical: `https://x.com/i/status/${t.id}`,
        urlOriginal: t.url,
        authorHandle: t.authorHandle,
        postedAt: new Date(t.createdAt),
        rawText: t.text,
        fetchedAt: null, // no images yet — backfill will complete this
      })
      .onConflictDoNothing()
      .returning({ id: posts.id });
    if (res.length) {
      saved++;
      here++;
    } else dup++;
  }
  console.log(`  ${f}: ${file.since}~${file.until} · ${file.refs.length}건 → 신규 ${here}`);

  // Move only after every insert of this file committed.
  mkdirSync(DONE, { recursive: true });
  renameSync(path.join(INBOX, f), path.join(DONE, f));
}

console.log(`\n✅ 저장 ${saved}건 · 이미 있음 ${dup}건 · 프리필터 탈락 ${parked}건 · 로제/블라우 제외 ${variant}건`);

await closeDb();
