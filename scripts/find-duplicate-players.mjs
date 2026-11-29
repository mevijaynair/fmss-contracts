#!/usr/bin/env node
/**
 * find-duplicate-players.mjs — one person, two rows. Read-only.
 *
 * Names reach this roster by being typed into a WhatsApp group at eleven at
 * night, so the same man arrives as Tayron and Tyron, as Jithin and Jiten, as
 * Nihas and Nihaz. Each spelling then quietly collects its own appearances and
 * its own balance, and the standing sheet grows a stranger.
 *
 * This finds the candidates and says why it thinks so. It decides nothing:
 * Rojy and Rony are two real people one letter apart, and no amount of string
 * comparison will ever know that. So every pair comes with the evidence —
 * how alike the names are, how often each has played, what each is holding,
 * and above all whether they have ever played ON THE SAME NIGHT, which settles
 * it in the other direction and is the only piece of evidence here that is
 * worth more than a guess.
 *
 *   node scripts/find-duplicate-players.mjs
 *
 * Then, for a pair you are sure of:
 *   node scripts/merge-player.mjs --from <id> --into <id>
 */
import { db, initSchema, DB_FILE } from '../server/db.js';
import { ledgersRepo } from '../server/repos/ledgers.js';

initSchema();
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Down to the letters, because that is where the spellings differ. */
const key = (s) => String(s || '').toLowerCase().normalize('NFD')
  .replace(/[̀-ͯ]/g, '')      // accents off: José and Jose
  .replace(/[^a-z]/g, '');

/**
 * How many single-character edits apart two names are.
 *
 * Plain Levenshtein, iterative, because the names are short and a clever
 * implementation would be harder to believe than the thing it replaces.
 */
function distance(a, b) {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let last = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = prev[j];
      prev[j] = Math.min(
        prev[j] + 1,
        prev[j - 1] + 1,
        last + (a[i - 1] === b[j - 1] ? 0 : 1));
      last = t;
    }
  }
  return prev[b.length];
}

const players = db.prepare(
  "SELECT id, name, COALESCE(player_type,'regular') AS player_type, aliases FROM players")
  .all().map(p => ({ ...p, key: key(p.name) }));

const stats = Object.fromEntries(db.prepare(`
  SELECT player_id, COUNT(*) AS games, MIN(g.date) AS first, MAX(g.date) AS last
  FROM charges ch JOIN gameweeks g ON g.id = ch.gameweek_id
  GROUP BY player_id`).all().map(r => [r.player_id, r]));

const held = (id) => r2((ledgersRepo.forPlayer(id) || [])
  .reduce((s, l) => s + l.present_balance, 0));

/** Nights they were both on the team sheet. The one fact that settles it. */
const togetherCount = db.prepare(`
  SELECT COUNT(*) n FROM gameweeks g
  WHERE EXISTS (SELECT 1 FROM charges a WHERE a.gameweek_id = g.id AND a.player_id = ?)
    AND EXISTS (SELECT 1 FROM charges b WHERE b.gameweek_id = g.id AND b.player_id = ?)`);

const pairs = [];
for (let i = 0; i < players.length; i++) {
  for (let j = i + 1; j < players.length; j++) {
    const a = players[i];
    const b = players[j];
    if (!a.key || !b.key) continue;
    const d = distance(a.key, b.key);
    const shortest = Math.min(a.key.length, b.key.length);

    let why = null;
    if (a.key === b.key) why = 'the same name, spelled differently';
    else if (d === 1 && shortest >= 4) why = 'one letter apart';
    else if (d === 2 && shortest >= 6) why = 'two letters apart';
    else if (shortest >= 4 && (a.key.startsWith(b.key) || b.key.startsWith(a.key))) {
      why = 'one name is the start of the other';
    }
    // An alias already claimed by somebody else is not a guess at all.
    const aliasHit = [a, b].some((p, k) => {
      const other = k === 0 ? b : a;
      try { return JSON.parse(p.aliases || '[]').some(x => key(x) === other.key); }
      catch { return false; }
    });
    if (aliasHit) why = 'one already answers to the other name';
    if (!why) continue;

    pairs.push({ a, b, why, distance: d, together: togetherCount.get(a.id, b.id).n });
  }
}

// Played together: two names on one team sheet is two people. Said plainly and
// put at the bottom, because the pair still looks alike and somebody scanning
// this should see that it was considered and ruled out, not simply absent.
const likely = pairs.filter(p => p.together === 0);
const ruledOut = pairs.filter(p => p.together > 0);

console.log(`Database: ${DB_FILE}`);
console.log(`${players.length} players, ${pairs.length} pair(s) that look alike\n`);

const describe = (p) => {
  const s = stats[p.id];
  return `${p.name} (${p.id})`
    + `  ${s ? `${s.games} game(s), ${s.first} to ${s.last}` : 'never played'}`
    + `  holds ${held(p.id)}`
    + (p.player_type === 'outside' ? '  [guest]' : '');
};

if (!likely.length) {
  console.log('Nothing worth merging: every lookalike pair has played on the same night.');
} else {
  console.log(`WORTH A LOOK — ${likely.length} pair(s), never on the same team sheet\n`);
  likely.sort((x, y) => x.distance - y.distance);
  for (const p of likely) {
    console.log(`  ${p.why}`);
    console.log(`    ${describe(p.a)}`);
    console.log(`    ${describe(p.b)}`);
    // Which way round: the one with the history wins, so the fewest rows move.
    const ga = stats[p.a.id]?.games || 0;
    const gb = stats[p.b.id]?.games || 0;
    const [from, into] = ga <= gb ? [p.a, p.b] : [p.b, p.a];
    console.log(`    if they are one person:  node scripts/merge-player.mjs `
      + `--from ${from.id} --into ${into.id}`);
    console.log('');
  }
}

if (ruledOut.length) {
  console.log(`\nRULED OUT — ${ruledOut.length} pair(s) that look alike but have played `
    + 'on the same night, so they are two people\n');
  for (const p of ruledOut) {
    console.log(`  ${p.a.name} and ${p.b.name} — ${p.why}, together ${p.together} time(s)`);
  }
}

/* Somebody who has never played and holds nothing is not a duplicate so much
   as a row that should not be there: a name typed into a message that the
   importer turned into a player and nothing ever used. Reported separately
   because the cure is deletion, not a merge. */
const stray = players.filter(p => !stats[p.id] && Math.abs(held(p.id)) < 0.005);
if (stray.length) {
  console.log(`\nNEVER PLAYED, HOLDS NOTHING — ${stray.length} row(s). `
    + 'Not duplicates; just names nothing ever used.\n');
  for (const p of stray) console.log(`  ${p.name} (${p.id})`);
}
