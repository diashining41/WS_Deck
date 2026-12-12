// 엄격 검수 저널 -> 사진별 최종 판정
//   node .data/collate-screen.cjs <runDir> <out.json>
const fs = require('fs');
const runDir = process.argv[2];
const out = process.argv[3] || '.data/screen/results.json';
const L = fs.readFileSync(runDir + '/journal.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const label = new Map(L.filter((x) => x.type === 'started').map((x) => [x.agentId, x.label]));
const inv = new Map(), red = new Map();
let gotInv = 0, gotRed = 0;
for (const r of L.filter((x) => x.type === 'result')) {
  const lb = label.get(r.agentId) || '';
  const items = (r.result && r.result.items) || [];
  const m = lb.startsWith('조사') ? inv : lb.startsWith('레드팀') ? red : null;
  if (!m) continue;
  lb.startsWith('조사') ? gotInv++ : gotRed++;
  for (const it of items) m.set(it.key, it);
}
const keys = new Set([...inv.keys(), ...red.keys()]);
const res = {};
const stat = { total: 0, recipe: 0, excluded: 0, disputed: 0, onlyInv: 0, onlyRed: 0 };
for (const k of keys) {
  const a = inv.get(k), b = red.get(k);
  let final, dispute = false;
  if (a && b) {
    final = a.verdict === 'RECIPE' && b.verdict === 'RECIPE' ? 'RECIPE' : 'EXCLUDE';
    dispute = a.verdict !== b.verdict;
  } else if (a) { final = 'EXCLUDE'; stat.onlyInv++; } // 레드팀 결과가 없으면 통과시키지 않는다
  else { final = 'EXCLUDE'; stat.onlyRed++; }
  const why = final === 'RECIPE' ? 'NONE' : (b && b.verdict === 'EXCLUDE' ? b.why : a && a.verdict === 'EXCLUDE' ? a.why : 'UNREADABLE');
  res[k] = { final, dispute, why, inv: a || null, red: b || null };
  stat.total++;
  if (final === 'RECIPE') stat.recipe++; else stat.excluded++;
  if (dispute) stat.disputed++;
}
fs.writeFileSync(out, JSON.stringify(res));
console.log('조사 에이전트 결과', gotInv, '· 레드팀 결과', gotRed);
console.log(JSON.stringify(stat));
const why = {};
for (const v of Object.values(res)) if (v.final === 'EXCLUDE') why[v.why] = (why[v.why] || 0) + 1;
console.log('제외 사유', JSON.stringify(why));
