/**
 * Browser discovery: X search through the owner's logged-in ego-browser.
 *
 * The cloud job can't discover anymore (nitter dead, X API credits depleted), but
 * a logged-in browser can still run X search. This captures X's own
 * SearchTimeline GraphQL responses while the UI scrolls, so we never forge
 * headers or transaction ids ourselves.
 *
 * Measured against known deck posts already on the site (2026-09-13..20):
 *   - keyword search alone ("ヴァイス 優勝", big OR groups): 1–12 of 47 — X's
 *     keyword index silently drops most shop posts;
 *   - from: groups + PLAIN WS words (ヴァイスシュヴァルツ, WS …): 27/47 — X
 *     indexes a hashtag apart from the word, and most shops only write the tag;
 *   - from: groups + the HASHTAG forms too (job.kw): 42/43. The one miss glued
 *     the name onto the next word (ヴァイスシュバルツショップ大会);
 *   - from: groups with no keyword: complete, but ~6 tweets/account/day of
 *     other-game chatter — 25x the requests.
 * So discovery is account-based + hashtag-aware kw, and the WS gate + prefilter
 * run locally (discover-pack.ts). Keyword "nets" are a secondary pass that only
 * exists to surface shops not yet in the account list.
 *
 * X caps a raw query at 512 chars (≈15 from: handles next to the kw) and pages
 * at 20 tweets no matter what `count` the request asks for (tested: 100 → 20).
 * The binding limit is 50 SearchTimeline requests / 15 min per account.
 *
 * Run (resumable — rerun the same job until it prints COMPLETE):
 *   ego-browser nodejs -e "await import('file:///D:/AI_Procect/ws_auto/ws_deckrecipe/scripts/browser/discover-x.mjs')"
 * Job: .data/discovered/job.json
 *   { since, until, groups: string[][], kw?: string, nets?: string[], deadlineMin?, maxQueriesPerRun? }
 * Out: .data/discovered/raw-<since>_<until>.jsonl  (+ .state.json, .meta.json when complete)
 * Then: npm run discover:pack → git push data/discovered/inbox
 *
 * Pacing: scroll waits are jittered (not a fixed interval) and each query is
 * followed by a randomized gap, with a longer break every 5th query. A run
 * also stops itself after `maxQueriesPerRun` queries (default 8) and ends the
 * task-space session cleanly — one continuous unbroken sweep through every
 * group/net back to back is exactly the shape that trips X's automation
 * checks, so a job this size (~27 queries) is meant to finish across several
 * separate reruns spread over real time (ideally 30min+ apart, across the
 * day), not one long sitting. Rerun the same command to pick up where it left
 * off; override `maxQueriesPerRun` in the job file for a different split.
 */
const fs = await import('node:fs');

const ROOT = 'D:/AI_Procect/ws_auto/ws_deckrecipe/.data/discovered/';
const SPACE = 'ws-deck X backlog';

// A driver can point at another job file: -e "globalThis.WS_JOB='job-<window>.json'; await import(...)"
const job = JSON.parse(fs.readFileSync(ROOT + (globalThis.WS_JOB ?? 'job.json'), 'utf8'));
const key = `${job.since}_${job.until}`;
const RAW = ROOT + `raw-${key}.jsonl`;
const STATE = ROOT + `raw-${key}.state.json`;
const META = ROOT + `${key}.meta.json`;
const deadline = Date.now() + (job.deadlineMin ?? 110) * 60_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (s) => console.log(new Date().toISOString().slice(11, 19), s);
const jitter = (min, max) => min + Math.random() * (max - min);
/** Scroll-wait: jittered, with an occasional longer "reading" pause. */
const humanPause = () => sleep(jitter(900, 2200) + (Math.random() < 0.15 ? jitter(1500, 4000) : 0));

/* ------------------------------------------------------------- page hook */

const HOOK = `(() => {
  if (window.__wsHook) return; window.__wsHook = true;
  window.__cap = [];
  const keep = (status, reset, remaining, text) => window.__cap.push(JSON.stringify({ status, reset, remaining, text }));
  const of = window.fetch;
  window.fetch = async function (input, init) {
    const u = typeof input === 'string' ? input : input && input.url;
    const r = await of.call(this, input, init);
    if (/SearchTimeline/.test(u || '')) r.clone().text().then((t) => keep(r.status, r.headers.get('x-rate-limit-reset'), r.headers.get('x-rate-limit-remaining'), t)).catch(() => {});
    return r;
  };
  const oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u, ...rest) {
    this.__ws = /SearchTimeline/.test(u);
    return oo.call(this, m, u, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...a) {
    if (this.__ws) this.addEventListener('load', () => keep(this.status, this.getResponseHeader('x-rate-limit-reset'), this.getResponseHeader('x-rate-limit-remaining'), this.responseText));
    return os.apply(this, a);
  };
})();`;

const drain = (page) =>
  page.evaluate(() => {
    const out = (window.__cap || []).slice();
    if (window.__cap) window.__cap.length = 0;
    return out;
  });

/* ---------------------------------------------------------------- parsing */

function unwrap(r) {
  if (!r) return null;
  if (r.__typename === 'TweetWithVisibilityResults') return r.tweet;
  if (r.__typename === 'Tweet') return r;
  return r.tweet ?? null;
}

function toRef(t) {
  const lg = t?.legacy;
  if (!lg?.id_str) return null;
  const u = t.core?.user_results?.result;
  const handle = u?.core?.screen_name ?? u?.legacy?.screen_name ?? '';
  const note = t.note_tweet?.note_tweet_results?.result?.text;
  const media = (lg.extended_entities?.media ?? lg.entities?.media ?? []).length;
  return {
    id: lg.id_str,
    authorHandle: handle,
    text: (note || lg.full_text || '').trim(),
    createdAt: new Date(lg.created_at).toISOString(),
    url: `https://x.com/${handle}/status/${lg.id_str}`,
    media,
    isReply: !!lg.in_reply_to_status_id_str,
    isRetweet: !!lg.retweeted_status_result,
  };
}

function parseSearch(body) {
  let j;
  try {
    j = JSON.parse(body);
  } catch {
    return { refs: [], errors: 'json' };
  }
  const ins = j?.data?.search_by_raw_query?.search_timeline?.timeline?.instructions ?? [];
  const refs = [];
  const visit = (entry) => {
    const c = entry?.content;
    if (!c) return;
    const ic = c.itemContent;
    if (ic?.tweet_results) {
      const r = toRef(unwrap(ic.tweet_results.result));
      if (r) refs.push(r);
    }
    for (const it of c.items ?? []) {
      const r = toRef(unwrap(it?.item?.itemContent?.tweet_results?.result));
      if (r) refs.push(r);
    }
  };
  for (const i of ins) {
    for (const e of i.entries ?? []) visit(e);
    if (i.entry) visit(i.entry);
  }
  return { refs, errors: j?.errors };
}

const searchUrl = (q) => `https://x.com/search?q=${encodeURIComponent(q)}&src=typed_query&f=live`;

/* --------------------------------------------------------------- harvest */

/**
 * One search, scrolled until X stops returning tweets or the rate limit is
 * (nearly) spent. done=false + resetAt ⇒ sleep and resume with an earlier until.
 */
async function harvest(page, q, onRefs) {
  await drain(page);
  await page.goto(searchUrl(q));
  const seen = new Set();
  let requests = 0, emptyStreak = 0, stall = 0, error = null, resetAt = null, done = false, oldest = null;
  for (;;) {
    const got = await page
      .waitForFunction(() => (window.__cap || []).length > 0, undefined, { timeout: 15000 })
      .then(() => true)
      .catch(() => false);
    if (!got) {
      // An empty result shows a "No results" page with no further request.
      const empty = await page.evaluate(() => /No results for|結果はありません|검색 결과 없음/.test(document.body.innerText)).catch(() => false);
      if (empty) { done = true; break; }
      if (++stall >= 3) { error = 'stalled'; break; }
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      continue;
    }
    stall = 0;
    let stop = false;
    for (const raw of await drain(page)) {
      requests++;
      const w = JSON.parse(raw);
      const reset = w.reset ? Number(w.reset) * 1000 : null;
      if (w.status === 429) { resetAt = reset ?? Date.now() + 15 * 60_000; stop = true; continue; }
      if (w.status !== 200) { error = `HTTP ${w.status} ${String(w.text).slice(0, 160)}`; stop = true; continue; }
      const r = parseSearch(w.text);
      if (r.errors && !r.refs.length) { error = JSON.stringify(r.errors).slice(0, 300); stop = true; continue; }
      const fresh = r.refs.filter((t) => !seen.has(t.id));
      for (const t of fresh) {
        seen.add(t.id);
        if (!oldest || t.createdAt < oldest) oldest = t.createdAt;
      }
      if (fresh.length) onRefs(fresh);
      if (r.refs.length === 0) { done = true; stop = true; }
      emptyStreak = fresh.length === 0 ? emptyStreak + 1 : 0;
      if (emptyStreak >= 2) { done = true; stop = true; }
      if (w.remaining !== null && Number(w.remaining) <= 1) { resetAt = reset ?? Date.now() + 15 * 60_000; stop = true; }
    }
    if (stop) break;
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await humanPause();
  }
  return { n: seen.size, requests, done, resetAt, error, oldest };
}

/**
 * Time bounds are since_time:/until_time: (unix seconds), NOT since:/until:.
 * Measured: date-only until: overshoots by ~half a day (an unstated timezone), and
 * the until:YYYY-MM-DD_HH:MM:SS_UTC form is silently mis-parsed — a resume with it
 * skipped 9/19 13h–9/20 23h and lost 14 known deck posts. The epoch operators
 * return exactly the requested range. Job dates are JST calendar days, so one
 * window = whole JST days and the date agents never see a half-covered day.
 */
const jstEpoch = (ymd) => Math.floor(Date.parse(`${ymd}T00:00:00+09:00`) / 1000);
/** Resume at the oldest tweet seen (+1s overlap — dupes are dropped downstream). */
const untilStamp = (iso) => Math.floor(new Date(iso).getTime() / 1000) + 1;

/* ------------------------------------------------------------------- run */

const queries = [
  ...job.groups.map((g) => ({
    id: `g:${g.join(',')}`,
    base: `(${g.map((h) => `from:${h}`).join(' OR ')})${job.kw ? ` ${job.kw}` : ''}`,
  })),
  ...(job.nets ?? []).map((n) => ({ id: `n:${n}`, base: n })),
];
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
const saveState = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 1));

const list = await listTaskSpaces();
const entry = list.find((s) => s.name === SPACE);
const task = !entry
  ? await createTaskSpace(SPACE)
  : entry.ownership === 'user'
    ? await claimTaskSpace(SPACE)
    : entry.ownership === 'agentDelegatedToUser'
      ? await takeOverTaskSpace(SPACE)
      : await useTaskSpace(SPACE);
const page = task.page('p1');
await page.cdp('Page.enable');
await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: HOOK });

let totalReq = 0;
let pausedOut = false;
let sessionCapped = false;
let queriesThisRun = 0;
const maxQueriesPerRun = job.maxQueriesPerRun ?? 8;
for (const [qi, q] of queries.entries()) {
  const st = (state[q.id] ??= { until: jstEpoch(job.until), done: false, n: 0, req: 0 });
  if (st.done) continue;
  if (queriesThisRun >= maxQueriesPerRun) { sessionCapped = true; break; }
  if (queriesThisRun > 0) {
    const longBreak = queriesThisRun % 5 === 0;
    const gap = longBreak ? jitter(60_000, 150_000) : jitter(5_000, 14_000);
    log(`  … ${Math.round(gap / 1000)}s 대기${longBreak ? ' (휴식)' : ''}`);
    await sleep(gap);
  }
  queriesThisRun++;
  for (let attempt = 0; attempt < 80 && !st.done; attempt++) {
    const full = `${q.base} since_time:${jstEpoch(job.since)} until_time:${st.until}`;
    if (full.length > 512) throw new Error(`query too long (${full.length}): ${q.id}`);
    const r = await harvest(page, full, (refs) => {
      fs.appendFileSync(RAW, refs.map((t) => JSON.stringify({ ...t, q: q.id.slice(0, 2) })).join('\n') + '\n');
    });
    st.n += r.n;
    st.req += r.requests;
    totalReq += r.requests;
    if (r.done) st.done = true;
    else if (r.oldest) st.until = untilStamp(r.oldest);
    saveState();
    log(`[${qi + 1}/${queries.length}] ${q.id.slice(0, 60)} +${r.n} (${r.requests}req) ${r.done ? 'DONE' : `→ until ${st.until}`} ${r.error ?? ''}`);
    if (st.done) break;
    if (r.error && !r.resetAt) {
      if (r.error === 'stalled' && r.n > 0) continue; // scrolled out of content — resume below the oldest
      st.error = r.error;
      saveState();
      break;
    }
    if (r.resetAt) {
      if (r.resetAt > deadline) { pausedOut = true; break; }
      const wait = Math.max(0, r.resetAt - Date.now()) + 5000;
      log(`  ⏸ rate limit — ${Math.round(wait / 1000)}s 대기`);
      await sleep(wait);
    }
  }
  if (pausedOut) break;
}

const left = queries.filter((q) => !state[q.id]?.done);
if (!left.length) {
  fs.writeFileSync(META, JSON.stringify({ complete: true, finishedAt: new Date().toISOString(), queries: queries.length }));
  log(`COMPLETE — ${queries.length} queries, ${totalReq} requests this run`);
} else if (sessionCapped) {
  log(`SESSION LIMIT — ${queriesThisRun}/${maxQueriesPerRun} queries this session, ${left.length}/${queries.length} left overall. 세션 종료 — 간격을 두고(권장 30분+, 가능하면 시간대를 분산) 같은 명령으로 다시 실행하면 이어갑니다.`);
  await task.finish({ keep: [] });
} else {
  log(`PAUSED — ${left.length}/${queries.length} queries left (${left.filter((q) => state[q.id]?.error).length} errored). Rerun to resume.`);
}
