// 날짜별 검수(조사 + 레드팀) 결과 -> inbox 파일에 review 를 붙여 DECK 두 번 통과한 글만 남긴다.
//   node scripts/review/collate-date-review.cjs <key>        key = 2026-12-13_2026-12-15
// 입력: .data/review/<key>/<date>/inv-<part>.json  { verdicts: [...] }   (조사)
//       .data/review/<key>/<date>/red-<part>.json  { final: [...] }      (레드팀)
// 조사/레드팀 어느 한쪽이라도 DECK 가 아니거나 레드팀 결과가 없으면 통과시키지 않는다.
const fs = require('fs');
const path = require('path');

const key = process.argv[2];
if (!key) {
  console.error('usage: node scripts/review/collate-date-review.cjs <since>_<until>');
  process.exit(1);
}
const work = path.join('.data/review', key);
const inboxFile = `data/discovered/inbox/${key}.json`;
// prepare-date-review keeps the untouched packed file, so collating can be re-run after a fix.
const packed = path.join(work, 'inbox.packed.json');
const file = JSON.parse(fs.readFileSync(fs.existsSync(packed) ? packed : inboxFile, 'utf8'));

const inv = new Map();
const red = new Map();
let gotInv = 0;
let gotRed = 0;
for (const date of fs.readdirSync(work).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) {
  for (const f of fs.readdirSync(path.join(work, date))) {
    const read = () => JSON.parse(fs.readFileSync(path.join(work, date, f), 'utf8'));
    if (/^inv-\d+\.json$/.test(f)) {
      gotInv++;
      for (const v of read().verdicts || []) inv.set(String(v.id), v);
    } else if (/^red-\d+\.json$/.test(f)) {
      gotRed++;
      for (const v of read().final || []) red.set(String(v.id), v);
    }
  }
}

const kept = [];
const stat = { candidates: file.refs.length, deck: 0, notDeck: 0, noRed: 0, unreviewed: 0, disputed: 0 };
const dist = {};
for (const ref of file.refs) {
  const a = inv.get(String(ref.id));
  const b = red.get(String(ref.id));
  if (!a && !b) {
    stat.unreviewed++; // 이미 적재된 글(검수 제외)이거나 검수 누락
    continue;
  }
  if (!b) {
    stat.noRed++;
    continue;
  }
  if (a && a.verdict !== b.verdict) stat.disputed++;
  if (a && a.verdict === 'DECK' && b.verdict === 'DECK') {
    stat.deck++;
    kept.push({
      ...ref,
      review: {
        verdict: 'DECK',
        title: (b.title || a.title || '').trim(),
        decks: Number(b.decks) || Number(a.decks) || 1,
        reason: b.reason || a.reason || '',
        changedByRedTeam: !!b.changed,
      },
    });
  } else {
    stat.notDeck++;
    dist[b.verdict] = (dist[b.verdict] || 0) + 1;
  }
}

fs.writeFileSync(inboxFile, JSON.stringify({ ...file, refs: kept }) + '\n');
console.log(`조사 결과 파일 ${gotInv}개 · 레드팀 결과 파일 ${gotRed}개`);
console.log(JSON.stringify(stat));
console.log('덱 아님 사유(레드팀 최종)', JSON.stringify(dist));
console.log(`→ ${inboxFile}: DECK 두 번 통과 ${kept.length}건만 남김`);
