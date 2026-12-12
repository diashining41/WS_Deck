export const meta = {
  name: 'ws-strict-photo-screen',
  description: 'Per-image strict screen: investigator + red team decide whether each photo is a complete Weiss Schwarz deck recipe',
  phases: [
    { title: 'Investigate', detail: 'one agent per batch of ~30 images: judge every image on its own' },
    { title: 'Red team', detail: 'one adversarial agent per batch: re-open every image and try to overturn' },
  ],
}

const VERD = ['RECIPE', 'EXCLUDE']
const WHY = ['NONE', 'FEW_CARDS', 'PERSON', 'BRACKET', 'OTHER_IMAGE', 'OTHER_GAME', 'PARTIAL', 'UNREADABLE']
const GAME = ['WS', 'ROSE', 'BLAU', 'OTHER_TCG', 'UNKNOWN']
const ITEM = {
  type: 'object',
  properties: {
    key: { type: 'string' },
    verdict: { type: 'string', enum: VERD },
    why: { type: 'string', enum: WHY },
    game: { type: 'string', enum: GAME },
    decks: { type: 'integer' },
    cards: { type: 'integer' },
    title: { type: 'string' },
    note: { type: 'string' },
  },
  required: ['key', 'verdict', 'why', 'game', 'decks', 'cards', 'title', 'note'],
}
const INV = { type: 'object', properties: { items: { type: 'array', items: ITEM } }, required: ['items'] }
const REDS = {
  type: 'object',
  properties: { items: { type: 'array', items: { ...ITEM, properties: { ...ITEM.properties, changed: { type: 'boolean' } }, required: [...ITEM.required, 'changed'] } } },
  required: ['items'],
}

const CRITERIA = `## Why this screen exists
ws-deck.vercel.app archives Weiß Schwarz (ヴァイスシュヴァルツ) tournament DECK RECIPES. An earlier review judged whole posts ("is a deck visible in ANY image?") and let junk through: photos with only a few cards, photos with real people in them, tournament brackets. The owner now wants each IMAGE judged on its own, strictly. A wrong RECIPE puts junk on a public site; do not give the benefit of the doubt.

## RECIPE — all of these must be true
1. The image shows ONE complete deck so that a reader could copy the ~50-card list from the picture itself: every distinct card of the deck is face-up and in the frame (cards spread in rows on a playmat/table with climaxes lying sideways), OR it is a clean digital render of the full list (DECK LOG / UTool / a screenshot of the complete card list).
2. The cards are readable enough to tell which cards they are.
3. They are base Weiß Schwarz cards: level/cost marker top-left, trigger icon(s) top-right, power/soul/trait band along the bottom, climaxes landscape. (Overseas English/Chinese editions use the same frame and are fine.)
A photo that shows two or three complete decks side by side is a RECIPE too (set decks = how many complete decks it shows).
Real tournament photos are untidy: copies stacked and overlapping, sleeve glare, a slightly cropped edge, a plush toy or a prize card in a corner, a result slip lying on the mat. That is FINE — if you can still tell which cards the deck contains and the deck is essentially all there, it is a RECIPE.

## EXCLUDE — any ONE reason is enough (pick the main one for "why")
- FEW_CARDS: only some of the cards (highlight/key cards, a single card, a handful, one row, a deck box, sleeves, playmat, booster packs, prizes, a sale/buylist display).
- PERSON: a real person's face or body is in the frame (winner selfie, group photo, players at the table) — EVEN IF a deck is also visible. A stray hand at the edge does not count as a person.
- BRACKET: tournament bracket / pairing sheet / standings / results table / score sheet / prize list / flyer / announcement / poster.
- OTHER_IMAGE: anime or game screenshot, artwork, meme, text-only image, shop photo, anything that is not a card layout.
- OTHER_GAME: not base Weiß Schwarz — Weiß Schwarz Rosé (ロゼ), Blau (ブラウ), hololive OFFICIAL CARD GAME, Union Arena, Pokémon, One Piece, Digimon, Vanguard, Yu-Gi-Oh, Duel Masters, etc. The SAME anime IP exists in many games, so judge by CARD DESIGN, not by the characters.
- PARTIAL: a real part of the deck is NOT there — a whole group or row is cut off by the frame, the climaxes (or a whole level) are missing, or the image shows only about half the deck. Overlapping stacks, glare, an untidy layout or a slightly cropped edge alone are NOT partial.
- UNREADABLE: the cards cannot be identified at all (heavily blurred, pitch dark, tiny).
When genuinely torn between RECIPE and EXCLUDE because of a PERSON, FEW_CARDS, BRACKET, OTHER_IMAGE or OTHER_GAME doubt, choose EXCLUDE and say why in the note. When the only doubt is untidiness or mild overlap of a deck that is clearly all there, choose RECIPE.

## Fields to return for EVERY image (key is given in the batch file)
verdict, why ('NONE' when RECIPE), game (WS / ROSE / BLAU / OTHER_TCG / UNKNOWN), decks (complete decks visible; 0 when EXCLUDE), cards (rough number of cards you can see), title (the 作品 the deck belongs to, as written in the text or as clearly visible on the cards — Japanese or Korean is fine; '' if you cannot tell. Do NOT guess from a character's looks alone), note (one short Korean sentence saying what you saw).`

const files = (b) => `## Files (all on local disk — do NOT use the web or a browser)
- Batch file: ${b.file} — a JSON array of ${b.n} objects { key, file, handle?, text? }. "file" is the absolute path of the image; "text" (when present) is the start of the tweet it came from, useful only for the title field.
- Open every "file" with the Read tool.`

const budget = (n) => `## Budget rule (hard)
Open each image exactly ONCE. After viewing it write your verdict for it and move on — never re-open an image and never "double-check" by re-reading; re-reading is the one failure mode that wastes the whole run. If one look is not enough, answer EXCLUDE with why UNREADABLE or PARTIAL. Finish after at most ${n + 4} Read calls in total (1 for the batch file + ${n} images).`

const invPrompt = (b) => `You are the INVESTIGATOR for batch ${b.id} of a strict deck-photo screen.

${CRITERIA}

${files(b)}

## Do
Read the batch file, then open each of the ${b.n} images once and return one item per image, in order, with the exact key from the batch file.

${budget(b.n)}`

const redPrompt = (b, inv) => `You are the RED TEAM for batch ${b.id} of a strict deck-photo screen. ${inv ? 'An investigator already judged these images. Assume the investigator was too lenient and find its mistakes.' : 'The investigator for this batch failed, so judge every image yourself, adversarially.'}

${CRITERIA}

${files(b)}

## Do
Look at every image YOURSELF with the Read tool; never rely on the investigator's descriptions.
- Investigator said RECIPE → hunt for a disqualifier: is the deck really all there (untidy overlap, glare or a slightly cropped edge do not count against it), or is a real part of it missing? Is a person's face/body visible? Is it a bracket/standings sheet, a screenshot, a product photo? Is it Rosé/Blau/another TCG wearing the same IP?
- Investigator said EXCLUDE → check whether it is wrong: is a complete, readable ~50-card base-WS deck actually laid out? Say so only when the evidence is clear.
${inv ? `\n## Investigator verdicts\n${JSON.stringify(inv.items)}\n` : ''}
Return the FINAL judgement for EVERY one of the ${b.n} images, in order, with the exact key. changed=true where your verdict differs from the investigator's${inv ? '' : ' (always false here)'}.

${budget(b.n)}`

const results = await pipeline(
  args.batches.map((b) => ({ ...b, file: b.file || `${args.dir}${b.id}.json` })),
  (b) => agent(invPrompt(b), { label: `조사 ${b.id}`, phase: 'Investigate', schema: INV }),
  (inv, b) =>
    agent(redPrompt(b, inv), { label: `레드팀 ${b.id}`, phase: 'Red team', schema: REDS }).then((red) => {
      const cnt = (arr, f) => (arr || []).filter(f).length
      return {
        id: b.id,
        n: b.n,
        invGot: inv ? inv.items.length : null,
        invRecipe: inv ? cnt(inv.items, (x) => x.verdict === 'RECIPE') : null,
        redGot: red ? red.items.length : null,
        redRecipe: red ? cnt(red.items, (x) => x.verdict === 'RECIPE') : null,
        changed: red ? cnt(red.items, (x) => x.changed) : null,
      }
    }),
)
return results