export const meta = {
  name: 'ws-title-verify',
  description: 'Per-post title verification: investigator + red team decide the true 作品 of each deck photo',
  phases: [
    { title: 'Investigate', detail: 'one agent per batch of posts: read each deck photo + post text and judge its 作品' },
    { title: 'Red team', detail: 'one adversarial agent per batch: re-open the photos and try to overturn' },
  ],
}

const ITEM = {
  type: 'object',
  properties: {
    deckId: { type: 'string' },
    verdict: { type: 'string', enum: ['SITE_CORRECT', 'WRONG', 'UNSURE'] },
    code: { type: 'string' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    evidence: { type: 'string' },
  },
  required: ['deckId', 'verdict', 'code', 'confidence', 'evidence'],
}
const INV = { type: 'object', properties: { items: { type: 'array', items: ITEM } }, required: ['items'] }
const RED = {
  type: 'object',
  properties: { items: { type: 'array', items: { ...ITEM, properties: { ...ITEM.properties, changed: { type: 'boolean' } }, required: [...ITEM.required, 'changed'] } } },
  required: ['items'],
}

const BACKGROUND = `## Why this check exists
ws-deck.vercel.app archives Weiß Schwarz tournament deck photos, one deck per photo, filed under a 作品 (title) code. The site assigned each deck's 作品 mostly from the TWEET TEXT. Result posts often name several works — the winner's, the runner-ups', the opponents' — and a multi-deck post (e.g. "優勝 GBF / 準優勝 BD2 / 3位 SPY / 4位 LRC" with 4 photos) was filed with the SAME 作品 on every photo. Your job: decide, for each listed deck photo, which 作品 the deck REALLY is.

## Files (local; Read them)
- Batch file (JSON array of posts): {postId,url,text,reviewTitle,reviewDecks,decks:[{deckId,siteCode,siteName,candidate,photo,agentTitles}]}. "candidate": true = an earlier pass suspects the site's code is wrong; false = a sibling deck shown only for context (judge it too if you can, but it is not under suspicion). "photo" is the absolute path of the deck image — open it with the Read tool.
- D:\\AI_Procect\\ws_auto\\ws_deckrecipe\\.data\\all-titles.json — every valid code: [{code,name}]. Return codes ONLY from this list.
- Card lookup (very useful): D:\\AI_Procect\\ws_auto\\ws-auto-tools\\data\\all_cards.json is a 69MB JSON array of Japanese-edition cards {card_number, card_name, title_number, ...}. NEVER Read it whole. To identify a work from a legible card name use a targeted node one-liner, e.g.  node -e "const a=require('D:/AI_Procect/ws_auto/ws-auto-tools/data/all_cards.json');console.log(a.filter(c=>(c.card_name||'').includes('朱比華')).slice(0,5).map(c=>c.card_number+' '+c.card_name+' '+c.title_number).join('\\n'))"  (the card_number prefix before "/" is the work code). Use it for at most a handful of names per batch.

## How to judge
Evidence, strongest first: (1) legible card names/art and the card-number prefixes you can read; (2) the post text — a placement list usually follows the photo order (優勝 first photo, 準優勝 second …) but verify with the photo; (3) the playmat is NOT evidence (players use any mat).
Do not call a deck WRONG on a hunch. WRONG needs clear evidence that the photo is a different work than siteCode (card names matching that other work, unmistakable character art). If the photo agrees with siteCode, say SITE_CORRECT. If you cannot tell, say UNSURE.
Return code = the true code when WRONG; the siteCode when SITE_CORRECT; '' when UNSURE.
Known pitfalls: anemoi (ANM) is a separate work from Summer Pockets (SMP); the アイドルマスター family is split (IM / IMC Cinderella Girls / IMS Million Live / ISC Shiny Colors / GIM Gakuen) — judge by card names; GA文庫 is one work (GA) containing many novels; BDY cards are BanG Dream! (BD) while VRG cards are Virtual Girl (VRG).

## Budget rule (hard)
Open each deck photo exactly ONCE. Never re-open an image. At most one node card lookup per distinct work. Return one item per deck listed in the batch (every deck, candidate or not), keyed by deckId. evidence: one Korean sentence naming what you saw.`

const invPrompt = (b) => `You are the INVESTIGATOR for batch ${b.id} (${b.posts} posts, ${b.n} deck photos) of a title-verification pass.

${BACKGROUND}

Batch file: ${b.file}`

const redPrompt = (b, inv) => `You are the RED TEAM for batch ${b.id} (${b.posts} posts, ${b.n} deck photos) of a title-verification pass. ${inv ? 'An investigator already judged these decks. Assume it made mistakes and try to overturn its verdicts — look at every photo yourself.' : 'The investigator failed, so judge every deck yourself, adversarially.'}

${BACKGROUND}

Batch file: ${b.file}
${inv ? `\n## Investigator verdicts\n${JSON.stringify(inv.items)}\n` : ''}
Return the FINAL judgement for every deck (changed=true where your verdict or code differs from the investigator's).`

const results = await pipeline(
  args.batches,
  (b) => agent(invPrompt(b), { label: `조사 ${b.id}`, phase: 'Investigate', schema: INV }),
  (inv, b) =>
    agent(redPrompt(b, inv), { label: `레드팀 ${b.id}`, phase: 'Red team', schema: RED }).then((red) => ({
      id: b.id,
      n: b.n,
      inv: inv ? inv.items.length : null,
      invWrong: inv ? inv.items.filter((x) => x.verdict === 'WRONG').length : null,
      red: red ? red.items.length : null,
      redWrong: red ? red.items.filter((x) => x.verdict === 'WRONG').length : null,
      changed: red ? red.items.filter((x) => x.changed).length : null,
    })),
)
return results