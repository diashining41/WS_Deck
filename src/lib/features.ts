/**
 * Public-UI feature switches.
 *
 * SHOW_CLIMAX — the 클라이맥스 facet row, the badges on each deck card and the label in the
 * lightbox. The climax data keeps being collected and exported (decks.climaxes, the AI backfill,
 * the snapshot) — only the display is off while coverage is poor: most decks carry no climax yet
 * and the photo-reading backfill yields little. OFF by default; once enough decks have one, set
 * NEXT_PUBLIC_SHOW_CLIMAX=1 (Vercel env, then redeploy) and the filter, badges and label all come
 * back with no code change.
 */
export const SHOW_CLIMAX = process.env.NEXT_PUBLIC_SHOW_CLIMAX === '1';
