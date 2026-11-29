#!/usr/bin/env node
/**
 * audit.js — an INDEPENDENT audit of the database. Read-only.
 *
 * WHY THIS EXISTS, when there is already a test suite and verify-balances.
 *
 * Both of those are written against the same repos they check. That is the
 * right shape for a unit test, but it has a blind spot: a rule the code applies
 * consistently and wrongly passes every time, because the thing being asked is
 * also the thing answering. The sharpest version of that failure this project
 * has seen was a QR encoder in the sister app, whose 237-check suite decoded
 * each symbol with the same module that wrote it — every check green, not one
 * code scannable.
 *
 * So nothing below imports a query from server/repos to decide what is true.
 * Every figure is recomputed here from raw SQL and from the settlement rules as
 * they are written down in prose at the top of ledgers.js, and only then
 * compared against what the app reports. When the two disagree, at least one of
 * them is wrong and it is worth finding out which — the first run of this file
 * found three imported score lines that ITS OWN parser could not read and the
 * app could, which is the failure working in the useful direction.
 *
 * Six sections:
 *   1. Structural integrity — SQLite's own check, foreign keys, orphans.
 *   2. Every charge is settled exactly one way.
 *   3. Balances and cash, recomputed per player, not just per contract.
 *   4. The kitty is derived from charges, so it must still match them.
 *   5. Player records, recomputed from the result rows.
 *   6. What is still missing, reported rather than judged.
 *
 * Run:  npm run audit
 * Exit: 0 clean, 1 if anything failed. Warnings do not fail the run — they are
 *       differences that want a human, not defects.
 */
import { db, initSchema, DB_FILE } from '../server/db.js';
import { ledgersRepo } from '../server/repos/ledgers.js';
import { statsRepo } from '../server/repos/stats.js';

initSchema();
const r2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const near = (a, b) => Math.abs((a ?? 0) - (b ?? 0)) < 0.005;

let fails = 0;
let warns = 0;
let checks = 0;
const FAIL = (label, detail) => {
  fails++;
  console.log(`  FAIL  ${label}${detail ? `\n          ${detail}` : ''}`);
};
const WARN = (label, detail) => {
  warns++;
  console.log(`  WARN  ${label}${detail ? `\n          ${detail}` : ''}`);
};
const ok = (label, cond, detail) => { checks++; if (!cond) FAIL(label, detail); };

// Sections are quiet when they pass — a clean run should be short enough to
// read, or nobody will read it.
let sectionStart = 0;
const section = title => {
  sectionStart = fails;
  console.log(`\n${title}`);
};
const sectionDone = n => {
  if (fails === sectionStart) console.log(`  ok    ${n} check(s) passed`);
};

console.log(`Database: ${DB_FILE}`);
console.log('Read-only — nothing below writes.');

/* ===================================================== 1. Structural health */
section('1. Structural integrity');

const integrity = db.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check);
ok('sqlite integrity_check', integrity.length === 1 && integrity[0] === 'ok', integrity.join('; '));

const fkBroken = db.prepare('PRAGMA foreign_key_check').all();
ok('no broken foreign keys', fkBroken.length === 0,
  fkBroken.slice(0, 5).map(r => `${r.table} rowid ${r.rowid} -> ${r.parent}`).join('; '));

// Orphans the foreign-key check cannot see, because the column is nullable and
// an empty string is not NULL.
const ORPHANS = [
  ['no charge is missing its game',
    'SELECT COUNT(*) c FROM charges ch LEFT JOIN gameweeks g ON g.id = ch.gameweek_id WHERE g.id IS NULL'],
  ['no charge is missing its player',
    'SELECT COUNT(*) c FROM charges ch LEFT JOIN players p ON p.id = ch.player_id WHERE p.id IS NULL'],
  ['no charge is billed to a player who does not exist',
    `SELECT COUNT(*) c FROM charges ch LEFT JOIN players p ON p.id = ch.charged_to
     WHERE ch.charged_to IS NOT NULL AND ch.charged_to <> '' AND p.id IS NULL`],
  ['no charge is settled on a contract that does not exist',
    `SELECT COUNT(*) c FROM charges ch LEFT JOIN contracts ct ON ct.id = ch.settle_contract_id
     WHERE ch.settle_contract_id IS NOT NULL AND ct.id IS NULL`],
  ['no result row outlives its game',
    'SELECT COUNT(*) c FROM game_results gr LEFT JOIN gameweeks g ON g.id = gr.gameweek_id WHERE g.id IS NULL'],
  ['no kitty row names a contract that does not exist',
    `SELECT COUNT(*) c FROM kitty k LEFT JOIN contracts ct ON ct.id = k.contract_id
     WHERE k.contract_id IS NOT NULL AND ct.id IS NULL`],
  ['no ledger belongs to a player who does not exist',
    'SELECT COUNT(*) c FROM ledgers l LEFT JOIN players p ON p.id = l.player_id WHERE p.id IS NULL'],
  ['no game has two result rows',
    'SELECT COUNT(*) c FROM (SELECT gameweek_id FROM game_results GROUP BY gameweek_id HAVING COUNT(*) > 1)'],
  ['no player is charged twice for one game',
    `SELECT COUNT(*) c FROM (SELECT gameweek_id, player_id FROM charges
       GROUP BY gameweek_id, player_id HAVING COUNT(*) > 1)`],
];
for (const [label, sql] of ORPHANS) {
  const n = db.prepare(sql).get().c;
  ok(label, n === 0, n ? `${n} row(s)` : '');
}
sectionDone(2 + ORPHANS.length);

/* ============================================ 2. Every charge has ONE home ===
   The settlement model says a charge is settled exactly one way: off a balance,
   in cash, or out of the kitty. A row that is two of those at once is money
   counted twice or not at all — and no balance check would notice, because both
   sides of it would agree with each other. */
section('2. Charge settlement is unambiguous');

const CONTRADICTIONS = [
  ['no charge is both cash and kitty-funded', 'settles_cash = 1 AND settled_from_kitty = 1'],
  ['no kitty-funded charge also names a settling contract',
    'settled_from_kitty = 1 AND settle_contract_id IS NOT NULL'],
  ['no cash charge also names a settling contract',
    'settles_cash = 1 AND settle_contract_id IS NOT NULL'],
  ['no charge carries a negative amount', 'amount < 0'],
];
for (const [label, where] of CONTRADICTIONS) {
  const n = db.prepare(`SELECT COUNT(*) c FROM charges WHERE ${where}`).get().c;
  ok(label, n === 0, n ? `${n} charge(s)` : '');
}
sectionDone(CONTRADICTIONS.length);

/* ================================================= 3. The money, recomputed ==
   The rules, taken from the prose at the top of ledgers.js rather than from its
   SQL, and written out again here:

     present balance = opening
                     + contributions on this contract that are not imported
                     - charges that LAND here
                     + approved transactions that are neither of those

   A charge lands on the SETTLER — charged_to if set, else the player — on the
   contract named by settle_contract_id if set, else the game's own. It lands
   nowhere at all if the game is imported, if the kitty carried it, or if it was
   settled in cash. And "in cash" is a question about the settler, not about
   whoever happened to be on the pitch. */
section('3. Balances and cash, recomputed from SQL');

const SETTLER = "COALESCE(NULLIF(ch.charged_to, ''), ch.player_id)";
const SETTLE_ON = 'COALESCE(ch.settle_contract_id, g.contract_id)';
const IS_CASH = `(ch.settles_cash = 1 OR COALESCE(s.player_type, 'regular') = 'outside')`;
const LANDS = `g.historical = 0 AND ch.settled_from_kitty = 0 AND NOT ${IS_CASH}`;

const contracts = db.prepare('SELECT id, name FROM contracts ORDER BY sort').all();

for (const c of contracts) {
  const claimed = ledgersRepo.forContract(c.id);
  const claimedTotal = r2(claimed.reduce((s, l) => s + (l.present_balance ?? 0), 0));

  const mine = new Map();
  const add = (who, n) => mine.set(who, (mine.get(who) ?? 0) + n);

  for (const l of db.prepare(
    'SELECT player_id, opening_balance FROM ledgers WHERE contract_id = ?').all(c.id)) {
    add(l.player_id, l.opening_balance || 0);
  }
  for (const row of db.prepare(`SELECT player_id, COALESCE(SUM(amount),0) t FROM contributions
      WHERE contract_id = ? AND historical = 0 AND player_id IS NOT NULL
      GROUP BY player_id`).all(c.id)) {
    add(row.player_id, row.t);
  }
  for (const row of db.prepare(`SELECT player_id, COALESCE(SUM(amount),0) t FROM transactions
      WHERE contract_id = ? AND status = 'approved'
        AND type NOT IN ('contribution', 'charge') GROUP BY player_id`).all(c.id)) {
    add(row.player_id, row.t);
  }
  for (const row of db.prepare(`
      SELECT ${SETTLER} AS who, COALESCE(SUM(ch.amount), 0) AS t
      FROM charges ch
      JOIN gameweeks g ON g.id = ch.gameweek_id
      LEFT JOIN players s ON s.id = ${SETTLER}
      WHERE ${SETTLE_ON} = ? AND ${LANDS}
      GROUP BY who`).all(c.id)) {
    add(row.who, -row.t);
  }
  const myTotal = r2([...mine.values()].reduce((s, v) => s + v, 0));

  checks++;
  if (near(myTotal, claimedTotal)) {
    console.log(`  ok    ${c.name}: club total ${claimedTotal} agrees`);
  } else {
    FAIL(`${c.name}: club total`, `app says ${claimedTotal}, recomputed ${myTotal}`);
  }

  // Per player too — a total that nets out can hide two opposite errors.
  let differing = 0;
  let firstDiff = '';
  for (const l of claimed) {
    const want = r2(mine.get(l.player_id) ?? 0);
    if (near(want, l.present_balance)) continue;
    differing++;
    firstDiff ||= `${l.player_name || l.player_id}: app ${l.present_balance}, recomputed ${want}`;
  }
  ok(`${c.name}: every player's balance agrees`, differing === 0,
    differing ? `${differing} player(s) differ; first — ${firstDiff}` : '');

  // Cash in hand: the same shape with the opposite predicate.
  const myCash = r2(db.prepare(`
    SELECT COALESCE(SUM(ch.amount), 0) t FROM charges ch
    JOIN gameweeks g ON g.id = ch.gameweek_id
    LEFT JOIN players s ON s.id = ${SETTLER}
    WHERE ${SETTLE_ON} = ? AND g.historical = 0 AND ch.settled_from_kitty = 0
      AND ${IS_CASH} AND ch.paid = 0`).get(c.id).t);
  const claimedCash = r2(ledgersRepo.cashOutstanding(c.id)
    .reduce((s, row) => s + (row.owed ?? 0), 0));
  checks++;
  if (near(myCash, claimedCash)) {
    console.log(`  ok    ${c.name}: cash still to collect ${myCash} agrees`);
  } else {
    FAIL(`${c.name}: cash still to collect`, `app says ${claimedCash}, recomputed ${myCash}`);
  }
}

/* ============================================ 4. The kitty is derived, not kept
   The kitty is a VIEW of the charges. So every generated row must still match
   the thing that generated it, and none may survive it. */
section('4. Kitty rows still match what generated them');

const gwKittyOrphans = db.prepare(`
  SELECT k.id FROM kitty k
  WHERE k.id LIKE 'k_gw_%' AND NOT EXISTS (
    SELECT 1 FROM gameweeks g WHERE k.id = 'k_gw_' || g.id)`).all();
ok('no kitty row for a deleted game', gwKittyOrphans.length === 0,
  gwKittyOrphans.slice(0, 5).map(k => k.id).join(', '));

const chargeKittyOrphans = db.prepare(`
  SELECT k.id FROM kitty k
  WHERE k.id LIKE 'k_charge_%' AND NOT EXISTS (
    SELECT 1 FROM charges ch WHERE k.id = 'k_charge_' || ch.id)`).all();
ok('no kitty row for a deleted charge', chargeKittyOrphans.length === 0,
  chargeKittyOrphans.slice(0, 5).map(k => k.id).join(', '));

// The sign lives in `kind`, never in `amount` — a negative expense is an income
// written the wrong way round and would be counted twice over.
const negativeKitty = db.prepare('SELECT COUNT(*) c FROM kitty WHERE amount < 0').get().c;
ok('no kitty row carries a negative amount', negativeKitty === 0, `${negativeKitty} row(s)`);

const badKind = db.prepare(
  "SELECT COUNT(*) c FROM kitty WHERE kind NOT IN ('income','expense')").get().c;
ok('every kitty row is income or expense', badKind === 0, `${badKind} row(s)`);

/* A DERIVED row with no contract belongs to no total. Nineteen had built up —
   written before kitty.contract_id existed and never rewritten — so every
   per-contract figure on screen was short by 131 between them, and the money
   was invisible rather than wrong, which is worse.

   Scoped to the rows that are derived from a game or an event, deliberately.
   A movement leg may face the CLUB-WIDE pot — paying the cashier back for a
   BBQ out of the kitty is exactly that — and its NULL contract is the correct
   answer, not a gap. Written as a blanket rule this would have failed the first
   time that happened, and a check that cries wolf is a check that gets turned
   off. */
const unattributed = db.prepare(`SELECT COUNT(*) c FROM kitty
  WHERE contract_id IS NULL AND (id LIKE 'k_gw_%' OR id LIKE 'k_event_%')`).get().c;
ok('every derived kitty row names its contract', unattributed === 0,
  `${unattributed} row(s) belong to no contract total — run reconcile-kitty.js`);

/* Both halves of a movement, or neither. The record and its legs are written in
   one transaction, so a movement whose legs have gone missing means something
   deleted them from underneath it. */
const halfMoved = db.prepare(`SELECT COUNT(*) c FROM movements m
  WHERE NOT EXISTS (SELECT 1 FROM kitty k WHERE k.scope = m.id)
    AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.id IN ('t_'||m.id||'_out', 't_'||m.id||'_in'))`).get().c;
ok('no movement has lost both its legs', halfMoved === 0, `${halfMoved} movement(s)`);

const strayLegs = db.prepare(`SELECT COUNT(*) c FROM kitty k
  WHERE k.scope LIKE 'mv_%' AND NOT EXISTS (SELECT 1 FROM movements m WHERE m.id = k.scope)`).get().c;
ok('no movement leg outlived its movement', strayLegs === 0, `${strayLegs} row(s)`);

/* Guest cash is revenue inside a game's line, never a receipt of its own. */
const perCharge = db.prepare("SELECT COUNT(*) c FROM kitty WHERE id LIKE 'k_charge_%'").get().c;
ok('no charge owns a kitty row of its own', perCharge === 0, `${perCharge} row(s)`);
sectionDone(6);

for (const c of contracts) {
  const net = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN kind = 'income' THEN amount ELSE -amount END), 0) n
    FROM kitty WHERE contract_id = ? OR (contract_id IS NULL AND scope = ?)`).get(c.id, c.id);
  console.log(`  info  ${c.name}: kitty nets ${r2(net.n)}`);
}

/* ===================== 4b. What each game actually put into the pot ==========
   Section 4 checks the SHAPE of the kitty rows — none orphaned, none negative,
   none left over from a deleted charge. It never checked the NUMBER, which is
   the thing the club actually reads. A kitty row is written once, by whatever
   path last touched the game; if a later edit takes a path that forgets to
   recompute, the row stays as it was and the pot quietly reports a profit the
   charges no longer support. Nothing in the app would notice, because every
   screen reads the stored row.

   So this recomputes each game's line from the charges, in SQL written from the
   prose rule rather than by calling the repo that wrote it:

     takings = contract charges + guest cash ACTUALLY COLLECTED
     line    = takings - what the pitch cost - water the pot paid for

   Four things make a charge contribute nothing: the kitty carrying it (a free
   place is paid for by not collecting, never by an expense), guest cash not yet
   handed over (real money, but not yet the club's), a historical game (already
   inside the opening baseline — crediting it again counts it twice), and water
   somebody else bought (they are credited a contribution instead, so taking it
   off the pot as well would charge the club twice for one bottle run). */
section("4b. Every game's kitty line, recomputed from its charges");

const gameLines = db.prepare(`
  WITH c AS (
    SELECT ch.gameweek_id AS gw,
           ch.settled_from_kitty AS from_kitty,
           ch.paid AS paid,
           ch.amount AS amount,
           CASE WHEN ch.settled_from_kitty = 0
                  AND (ch.settles_cash = 1
                       OR COALESCE(p.player_type, 'regular') = 'outside')
                THEN 1 ELSE 0 END AS is_cash
    FROM charges ch
    LEFT JOIN players p ON p.id = COALESCE(ch.charged_to, ch.player_id)
  )
  SELECT g.id, g.date, g.contract_id, g.historical,
         COALESCE(g.cost_per_gw, 0) AS pitch,
         CASE WHEN COALESCE(NULLIF(g.game_cost_paid_by, ''), 'self') = 'self'
              THEN COALESCE(g.game_cost, 0) ELSE 0 END AS water,
         COALESCE((SELECT SUM(amount) FROM c
                   WHERE c.gw = g.id AND from_kitty = 0 AND is_cash = 0), 0) AS contracted,
         COALESCE((SELECT SUM(amount) FROM c
                   WHERE c.gw = g.id AND from_kitty = 0 AND is_cash = 1 AND paid = 1), 0) AS cash_in,
         COALESCE((SELECT SUM(amount) FROM c
                   WHERE c.gw = g.id AND from_kitty = 0 AND is_cash = 1 AND paid = 0), 0) AS cash_due,
         COALESCE((SELECT SUM(amount) FROM c
                   WHERE c.gw = g.id AND from_kitty = 1), 0) AS carried,
         (SELECT COALESCE(SUM(CASE WHEN k.kind = 'income' THEN k.amount ELSE -k.amount END), 0)
          FROM kitty k WHERE k.scope = g.id) AS stored,
         (SELECT COUNT(*) FROM kitty k WHERE k.scope = g.id) AS rows_held
  FROM gameweeks g
  ORDER BY g.date
`).all();

const expectedOf = (g) => (g.historical
  ? 0 : r2(g.contracted + g.cash_in - g.pitch - g.water));

// A game's own row is `k_gw_<id>`. Anything else scoped to the game — there
// should be nothing, now that guest cash is folded in — would be counted by the
// pot but missed by a check that only read the one id, so `stored` above sums
// EVERY row facing this game and the extras are named separately below.
const wrongLine = gameLines.filter(g => !near(expectedOf(g), g.stored));
ok("every game's kitty line equals its charges less what the night cost",
  wrongLine.length === 0,
  wrongLine.slice(0, 8).map(g =>
    `${g.date}: pot says ${r2(g.stored)}, charges say ${expectedOf(g)}`
    + ` (${r2(g.contracted)} contracted + ${r2(g.cash_in)} cash`
    + ` - ${r2(g.pitch)} pitch${g.water ? ` - ${r2(g.water)} water` : ''})`).join('\n          '));

const extraRows = gameLines.filter(g => g.rows_held > 1);
ok('no game owns more than one kitty row', extraRows.length === 0,
  extraRows.slice(0, 5).map(g => `${g.date}: ${g.rows_held} rows`).join('; '));

const historicalPaid = gameLines.filter(g => g.historical && !near(g.stored, 0));
ok('no game behind the baseline is credited twice', historicalPaid.length === 0,
  historicalPaid.slice(0, 5).map(g => `${g.date}: ${r2(g.stored)}`).join('; '));

/* Every row in the pot belongs to a game, an event, a movement or a hand entry.
   A row scoped to something that is none of those is money in the total that
   nothing explains, which is the form a hallucinated figure would actually
   take. */
const unexplained = db.prepare(`
  SELECT k.id, k.label, k.kind, k.amount FROM kitty k
  WHERE k.scope IS NOT NULL AND k.scope <> ''
    AND NOT EXISTS (SELECT 1 FROM gameweeks g WHERE g.id = k.scope)
    AND NOT EXISTS (SELECT 1 FROM movements m WHERE m.id = k.scope)
    AND k.scope NOT LIKE 'ev_%' AND k.scope NOT LIKE 'xe_%'`).all();
ok('every kitty row points at something that exists', unexplained.length === 0,
  unexplained.slice(0, 5).map(k => `${k.id} (${k.kind} ${r2(k.amount)})`).join('; '));

/* A venue block payment is CASH, and the pitch it bought is already charged to
   the pot one night at a time. Writing the payment into the kitty as well would
   charge the club twice for one booking — the most expensive mistake available
   anywhere near this screen, so it is checked by name rather than trusted. */
const venueInPot = db.prepare(`SELECT COUNT(*) c FROM kitty
  WHERE scope LIKE 'vp_%' OR scope LIKE 'vc_%'
     OR LOWER(label) LIKE '%block booking%'`).get().c;
ok('no venue payment was written into the pot', venueInPot === 0,
  `${venueInPot} row(s) — the pitch is already charged per night`);

sectionDone(5);

/* What the pot is actually made of, per contract. Printed rather than judged:
   these are the figures the club reads, and seeing them beside the checks is
   what makes the checks worth running. */
{
  const byContract = new Map();
  for (const g of gameLines) {
    if (g.historical) continue;
    const acc = byContract.get(g.contract_id)
      || { games: 0, contracted: 0, cash_in: 0, cash_due: 0, carried: 0, pitch: 0, water: 0 };
    acc.games++;
    for (const f of ['contracted', 'cash_in', 'cash_due', 'carried', 'pitch', 'water']) {
      acc[f] += g[f];
    }
    byContract.set(g.contract_id, acc);
  }
  for (const c of contracts) {
    const a = byContract.get(c.id);
    if (!a) continue;
    console.log(`  info  ${c.name}: ${a.games} games · collected ${r2(a.contracted + a.cash_in)}`
      + ` (${r2(a.contracted)} off balances + ${r2(a.cash_in)} guest cash)`
      + ` less pitch ${r2(a.pitch)}${a.water ? ` and water ${r2(a.water)}` : ''}`
      + ` = ${r2(a.contracted + a.cash_in - a.pitch - a.water)}`);
    if (a.cash_due > 0.005) {
      console.log(`        ${r2(a.cash_due)} of guest cash is still to collect —`
        + ' it is not in the pot, and should not be');
    }
    if (a.carried > 0.005) {
      console.log(`        ${r2(a.carried)} of places the pot carried, which is why they are not takings`);
    }
  }
}

/* A night that cost nothing is either a gift or a figure nobody filled in, and
   the second inflates the pot by the whole pitch. Not a failure — the club does
   play the odd free night — but it is never not worth a look. */
const freeNights = gameLines.filter(g => !g.historical && g.pitch <= 0);
if (freeNights.length) {
  WARN(`${freeNights.length} game(s) recorded as costing nothing for the pitch`,
    freeNights.slice(0, 6).map(g => g.date).join(', ')
    + ' — each one adds its whole takings to the pot');
}

/* ============================= 4c. Padel moves money, it does not make any ===
   A padel session is four people splitting a court one of them paid for. The
   club is the bookkeeper and nothing else: every fils debited from one balance
   must be credited to another, the shares must add up to what the night cost,
   and none of it may reach the pot or the cashier. Recomputed here from the
   session rows, not from the repo that wrote them. */
section('4c. Padel splits the court and creates no money');

const padelSessions = db.prepare(`
  SELECT s.id, s.date, s.court, s.court_fee, s.racket_total, s.booked_by,
         (SELECT COUNT(*) FROM padel_players p WHERE p.session_id = s.id) AS n,
         (SELECT COALESCE(SUM(p.amount), 0) FROM padel_players p
           WHERE p.session_id = s.id) AS allocated
  FROM padel_sessions s ORDER BY s.date`).all();

const misSplit = padelSessions.filter(s =>
  !near(s.allocated, r2((s.court_fee || 0) + (s.racket_total || 0))));
ok('every padel session is split to the fils', misSplit.length === 0,
  misSplit.slice(0, 5).map(s =>
    `${s.date}: shares ${r2(s.allocated)}, night cost ${r2((s.court_fee || 0) + (s.racket_total || 0))}`)
    .join('; '));

// The pair rule. Each balance-settling participant owns exactly two rows that
// cancel; a lone leg is money appearing or vanishing.
const padelNet = db.prepare(
  "SELECT COALESCE(SUM(amount), 0) n FROM transactions WHERE id LIKE 't_padel_%'").get().n;
ok('padel transactions net to nothing', near(padelNet, 0), `they net ${r2(padelNet)}`);

const lonely = db.prepare(`
  SELECT p.id FROM padel_players p
  WHERE p.settle = 'balance' AND p.amount > 0
    AND ((SELECT COUNT(*) FROM transactions t
          WHERE t.id = 't_padel_out_' || p.id) <> 1
      OR (SELECT COUNT(*) FROM transactions t
          WHERE t.id = 't_padel_in_' || p.id) <> 1)`).all();
ok('every padel share off a balance has both its legs', lonely.length === 0,
  `${lonely.length} share(s) with a leg missing`);

// The other direction: a padel transaction whose participant row has gone, or
// which belongs to a settlement that should have moved nothing at all.
const strayPadel = db.prepare(`
  SELECT t.id FROM transactions t WHERE t.id LIKE 't_padel_%'
    AND NOT EXISTS (SELECT 1 FROM padel_players p
      WHERE t.id IN ('t_padel_out_' || p.id, 't_padel_in_' || p.id)
        AND p.settle = 'balance')`).all();
ok('no padel charge outlived the session it came from', strayPadel.length === 0,
  strayPadel.slice(0, 5).map(t => t.id).join(', '));

/* Cash between two players is between two players. A share marked paid on the
   day, or still owed to whoever booked, must have left no trace in a balance —
   putting it in one would make the club a party to a debt it is not owed and
   cannot collect. */
const cashInLedger = db.prepare(`
  SELECT p.id FROM padel_players p WHERE p.settle IN ('paid', 'owes')
    AND EXISTS (SELECT 1 FROM transactions t
      WHERE t.id IN ('t_padel_out_' || p.id, 't_padel_in_' || p.id))`).all();
ok('cash settled between players reached no balance', cashInLedger.length === 0,
  `${cashInLedger.length} share(s)`);

const padelInPot = db.prepare(
  "SELECT COUNT(*) c FROM kitty WHERE scope IN (SELECT id FROM padel_sessions)").get().c;
ok('no padel session reached the kitty', padelInPot === 0, `${padelInPot} row(s)`);

/* A guest keeps no account with the club, so their share is cash between them
   and whoever booked. A debit against a balance they do not hold is a row no
   screen can show and no total can include — money destroyed rather than
   moved — and it is the one mistake that half a roster of guests makes easy. */
const guestOnBalance = db.prepare(`
  SELECT p.id FROM padel_players p JOIN players pl ON pl.id = p.player_id
  WHERE pl.player_type = 'outside' AND (p.settle = 'balance' OR p.contract_id IS NOT NULL)`).all();
ok('no guest was charged against a balance', guestOnBalance.length === 0,
  `${guestOnBalance.length} guest share(s) pointed at an account`);

/* Both legs of a share land on one contract, so both people must keep an
   account there. A leg facing a ledger row that does not exist lands nowhere
   and the pair stops cancelling. */
const legWithoutLedger = db.prepare(`
  SELECT t.id FROM transactions t WHERE t.id LIKE 't_padel_%'
    AND NOT EXISTS (SELECT 1 FROM ledgers l
      WHERE l.player_id = t.player_id AND l.contract_id = t.contract_id)`).all();
ok('every padel leg lands on an account that exists', legWithoutLedger.length === 0,
  legWithoutLedger.slice(0, 5).map(t => t.id).join(', '));

sectionDone(8);

if (padelSessions.length) {
  const owed = db.prepare(`SELECT COALESCE(SUM(amount), 0) n FROM padel_players
    WHERE settle = 'owes'`).get().n;
  const spent = padelSessions.reduce((a, s) => a + (s.court_fee || 0) + (s.racket_total || 0), 0);
  console.log(`  info  ${padelSessions.length} padel session(s), ${r2(spent)} of court and rackets`
    + ' split between the people who played');
  if (owed > 0.005) {
    console.log(`        ${r2(owed)} still owed in cash to whoever booked —`
      + ' no balance is waiting on it');
  }
}

/* ================================================== 5. Analytics, recomputed ==
   The record every rate and streak on the Results screen is built from. This
   was wrong in production twice, both times because the code agreed with
   itself. Recomputed here with no shared helper. */
section('5. Player records, recomputed from the result rows');

const results = new Map();
for (const g of db.prepare(
  'SELECT gameweek_id, team_a_name, team_b_name, result FROM game_results').all()) {
  results.set(g.gameweek_id, g);
}
const scoreText = new Map();
for (const g of db.prepare(
  "SELECT id, score FROM gameweeks WHERE TRIM(COALESCE(score,'')) <> ''").all()) {
  scoreText.set(g.id, g.score);
}

/* An independent reading of a score line — NOT results_import.js.
   The club writes results four ways, and all four have appeared in the data:
     "Blue win 7-5"   "won by Blue"   "8-7 BLUES"   "12-9 to the blues"
   A first version of this handled only the first and reported seventeen players
   as wrong. The app was right and this was not, which is worth remembering: an
   independent check that is merely weaker produces false alarms, and a check
   nobody believes gets switched off. */
function readScore(text) {
  const t = String(text || '').toLowerCase();
  if (/\b(draw|drew|tie|tied|even)\b/.test(t)) return 'draw';
  // The trailing \d* is not decoration: a side with no colour marked is called
  // "Team 2", and [a-z]+ stops dead at the space before the digit.
  const m = t.match(/\b([a-z]+\s*\d*)\s*(?:team\s*)?(?:win|wins|won)\b/)     // Blue win 7-5
    || t.match(/\b(?:win|wins|won)\s*(?:by|for|to)?\s*(?:the\s+)?([a-z]+\s*\d*)/) // won by Blue
    || t.match(/\d+\s*[-–:]\s*\d+\s*(?:to\s*)?(?:the\s+)?([a-z]+)/);         // 12-9 to the blues
  return m ? m[1].trim() : null;
}
/* "Blue" on the charge and "BLUES" in the sentence are the same side.
   "Team 1" and "Team 2" are NOT, and this said they were: stripping every
   character that is not a letter threw away the only thing telling them
   apart, so both folded to "team" and every player in such a game counted as
   a winner. That is not a quibble — 8 October has no colours, and this check
   went on agreeing that the losing six had won after the app had been
   corrected. Digits are part of a side's name. */
const sameSide = (a, b) => {
  const n = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/s$/, '');
  return !!n(a) && n(a) === n(b);
};

const sidesOf = db.prepare(
  "SELECT DISTINCT team FROM charges WHERE gameweek_id = ? AND TRIM(team) <> ''");

/* A game with three or more sides is a tournament and produces no head-to-head
   result, so it belongs in nobody's win/loss column. Worked out here from the
   charges rather than by importing the app's own helper — the point of this
   file is not to share a definition with the thing it checks. */
const gameType = db.prepare('SELECT game_type FROM gameweeks WHERE id = ?');
const isTourney = (gw) => gameType.get(gw)?.game_type === 'tournament'
  || new Set(sidesOf.all(gw).map(r => String(r.team).toLowerCase().trim())).size >= 3;

const players = db.prepare(`SELECT DISTINCT p.id, p.name FROM players p
  JOIN charges ch ON ch.player_id = p.id ORDER BY p.name`).all();

let compared = 0;
let mismatched = 0;
const detail = [];
for (const p of players) {
  const rows = db.prepare(`SELECT ch.team, g.id AS gw FROM charges ch
    JOIN gameweeks g ON g.id = ch.gameweek_id WHERE ch.player_id = ?`).all(p.id);

  let w = 0;
  let d = 0;
  let l = 0;
  let unknown = 0;
  let tourneys = 0;
  for (const row of rows) {
    if (isTourney(row.gw)) { tourneys++; continue; }
    const team = String(row.team || '').trim();
    if (!team) { unknown++; continue; }

    // The result row is the record; the sentence is the fallback. Same order of
    // preference the app states, worked out here from scratch.
    const gr = results.get(row.gw);
    let winner = null;
    if (gr) {
      winner = gr.result === 'draw' ? 'draw'
        : (gr.result === 'a_wins' ? gr.team_a_name : gr.team_b_name);
    } else if (scoreText.has(row.gw)) {
      winner = readScore(scoreText.get(row.gw));
    }

    if (!winner) { unknown++; continue; }
    if (winner === 'draw') { d++; continue; }
    if (sameSide(team, winner)) { w++; continue; }
    // Only a loss if the game really had another side to lose to.
    if (sidesOf.all(row.gw).length >= 2) l++; else unknown++;
  }

  const app = statsRepo.matchRecord(p.id);
  compared++;
  if (app.wins === w && app.draws === d && app.losses === l
    && (app.tournaments ?? 0) === tourneys) continue;
  mismatched++;
  if (detail.length < 10) {
    detail.push(`${p.name}: app ${app.wins}W ${app.draws}D ${app.losses}L`
      + ` ${app.tournaments ?? 0}T / recomputed ${w}W ${d}D ${l}L ${tourneys}T`
      + ` (${unknown} this could not resolve)`);
  }
}
checks++;
if (mismatched) {
  WARN(`${mismatched} of ${compared} player records differ from an independent recompute`,
    detail.join('\n          '));
} else {
  console.log(`  ok    all ${compared} player records agree`);
}

// Whatever the rates are computed over, they cannot exceed the games played.
let rateBad = 0;
for (const p of players) {
  const a = statsRepo.matchRecord(p.id);
  if (a.wins + a.draws + a.losses + a.unknown !== a.games) rateBad++;
  if (a.captainWins > a.captainDecided || a.captainDecided > a.captainGames) rateBad++;
  if (a.captainGames > a.games) rateBad++;
}
ok('every record adds up to the games played', rateBad === 0, `${rateBad} inconsistency(ies)`);

/* The check above compares two readings of the result ROW, so a wrong row
   moves both and neither notices — it was silent while 8 October recorded a
   result between "Team 1" and "B", a side nobody in the club was on, and
   credited all twelve players with the win. These two look at the row itself.

   First: both sides named in a result have to be sides somebody was actually
   charged on. A result against a team with no players is not a result. */
let ghost = 0;
const ghostDetail = [];
for (const [gw, r] of results) {
  const sides = sidesOf.all(gw).map(s => s.team);
  if (sides.length < 2) continue;                 // reported on its own below
  for (const name of [r.team_a_name, r.team_b_name]) {
    if (!sides.some(s => sameSide(s, name))) {
      ghost++;
      const d = db.prepare('SELECT date FROM gameweeks WHERE id = ?').get(gw)?.date;
      if (ghostDetail.length < 6) ghostDetail.push(`${d}: result names "${name}", sides are ${sides.join(' / ')}`);
    }
  }
}
ok('every result is between two sides that were played', ghost === 0,
  ghostDetail.join('\n          '));

/* Second: a game that was played has two sides. One side means the roster
   parsed wrong, and everybody in it is about to be recorded as a winner. */
let lopsided = 0;
const lopDetail = [];
for (const g of db.prepare(`SELECT id, date, historical FROM gameweeks`).all()) {
  if (isTourney(g.id)) continue;
  const n = sidesOf.all(g.id).length;
  const played = db.prepare('SELECT COUNT(*) c FROM charges WHERE gameweek_id = ?').get(g.id).c;
  if (played > 1 && n === 1) {
    lopsided++;
    if (lopDetail.length < 6) lopDetail.push(`${g.date}: ${played} players, all on one side`);
  }
}
ok('no game has everybody on one side', lopsided === 0, lopDetail.join('\n          '));

/* ================================================== 6. What is still missing */
section('5b. Every night has a price behind it');

// Two different kinds of cover, and a night can be missing either.
//
//   a RATE CARD says what the PLAYERS were charged. Without one the game was
//   priced from the contract's current figures, which is today's answer to a
//   question about a night in the past.
//
//   a VENUE BOOKING says what the GROUND charged. Without one the pitch cost
//   on the night is whatever was typed, and the P&L has nothing to check it
//   against.
//
// Reported, never judged: a night with no booking is usually a deal nobody
// has entered yet, not a defect. Matched by ground, because an hour bought
// from O365 is used up by playing at O365 — which is why a Mon/Thu night
// played at Koora comes off Koora's bundle and not O365's.
const nightsNoCard = db.prepare(`
  SELECT c.name, g.date FROM gameweeks g JOIN contracts c ON c.id = g.contract_id
  WHERE g.historical = 0 AND NOT EXISTS (
    SELECT 1 FROM contract_rate_cards r
    WHERE r.contract_id = g.contract_id AND r.effective_from <= g.date)
  ORDER BY g.date`).all();
if (nightsNoCard.length) {
  WARN(`${nightsNoCard.length} night(s) played before any rate card starts`,
    nightsNoCard.slice(0, 6).map(g => `${g.name} ${g.date}`).join('; '));
} else { checks++; }

const nightsNoBooking = db.prepare(`
  SELECT c.name, g.date,
         COALESCE(NULLIF(TRIM(g.venue), ''), c.venue, '') AS ground, g.cost_per_gw
  FROM gameweeks g JOIN contracts c ON c.id = g.contract_id
  WHERE g.historical = 0 AND NOT EXISTS (
    SELECT 1 FROM venue_contracts v
    WHERE LOWER(TRIM(v.vendor)) = LOWER(TRIM(COALESCE(NULLIF(TRIM(g.venue), ''), c.venue, '')))
      AND v.start_date <= g.date AND (v.end_date IS NULL OR v.end_date >= g.date))
  ORDER BY g.date`).all();
if (nightsNoBooking.length) {
  const byGround = {};
  for (const g of nightsNoBooking) {
    byGround[g.ground] = byGround[g.ground] || { n: 0, first: g.date, last: g.date };
    byGround[g.ground].n += 1;
    byGround[g.ground].last = g.date;
  }
  WARN(`${nightsNoBooking.length} night(s) with no venue booking behind them`,
    Object.entries(byGround)
      .map(([v, d]) => `${v || '(no ground)'}: ${d.n} from ${d.first} to ${d.last}`)
      .join('; '));
} else { checks++; }

// A booking that has run out of hours is the other half of the same question:
// the nights after it are being played on money that is gone.
for (const v of db.prepare('SELECT * FROM venue_contracts').all()) {
  const covered = (Number(v.sessions_total) || 0) + (Number(v.free_sessions) || 0);
  if (!covered) continue;
  const used = db.prepare(`
    SELECT COALESCE(SUM(COALESCE(g.hours, 1)), 0) h FROM gameweeks g
    LEFT JOIN contracts c ON c.id = g.contract_id
    WHERE g.historical = 0 AND g.date >= ? AND g.date <= ?
      AND LOWER(TRIM(COALESCE(NULLIF(TRIM(g.venue), ''), c.venue, ''))) = LOWER(TRIM(?))`)
    .get(v.start_date, v.end_date || '9999-12-31', v.vendor).h;
  checks++;
  if (used > covered) {
    WARN(`${v.vendor} booking from ${v.start_date} is over its hours`,
      `${used} played against ${covered} bought`);
  }
}
sectionDone(2);

section('6. Known gaps');

const unscored = db.prepare(`SELECT c.name, g.date, g.historical FROM gameweeks g
  JOIN contracts c ON c.id = g.contract_id
  LEFT JOIN game_results gr ON gr.gameweek_id = g.id
  WHERE gr.gameweek_id IS NULL AND TRIM(COALESCE(g.score, '')) = ''
  ORDER BY c.sort, g.date`).all();
console.log(`  info  ${unscored.length} game(s) with no result at all`);
for (const g of unscored) {
  console.log(`          ${g.name}  ${g.date}${g.historical ? '  (imported)' : ''}`);
}

const logins = db.prepare(`SELECT
    (SELECT COUNT(*) FROM players WHERE COALESCE(is_sandbox,0) = 0) AS players,
    (SELECT COUNT(*) FROM auth_users WHERE role = 'player' AND is_active = 1) AS active,
    (SELECT COUNT(*) FROM auth_users WHERE role = 'player' AND requires_pin_change = 1) AS unchanged
  `).get();
console.log(`  info  ${logins.active} of ${logins.players} players have a login;`
  + ` ${logins.unchanged} still on the PIN they were issued`);

const hidden = db.prepare(
  'SELECT name FROM players WHERE hide_from_sheet = 1 ORDER BY name').all().map(p => p.name);
console.log(`  info  hidden from the Standing sheet by hand: ${hidden.join(', ') || 'nobody'}`);

/* ---- Report ---- */
console.log('');
console.log(`${fails ? 'FAIL' : 'OK'} — ${checks} checks, ${fails} failed, ${warns} warning(s)`);
process.exit(fails ? 1 : 0);
