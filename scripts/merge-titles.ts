/**
 * Folds a duplicate title row into the community row it duplicates.
 *
 * import-ws-titles keys on the official code list, and some official works spell
 * their codes differently from our community code: the official 電撃文庫 is G86, Gas,
 * Gaw… and GA文庫 is GA01…GA20, while our master has always used 電撃 and GA. The merge
 * therefore inserted a second row for the same work — same Korean name once localized
 * (name_ko is unique), and the same Japanese alias on two rows, so posts that name the
 * work are ambiguous and get held.
 *
 * Decks move to the surviving row, then the duplicate is deleted (its aliases go with
 * it; seed:aliases rebuilds them). Idempotent: once the duplicate is gone it does
 * nothing. Dry run by default; --commit to write.
 */
import { eq, sql } from 'drizzle-orm';

import { closeDb, db } from '@/db';
import { decks, titles } from '@/db/schema';

const COMMIT = process.argv.includes('--commit');

/** `from` is the redundant row, `into` the one that stays. */
const MERGES = [
  { from: 'GA01', into: 'GA' },
  { from: 'G86', into: '電撃' },
];

const byCode = async (code: string) =>
  (await db.select({ id: titles.id, code: titles.code, nameKo: titles.nameKo }).from(titles).where(eq(titles.code, code)).limit(1))[0];

let moved = 0;
for (const m of MERGES) {
  const from = await byCode(m.from);
  const into = await byCode(m.into);
  if (!from) {
    console.log(`- ${m.from}: 이미 합쳐졌거나 없음 → 건너뜀`);
    continue;
  }
  if (!into) {
    console.log(`- ${m.from}: 합칠 대상 ${m.into} 가 없음 → 건너뜀`);
    continue;
  }
  const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(decks).where(eq(decks.titleId, from.id))) as [{ n: number }];
  console.log(`- ${from.code}(${from.nameKo}) 덱 ${n}개 → ${into.code}(${into.nameKo}) 로 이동하고 ${from.code} 행 삭제`);
  if (!COMMIT) continue;
  await db.transaction(async (tx) => {
    await tx.update(decks).set({ titleId: into.id }).where(eq(decks.titleId, from.id));
    await tx.delete(titles).where(eq(titles.id, from.id));
  });
  moved += n;
}

if (COMMIT) {
  await db.execute(sql`
    UPDATE titles SET deck_count = (
      SELECT count(*) FROM decks WHERE decks.title_id = titles.id AND decks.status = 'published'
    )`);
}
console.log(`\n${COMMIT ? `✅ 덱 ${moved}개 이동` : '(점검만 — 적용하려면 --commit)'}`);
await closeDb();
process.exit(0);
