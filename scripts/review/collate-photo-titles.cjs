// 사진별 작품 판정 저널 -> 확정/보류 분류 -> data/photo-titles.json
//   node .data/collate-photo-titles.cjs <runDir> [--write]
const fs = require('fs');
const runDir = process.argv[2];
const L = fs.readFileSync(runDir + '/journal.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const label = new Map(L.filter((x) => x.type === 'started').map((x) => [x.agentId, x.label]));
const inv = new Map(), red = new Map();
for (const r of L.filter((x) => x.type === 'result')) {
  const lb = label.get(r.agentId) || '';
  const m = lb.startsWith('조사') ? inv : lb.startsWith('레드팀') ? red : null;
  if (!m) continue;
  for (const it of (r.result && r.result.items) || []) m.set(it.key, it);
}
const posts = JSON.parse(fs.readFileSync('.data/screen/photo-posts.json', 'utf8'));
const valid = new Set(JSON.parse(fs.readFileSync('.data/all-titles.json', 'utf8')).map((t) => t.code.toUpperCase()));
const snap = JSON.parse(fs.readFileSync('.data/snapshot-run8.json', 'utf8'));
const inDb = new Set(snap.titles.map((t) => t.code.toUpperCase())); // 덱이 있는 작품(확실히 DB에 있는 코드)

const decided = {};   // key -> {kind:'CODE'|'DUP', code, dupOf}
const hold = [];      // 확정 못 한 사진
for (const p of posts) for (const ph of p.photos) {
  const key = p.postId + '|' + ph.n;
  const a = inv.get(key), b = red.get(key);
  if (!a || !b) { hold.push({ key, why: '결과 없음', p, ph }); continue; }
  if (a.verdict === 'CODE' && b.verdict === 'CODE' && a.code.toUpperCase() === b.code.toUpperCase() && valid.has(a.code.toUpperCase())) decided[key] = { kind: 'CODE', code: a.code.toUpperCase() };
  else if (a.verdict === 'DUP' && b.verdict === 'DUP' && a.dupOf === b.dupOf && a.dupOf > 0) decided[key] = { kind: 'DUP', dupOf: a.dupOf };
  else hold.push({ key, why: `조사 ${a.verdict}:${a.code || a.dupOf} · 레드 ${b.verdict}:${b.code || b.dupOf}`, ev: String(b.evidence || a.evidence).slice(0, 110), p, ph });
}
// DUP의 원본이 확정되지 않았으면 DUP도 보류
for (const [k, d] of Object.entries(decided)) {
  if (d.kind !== 'DUP') continue;
  const [pid] = k.split('|');
  const target = decided[pid + '|' + d.dupOf];
  if (!target || target.kind !== 'CODE') { delete decided[k]; const p = posts.find((x) => x.postId === pid); hold.push({ key: k, why: 'DUP 원본이 미확정', p, ph: p.photos.find((x) => x.n === Number(k.split('|')[1])) }); }
}
const out = [];
let nCode = 0, nDup = 0;
const unknownInDb = new Set();
for (const p of posts) {
  const arr = Array.from({ length: p.totalPhotos }, () => '');
  let any = false;
  for (const ph of p.photos) {
    const d = decided[p.postId + '|' + ph.n];
    if (d && d.kind === 'CODE') { arr[ph.n - 1] = d.code; any = true; nCode++; if (!inDb.has(d.code)) unknownInDb.add(d.code); }
    if (d && d.kind === 'DUP') nDup++;
  }
  if (any) out.push({ id: p.postId, photos: arr });
}
console.log(`확정 ${nCode}장(덱) · 중복으로 뺌 ${nDup}장 · 보류 ${hold.length}장 · 올릴 글 ${out.length}/${posts.length}`);
console.log('덱이 아직 없는 작품 코드(DB에 있는지 확인 필요):', [...unknownInDb].join(',') || '없음');
const dist = {};
for (const o of out) for (const c of o.photos) if (c) dist[c] = (dist[c] || 0) + 1;
console.log('작품 분포:', Object.entries(dist).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + ':' + v).join(' '));
for (const h of hold) console.log('  보류 ' + h.key + ' | ' + h.why + ' | 추정 ' + (h.ph.sugg || '-') + ' | ' + (h.ev || '') + ' | ' + h.p.url.replace('https://x.com/', ''));
if (process.argv.includes('--write')) {
  fs.writeFileSync('data/photo-titles.json', JSON.stringify(out) + '\n');
  fs.writeFileSync('.data/photo-hold.json', JSON.stringify(hold.map((h) => ({ key: h.key, why: h.why, ev: h.ev, sugg: h.ph.sugg, file: h.ph.file, url: h.p.url, text: h.p.text, reviewTitle: h.p.reviewTitle })), null, 1));
  console.log('written data/photo-titles.json');
}
