---
name: ws-deck-update
description: ws-deck.vercel.app(바이스슈발츠 대회 덱 레시피 사이트)의 덱을 최신으로 갱신한다. ego-browser로 X(트위터)를 검색해 새 대회 글을 수집하고, 사진을 에이전트 2중 검수한 뒤 inbox를 push해 accumulate 워크플로로 사이트에 올린다. "덱 레시피 갱신", "덱 최신화", "새 대회 덱 수집", "ws-deck 업데이트" 요청에 사용.
---

# ws-deck 덱 갱신 (수집 → 검수 → 게시 → 확인)

저장소 `D:\AI_Procect\ws_auto\ws_deckrecipe` = GitHub `diashining41/WS_Deck` (Next.js + Neon + R2 + Vercel).
클라우드의 X 수집(API/nitter)은 죽었으므로 **사용자 PC의 로그인된 ego-browser**가 발견을 맡고, 나머지는 push된 inbox를 GitHub Actions(`accumulate`)가 처리한다.

## 사용자 선호 (반드시 지킬 것)
- **승인 요청 없이 알아서 진행**한다 (push, 워크플로 dispatch, 에이전트 실행). 끝나면 한 일을 보고만 한다.
- **사진은 한 장씩 엄격하게** 본다. 레시피 = 덱 ~50장이 전부 보이고 읽히는 사진. 일부 카드만/인물 얼굴·몸/대진표/증서/판매·매입/로제·블라우·타 TCG는 제외. 애매하면 거른다.
- 에이전트를 많이 띄우기 전에 **주간 한도 영향**을 가늠해 알린다 (이미지 읽는 에이전트 ≈ $0.7~7/개, Opus 정가 상한 기준. 주간 기준선 ≈ $1.5K).
- 한 에이전트가 같은 이미지를 반복해서 읽으면 비용이 폭발한다. "이미지는 한 번만 연다 + Read 횟수 상한"을 프롬프트에 항상 넣는다.

## 0. 사전 점검
```bash
cd D:/AI_Procect/ws_auto/ws_deckrecipe
git pull --rebase origin main          # 봇 커밋(accumulate)이 먼저 들어와 있다
gh workflow list --all -R diashining41/WS_Deck   # accumulate 가 active 여야 함 (60일 무활동이면 자동 비활성화됨 → gh workflow enable)
ls .data/discovered/*.meta.json         # 마지막으로 끝난 수집 구간 확인
```
- 마지막 수집 구간의 `until`(JST 0시)이 이번 구간의 `since`다. (예: 마지막이 `2026-12-13_2026-12-15` → 다음 since = `2026-12-15`)
- `ego-browser skill` 을 먼저 실행해 최신 사용법을 읽는다 (버전별로 다름). X에 로그인돼 있어야 한다 (@diashining41).

## 1. 발견 (ego-browser)
1. 가장 최근 `.data/discovered/job-<NN>.json` 을 복사해 번호와 날짜만 바꾼다 (`ls .data/discovered/job-*.json`; 지금까지 job-13 이 마지막). **since/until 은 JST 달력일, until 은 마지막 날의 다음날** (오늘 포함하려면 내일 날짜). `.data/` 는 gitignore 라 job 파일이 없으면 위 기록의 `groups`/`kw`/`nets` 를 새로 구성해야 한다 (가게 계정 목록은 `job-12.json` 이 원본).
   ```bash
   node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(".data/discovered/job-13.json","utf8"));
   j.since="YYYY-MM-DD";j.until="YYYY-MM-DD";j.deadlineMin=40;
   fs.writeFileSync(".data/discovered/job-14.json",JSON.stringify(j))'
   ```
   job 은 `groups`(가게·계정 ≤15개씩 묶음 `from:` 쿼리) + `kw`(해시태그형 WS 키워드) + `nets`(키워드 그물) 로 이뤄진다. 새 가게 계정을 알게 되면 마지막 group 에 추가한다 (쿼리는 512자 제한).
2. 실행 — **백그라운드**로 돌리고 끝나면 알림이 온다:
   ```bash
   ego-browser nodejs -e "globalThis.WS_JOB='job-14.json'; await import('file:///D:/AI_Procect/ws_auto/ws_deckrecipe/scripts/browser/discover-x.mjs')" 2>&1 | tee .data/discovered/run-14.log
   ```
   (`run_in_background: true`, timeout 길게.) 스크립트는 스크롤 간격을 지터링하고 쿼리 사이·5쿼리마다 랜덤 대기를 넣어 속도를 늦추며, 한 세션에 쿼리 **최대 8개**(`job.maxQueriesPerRun`로 조절 가능)만 처리하고 `SESSION LIMIT`으로 스스로 끝낸다 — 그룹 26~27개짜리 job 하나를 쉬지 않고 한 번에 긁는 모양이 X 자동화 탐지가 걸리는 전형적인 패턴이라, 여러 세션에 나눠 진행하는 게 기본값이다. `SESSION LIMIT`이 뜨면 바로 이어서 재실행하지 말고 **실제로 시간 간격(30분+, 가능하면 하루 중 다른 시간대)을 두고** 같은 명령을 다시 실행한다. 도중 rate limit(429)이면 스크립트가 알아서 `x-rate-limit-reset`까지 대기한다 (~13분). 끊기면 같은 명령을 다시 실행하면 이어간다 (state 파일).
3. 완료 판정: `.data/discovered/<since>_<until>.meta.json` 이 생기고 로그에 `COMPLETE`. `SESSION LIMIT`/`PAUSED` 면 간격을 두고 재실행.
4. 끝나면 ego-browser 공간을 정리한다:
   ```bash
   ego-browser nodejs <<'EOF'
   const task = await useTaskSpace("ws-deck X backlog");
   await task.finish({ keep: [] });
   EOF
   ```
5. 시간 경계는 반드시 `since_time:/until_time:`(unix 초) — 스크립트가 이미 그렇게 한다. 키워드만 검색하면 가게 글 대부분을 놓친다 (account 기반 + 해시태그형 키워드가 recall 42/43).

## 2. 패킹 + 검수 자료 준비
```bash
npm run discover:pack                                         # raw → data/discovered/inbox/<key>.json (WS 게이트+프리필터)
npx tsx scripts/review/prepare-date-review.ts <key>           # 글 본문/이미지를 받아 .data/review/<key>/ 에 배치
```
- `discover:pack` 은 `.data/discovered/` 에 있는 **아직 패킹 안 된 raw 전부**를 패킹한다. 끝난 구간의 raw 는 처리 후 `.data/discovered/archive/` 로 옮겨 두고, 패킹 뒤 `data/discovered/inbox/` 에 **이번 key 외 파일이 있으면 미검수 파일이므로 지운다** (커밋할 때도 `git add data/discovered/inbox/<key>.json` 처럼 파일을 지정; `git add -A` 금지 — 미검수 글이 그대로 적재된다).
- `<key>` = `<since>_<until>` (예: `2026-12-13_2026-12-15`). 출력의 `args.json` 이 청크 목록이다.
- 이미 `data/discovered/done` 에 있는 글은 건너뛰고, **사진이 없는 글은 에이전트 없이 NOT_DECK** 처리된다 (collate 에서 탈락).
- 이미지는 X `name=large`, DECK LOG 링크는 `deckimages/<코드>.png` 로 받는다.

## 3. 검수 — 조사(investigator) + 레드팀, 둘 다 DECK 여야 통과
기준과 프롬프트 원본은 `scripts/review/ws-deck-date-review.workflow.js` (CRITERIA / files / invPrompt / redPrompt). 여기가 단일 출처이므로 에이전트에게 그 파일의 해당 줄을 읽고 그대로 따르라고 지시한다.

**실행 방법**
- 사용자가 멀티에이전트(워크플로)를 명시적으로 허용한 경우에만 `Workflow` 도구로 이 스크립트를 쓴다 (`args` = `args.json`).
- 그렇지 않으면 **Agent 도구**로 청크당 에이전트를 병렬 실행한다 (`subagent_type: general-purpose`, `model: sonnet`).
  1. 조사 N개 (청크마다) → 각자 `<work>/<date>/inv-<part>.json` = `{"verdicts":[{id,verdict,title,decks,reason}]}` 를 Write.
  2. 조사가 **모두 끝난 뒤** 레드팀 N개 → `<work>/<date>/red-<part>.json` = `{"final":[{id,verdict,title,decks,changed,reason}]}`. 레드팀 프롬프트에는 해당 조사의 verdicts 를 넘기되 "직접 이미지를 다시 열어 반박하라" 고 지시한다.
  3. 각 프롬프트에 "이미지는 파일당 정확히 1번만 Read, 총 Read ≤ 4×n, 모든 id 에 verdict 1개" 를 넣는다.
- 에이전트 전/후로 사용량을 한 줄로 알린다 (에이전트 수, 예상 상한).
- 조사 N개를 **한 메시지에 병렬로** 띄운다. 조사가 끝난 청크부터 바로 그 레드팀을 띄워도 된다 (파이프라인). 결과 파일이 N개 생겼는지는 Monitor(until 루프)로 기다린다 — foreground `sleep` 은 막혀 있다.
- 실측(2026-12-14, 2일 구간): 후보 151건 → 사진 있는 134건(이미지 208장) → 청크 6개 → 에이전트 12개(조사 6 + 레드팀 6, sonnet), 약 2분/개, 에이전트당 토큰 ≈ 14~19만. 레드팀이 뒤집은 판정은 134건 중 1건뿐이었다.
- 레드팀이 UNSURE→NOT_DECK 으로 내리는 흔한 사유: 카드 사진에 **실존 인물 얼굴**이 인쇄된 카드가 같이 찍힘, 판매(가격표) 글, 일부 스택이 가려짐. 이 기준은 이전 엄격 검수(얼굴·인물 사진 제외)와 일치하므로 뒤집지 않는다.
- DECK LOG 코드가 EN 코드인데 JP 호스트에서 받으면 **다른 게임의 덱 이미지**가 내려온다 (실제 사례: `5F755` → 스타워즈 덱). 이런 글은 UNSURE 로 남아 게시에서 빠진다. 필요하면 EN DECK LOG 를 직접 렌더해서 따로 처리.

**집계**
```bash
node scripts/review/collate-date-review.cjs <key>
```
→ `inbox/<key>.json` 에서 **조사·레드팀 둘 다 DECK 인 글만** 남기고 `review:{verdict,title,decks,reason}` 를 붙인다. 원본은 `.data/review/<key>/inbox.packed.json` 에 보존돼 재실행 가능. 결과 요약(조사/레드팀 불일치 수 등)을 확인한다.

## 4. 게시 (push → accumulate)
```bash
git add data/discovered/inbox/<key>.json
git commit -m "discover: <since>~<until> 새 대회 덱 <N>건 (검수 통과)"
git push origin main
```
- `data/discovered/inbox/**` push 가 `accumulate` 를 자동으로 트리거한다 (ingest → 이미지 수집/분류 → 스냅샷 → R2 → Vercel).
- 진행: `gh run list -R diashining41/WS_Deck -w accumulate -L 3`, 끝날 때까지 `gh run watch <id> -R diashining41/WS_Deck --exit-status` (백그라운드).
- **`backfill:images` 단계 도중에 run 을 cancel 하지 말 것** (R2 에 없는 이미지 행이 남는다 — 복구는 `repair_missing_images=true`).
- 이미 queued 된 run 이 있으면 push 한 sha 기준으로 돌아 `snapshot.meta.json` rebase 충돌이 날 수 있다 (데이터는 이미 올라간 상태, 영수증만 빠짐).
- 새 작품이 마스터에 없어 보류되면: `gh workflow run accumulate -R diashining41/WS_Deck -f refresh_titles=true -f limit=1500 -f climax_limit=1 -f naver_pages=4`.

## 5. 확인 + 보정
```bash
git pull --rebase origin main          # 봇이 inbox → done 으로 옮기고 snapshot.meta.json 을 갱신해 둔다
node scripts/fetch-snapshot.mjs        # 최신 스냅샷 → src/generated/data.json
node scripts/review/verify-published.cjs <key>
```
- `snapshot.meta.json` 의 `decks/posts/images` 증가량이 로그의 "게시 N" 합과 맞는지 본다. (실측: 글 34건 → 게시 32건 · 37덱, 보류 2건; 스냅샷 14,414 → 14,451)
- 출력은 `사이트 작품코드 | 검수 작품명 | 글 id` 표다. **어긋난 줄을 사진과 본문으로 직접 확인**한다. 검수 에이전트도 틀리니(anemoi→Summer Pockets, BRD→NIKKE), 한쪽 값을 일괄로 믿고 뒤집지 않는다.
  - 오배치 → `data/title-overrides.json` 에 `{tweetId, titles:[코드], why}` 추가. (실측: 우승 코멘트 「フリーレンを倒しました」의 프리렌을 우승 덱으로 읽어 SFN 에 올라간 글 → MJS 로 교정)
  - 보류(다사진 글) → `data/photo-titles.json` 에 `{id, photos:[코드|""|"NONE", …]}` 추가 (사진 순서대로; `""`=제외, `NONE`=덱 아님). 백필이 보류 덱과 저장된 이미지를 비우고 다시 받아 게시한다.
  - 둘 다 push 만으로는 워크플로가 안 돈다 → 수동 dispatch (**`apply_overrides=true` 필수**, 오버라이드는 백필 뒤에 적용됨):
    ```bash
    gh workflow run accumulate -R diashining41/WS_Deck -f apply_overrides=true -f limit=400 -f climax_limit=1 -f naver_pages=4
    gh run watch <id> -R diashining41/WS_Deck --exit-status        # 백그라운드로
    ```
    (클라이맥스는 화면에서 숨겨져 있고 판독 효율이 낮아 `climax_limit=1`.)
- 이미지 다운로드 실패 2건(`decklog.bushiroad.com/... HTTP 403`)은 EN DECK LOG 호스트 버그로 매번 뜨는 기존 문제다 — 새로 생긴 실패가 아니면 무시.
- 사이트(https://ws-deck.vercel.app) 에서 새 덱이 보이는지, 깨진 이미지가 없는지 본다. (`npx tsx scripts/deploy-status.ts` 로 Vercel 배포 상태)

## 6. 마무리 보고
수집 건수 → 프리필터 후보 → 검수 통과(DECK) → 게시된 덱/보류 수, 사용한 에이전트 수, 남은 일(보류 글 등)을 짧게 보고한다. 메모리(`ws-deck-source-and-x-outage`)에 **마지막 수집 구간과 결과**를 갱신한다.

## 7. 희귀 작품 재검수 (월 1회 권장)
2026-12-22 감사에서 **덱 10개 이하 작품의 ~8%(224건 중 18건)가 작품 오분류** 상태였음이 드러났다 — 전부 `ws-deck-date-review.workflow.js` 투자+레드팀의 title 추정 1회뿐, 레드팀의 "뒤집기" 임무가 DECK/NOT_DECK 판정에만 걸려 있어 title 자체는 아무도 재검증하지 않은 채 쌓인 것. 그 프롬프트는 고쳤지만(TITLE TRAP 안내 + 레드팀이 title도 반박하도록), 이미 쌓여 있던 오류와 앞으로도 생길 소량의 새 오류는 주기적 재검수로만 잡힌다.
```bash
npx tsx scripts/audit-rare-titles.ts        # 덱 ≤15개 작품 전부 → .data/title-verify-rare/ 에 배치 생성
```
출력된 `args.batches` 를 그대로 `Workflow({ name: 'ws-title-verify', args: { batches } })` 에 넘긴다 (멀티에이전트이므로 사용자가 허용한 경우에만 — 1번 섹션의 조사+레드팀 과정과 동일하게 Agent 도구로 대체 가능). `verdict:"WRONG"` 로 나온 건을 사진으로 한 번 더 확인한 뒤 `data/deck-titles.json`(교정) 또는 `data/deck-rejections.json`(타 게임)에 추가 → push → `gh workflow run accumulate -f apply_overrides=true`. `RARE_CEILING` 환경변수로 범위 조절 가능(기본 15).

## 알려진 함정
- `until:YYYY-MM-DD_HH:MM:SS_UTC` 형식은 조용히 잘못 파싱된다 → 항상 `since_time/until_time`.
- SearchTimeline 은 페이지당 20건, 15분당 ~50요청. 세션 분산(쿼리당 최대 8개 + 쿼리 사이 지터 대기) 적용 후에는 2일 구간(쿼리 ~27개) 기준 세션 3~4번으로 나뉘는 게 정상이다 — 한 번에 다 끝나지 않는다고 에러는 아니다.
- 멀티 덱 글은 리뷰 title 이 첫 작품만 적는 경우가 많다 — 글 본문 순서(優勝/準優勝/先鋒…)와 사진별 카드로 판단.
- 에이전트가 anemoi(ANM) 를 Summer Pockets 로, BRD 를 NIKKE 로 읽는 오류가 반복됐다 — 작품 판정은 사진 + 본문을 함께 본다.
- **플레이매트 함정**: 덱 사진의 배경 플레이매트는 장식일 뿐 그 위 카드와 다른 작품인 경우가 흔하다(실제 사례: SAO 매트 위 超かぐや姫 카드, 소녀전선 매트 위 걸즈&판처 카드). title 판정은 반드시 카드 자체(캐릭터명·카드 하단 코드 프리픽스)로, 매트는 증거로 치지 않는다.
- 로컬에서 DB 가 필요한 스크립트(`ingest`, `backfill` 등)는 `DATABASE_URL` 이 없다 → 로컬 E2E 는 `DATABASE_URL`/`R2_*` 를 비우고 `PGLITE_DIR=.data/pg-test` 사용. `.env` 파일을 grep 하지 말 것.
- `decklogImageUrl()` 은 항상 JP 호스트라 EN DECK LOG(403) 은 못 받는다 (알려진 버그).
