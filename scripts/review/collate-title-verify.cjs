// 작품 검증 저널 -> 덱별 최종 판정 -> data/deck-titles.json
//   node .data/collate-title-verify.cjs <runDir> [--write]
const fs = require('fs');
const runDir = process.argv[2];
const L = fs.readFileSync(runDir + '/journal.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const label = new Map(L.filter((x) => x.type === 'started').map((x) => [x.agentId, x.label]));
const inv = new Map(), red = new Map();
for (const r of L.filter((x) => x.type === 'result')) {
  const lb = label.get(r.agentId) || '';
  const m = lb.startsWith('조사') ? inv : lb.startsWith('레드팀') ? red : null;
  if (!m) continue;
  for (const it of (r.result && r.result.items) || []) m.set(it.deckId, it);
}
const input = JSON.parse(fs.readFileSync('.data/title-verify-input.json', 'utf8'));
const siteOf = new Map();
for (const p of input) for (const d of p.decks) siteOf.set(d.deckId, { ...d, url: p.url });
const valid = new Set(JSON.parse(fs.readFileSync('.data/all-titles.json', 'utf8')).map((t) => t.code.toUpperCase()));
const fix = [], dispute = [], stat = { total: 0, siteOk: 0, unsure: 0, missing: 0 };
for (const [id, s] of siteOf) {
  stat.total++;
  const a = inv.get(id), b = red.get(id);
  if (!a || !b) { stat.missing++; continue; }
  const aw = a.verdict === 'WRONG', bw = b.verdict === 'WRONG';
  if (aw && bw && a.code && a.code.toUpperCase() === b.code.toUpperCase() && valid.has(a.code.toUpperCase()) && a.code.toUpperCase() !== s.siteCode.toUpperCase()) {
    fix.push({ deckId: id, code: a.code, why: ('엄격 검수 에이전트+레드팀 사진 확인: ' + s.siteCode + '→' + a.code + ' · ' + String(b.evidence || a.evidence)).slice(0, 140), url: s.url, from: s.siteCode });
  } else if (aw || bw) {
    dispute.push({ deckId: id, site: s.siteCode, url: s.url, inv: a.verdict + ':' + a.code + ' (' + a.confidence + ')', red: b.verdict + ':' + b.code + ' (' + b.confidence + ')', ev: String(b.evidence).slice(0, 90) });
  } else if (a.verdict === 'UNSURE' || b.verdict === 'UNSURE') stat.unsure++;
  else stat.siteOk++;
}
console.log(JSON.stringify(stat), '· 정정 확정', fix.length, '· 의견이 갈림', dispute.length);
for (const f of fix) console.log('  FIX ' + f.deckId.slice(0, 8) + ' ' + f.from + '→' + f.code + ' | ' + f.url.replace('https://x.com/i/status/', '') + ' | ' + f.why.slice(26, 100));
for (const d of dispute) console.log('  ??? ' + d.deckId.slice(0, 8) + ' site ' + d.site + ' | 조사 ' + d.inv + ' | 레드 ' + d.red + ' | ' + d.ev);
if (process.argv.includes('--write')) {
  fs.writeFileSync('data/deck-titles.json', JSON.stringify(fix.map(({ deckId, code, why }) => ({ deckId, code, why })), null, 1) + '\n');
  fs.writeFileSync('.data/title-verify-dispute.json', JSON.stringify(dispute, null, 1));
  console.log('written data/deck-titles.json');
}
