/**
 * Packs a browser discovery run into a commit-sized inbox file.
 *
 * scripts/browser/discover-x.mjs appends every tweet the X search returned to
 * .data/discovered/raw-<since>_<until>.jsonl — that includes plenty of chatter
 * (the search is keyword-narrowed, not result-narrowed). This applies the same
 * WS gate + prefilter that poll-x / ingest-discovered use, so only candidates
 * are committed, and writes data/discovered/inbox/<since>_<until>.json for the
 * cloud job to ingest. Push that file and the accumulate workflow picks it up.
 *
 *   npm run discover:pack            pack every raw run not yet packed
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { gameFromText } from '@/lib/game';
import { prefilter } from '@/lib/prefilter';

import type { DiscoveredFile, DiscoveredRef } from './ingest-discovered';

const RAW = '.data/discovered';
const INBOX = 'data/discovered/inbox';
const DONE = 'data/discovered/done';

const raws = existsSync(RAW) ? readdirSync(RAW).filter((f) => /^raw-.*\.jsonl$/.test(f)).sort() : [];
if (!raws.length) {
  console.log(`${RAW}/raw-*.jsonl 이 없습니다 — 먼저 scripts/browser/discover-x.mjs 를 돌리세요.`);
  process.exit(0);
}

mkdirSync(INBOX, { recursive: true });

for (const f of raws) {
  const key = f.replace(/^raw-|\.jsonl$/g, '');
  const out = `${key}.json`;
  if (existsSync(path.join(INBOX, out)) || existsSync(path.join(DONE, out))) {
    console.log(`  ${f}: 이미 패킹됨 — 건너뜀`);
    continue;
  }
  const meta = existsSync(path.join(RAW, `${key}.meta.json`))
    ? (JSON.parse(readFileSync(path.join(RAW, `${key}.meta.json`), 'utf8')) as { complete?: boolean; finishedAt?: string })
    : {};
  if (!meta.complete) {
    console.log(`  ${f}: 발견이 아직 끝나지 않았습니다 (브라우저 스크립트를 다시 돌려 마저 수집) — 건너뜀`);
    continue;
  }

  const byId = new Map<string, DiscoveredRef>();
  for (const line of readFileSync(path.join(RAW, f), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const t = JSON.parse(line) as DiscoveredRef & { isReply?: boolean; isRetweet?: boolean };
    if (t.isRetweet) continue; // the original author's tweet is the post; an RT shell has no own text
    byId.set(t.id, { id: t.id, authorHandle: t.authorHandle, text: t.text, createdAt: t.createdAt, url: t.url, media: t.media });
  }

  let variant = 0;
  let parked = 0;
  const keep: DiscoveredRef[] = [];
  for (const t of byId.values()) {
    if (gameFromText(t.text) !== 'WS') {
      variant++;
      continue;
    }
    if (!prefilter({ text: t.text, hasImage: t.media > 0 }).pass) {
      parked++;
      continue;
    }
    keep.push(t);
  }
  keep.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const [since = '', until = ''] = key.split('_');
  const file: DiscoveredFile = {
    discoveredAt: meta.finishedAt ?? new Date().toISOString(),
    since,
    until,
    source: 'x-browser-search',
    refs: keep,
  };
  writeFileSync(path.join(INBOX, out), JSON.stringify(file, null, 0) + '\n');
  console.log(
    `  ${f}: 발견 ${byId.size}건 → 후보 ${keep.length}건 (프리필터 탈락 ${parked} · 로제/블라우 ${variant}) → ${INBOX}/${out}`,
  );
}
