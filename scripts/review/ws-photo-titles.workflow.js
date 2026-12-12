export const meta = {
  name: 'ws-photo-titles',
  description: 'Per-photo 作品 decision for held tournament posts: investigator + red team (replaces the manual review-page step)',
  phases: [
    { title: 'Investigate', detail: 'one agent per batch of posts: decide the 作品 code of every passing deck photo' },
    { title: 'Red team', detail: 'one adversarial agent per batch: re-open the photos and try to overturn' },
  ],
}

const ITEM = {
  type: 'object',
  properties: {
    key: { type: 'string' },
    verdict: { type: 'string', enum: ['CODE', 'DUP', 'UNSURE'] },
    code: { type: 'string' },
    dupOf: { type: 'integer' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    evidence: { type: 'string' },
  },
  required: ['key', 'verdict', 'code', 'dupOf', 'confidence', 'evidence'],
}
const INV = { type: 'object', properties: { items: { type: 'array', items: ITEM } }, required: ['items'] }
const RED = {
  type: 'object',
  properties: { items: { type: 'array', items: { ...ITEM, properties: { ...ITEM.properties, changed: { type: 'boolean' } }, required: [...ITEM.required, 'changed'] } } },
  required: ['items'],
}

const BACKGROUND = `## What this is
ws-deck.vercel.app archives Weiß Schwarz tournament deck photos, one deck per photo, filed under a 作品 (title) code. These posts were reviewed as real tournament deck-recipe posts, but the site could not place their photos automatically: the text names several works (winner's, runner-ups', opponents'), or none, or a name the master did not know. Every photo you are given already passed a strict "complete deck, no person, not a bracket" screen. Your job: decide the 作品 code of EACH photo.

## Files (local; Read them)
- Batch file (JSON array of posts): {postId,url,handle,text,reviewTitle,reviewDecks,reviewReason,totalPhotos,photos:[{n,file,note,sugg}]}. "n" is the photo number inside the tweet (1-based; some numbers are missing because those photos were screened out). "file" is the absolute image path — open it with the Read tool. "sugg" is an earlier reader's GUESS of the code, not evidence. reviewTitle may list only the first of several works.
- D:\\AI_Procect\\ws_auto\\ws_deckrecipe\\.data\\all-titles.json — every valid code: [{code,name}]. Return codes ONLY from this list.
- Card lookup: D:\\AI_Procect\\ws_auto\\ws-auto-tools\\data\\all_cards.json is a 69MB JSON array of Japanese-edition cards {card_number, card_name, title_number, ...}. NEVER Read it whole. To identify a work from a legible card name use a targeted node one-liner, e.g.  node -e "const a=require('D:/AI_Procect/ws_auto/ws-auto-tools/data/all_cards.json');console.log(a.filter(c=>(c.card_name||'').includes('朱比華')).slice(0,5).map(c=>c.card_number+' '+c.card_name+' '+c.title_number).join('\\n'))"  The card_number prefix before "/" is the work code. At most one lookup per distinct work per batch.

## How to decide
Evidence, strongest first: (1) legible card names/art and card-number prefixes in the photo; (2) the post text — results usually list 優勝, 準優勝, 3位 … or 先鋒/中堅/大将 (trio) in photo order, but VERIFY with the cards; (3) the playmat is NOT evidence.
Verdicts per photo:
- CODE: you are confident of the work. code = the code from all-titles.json.
- DUP: this photo shows the SAME deck as another photo of the same post (same list in a different shot, a UTool/Decklog render next to the photo, a close-up). Set dupOf to the photo number n of the clearest shot of that deck. Only that one photo will be published. Do NOT mark two different decks of the same work as DUP (two players on NIKKE have different lists); DUP only when the 50 cards are the same.
- UNSURE: you cannot tell. NEVER guess; a missing deck is better than a wrongly filed one. code '' and dupOf 0.
For CODE, dupOf is 0.
Known pitfalls: anemoi (ANM) is a separate work from Summer Pockets (SMP); the アイドルマスター family is split (IM 765 / IMC Cinderella Girls / IMS Million Live / ISC Shiny Colors / GIM Gakuen) — judge by card names; GA文庫 (GA) is one work containing many novels (魔女の旅々, ダンまち, ゴブリンスレイヤー…); BanG Dream! (BD) vs Virtual Girl (VRG, cards アイ/リンカ/マキ) vs Ave Mujica (BD); 夢限大みゅーたいぷ/ゆめみた = BD. Overseas-only works: AT, ATLA, BNJ, EIS, GGST, MOB, RWBY (English), GFL (Chinese). Mixed "event" decks are filed under the work whose cards dominate.

## Budget rule (hard)
Open each photo exactly ONCE. Never re-open an image. Return one item per photo listed, key = "<postId>|<n>". evidence: one Korean sentence naming what you saw or looked up.`

const invPrompt = (b) => `You are the INVESTIGATOR for batch ${b.id} (${b.posts} posts, ${b.n} photos) of a per-photo 作品 decision pass.

${BACKGROUND}

Batch file: ${b.file}`

const redPrompt = (b, inv) => `You are the RED TEAM for batch ${b.id} (${b.posts} posts, ${b.n} photos) of a per-photo 作品 decision pass. ${inv ? 'An investigator already decided these photos. Assume it made mistakes (wrong work, a missed duplicate, a guess where it should have said UNSURE) and try to overturn each verdict — look at every photo yourself.' : 'The investigator failed, so decide every photo yourself, adversarially.'}

${BACKGROUND}

Batch file: ${b.file}
${inv ? `\n## Investigator verdicts\n${JSON.stringify(inv.items)}\n` : ''}
Return the FINAL judgement for every photo (changed=true where your verdict, code or dupOf differs from the investigator's).`

const results = await pipeline(
  args.batches.map((b) => ({ ...b, file: `${args.dir}${b.id}.json` })),
  (b) => agent(invPrompt(b), { label: `조사 ${b.id}`, phase: 'Investigate', schema: INV }),
  (inv, b) =>
    agent(redPrompt(b, inv), { label: `레드팀 ${b.id}`, phase: 'Red team', schema: RED }).then((red) => ({
      id: b.id,
      n: b.n,
      inv: inv ? inv.items.length : null,
      invCode: inv ? inv.items.filter((x) => x.verdict === 'CODE').length : null,
      red: red ? red.items.length : null,
      redCode: red ? red.items.filter((x) => x.verdict === 'CODE').length : null,
      changed: red ? red.items.filter((x) => x.changed).length : null,
    })),
)
return results