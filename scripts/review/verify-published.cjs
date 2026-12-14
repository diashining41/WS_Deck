// 게시 결과 확인: 이번 구간 글이 사이트 스냅샷에 올라갔는지, 작품이 검수 판독과 맞는지 대조한다.
//   node scripts/fetch-snapshot.mjs            # 최신 스냅샷(src/generated/data.json) 받기
//   node scripts/review/verify-published.cjs <key>      key = 2026-12-13_2026-12-15
// data/discovered/done/<key>.json (push 후 봇이 inbox → done 으로 옮김) 의 글을 기준으로
//   · 게시된 글 수 / 덱 수, 보류된 글(스냅샷에 덱이 없는 글) 목록
//   · 검수 작품명과 사이트 작품 코드를 나란히 출력 — 눈으로 훑어 어긋난 글을 찾는다
// 어긋남의 흔한 원인: 본문이 대전 상대("〜を倒しました", "R3 NIK")나 선수 이름을 적어서 분류기가 잘못 읽음.
// 의심 글은 반드시 사진과 본문을 직접 확인한 뒤 data/title-overrides.json 에 추가한다 (검수 판독도 틀릴 수 있다).
const fs = require('fs');

const key = process.argv[2];
if (!key) {
  console.error('usage: node scripts/review/verify-published.cjs <since>_<until>');
  process.exit(1);
}
const snap = JSON.parse(fs.readFileSync('src/generated/data.json', 'utf8'));
const file = fs.existsSync(`data/discovered/done/${key}.json`)
  ? `data/discovered/done/${key}.json`
  : `data/discovered/inbox/${key}.json`;
const refs = JSON.parse(fs.readFileSync(file, 'utf8')).refs;

const byPost = new Map();
for (const t of snap.titles) {
  for (const d of snap.byTitle[t.code] || []) {
    const m = (d.url || '').match(/status\/(\d+)/);
    if (!m) continue;
    if (!byPost.has(m[1])) byPost.set(m[1], []);
    byPost.get(m[1]).push(t.code);
  }
}

let posts = 0;
let decks = 0;
const held = [];
for (const r of refs) {
  const got = byPost.get(r.id) || [];
  if (got.length) {
    posts++;
    decks += got.length;
  } else held.push(r);
  console.log((got.length ? got.join(',') : '— 보류').padEnd(18), '|', (r.review?.title || '').padEnd(40), '|', r.id, '@' + r.authorHandle);
}
console.log(`\n스냅샷 ${snap.generatedAt} · 검수 통과 ${refs.length}건 → 게시 ${posts}건(${decks}덱) · 보류 ${held.length}건`);
if (held.length) {
  console.log('보류 글 — 다사진 글이면 data/photo-titles.json 에 사진별 작품 코드를 지정 (""=제외, NONE=덱 아님):');
  for (const r of held) console.log(`  ${r.id} @${r.authorHandle} · 사진 ${r.media}장 · 검수 작품 ${r.review?.title || '-'}`);
}
