#!/usr/bin/env node
/**
 * merge-player.mjs — two rows, one person.
 *
 * Names arrive here by being typed into a WhatsApp group, so the roster grows
 * spellings: Tayron and Tyron, one man, two accounts and two histories. Left
 * alone each spelling collects its own appearances and its own balance, and
 * the sheet shows a stranger who has played four times.
 *
 * Merging is not a rename. Everything the losing row owns has to be re-pointed
 * — charges, who paid for whom, transactions, contributions, event places,
 * padel shares, the audit trail — and anything missed is history quietly
 * detached from the person who made it. So this walks the SCHEMA rather than a
 * list of tables somebody wrote down: every column that references a player is
 * found by asking SQLite, and a table added next year is covered without
 * anybody remembering this file.
 *
 * What it refuses:
 *   - a merge where both of them played the same night, which is the strongest
 *     evidence available that they are two people
 *   - a merge that would move anybody's balance by a fils
 *   - a loser who keeps a balance of their own, unless --carry-balance says to
 *     take it across deliberately
 *
 * The winner also inherits the loser's name as an alias, which is what stops
 * the next paste of that spelling creating the row all over again.
 *
 *   node scripts/merge-player.mjs --from tyron --into tayron [--apply]
 */
import { db, initSchema, DB_FILE } from '../server/db.js';
import { ledgersRepo } from '../server/repos/ledgers.js';

initSchema();

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : null;
};
const APPLY = process.argv.includes('--apply');
const CARRY = process.argv.includes('--carry-balance');
const FROM = arg('from');
const INTO = arg('into');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const say = (...a) => console.log(...a);

if (!FROM || !INTO) {
  console.error('Usage: node scripts/merge-player.mjs --from <id> --into <id> [--apply]');
  process.exit(2);
}
if (FROM === INTO) { console.error('Those are the same row.'); process.exit(2); }

const loser = db.prepare('SELECT * FROM players WHERE id = ?').get(FROM);
const winner = db.prepare('SELECT * FROM players WHERE id = ?').get(INTO);
if (!loser) { console.error(`No player "${FROM}"`); process.exit(2); }
if (!winner) { console.error(`No player "${INTO}"`); process.exit(2); }

say(`Database: ${DB_FILE}`);
say(`Merging ${loser.name} (${FROM}) into ${winner.name} (${INTO})`);
say(APPLY ? 'APPLYING\n' : 'Dry run — nothing will be written. Pass --apply to write.\n');

/* ---- are they really one person? ---------------------------------------- */
// Two people cannot be the same person, and the cheapest evidence is a night
// they both played. Checked before anything else, because this is the mistake
// that cannot be undone by running the script the other way round.
const together = db.prepare(`
  SELECT g.date, c.name AS contract FROM gameweeks g
  JOIN contracts c ON c.id = g.contract_id
  WHERE EXISTS (SELECT 1 FROM charges a WHERE a.gameweek_id = g.id AND a.player_id = ?)
    AND EXISTS (SELECT 1 FROM charges b WHERE b.gameweek_id = g.id AND b.player_id = ?)
  ORDER BY g.date`).all(FROM, INTO);
if (together.length) {
  say(`REFUSED: they both played on ${together.length} night(s) — `
    + together.slice(0, 5).map(t => `${t.date} ${t.contract}`).join(', '));
  say('Two names on one team sheet is two people. Nothing was done.');
  process.exit(1);
}

/* ---- what the loser is carrying ----------------------------------------- */
const loserLedgers = ledgersRepo.forPlayer(FROM) || [];
const loserTotal = r2(loserLedgers.reduce((s, l) => s + l.present_balance, 0));
if (Math.abs(loserTotal) > 0.005 && !CARRY) {
  say(`REFUSED: ${loser.name} holds ${loserTotal} across ${loserLedgers.length} account(s).`);
  say('Pass --carry-balance to move it onto the winner as an adjustment, or settle it first.');
  process.exit(1);
}

/* ---- every column in the database that points at a player ---------------- */
// Asked of SQLite rather than listed here. A table added later is covered the
// day it is added, which is the whole reason this is not a list of UPDATEs.
const tables = db.prepare(
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
  .all().map(r => r.name);

const refs = [];
for (const t of tables) {
  if (t === 'players') continue;          // handled on its own terms below
  const fks = db.prepare(`PRAGMA foreign_key_list(${t})`).all()
    .filter(f => f.table === 'players').map(f => f.from);
  // Columns that hold a player id without declaring a foreign key — the ones a
  // list written by hand always misses.
  const loose = db.prepare(`PRAGMA table_info(${t})`).all()
    .map(c => c.name)
    .filter(c => /^(player_id|charged_to|settled_by|host_player_id|related_player_id|introduced_by|booked_by|paid_by|to_player_id|from_player_id|created_by)$/.test(c));
  for (const col of new Set([...fks, ...loose])) {
    let n = 0;
    try {
      n = db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${col} = ?`).get(FROM).n;
    } catch { continue; }
    refs.push({ table: t, col, rows: n });
  }
}

const carrying = refs.filter(r => r.rows > 0);
say('What points at them:');
for (const r of carrying) say(`  ${r.table}.${r.col}  ${r.rows} row(s)`);
if (!carrying.length) say('  nothing at all');

/* ---- a login belonging to the losing row --------------------------------- */
// Two logins for one man is two ways in and one of them unwatched. The winner's
// is kept; the loser's goes. Flagged loudly if it has ever been used, because
// then somebody is signing in with it and will be locked out on Tuesday.
const loserLogin = db.prepare(
  "SELECT id, is_active, requires_pin_change, pin_changed_at FROM auth_users WHERE player_id = ?")
  .get(FROM);
if (loserLogin) {
  const used = loserLogin.requires_pin_change === 0 || loserLogin.pin_changed_at;
  say(`  auth_users: a login exists for ${loser.name}`
    + (used ? ' AND HAS BEEN USED — tell them to sign in as the other name'
      : ' and has never been signed into'));
}

const before = Object.fromEntries(
  db.prepare('SELECT DISTINCT player_id FROM ledgers').all().map(({ player_id: p }) =>
    [p, r2(ledgersRepo.forPlayer(p).reduce((s, l) => s + l.present_balance, 0))]));

const aliases = (() => {
  try { return JSON.parse(winner.aliases || '[]'); } catch { return []; }
})();
const newAliases = [...new Set([...aliases, loser.name,
  ...(() => { try { return JSON.parse(loser.aliases || '[]'); } catch { return []; } })()])]
  .filter(a => a && a !== winner.name);
say(`\n${winner.name} will answer to: ${newAliases.join(', ') || '(nothing extra)'}`);

if (!APPLY) {
  say('\nNothing was written.');
  process.exit(0);
}

db.exec('BEGIN');
try {
  for (const { table, col } of carrying) {
    // auth_users is not re-pointed: a second login is removed, not transferred.
    if (table === 'auth_users') continue;
    db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${col} = ?`).run(INTO, FROM);
  }
  if (loserLogin) db.prepare('DELETE FROM auth_users WHERE player_id = ?').run(FROM);

  // The baseline rows: both names were snapshotted when it closed, and the
  // loser's are now orphans pointing at a row that is about to go. Removed
  // only when they are zero — a non-zero one is a figure the reference sheets
  // agreed, and the closed baseline is not something a merge gets to rewrite.
  const snapshots = db.prepare(
    'SELECT id, contract_id, opening_balance FROM opening_balances_snapshot WHERE player_id = ?')
    .all(FROM);
  for (const snap of snapshots) {
    if (Math.abs(Number(snap.opening_balance) || 0) > 0.005) {
      throw new Error(`${loser.name} is in the closed baseline at `
        + `${snap.opening_balance} on ${snap.contract_id} — settle that before merging`);
    }
    db.prepare('DELETE FROM opening_balances_snapshot WHERE id = ?').run(snap.id);
  }

  db.prepare('UPDATE players SET aliases = ? WHERE id = ?')
    .run(JSON.stringify(newAliases), INTO);
  db.prepare('DELETE FROM ledgers WHERE player_id = ?').run(FROM);
  db.prepare('DELETE FROM players WHERE id = ?').run(FROM);

  const after = Object.fromEntries(
    db.prepare('SELECT DISTINCT player_id FROM ledgers').all().map(({ player_id: p }) =>
      [p, r2(ledgersRepo.forPlayer(p).reduce((s, l) => s + l.present_balance, 0))]));
  const moved = Object.keys({ ...before, ...after })
    .filter(p => p !== FROM && (before[p] ?? 0) !== (after[p] ?? 0))
    .map(p => `${p}: ${before[p] ?? 0} -> ${after[p] ?? 0}`);
  if (moved.length && !CARRY) {
    throw new Error(`a balance moved, so nothing was done: ${moved.join('; ')}`);
  }

  db.exec('COMMIT');
  say('\nMerged. Run npm run verify and npm run audit.');
} catch (e) {
  db.exec('ROLLBACK');
  say(`\nREFUSED: ${e.message}`);
  process.exitCode = 1;
}
