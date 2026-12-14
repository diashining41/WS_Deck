/**
 * Stage a packed discovery file for the per-date review workflow.
 *
 * discover:pack leaves data/discovered/inbox/<key>.json with tweet text only. The
 * review agents have to LOOK at the photos, so this fetches each post's full text
 * and images from X's unauthenticated syndication endpoint and lays them out the
 * way scripts/review/ws-deck-date-review.workflow.js expects:
 *
 *   .data/review/<key>/<jst-date>/candidates.json
 *                                /detail/<id>.json   { text, quoted, decklogCodes, images[] } | { gone: true }
 *                                /img/<id>_<n>.jpg
 *                                /part-<n>.ids.json  (<= CHUNK ids per agent)
 *   .data/review/<key>/args.json  → the Workflow `args` ({ work, items })
 *
 *   npx tsx scripts/review/prepare-date-review.ts <key>        e.g. 2026-12-13_2026-12-15
 *
 * Posts whose id is already in data/discovered/done are skipped: the search window
 * overlaps its neighbour by a second, and a re-reviewed post would just be paid for twice.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { prefilter } from '@/lib/prefilter';
import { decklogImageUrl, fetchTweet, RateLimited } from '@/lib/x';

import type { DiscoveredFile, DiscoveredRef } from '../ingest-discovered';

const CHUNK = 25;
const key = process.argv[2];
if (!key) {
  console.error('usage: tsx scripts/review/prepare-date-review.ts <since>_<until>');
  process.exit(1);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const inboxFile = path.join('data/discovered/inbox', `${key}.json`);
if (!existsSync(inboxFile)) {
  console.error(`${inboxFile} 이 없습니다 — npm run discover:pack 을 먼저 돌리세요.`);
  process.exit(1);
}
const file = JSON.parse(readFileSync(inboxFile, 'utf8')) as DiscoveredFile;

// Everything already ingested, so overlap posts are not reviewed twice.
const known = new Set<string>();
const doneDir = 'data/discovered/done';
for (const f of existsSync(doneDir) ? readdirSync(doneDir).filter((n) => n.endsWith('.json')) : []) {
  for (const r of (JSON.parse(readFileSync(path.join(doneDir, f), 'utf8')) as DiscoveredFile).refs ?? []) known.add(String(r.id));
}

// Accounts in the discovery job are the "known shops"; the rest came from the keyword net.
const knownHandles = new Set<string>();
for (const f of readdirSync('.data/discovered').filter((n) => /^job.*\.json$/.test(n))) {
  for (const g of (JSON.parse(readFileSync(path.join('.data/discovered', f), 'utf8')) as { groups?: string[][] }).groups ?? []) {
    for (const h of g) knownHandles.add(h.toLowerCase());
  }
}

const jstDate = (iso: string) => new Date(new Date(iso).getTime() + 9 * 3600_000).toISOString().slice(0, 10);

const fresh = file.refs.filter((r) => !known.has(String(r.id)));
console.log(`${key}: 후보 ${file.refs.length}건 · 이미 적재됨 ${file.refs.length - fresh.length}건 → 검수 대상 ${fresh.length}건`);

const WORK = path.resolve('.data/review', key).replace(/\\/g, '/') + '/';
const byDate = new Map<string, DiscoveredRef[]>();
for (const r of fresh) {
  const d = jstDate(r.createdAt);
  if (!byDate.has(d)) byDate.set(d, []);
  byDate.get(d)!.push(r);
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

async function download(url: string, dest: string): Promise<boolean> {
  for (let a = 0; a < 4; a++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA } });
      if (res.status === 429) {
        await sleep(2000 * (a + 1));
        continue;
      }
      if (!res.ok) return false;
      writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
      return true;
    } catch {
      await sleep(800 * (a + 1));
    }
  }
  return false;
}

mkdirSync(WORK, { recursive: true });
if (!existsSync(WORK + 'inbox.packed.json')) copyFileSync(inboxFile, WORK + 'inbox.packed.json');
const items: { date: string; part: number; n: number }[] = [];
let gone = 0;
let imgs = 0;

for (const [date, refs] of [...byDate.entries()].sort()) {
  const dir = path.join(WORK, date);
  mkdirSync(path.join(dir, 'detail'), { recursive: true });
  mkdirSync(path.join(dir, 'img'), { recursive: true });
  refs.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  writeFileSync(
    path.join(dir, 'candidates.json'),
    JSON.stringify(
      refs.map((r) => {
        const pf = prefilter({ text: r.text, hasImage: r.media > 0 });
        return {
          id: r.id,
          handle: r.authorHandle,
          url: r.url,
          createdAt: r.createdAt,
          date,
          media: r.media,
          isReply: false,
          knownAccount: knownHandles.has(r.authorHandle.toLowerCase()),
          prefilter: { pass: pf.pass, reasons: pf.reasons },
          text: r.text,
        };
      }),
      null,
      1,
    ),
  );

  for (const r of refs) {
    const out = path.join(dir, 'detail', `${r.id}.json`);
    if (existsSync(out)) continue;
    let t = null as Awaited<ReturnType<typeof fetchTweet>>;
    for (let a = 0; a < 5; a++) {
      try {
        t = await fetchTweet(r.id);
        break;
      } catch (e) {
        if (e instanceof RateLimited) await sleep(Math.max(1000, e.resetAt.getTime() - Date.now()) + 1000);
        else await sleep(1500 * (a + 1));
      }
    }
    if (!t) {
      writeFileSync(out, JSON.stringify({ gone: true }));
      gone++;
      continue;
    }
    const raw = t.raw as {
      mediaDetails?: { type?: string }[];
      quoted_tweet?: { text?: string; user?: { screen_name?: string } };
    };
    const images: string[] = [];
    for (const [i, m] of t.media.entries()) {
      const kind = raw.mediaDetails?.[i]?.type;
      if (kind === 'video' || kind === 'animated_gif') {
        images.push('(video — not downloaded)');
        continue;
      }
      // `large` (<=2048px) keeps cards readable without the multi-MB originals.
      const rel = `img/${r.id}_${i + 1}.jpg`;
      if (await download(m.url.replace('name=orig', 'name=large'), path.join(dir, rel))) {
        images.push(rel);
        imgs++;
      }
    }
    for (const code of t.decklogCodes) {
      const rel = `img/${r.id}_decklog_${code}.png`;
      if (await download(decklogImageUrl(code), path.join(dir, rel))) {
        images.push(rel);
        imgs++;
      }
    }
    writeFileSync(
      out,
      JSON.stringify({
        text: t.text,
        quoted: raw.quoted_tweet ? { handle: raw.quoted_tweet.user?.screen_name, text: raw.quoted_tweet.text } : null,
        decklogCodes: t.decklogCodes,
        images,
      }),
    );
    await sleep(250);
  }

  // A recipe has to be visible, so a post with no still image (and no DECK LOG render) is NOT_DECK
  // without spending an agent on it. Reviewable posts are split into even chunks of <= CHUNK.
  const ids = refs
    .map((r) => r.id)
    .filter((id) => {
      const d = JSON.parse(readFileSync(path.join(dir, 'detail', `${id}.json`), 'utf8')) as { images?: string[] };
      return (d.images ?? []).some((x) => !x.startsWith('('));
    });
  for (const f of readdirSync(dir).filter((n) => /^part-\d+\.ids\.json$/.test(n))) rmSync(path.join(dir, f));
  const parts = Math.ceil(ids.length / CHUNK);
  for (let p = 0; p < parts; p++) {
    const slice = ids.slice(Math.round((p * ids.length) / parts), Math.round(((p + 1) * ids.length) / parts));
    writeFileSync(path.join(dir, `part-${p + 1}.ids.json`), JSON.stringify(slice));
    items.push({ date, part: p + 1, n: slice.length });
  }
  console.log(`  ${date}: ${refs.length}건 중 사진 있는 ${ids.length}건 → 청크 ${parts}개`);
}

writeFileSync(path.join(WORK, 'args.json'), JSON.stringify({ work: WORK, items }));
console.log(`\n이미지 ${imgs}장 · 삭제된 글 ${gone}건 · 에이전트 청크 ${items.length}개 → ${WORK}args.json`);
