export const meta = {
  name: 'ws-deck-date-review',
  description: 'Per-date investigator + red team: verify discovered X posts are real Weiss Schwarz tournament deck recipes',
  whenToUse: 'After browser discovery: classify each JST date\'s candidate posts (images on disk) and adversarially re-check every verdict',
  phases: [
    { title: 'Investigate', detail: 'one agent per JST date chunk: open every image, classify each post', model: 'sonnet' },
    { title: 'Red team', detail: 'one adversarial agent per chunk: re-open the evidence and try to overturn every verdict' },
  ],
}

const WORK = args.work
const VERDICTS = ['DECK', 'NOT_DECK', 'OTHER_GAME', 'GONE', 'UNSURE']
const INV = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          verdict: { type: 'string', enum: VERDICTS },
          title: { type: 'string' },
          decks: { type: 'integer' },
          reason: { type: 'string' },
        },
        required: ['id', 'verdict', 'title', 'decks', 'reason'],
      },
    },
    notes: { type: 'string' },
  },
  required: ['verdicts'],
}
const RED = {
  type: 'object',
  properties: {
    final: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          verdict: { type: 'string', enum: VERDICTS },
          title: { type: 'string' },
          decks: { type: 'integer' },
          changed: { type: 'boolean' },
          reason: { type: 'string' },
        },
        required: ['id', 'verdict', 'title', 'decks', 'changed', 'reason'],
      },
    },
    notes: { type: 'string' },
  },
  required: ['final'],
}

const CRITERIA = `## What the site is
ws-deck.vercel.app archives Weiß Schwarz (ヴァイスシュヴァルツ / 바이스슈발츠) TOURNAMENT deck recipes — decks that placed in or were played at an event (ショップ大会 / 公認大会 / CS / WGP / BCF / CXチャレンジ / トリオ / overseas locals) — organised by 작품 (title). A false negative loses a real deck from the archive for good; a false positive puts junk on a public site. Both matter.

## Verdicts (one per post)
- DECK — a tournament result/report post AND at least one image (or a DECK LOG render) shows a base Weiß Schwarz deck recipe: the deck's cards laid out / listed so the recipe is visible (typically ~50 cards in rows; climax cards lie sideways). A player's own report (使用デッキ, a record like 3-1, 予選突破, 入賞) with the deck photo counts. STRICT, PER IMAGE (owner's rule, 2026-12-13): the qualifying image must show the WHOLE ~50-card deck, face-up and readable, with no real person's face/body in the frame. Photos with only a few/key cards, a winner or group photo, a bracket/standings/pairing sheet, a cut-off or partly covered deck do NOT qualify — if no image qualifies the post is NOT_DECK. Judge every image with scripts/review/ws-strict-photo-screen.workflow.js (image-level, investigator + red team) rather than the post as a whole.
- NOT_DECK — base WS, but no deck recipe in any image: only a winner/selfie, prize, booster box, flyer, standings table, or a few highlight cards; an UPCOMING event announcement; a shop sale/restock/buylist/deck-for-sale post; a card reveal / product hype; a showcase/video/casual build with no tournament.
- OTHER_GAME — not base Weiß Schwarz: Weiß Schwarz Rosé (ロゼ) or Blau (ブラウ) — spin-offs with separate card pools; hololive OFFICIAL CARD GAME, Love Live! OCG, Union Arena, Pokémon, One Piece, Digimon, Gundam, Vanguard, Shadowverse EVOLVE, Lorcana, Yu-Gi-Oh, Duel Masters, etc. The SAME anime IP exists in many games, so judge by CARD DESIGN, not by the characters: base WS cards have level & cost markers at the top-left, trigger icon(s) at the top-right, a power/soul/trait band along the bottom; climax cards are landscape. Rosé/Blau carry their own logos/frames. If a post mixes games, judge the deck photo(s).
- GONE — detail says gone:true (deleted) and nothing is left to verify.
- UNSURE — you genuinely cannot tell (blurry/cropped, can't separate Rosé from base, etc.). Say exactly why.

Also: title = the deck's 작품 as written or as visible on the cards (Japanese/Korean is fine, e.g. 推しの子, 学園アイドルマスター), '' if unknown. decks = number of distinct deck recipes visible across the post's images (a trio post showing 3 decks = 3; 0 if none).

TITLE TRAP (an audit on 2026-12-22 found this had quietly miscast ~8% of rare-title decks): identify the 작품 from the STACKED CARDS THEMSELVES — a character name printed on a card, or the small code at a card's bottom edge (prefix before the slash, e.g. "GUP/W141-021S" = Girls und Panzer) — never from the playmat, poster, or table the cards are sitting on. A decorative playmat for a DIFFERENT, unrelated franchise under a real deck is common (a real example: 超かぐや姫! cards photographed on a Sword Art Online mat). If the mat/background names one 작품 and the cards themselves name another, the cards win. A title you are only guessing from a half-remembered art style, with no card text or code you could quote, is a guess — write '' instead; '' just holds the post for another look, a wrong title publishes it to the wrong page forever.`

const files = (it) => `## Files (all on local disk — do NOT use the web, X, or a browser)
- Your post ids: ${WORK}${it.date}/part-${it.part}.ids.json  (${it.n} ids — return a verdict for EVERY one)
- ${WORK}${it.date}/candidates.json — array of { id, handle, url, createdAt, date, media, isReply, knownAccount, prefilter, text }
- ${WORK}${it.date}/detail/<id>.json — { text (authoritative full text), quoted, decklogCodes, images: [paths relative to ${WORK}${it.date}/] } or { gone: true }. If a detail file is missing, judge from candidates.json and say so in the reason.
- Images: ${WORK}${it.date}/img/… — open each with the Read tool using the absolute path. '(video — not downloaded)' entries can only be judged from text.`

const invPrompt = (it) => `You are the per-date INVESTIGATOR for JST date ${it.date} (chunk ${it.part}) of a Weiß Schwarz tournament-deck archive.

${CRITERIA}

${files(it)}

## Do
For each of your ${it.n} ids: read the detail text, then open EVERY image with the Read tool before deciding — never classify a post that has images from its text alone. Then return one verdict per id. reason: one short sentence in Korean saying what the images/text showed.

## Budget rule (hard)
Open each image file exactly ONCE. After viewing it, write a one-line note for that post and move on — never re-open an image you have already viewed, and never "double-check" by re-reading. Re-reading images is the one failure mode that wastes the whole run; if you are unsure after one look, answer UNSURE and say why. Finish after at most ${it.n * 4} Read calls in total.`

const redPrompt = (it, inv) => `You are the RED TEAM for JST date ${it.date} (chunk ${it.part}) of a Weiß Schwarz tournament-deck archive. ${inv ? 'An investigator already classified these posts. Your job is to find the investigator\'s mistakes.' : 'The investigator for this chunk failed, so you classify every post yourself, adversarially.'}

${CRITERIA}

${files(it)}

## Do
Assume every verdict may be wrong and try to overturn it, looking at the evidence YOURSELF — open every image of every post with the Read tool; never rely on the investigator's descriptions.

## Budget rule (hard)
Open each image file exactly ONCE (your own first look counts — the investigator's viewing does not). After viewing, write a one-line note for that post and move on; never re-open an image you have already viewed in this run and never "double-check" by re-reading. If one look is not enough, answer UNSURE and say why. Finish after at most ${it.n * 4} Read calls in total.
- DECK → hunt for a false positive: is it really Rosé/Blau or another TCG wearing the same IP (check the card frame/layout)? Is the image really a deck recipe and not single cards, sleeves, a playmat, prizes, a booster box, standings? Is it really a tournament result and not a sale listing, showcase, announcement or card reveal?
- NOT_DECK / OTHER_GAME / UNSURE / GONE → hunt for a false negative: is a WS deck recipe visible in ANY image (2nd/3rd image, the table behind a winner)? Is an "OTHER_GAME" actually base WS with the same IP?
- Every DECK, independent of the above: re-derive title YOURSELF from the stacked cards (a name or card code you can quote) — do not just copy the investigator's title. The investigator's verdict can be right while its title is wrong (see TITLE TRAP above — a playmat for one 작품 under cards from another is the classic trap, and the investigator looked once and may have read the mat, not the cards). If your own read disagrees, overturn the title (changed=true) even when DECK/NOT_DECK/OTHER_GAME stays the same. If you also can't pin it from the cards, set title to '' rather than keep a guess.
Resolve UNSURE wherever the evidence allows.
${inv ? `\n## Investigator verdicts\n${JSON.stringify(inv.verdicts)}\n` : ''}
Return the FINAL verdict for EVERY one of the ${it.n} ids. changed=true where you overturned the investigator${inv ? '' : ' (always false here)'}. reason: one short sentence in Korean — for a changed verdict, say what the investigator got wrong.`

const results = await pipeline(
  args.items,
  (it) => agent(invPrompt(it), { label: `조사 ${it.date}#${it.part}`, phase: 'Investigate', schema: INV, model: 'sonnet' }),
  (inv, it) =>
    agent(redPrompt(it, inv), { label: `레드팀 ${it.date}#${it.part}`, phase: 'Red team', schema: RED }).then((red) => {
      const count = (arr, v) => (arr || []).filter((x) => x.verdict === v).length
      return {
        key: `${it.date}#${it.part}`,
        n: it.n,
        inv: inv ? { deck: count(inv.verdicts, 'DECK'), got: inv.verdicts.length } : null,
        final: red ? { deck: count(red.final, 'DECK'), unsure: count(red.final, 'UNSURE'), other: count(red.final, 'OTHER_GAME'), not: count(red.final, 'NOT_DECK'), gone: count(red.final, 'GONE'), changed: red.final.filter((x) => x.changed).length, got: red.final.length } : null,
      }
    }),
)
return results