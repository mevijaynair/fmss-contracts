// gameweeks.js — match records + their per-player charges (+ edit with audit trail).
import { db } from '../db.js';
import { ledgersRepo } from './ledgers.js';
import { auditRepo } from './audit.js';
import { gameResultsRepo } from './game_results.js';
import { normaliseScore, winningTeam } from '../results_import.js';
import { parseTeams } from '../parser.js';
import { contractsRepo } from './contracts.js';


const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Write one derived kitty row, or remove it if it nets to nothing.
 *
 * The kitty stores sign in `kind` and magnitude in `amount`, so a net loss is
 * an expense rather than a negative income. Every game-derived row carries the
 * gameweek id in `scope`, which is what lets deleting a game take its kitty
 * entries with it — kitty has no foreign key to cascade on.
 *
 * Deletes first, always: that makes every caller idempotent, so recomputing
 * twice, or toggling a collection on and off, can never leave a duplicate or a
 * stale row behind.
 */
function writeKittyRow(id, net, label, date, scope, contractId = null) {
  db.prepare('DELETE FROM kitty WHERE id = ?').run(id);
  const amount = round2(Math.abs(net));
  if (amount < 0.01) return;
  db.prepare(`INSERT INTO kitty (id,kind,label,amount,date,scope,contract_id,historical,created_at)
              VALUES (?,?,?,?,?,?,?,0,?)`)
    .run(id, net > 0 ? 'income' : 'expense', label, amount,
      date || new Date().toISOString().slice(0, 10), scope || '', contractId,
      new Date().toISOString());
}

/**
 * One guest's cash, in or out of the kitty, keyed to the charge that owes it.
 *
 * An out-of-contract player hands over cash rather than drawing on a prepaid
 * balance, so the money genuinely arrives in the club's hands only when it is
 * collected. A contract player's charge was already funded by their balance,
 * so settling it moves nothing and belongs in the game's own entry instead.
 *
 * Safe to call for a charge that no longer exists — it clears the row and stops,
 * which is what removing a player from a game needs.
 */
/**
 * Remove the per-charge kitty row a guest payment used to own.
 *
 * A guest's cash was banked as its own kitty INCOME line — "Suresh paid for the
 * game on 2026-08-08", +40 — which read as though the pot had received it. It
 * had not: the guest hands the cash to the cashier, who has already paid for the
 * pitch out of pocket. The kitty is where profit and loss flow, so a guest's
 * payment belongs in the game's profit as revenue, not in the pot as a receipt.
 * recomputeGameKitty folds it in now, so this only clears what it used to write.
 *
 * The arithmetic is unchanged: the game line was `contracted - pitch - water`
 * with the cash beside it, and is now `contracted + cash - pitch - water` on one
 * line. Same number, one row, and it says what it is.
 *
 * Kept as a function rather than deleted because three charge-mutation paths
 * call it, and a charge that stops being cash still has to lose its old row.
 */
function syncGuestCashToKitty(chargeId) {
  db.prepare('DELETE FROM kitty WHERE id = ?').run(`k_charge_${chargeId}`);
}

/**
 * Rebuild every kitty entry this game owes, from the charges as they stand now.
 *
 * The kitty used to be committed by a confirm() dialog in the browser *after*
 * the game had already been saved, so declining it — or closing the tab, or any
 * error in between — left a committed game whose money never reached the pot.
 * Deriving the entries here instead means there is no window in which the two
 * can disagree: whatever the charges say, the kitty says.
 *
 * Two kinds of row, because the money arrives at two different times. Contract
 * charges are funded from balances the club already holds, so they land with
 * the game, net of the pitch and the water. Guest cash lands when the guest
 * actually hands it over, which is usually later. Their sum is the game's true
 * profit once everyone has settled.
 *
 * Historical games are left alone: they are already inside the opening snapshot,
 * and crediting them again would count that money twice.
 */
function recomputeGameKitty(gameweekId) {
  const gw = db.prepare('SELECT * FROM gameweeks WHERE id = ?').get(gameweekId);
  if (!gw) return;

  const charges = db.prepare(`SELECT ch.id, ch.amount, ch.settled_from_kitty, ch.paid,
      CASE WHEN ch.settled_from_kitty = 0
             AND (ch.settles_cash = 1
                  OR COALESCE(p.player_type,'regular') = 'outside')
           THEN 1 ELSE 0 END AS is_cash
    FROM charges ch LEFT JOIN players p ON p.id = COALESCE(ch.charged_to, ch.player_id)
    WHERE ch.gameweek_id = ?`).all(gameweekId);

  let contracted = 0;
  let guestCash = 0;
  for (const ch of charges) {
    // Clears any k_charge_ row this charge still owns. Guest cash used to be
    // banked as its own kitty income line; it is folded into the game below now,
    // so the only job left here is to take the old rows away.
    syncGuestCashToKitty(ch.id);
    // A charge the pot carries brings in nothing. There is no separate expense
    // for it: the kitty pays by simply not collecting, which is what leaving it
    // out of the game's income already does. Adding an expense on top would
    // charge the pot twice for one free place.
    if (ch.settled_from_kitty) continue;
    // Guest cash counts once the guest has actually handed it over. Until then
    // the game is short by exactly that much, which is true — the cashier is out
    // of pocket for it, and "has the guest paid up" is the one thing left to
    // chase. It is reported as cash to collect, never as kitty income.
    if (ch.is_cash) { if (ch.paid) guestCash += Number(ch.amount) || 0; }
    else contracted += Number(ch.amount) || 0;
  }
  const takings = round2(contracted + guestCash);
  // A game that becomes historical — pulled behind a closed baseline — must give
  // its entry back rather than keep it. Writing zero is how that row is removed,
  // so the check lands here and not as an early return that leaves it standing.
  const pitch = Number(gw.cost_per_gw) || 0;
  // Water comes off the pot only when the pot bought it. When a player buys it
  // they are credited a contribution for the same amount — the club owes them
  // instead — so taking it off the kitty as well would charge the club twice for
  // one bottle run: once in cash that never left, and again as a debt to the
  // player. Who paid changes where the cost lands, not how much it was.
  const payer = gw.game_cost_paid_by || 'self';
  const water = payer === 'self' ? Number(gw.game_cost) || 0 : 0;
  // One line per gameweek, and it is the profit or the loss — nothing else. The
  // pot is not a till the night's takings pass through; it is what is left when
  // the game has paid for itself.
  writeKittyRow(`k_gw_${gameweekId}`,
    gw.historical ? 0 : round2(takings - pitch - water),
    `Game on ${gw.date}: collected ${takings}`
    + (guestCash ? ` (incl. ${round2(guestCash)} guest cash)` : '')
    + ` less pitch ${pitch}` + (water ? ` and water ${water}` : ''),
    gw.date, gameweekId, gw.contract_id);
}

/**
 * Read a typed score into the three places a result actually lives.
 *
 * A game's result is stored three times over: `score` as readable text,
 * `scoreline` as "a-b", and a game_results row that every statistic is built
 * from. Game Day writes all three. Editing the score from the Season panel wrote
 * only the text, so a corrected scoreline read right on screen and counted for
 * nothing — 20 August says "Red win 13-9" with a 0-0 scoreline and no result row
 * at all.
 *
 * Accepts what a person would actually type: "13-9", "Red win 13-9", or
 * "Red 13 - Blue 9". A named winner is believed over position, because "Blue win
 * 7-5" means Blue scored seven no matter which team is listed first.
 *
 * Returns null when nothing numeric can be found, which clears the result rather
 * than guessing — an empty score box means the game has no recorded result.
 */
function parseScore(raw, aName, bName) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const num = (s) => Number(String(s).replace(/\D/g, ''));
  const quote = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /**
   * The names of the two sides, then any bare word.
   *
   * The pattern used to be `[A-Za-z]+` alone, which cannot express a side
   * called "Team 2" — it has a space and a digit — and that is the name the
   * roster parser gives a side when no colour was marked. "Team 2 win 9-8"
   * therefore matched nothing here, fell through to the bare "9-8" branch,
   * and was read in listed order: the FIRST side was recorded as winning a
   * game the second one won. The real names go first in the alternation so
   * they are preferred over the generic word.
   */
  const SIDE = `${quote(aName)}|${quote(bName)}|[A-Za-z]+`;

  /**
   * Is the side named in the text the second one?
   *
   * The trailing s comes off both, because the club writes "Blues win" and
   * the side is called "Blue". Compared exactly, that is not team B, so a
   * Blue win was recorded as a Red one whenever Blue was listed second —
   * silent, and the opposite of what the sentence says. winningTeam() in
   * results_import.js has always been plural-tolerant; this was not, which
   * is why the Results screen and the Season panel could disagree.
   */
  const fold = (s) => String(s).trim().toLowerCase().replace(/s$/, '');
  const isB = (s) => fold(s) === fold(bName);

  // "<team> win 13-9" / "<team> won 13 - 9"
  const won = text.match(new RegExp(`(${SIDE})\\s*(?:win|won|wins)\\s*(\\d+)\\s*[-–:]\\s*(\\d+)`, 'i'));
  if (won) {
    const hi = Math.max(num(won[2]), num(won[3]));
    const lo = Math.min(num(won[2]), num(won[3]));
    return isB(won[1]) ? { a: lo, b: hi } : { a: hi, b: lo };
  }
  // "Red 13 - Blue 9"
  const named = text.match(
    new RegExp(`(${SIDE})\\s*(\\d+)\\s*[-–:]\\s*(${SIDE})\\s*(\\d+)`, 'i'));
  if (named) {
    return isB(named[1])
      ? { a: num(named[4]), b: num(named[2]) }
      : { a: num(named[2]), b: num(named[4]) };
  }
  // Bare "13-9", read in listed order.
  const bare = text.match(/(\d+)\s*[-–:]\s*(\d+)/);
  return bare ? { a: num(bare[1]), b: num(bare[2]) } : null;
}

/** The sentence a person reads, built from the numbers so the two always agree. */
function scoreSentence(a, b, aName, bName) {
  if (a === b) return `${aName} ${a} - ${bName} ${b} (draw)`;
  return `${a > b ? aName : bName} win ${Math.max(a, b)}-${Math.min(a, b)}`;
}

function applyScore(gameweekId, rawScore) {
  const existing = db.prepare('SELECT team_a_name, team_b_name FROM game_results WHERE gameweek_id = ?')
    .get(gameweekId);
  // Team names, in preference order: what the result already said, what the
  // charges say, then the house colours.
  // In the order the teams were written down, not alphabetically: the first team
  // in the pasted message is team A, which is what every existing result row and
  // every scoreline already assumes. Sorting by name made Blue team A and turned
  // "13-9" into a Blue win.
  const teams = db.prepare(
    `SELECT team FROM charges WHERE gameweek_id = ? AND team <> ''
     GROUP BY team ORDER BY MIN(rowid)`)
    .all(gameweekId).map(r => r.team);
  const aName = existing?.team_a_name || teams[0] || 'Red';
  const bName = existing?.team_b_name || teams[1] || 'Blue';

  const parsed = parseScore(rawScore, aName, bName);
  if (!parsed) {
    db.prepare('DELETE FROM game_results WHERE gameweek_id = ?').run(gameweekId);
    db.prepare("UPDATE gameweeks SET score = '', scoreline = '' WHERE id = ?").run(gameweekId);
    return null;
  }

  const { a, b } = parsed;
  db.prepare('UPDATE gameweeks SET score = ?, scoreline = ? WHERE id = ?')
    .run(scoreSentence(a, b, aName, bName), `${a}-${b}`, gameweekId);
  if (existing) gameResultsRepo.update(db, gameweekId, aName, bName, a, b);
  else gameResultsRepo.create(db, gameweekId, aName, bName, a, b);
  return { a, b, aName, bName };
}

/**
 * One night, one game — across every contract, not just within one.
 *
 * The club plays Mon/Thu at O365 and Saturdays at Koora, and it cannot be in
 * two places at once. Before this, nothing stopped the same date carrying a
 * live game on both: the 19th of September was a Saturday filed under Mon/Thu,
 * and had a Saturday game been entered for it too, the club would have had two
 * games, two pitch costs and two sets of charges for one evening, with nothing
 * anywhere saying so.
 *
 * Historical games are exempt. They come from imported sheets that predate the
 * baseline, and refusing one now would block a correction to the past rather
 * than prevent a mistake in the present.
 */
function assertDateFree(date, exceptId = null) {
  if (!date) return;
  const clash = db.prepare(
    `SELECT g.id, g.contract_id, c.name FROM gameweeks g
     LEFT JOIN contracts c ON c.id = g.contract_id
     WHERE g.date = ? AND g.historical = 0 AND g.id <> COALESCE(?, '')`)
    .get(date, exceptId);
  if (clash) {
    throw new Error(
      `There is already a ${clash.name || clash.contract_id} game on ${date}. `
      + 'The club cannot be in two places on one night — move or delete that one first.');
  }
}

export const gameweeksRepo = {
  assertDateFree,

  /**
   * A game was filed under the wrong contract. Move it.
   *
   * Which contract a game belongs to decides three separate things, and all
   * three have to move together or the game ends up half in each: which
   * ledger its charges come off, what the pitch cost, and which venue booking
   * the night is priced against. Moving the row alone would leave thirteen
   * charges drawing on a balance the game no longer belongs to.
   *
   * What it deliberately does NOT do is reprice the players. The rate card is
   * a price list for a night, and that night has been played and partly
   * settled in cash — two of these charges were collected at the door. Raising
   * a charge somebody has already handed money over for is not a correction,
   * it is a new bill, and it is not this operation's to send.
   *
   * Reconciled before the commit, as everything that moves money is: each
   * player's total across BOTH contracts must be exactly what it was, because
   * a charge changing which balance it comes off moves it between two of their
   * pockets and must not alter what is in them altogether.
   */
  /**
   * Put a game on the night it was actually played.
   *
   * A date typed wrong is the easiest mistake on the whole app and, until now,
   * the only cure was deleting the game and entering twelve people again. It is
   * also a mistake with consequences: the night sits under the wrong fixture,
   * the real one reads as never played, and every "last played" date for twelve
   * people is out by three days.
   *
   * The money does not move. Deliberately: a date can cross a rate card, and
   * re-pricing a night because somebody fixed a typo would quietly change what
   * twelve people owe. So the charges are left exactly as they are, every
   * balance is reconciled before and after, and the move is rolled back if a
   * single one of them shifts. If the new date falls under a different card,
   * that is reported rather than acted on — repricing is `reprice-games.js`,
   * which is a decision somebody makes on purpose.
   *
   * What DOES follow the game: its kitty line, which carries the date it was
   * earned on, and its place in the fixture list.
   */
  changeDate(gameweekId, newDate) {
    const gw = db.prepare('SELECT * FROM gameweeks WHERE id = ?').get(gameweekId);
    if (!gw) throw new Error('No such game');
    const date = String(newDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('A game needs a date (YYYY-MM-DD)');
    if (date === gw.date) return this.get(gameweekId);
    if (gw.historical) {
      throw new Error('A historical game is inside the opening baseline — '
        + 'moving its date would move money the baseline already accounts for');
    }
    assertDateFree(date, gameweekId);

    const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const settlers = db.prepare(
      'SELECT DISTINCT COALESCE(charged_to, player_id) AS pid FROM charges WHERE gameweek_id = ?')
      .all(gameweekId).map(r => r.pid);
    const totalFor = (pid) => r2(ledgersRepo.forPlayer(pid)
      .reduce((s, l) => s + l.present_balance, 0));
    const before = Object.fromEntries(settlers.map(p => [p, totalFor(p)]));

    db.exec('BEGIN');
    try {
      db.prepare('UPDATE gameweeks SET date = ? WHERE id = ?').run(date, gameweekId);
      // The pot records what a night earned ON that night, so the entry moves
      // with it. Rebuilt rather than patched, so the label says the new date
      // too — a line reading "Game on 2026-11-23" under a game played on the
      // 26th is the same confusion one level down.
      recomputeGameKitty(gameweekId);

      const drift = settlers
        .map(p => [p, before[p], totalFor(p)])
        .filter(([, was, now]) => was !== now)
        .map(([p, was, now]) => `${p}: ${was} -> ${now}`);
      if (drift.length) {
        throw new Error('Changing the date would have changed what people hold, '
          + `so nothing was done: ${drift.join('; ')}`);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    // Said, not done. The night now falls under a different price, and whether
    // to apply it is a decision with twelve people's money in it.
    const wasCard = contractsRepo.cardOn(gw.contract_id, gw.date);
    const nowCard = contractsRepo.cardOn(gw.contract_id, date);
    const repriced = wasCard?.id !== nowCard?.id;
    return {
      ...this.get(gameweekId),
      moved_from: gw.date,
      rate_card_changed: repriced,
      rate_card_note: repriced
        ? `${gw.date} and ${date} fall under different rate cards. The charges were `
          + 'left exactly as they were — nobody\'s balance moved. Reprice the night '
          + 'deliberately if that is what you want.'
        : null,
    };
  },

  moveToContract(gameweekId, contractId, { costPerGw = null } = {}) {
    const gw = db.prepare('SELECT * FROM gameweeks WHERE id = ?').get(gameweekId);
    if (!gw) throw new Error('No such game');
    const target = db.prepare('SELECT id, name, cost_per_gw FROM contracts WHERE id = ?')
      .get(contractId);
    if (!target) throw new Error(`No such contract: ${contractId}`);
    if (gw.contract_id === contractId) return this.get(gameweekId);
    if (gw.historical) throw new Error('A historical game is inside the opening baseline — moving it would move money the baseline already accounts for');
    assertDateFree(gw.date, gameweekId);

    const settlers = db.prepare(
      `SELECT DISTINCT COALESCE(charged_to, player_id) AS pid FROM charges WHERE gameweek_id = ?`)
      .all(gameweekId).map(r => r.pid);
    const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const totalFor = (pid) => r2(ledgersRepo.forPlayer(pid)
      .reduce((s, l) => s + l.present_balance, 0));
    const before = Object.fromEntries(settlers.map(p => [p, totalFor(p)]));
    const pitch = costPerGw === null ? Number(target.cost_per_gw) || 0 : r2(costPerGw);

    db.exec('BEGIN IMMEDIATE');
    try {
      // A ledger row on the new contract for everyone whose balance now carries
      // this game, or their charge lands on an account that does not exist.
      for (const pid of settlers) ledgersRepo.ensure(pid, contractId);
      db.prepare('UPDATE gameweeks SET contract_id = ?, cost_per_gw = ?, gw_number = ? WHERE id = ?')
        .run(contractId, pitch, this.nextGwNumber(contractId), gameweekId);
      // A charge naming the contract it came from would keep settling against
      // it, which is the half-moved state this exists to prevent. Only ones
      // pointing at the OLD contract are cleared: a genuine cross-contract dip
      // — somebody paying for this night out of their other pot — is a
      // decision that survives the move.
      db.prepare(`UPDATE charges SET settle_contract_id = NULL
                  WHERE gameweek_id = ? AND settle_contract_id = ?`)
        .run(gameweekId, gw.contract_id);
      recomputeGameKitty(gameweekId);

      const drift = settlers
        .map(p => [p, before[p], totalFor(p)])
        .filter(([, was, now]) => was !== now)
        .map(([p, was, now]) => `${p}: ${was} -> ${now}`);
      if (drift.length) {
        throw new Error('Moving the game would have changed what people hold, '
          + `so nothing was done: ${drift.join('; ')}`);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return this.get(gameweekId);
  },

  // Exposed for the one-off reconcile script, which rebuilds the pot from games
  // that predate the derived entries.
  recomputeGameKitty,
  all(contractId) {
    const sql = contractId
      ? 'SELECT * FROM gameweeks WHERE contract_id = ? ORDER BY date DESC, gw_number DESC'
      : 'SELECT * FROM gameweeks ORDER BY date DESC';
    const rows = contractId ? db.prepare(sql).all(contractId) : db.prepare(sql).all();
    if (!rows.length) return rows;

    // One aggregate query for every gameweek in this result, instead of the
    // four per-row queries (chargeTotal/chargeCount/paidCount/pendingAmount)
    // this used to run for each row — that was 4N queries for N gameweeks,
    // paid even by callers (import-duplicate-detection, contract summaries)
    // that never read paid_count/pending_amount at all.
    const ids = rows.map(g => g.id);
    const placeholders = ids.map(() => '?').join(',');
    // What is still outstanding is only the cash a guest owes. A contract
    // player's charge came out of a balance the club already holds, so it is
    // settled the moment the game is recorded and its `paid` flag means nothing
    // — nothing ever sets it. Counting those as unpaid made a normal game read
    // "400 pending, 0% collected" when the only money actually outstanding was
    // the guest cash.
    const awaitingCash = `ch.settled_from_kitty = 0
      AND (ch.settles_cash = 1 OR COALESCE(sp.player_type,'regular') = 'outside')
      AND ch.paid = 0`;
    const stats = db.prepare(`
      SELECT ch.gameweek_id,
             COUNT(*) AS charges_count,
             COALESCE(SUM(ch.amount), 0) AS charged,
             COALESCE(SUM(CASE WHEN ${awaitingCash} THEN 0 ELSE 1 END), 0) AS paid_count,
             COALESCE(SUM(CASE WHEN ${awaitingCash} THEN ch.amount ELSE 0 END), 0) AS pending_amount,
             -- Who to go and ask, and for how much. A total on its own tells you
             -- money is out there without telling you whose pocket it is in,
             -- which is the one thing needed to collect it. Packed as
             -- name|amount pairs joined by ';' — neither character occurs in a
             -- player name — and NULLs are skipped, so this is empty for a game
             -- with nothing outstanding.
             GROUP_CONCAT(CASE WHEN ${awaitingCash}
               THEN sp.name || '|' || ch.amount END, ';') AS pending_names,
             -- What the game is still missing, counted here rather than by
             -- fetching every game's charges one at a time. A side with nobody
             -- wearing the armband is the common gap and it is invisible from
             -- the list otherwise: you have to open the game to find out.
             COUNT(DISTINCT CASE WHEN TRIM(ch.team) <> '' THEN ch.team END) AS teams_count,
             COUNT(DISTINCT CASE WHEN ch.is_captain = 1 AND TRIM(ch.team) <> ''
               THEN ch.team END) AS captained_teams,
             -- WHO wore the armband, not just how many sides had one. The list
             -- could say a captain was missing but never who the captains were,
             -- so the one question you ask of a past game — who led which side
             -- — meant opening it. Packed side|name, same idiom and the same
             -- reasoning as pending_names above. pl, not sp: the armband
             -- belongs to whoever played, never to whoever settles their bill.
             GROUP_CONCAT(CASE WHEN ch.is_captain = 1
               THEN TRIM(ch.team) || '|' || pl.name END, ';') AS captain_names
      FROM charges ch
      LEFT JOIN players sp ON sp.id = COALESCE(ch.charged_to, ch.player_id)
      LEFT JOIN players pl ON pl.id = ch.player_id
      WHERE ch.gameweek_id IN (${placeholders})
      GROUP BY ch.gameweek_id
    `).all(...ids);
    const statsById = new Map(stats.map(s => [s.gameweek_id, s]));
    const empty = { charges_count: 0, charged: 0, paid_count: 0, pending_amount: 0,
      pending_names: null, teams_count: 0, captained_teams: 0, captain_names: null };

    // Whether the result is actually resolvable, which is not the same question
    // as whether the score box has something typed in it: "0-0" is the default
    // scoreline on every game, and a text that names no side cannot be
    // attributed to a winner. Same two sources the Results screen reads.
    const resultRows = new Set(db.prepare(
      `SELECT gameweek_id FROM game_results WHERE gameweek_id IN (${placeholders})`)
      .all(...ids).map(r => r.gameweek_id));

    // Which game of the season this was, counted from the first one played.
    //
    // Worked out here rather than read from a column, because the stored
    // gw_number is the order games were ENTERED, not the order they were
    // played: Mon/Thu was typed up out of sequence and only 3 of its 13 games
    // carried a number matching their own date. contract_number, which the
    // Season list was actually displaying, is 0 on every game there has ever
    // been — which is why every row read "#—".
    //
    // Deliberately computed over the whole table and not just the rows being
    // returned: game 7 is the seventh game of its contract whether or not a
    // filter happens to be hiding the six before it.
    const ordinals = new Map(db.prepare(
      `SELECT id, ROW_NUMBER() OVER (PARTITION BY contract_id ORDER BY date, id) AS n
       FROM gameweeks`).all().map(r => [r.id, r.n]));

    // charges_count alongside the charged total: the stored num_players counts
    // everyone named in the message, including people who were never matched to
    // an account, so it runs 1–3 ahead of the players actually charged. Lists
    // should show what was billed.
    return rows.map(g => {
      const s = statsById.get(g.id) || empty;
      const teams = db.prepare(
        "SELECT DISTINCT team FROM charges WHERE gameweek_id = ? AND TRIM(team) <> ''")
        .all(g.id).map(r => r.team);
      const sc = normaliseScore(g.score);
      return {
        ...g,
        ...s,
        // Three plain yes/no answers the Season list can filter on. Derived here
        // so the screen never has to re-implement what "has a result" means —
        // that question already has one answer and it lives in results_import.
        has_result: resultRows.has(g.id)
          || (sc.known && (sc.winner === 'draw' || !!winningTeam(sc.winner, teams))),
        has_teams: s.teams_count > 0,
        // The message the game was built from. It is the only record of who
        // actually played when a name failed to match, and the only thing that
        // can rebuild the sides — a game without it cannot be checked against
        // anything, so the list says which ones are missing it.
        has_text: !!String(g.teams_raw || '').trim(),
        // Every side wants someone wearing the armband; one captain across two
        // teams is half a record.
        has_captains: s.teams_count > 0 && s.captained_teams >= s.teams_count,
        gw_index: ordinals.get(g.id) ?? null,
      };
    });
  },
  chargeCount(id) {
    return db.prepare('SELECT COUNT(*) AS n FROM charges WHERE gameweek_id = ?').get(id).n;
  },
  paidCount(id) {
    return db.prepare('SELECT COUNT(*) AS n FROM charges WHERE gameweek_id = ? AND paid = 1').get(id).n;
  },
  pendingAmount(id) {
    return db.prepare('SELECT COALESCE(SUM(amount),0) AS t FROM charges WHERE gameweek_id = ? AND paid = 0')
      .get(id).t;
  },

  /**
   * Add one player to an existing game. Needed after an import, where a name the
   * sheet used could not be matched to anyone — the raw team text is kept on the
   * gameweek so the missing people can be filled in by hand afterwards.
   * `amount` defaults to 0, which records the appearance without touching money.
   */
  addCharge(gameweekId, { player_id, team = '', is_captain = false,
    rate_type = null, amount = null }) {
    const gw = this.get(gameweekId);
    if (!gw) throw new Error('Gameweek not found');
    if (!player_id) throw new Error('player_id required');

    // Price it from who they are when no amount is given, rather than
    // defaulting to 0 and "manual". A guest added to an already-recorded game
    // was charged nothing at all — every other route derives the rate from
    // the player, and this one relied on the caller remembering. An explicit
    // 0 still means "record the appearance without charging", which is a real
    // thing somebody asks for.
    const priced = (amount === null || amount === undefined)
      ? this.priceFor(gameweekId, player_id, { isCaptain: !!is_captain })
      : null;
    const amt = priced ? priced.amount : Number(amount);
    const label = rate_type || priced?.rate_type || 'manual';
    if (!Number.isFinite(amt) || amt < 0) throw new Error(`Invalid amount: ${amount}`);
    // Same rule as create(): one charge per player per game, or they are billed
    // twice and counted twice in the results.
    if (gw.charges.some(c => c.player_id === player_id)) {
      throw new Error('That player is already in this game');
    }

    // Same rule as create(): an account only for someone whose balance moves.
    const settlerType = db.prepare("SELECT COALESCE(player_type,'regular') t FROM players WHERE id = ?")
      .get(player_id)?.t;
    if (settlerType !== 'outside') ledgersRepo.ensure(player_id, gw.contract_id);
    db.prepare(`INSERT INTO charges (id,gameweek_id,player_id,team,is_captain,rate_type,amount)
                VALUES (?,?,?,?,?,?,?)`)
      // A millisecond is not unique enough to be a primary key — the same
      // fault audit.js, movements.js and contributions.js each carried. Adding
      // two players to a game back to back is well inside one.
      .run(`c_add_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
        gameweekId, player_id, team, is_captain ? 1 : 0, label, amt);
    db.prepare('UPDATE gameweeks SET num_players = ? WHERE id = ?')
      .run(this.chargeCount(gameweekId), gameweekId);
    recomputeGameKitty(gameweekId);
    return this.get(gameweekId);
  },

  /**
   * Mark a charge settled (or unsettle it). Payments routinely arrive after the
   * game is entered, so a charge starts unpaid and is closed off here.
   */
  setChargePaid(gameweekId, chargeId, { paid = true, method = null } = {}) {
    const row = db.prepare('SELECT * FROM charges WHERE id = ? AND gameweek_id = ?')
      .get(chargeId, gameweekId);
    if (!row) throw new Error('Charge not found');
    db.prepare('UPDATE charges SET paid = ?, paid_at = ?, paid_method = ? WHERE id = ?')
      .run(paid ? 1 : 0, paid ? new Date().toISOString() : null, paid ? method : null, chargeId);

    // Collecting a guest's cash turns it from money owed into revenue for that
    // game, so the game's own line has to be rebuilt. This called
    // syncGuestCashToKitty alone, which was enough while guest cash had a kitty
    // row of its own and is not now — the cash would have been collected and
    // the game's profit left standing at the figure from before it arrived.
    recomputeGameKitty(gameweekId);
    return this.get(gameweekId);
  },

  /**
   * Change how one charge is settled, after the game was recorded.
   *
   * Two things get decided on the night and sometimes decided wrong: whether a
   * charge comes off a balance or is cash to collect, and whose balance it comes
   * off. Both were fixable only by deleting the game and entering it again,
   * which is a poor trade for a mistyped guest.
   *
   * `mode` is one of 'balance', 'cash' or 'kitty'; `charged_to` moves the cost to
   * another player (null puts it back on whoever played). Switching away from
   * cash clears the paid flag, because "collected" is a question that only
   * applies to cash — leaving it set would make the charge look settled twice
   * over.
   *
   * `settle_contract_id` names WHICH balance pays, when it is not the game's own
   * — a Mon/Thu regular playing one odd Saturday settles it from the Mon/Thu
   * credit they actually hold. Pass null to put it back on the game's contract.
   *
   * `settles_cash` is still accepted as a boolean for callers that only know the
   * older two-way choice.
   */
  /**
   * What a place costs, given which pot is paying for it.
   *
   * The contract rates are the members' rates: they are what you get for having
   * prepaid into that contract. Somebody playing a Mon/Thu game out of their
   * Saturdays credit has not prepaid into Mon/Thu, so they are outside it for
   * that game and pay the non-contract rate, exactly like a guest. The captain
   * discount goes with it, because that too is a contract benefit.
   *
   * The same rule is applied in the browser while a game is being entered — see
   * applyRate() in public/js/modules/gameday.js. Both must agree, or a place
   * costs one figure in the preview and another once it is saved.
   */
  rateForCharge({ gameweekId, isCaptain, fromOtherContract, players }) {
    const gw = db.prepare('SELECT contract_id, date FROM gameweeks WHERE id = ?').get(gameweekId);
    if (!gw) throw new Error('Gameweek not found');
    // Priced by the card in force ON THE NIGHT, not by the card in force now.
    // Those are the same thing until the club changes its prices, and from
    // the moment it does, pricing by today's card silently restates every
    // game ever played at the new figure.
    const card = contractsRepo.cardOn(gw.contract_id, gw.date);
    const rates = card?.rates || {};

    if (fromOtherContract) {
      return { rate_type: 'noncontract', amount: Number(rates.noncontract ?? 0) };
    }
    // `??` not `||` throughout: a rate card may legitimately set a rate to 0.
    const n = players ?? this.chargeCount(gameweekId);
    const bucket = n >= 11 ? '12' : '10';
    if (isCaptain) {
      return {
        rate_type: `captain_${bucket}`,
        amount: Number(rates[`captain_${bucket}`] ?? rates[`contracted_${bucket}`] ?? 0),
      };
    }
    return {
      rate_type: `contracted_${bucket}`,
      amount: Number(rates[`contracted_${bucket}`] ?? rates.noncontract ?? 0),
    };
  },

  /**
   * Every charge one person is involved in, however it settles.
   *
   * Settlement could only be corrected from inside a game, one night at a
   * time. But the thing that is usually wrong is a PERSON — Ashik is a
   * walk-up who pays cash, and two of his three games were billed to a
   * balance he has never paid into, which is where his -54 came from. Fixing
   * that meant finding each game, opening it, and changing one row. Nobody
   * does that, so the ledger stays wrong.
   */
  chargesForPlayer(playerId) {
    return db.prepare(`
      SELECT ch.id, ch.gameweek_id, ch.amount, ch.rate_type, ch.is_captain, ch.team,
             ch.settles_cash, ch.settled_from_kitty, ch.paid, ch.settle_contract_id,
             COALESCE(ch.charged_to, ch.player_id) AS charged_to,
             st.name AS settler_name,
             COALESCE(st.player_type, 'regular') AS settler_type,
             COALESCE(pl.player_type, 'regular') AS player_type,
             ch.player_id, pl.name AS player_name,
             g.date, g.contract_id, g.historical, c.name AS contract_name
      FROM charges ch
      JOIN gameweeks g ON g.id = ch.gameweek_id
      LEFT JOIN contracts c ON c.id = g.contract_id
      LEFT JOIN players st ON st.id = COALESCE(ch.charged_to, ch.player_id)
      LEFT JOIN players pl ON pl.id = ch.player_id
      WHERE ch.player_id = ? OR ch.charged_to = ?
      ORDER BY g.date DESC`).all(playerId, playerId)
      .map(r => ({
        ...r,
        settles: r.settled_from_kitty ? 'kitty'
          : (r.settles_cash || r.settler_type === 'outside') ? 'cash' : 'balance',
      }));
  },

  /**
   * The card rate a charge SHOULD carry, given how it ends up settled.
   *
   * Same rule Game Day uses on the night: cash or a guest pays the
   * non-contract rate, a captain on a balance gets the captain rate, everyone
   * else the contract rate. Kept here so a correction lands on the same
   * figure the night would have produced, rather than a second opinion.
   */
  /**
   * `playerType` is whoever was ON THE PITCH; `settlerType` is whoever pays.
   *
   * They are usually the same person and the distinction never came up. They
   * are not the same for a guest whose host settles for them, and that case
   * was priced at the member rate: the guest has not prepaid into anything,
   * so the contract rate is not theirs to get, and their host picking up the
   * bill does not change what the place costs. Game Day has always priced it
   * off the player — which is why a guest added on the night cost 40 and the
   * same guest added to the game afterwards cost 30.
   */
  cardRateFor(gameweekId, { isCaptain, settles, settlerType, playerType, fromOtherContract,
    outsideCost = null }) {
    const guest = playerType === 'outside' || settlerType === 'outside';
    if (settles === 'cash' || guest || fromOtherContract) {
      // A guest can have a rate agreed with them, which beats the card. Only
      // a real guest: outside_cost is a fact about a walk-up, not something
      // to apply to a member whose night happens to be priced as non-contract.
      if (guest && Number(outsideCost) > 0) {
        return { rate_type: 'noncontract', amount: Number(outsideCost) };
      }
      return this.rateForCharge({ gameweekId, isCaptain, fromOtherContract: true });
    }
    return this.rateForCharge({ gameweekId, isCaptain, fromOtherContract: false });
  },

  /**
   * What this person costs in this game, worked out from who they are.
   *
   * Every other path derives the rate from the player — Game Day does it when
   * the sheet is pasted, the parser does it server-side — but anything that
   * takes an amount from a caller relies on that caller remembering. Adding
   * somebody to a game already recorded did not remember: it defaulted to 0
   * and "manual", so a guest added that way was charged nothing at all.
   *
   * One function both sides can ask, so the answer cannot differ by route.
   */
  priceFor(gameweekId, playerId, { isCaptain = false, chargedTo = null } = {}) {
    const who = db.prepare(
      "SELECT COALESCE(player_type,'regular') t, outside_cost FROM players WHERE id = ?")
      .get(playerId);
    const settler = db.prepare(
      "SELECT COALESCE(player_type,'regular') t FROM players WHERE id = ?")
      .get(chargedTo || playerId);
    return this.cardRateFor(gameweekId, {
      isCaptain,
      settles: 'balance',
      settlerType: settler?.t || 'regular',
      playerType: who?.t || 'regular',
      fromOtherContract: false,
      // The agreed price belongs to the person who played, not to whoever
      // happens to be settling for them.
      outsideCost: who?.outside_cost ?? null,
    });
  },

  setChargeSettlement(gameweekId, chargeId,
    { mode, settles_cash, charged_to, settle_contract_id, reprice } = {}) {
    const row = db.prepare('SELECT * FROM charges WHERE id = ? AND gameweek_id = ?')
      .get(chargeId, gameweekId);
    if (!row) throw new Error('Charge not found');

    if (mode !== undefined && !['balance', 'cash', 'kitty'].includes(mode)) {
      throw new Error(`Unknown settlement mode: ${mode}`);
    }
    const fromKitty = mode === undefined ? row.settled_from_kitty : (mode === 'kitty' ? 1 : 0);
    const cash = mode !== undefined
      ? (mode === 'cash' ? 1 : 0)
      : (settles_cash === undefined ? row.settles_cash : (settles_cash ? 1 : 0));
    let payer = charged_to === undefined ? row.charged_to : (charged_to || null);
    const gwRow = db.prepare('SELECT contract_id, historical FROM gameweeks WHERE id = ?')
      .get(gameweekId);
    const gw = gwRow;
    let settleContract = settle_contract_id === undefined
      ? row.settle_contract_id
      : (settle_contract_id || null);
    if (settleContract
        && !db.prepare('SELECT id FROM contracts WHERE id = ?').get(settleContract)) {
      throw new Error(`No such contract: ${settleContract}`);
    }
    // Resolve WHO pays before asking anything about them. The fallback to the
    // player themselves used to happen further down, so every question asked
    // above it — not least "are they a guest?" — was asked about null whenever
    // the charge was settled by whoever played it, which is the ordinary case.
    if (payer) {
      const exists = db.prepare('SELECT id FROM players WHERE id = ?').get(payer);
      if (!exists) throw new Error('No such player to bill this to');
    } else {
      payer = row.player_id;
    }

    // Whether this charge actually comes off a balance, decided the way the
    // LEDGER decides it — with three facts, not two. A guest is cash however
    // the charge is marked, because they keep no balance to draw on. Reading
    // only the two flags disagreed with every screen that reads the money.
    const settlerIsGuest = db.prepare(
      "SELECT COALESCE(player_type,'regular') t FROM players WHERE id = ?")
      .get(payer)?.t === 'outside';
    const onABalance = !cash && !fromKitty && !settlerIsGuest;

    // settle_contract_id names WHICH BALANCE pays, so on a charge that comes
    // off none it is not merely unused — it is actively wrong. cashOutstanding
    // groups by it, so a charge carrying one is chased on the wrong contract's
    // collect list: a guest at a Mon/Thu game appeared as Saturdays cash owed,
    // where nobody looking at that game would ever find them.
    if (!onABalance) settleContract = null;
    // The account has to exist on whichever contract actually pays, or the
    // charge lands nowhere.
    if (!cash && !fromKitty) ledgersRepo.ensure(payer, settleContract || gw.contract_id);

    // Moving a charge onto another contract's pot changes what it costs, because
    // the contract rates are the members' rates — see rateForCharge(). The
    // caller has to ask for it: correcting a mis-entered allocation should not
    // silently move money, and an amount that was set by hand is a decision
    // somebody made that this has no business overwriting. The UI asks, and
    // then says what it changed.
    //
    // Two things it must never touch, both found by testing rather than by
    // reading the code:
    //
    //   - a HISTORICAL charge. Imported games sit behind a closed baseline and
    //     carry an amount of 0: they are an attendance record, not a bill.
    //     Re-pricing one put 35 on it, inventing money the baseline says was
    //     never charged.
    //   - a charge that is not settled off a balance. What a guest owes was
    //     agreed with them on the night; a rate card has no business raising it
    //     to the card rate because a field they have nothing to do with moved.
    let priced = null;
    if (reprice && onABalance && !gwRow.historical) {
      const wasOther = !!row.settle_contract_id && row.settle_contract_id !== gw.contract_id;
      const nowOther = !!settleContract && settleContract !== gw.contract_id;
      if (wasOther !== nowOther) {
        priced = this.rateForCharge({
          gameweekId, isCaptain: !!row.is_captain, fromOtherContract: nowOther,
        });
      }
    }

    db.prepare(`UPDATE charges SET settles_cash = ?, settled_from_kitty = ?, charged_to = ?,
                settle_contract_id = ?, paid = ?, paid_at = ?, paid_method = ?,
                rate_type = ?, amount = ? WHERE id = ?`)
      .run(cash, fromKitty, payer, settleContract, cash ? row.paid : 0,
        cash ? row.paid_at : null, cash ? row.paid_method : null,
        priced ? priced.rate_type : row.rate_type,
        priced ? priced.amount : row.amount, chargeId);

    recomputeGameKitty(gameweekId);
    // What the caller told the user changed, so the message can be specific
    // rather than "saved" over a figure that moved.
    return { ...this.get(gameweekId), repriced: priced && { from: row.amount, ...priced } };
  },

  removeCharge(gameweekId, chargeId) {
    const row = db.prepare('SELECT * FROM charges WHERE id = ? AND gameweek_id = ?')
      .get(chargeId, gameweekId);
    if (!row) throw new Error('Charge not found');
    db.prepare('DELETE FROM charges WHERE id = ?').run(chargeId);
    db.prepare('UPDATE gameweeks SET num_players = ? WHERE id = ?')
      .run(this.chargeCount(gameweekId), gameweekId);
    syncGuestCashToKitty(chargeId);   // clears the row the departed charge owned
    recomputeGameKitty(gameweekId);
    return this.get(gameweekId);
  },

  /** Change a player's team or captaincy without touching the amount. */
  /**
   * Which side somebody was on, and whether they wore the armband.
   *
   * The captain rate is a DISCOUNT — 20 against 27 on Mon/Thu, 27 against 32
   * on Saturdays — and Game Day applies it when the armband is set on the
   * night. Setting it afterwards did not: the flag changed, the stats
   * changed, and the captain went on paying the full contract rate. So the
   * five games still missing a captain could not be corrected without
   * overcharging whoever was named by exactly the discount they were owed,
   * and the charge would end up labelled as one rate while carrying another.
   *
   * `reprice` is opt-in rather than automatic, because this is a game that
   * has already been played and settled, and moving money on it is a decision
   * somebody makes, not a side effect of ticking a box. The caller is told
   * what it would be either way — see `captain_rate` on the result.
   */
  /**
   * Re-read which side everyone was on from the message the game came from.
   *
   * When a paste parses into one side — no colours marked, as on 8 October —
   * putting twelve people back on two sides means twelve dropdowns, one at a
   * time, and nobody does that. The pasted text is still on the game and it
   * says plainly who was with whom, so it is read again and the sides are
   * taken from it.
   *
   * Sides ONLY. The armband is deliberately not re-read: a captain is priced
   * at the captain rate, so changing one changes what somebody owes, and a
   * button described as fixing the sides must not move money. That is not a
   * promise in a comment — it is checked against every contract's charge
   * total inside the transaction, and the whole thing rolls back if a single
   * fil has moved.
   *
   * Reports rather than guesses: a player in the game who is not in the text,
   * or a side the text gives that nobody is on, comes back named.
   */
  resplitSides(gameweekId, { apply = false } = {}) {
    const g = db.prepare('SELECT * FROM gameweeks WHERE id = ?').get(gameweekId);
    if (!g) throw new Error('Gameweek not found');
    if (!String(g.teams_raw || '').trim()) {
      throw new Error('This game has no pasted message to read the sides from');
    }

    const charges = db.prepare(`SELECT ch.id, ch.player_id, ch.team, p.name
      FROM charges ch JOIN players p ON p.id = ch.player_id
      WHERE ch.gameweek_id = ?`).all(gameweekId);
    if (!charges.length) throw new Error('No players on this game');

    // Parsed against the people who actually played, not the whole club: a
    // name in the text that nobody was charged for is not somebody to find a
    // side for, and matching against the full roster would let a stray word
    // resolve to an absent player and claim their place.
    const roster = charges.map(c => ({ id: c.player_id, name: c.name, aliases: [] }));
    const parsed = parseTeams(g.teams_raw, roster);
    const sideOf = new Map();
    for (const row of parsed.rows) {
      if (row.player_id && row.team && !sideOf.has(row.player_id)) {
        sideOf.set(row.player_id, row.team);
      }
    }

    const moves = [];
    const unknown = [];
    for (const c of charges) {
      const want = sideOf.get(c.player_id);
      if (!want) { unknown.push(c.name); continue; }
      if (want !== c.team) moves.push({ id: c.id, name: c.name, from: c.team, to: want });
    }
    const sides = [...new Set([...sideOf.values()])];
    const plan = { sides, moves, unknown, applied: false };
    if (!apply || !moves.length) return plan;

    const totals = () => Object.fromEntries(db.prepare('SELECT id FROM contracts').all()
      .map(c => [c.id, round2(db.prepare(`SELECT COALESCE(SUM(amount),0) t FROM charges ch
        JOIN gameweeks gg ON gg.id = ch.gameweek_id WHERE gg.contract_id = ?`).get(c.id).t)]));

    db.exec('BEGIN IMMEDIATE');
    try {
      const before = totals();
      const set = db.prepare('UPDATE charges SET team = ? WHERE id = ?');
      for (const m of moves) set.run(m.to, m.id);
      const after = totals();
      for (const [k, v] of Object.entries(before)) {
        if (Math.abs((after[k] ?? 0) - v) > 0.005) {
          throw new Error(`Refusing: ${k} charges moved ${v} to ${after[k]} — `
            + 'changing a side must not change what anybody owes');
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    // The result was worked out against the old sides and still names them.
    // It has to be thrown away before the score is written again, because
    // applyScore prefers the names already on the result row over the ones
    // the charges give — which is how 8 October ended up with a result
    // between "Team 1" and "B", a side nobody in the club was on. Deleting
    // it first is what makes the rebuild read the corrected sides.
    if (String(g.score || '').trim()) {
      db.prepare('DELETE FROM game_results WHERE gameweek_id = ?').run(gameweekId);
      applyScore(gameweekId, g.score);
    }
    plan.applied = true;
    return plan;
  },

  updateCharge(gameweekId, chargeId, { team, is_captain, reprice = false }) {
    const row = db.prepare('SELECT * FROM charges WHERE id = ? AND gameweek_id = ?')
      .get(chargeId, gameweekId);
    if (!row) throw new Error('Charge not found');
    const wantsCaptain = is_captain === undefined ? !!row.is_captain : !!is_captain;
    const changed = wantsCaptain !== !!row.is_captain;

    db.prepare('UPDATE charges SET team = ?, is_captain = ? WHERE id = ?')
      .run(team ?? row.team, wantsCaptain ? 1 : 0, chargeId);

    // What the armband is worth on this night, so the caller can offer it.
    // Only for a charge priced from the contract at all: a guest's cash and a
    // place funded from another pot are both on the non-contract rate, and
    // the captain discount is something being in the contract buys.
    const settler = db.prepare(
      "SELECT COALESCE(player_type,'regular') t FROM players WHERE id = ?")
      .get(row.charged_to || row.player_id)?.t;
    const onTheCard = settler !== 'outside' && !row.settles_cash
      && !row.settled_from_kitty && !row.settle_contract_id;
    const priced = onTheCard
      ? this.rateForCharge({ gameweekId, isCaptain: wantsCaptain, fromOtherContract: false })
      : null;

    if (changed && reprice && priced && priced.amount !== row.amount) {
      this.applyChargeEdits(gameweekId, [{ chargeId, newAmount: priced.amount }], {
        reason: wantsCaptain ? 'Captain rate applied' : 'Captain rate removed',
        changedBy: 'web-ui',
      });
      db.prepare('UPDATE charges SET rate_type = ? WHERE id = ?').run(priced.rate_type, chargeId);
    }

    const out = this.get(gameweekId);
    // Told, not done: what this charge would become if the rate were applied,
    // so a screen can ask rather than move money behind somebody's back.
    out.captain_rate = changed && priced && priced.amount !== row.amount
      ? { charge_id: chargeId, was: row.amount, would_be: priced.amount,
        rate_type: priced.rate_type, applied: !!reprice }
      : null;
    return out;
  },
  get(id) {
    const g = db.prepare('SELECT * FROM gameweeks WHERE id = ?').get(id);
    if (!g) return null;
    // Who settles a charge is not always who played it, and it decides whether
    // the money is already in hand (a contract balance) or still to be collected
    // (a guest's cash). Callers were left to guess from player_id alone, so they
    // treated every unpaid charge as outstanding — including the ones already
    // paid for out of a balance.
    g.charges = db.prepare(`SELECT ch.*, p.name AS player_name,
        COALESCE(ch.charged_to, ch.player_id) AS settled_by,
        sp.name AS settler_name,
        COALESCE(sp.player_type, 'regular') AS settler_type,
        CASE WHEN ch.settled_from_kitty = 0
               AND (ch.settles_cash = 1
                    OR COALESCE(sp.player_type,'regular') = 'outside')
             THEN 1 ELSE 0 END AS is_cash,
        COALESCE(ch.settle_contract_id, g.contract_id) AS settle_contract_id,
        CASE WHEN ch.settled_from_kitty = 1 THEN 'kitty'
             WHEN ch.settles_cash = 1
               OR COALESCE(sp.player_type,'regular') = 'outside' THEN 'cash'
             ELSE 'balance' END AS settle_mode
      FROM charges ch
      JOIN gameweeks g ON g.id = ch.gameweek_id
      JOIN players p ON p.id = ch.player_id
      LEFT JOIN players sp ON sp.id = COALESCE(ch.charged_to, ch.player_id)
      WHERE ch.gameweek_id = ?
      ORDER BY ch.team, p.name`).all(id);
    return g;
  },
  chargeTotal(id) {
    return db.prepare('SELECT COALESCE(SUM(amount),0) AS t FROM charges WHERE gameweek_id = ?')
      .get(id).t;
  },
  nextGwNumber(contractId) {
    return (db.prepare('SELECT MAX(gw_number) AS m FROM gameweeks WHERE contract_id = ?')
      .get(contractId).m || 0) + 1;
  },
  // Create a live gameweek and its charges; ensures every charged player has a ledger.
  create(gw, charges) {
    assertDateFree(gw.date, null);
    // Validate everything BEFORE the first INSERT. There is no transaction here,
    // so throwing partway through the charge loop would leave a gameweek row with
    // only some of its charges written — worse than rejecting outright.
    const seen = new Set();
    for (const ch of charges) {
      const amt = Number(ch.amount);
      if (!Number.isFinite(amt) || amt < 0) {
        throw new Error(`Invalid charge amount for ${ch.player_id}: ${ch.amount} (must be ≥ 0)`);
      }
      // A player can only be charged once per gameweek. A name pasted under both
      // teams (an edited WhatsApp message, or someone who swapped sides) would
      // otherwise be silently debited twice for a single game.
      if (seen.has(ch.player_id)) {
        throw new Error(
          `${ch.player_id} appears more than once in this game — a player can only be charged once per gameweek.`);
      }
      seen.add(ch.player_id);
    }

    const id = `${gw.contract_id}_live_${Date.now()}`;
    const now = new Date().toISOString();

    // Wrapped in a transaction: the water-cost credit below can fail (e.g. the
    // payer was deleted between page load and submit, tripping the contributions
    // FK) after the gameweek and charges are already written. Without a
    // transaction that leaves a committed gameweek with no failure surfaced
    // beyond an error toast, and a retry from the same form double-charges
    // every player for the same match.
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`INSERT INTO gameweeks
        (id,contract_id,gw_number,contract_number,date,cost_per_gw,num_players,
         teams_raw,captains_raw,score,comments,historical,created_at,
         scoreline,teams_json,whatsapp_message,game_cost,game_cost_paid_by,kitty_earned,hours,venue)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?)`).run(
        id, gw.contract_id, gw.gw_number ?? this.nextGwNumber(gw.contract_id),
        gw.contract_number ?? 0, gw.date || now.slice(0, 10), gw.cost_per_gw || 0,
        charges.length, gw.teams_raw || '', gw.captains_raw || '', gw.score || '',
        gw.comments || '', now,
        gw.scoreline || '', gw.teams_json || null, gw.whatsapp_message || '',
        gw.game_cost || 0, gw.game_cost_paid_by || 'self', gw.kitty_earned || 0,
        // How long the court was held. One hour unless Game Day says otherwise,
        // which is what every ordinary two-team night is.
        Number(gw.hours) > 0 ? Math.round(Number(gw.hours) * 100) / 100 : 1,
        // Where it was played. Null means the contract's own ground, which is
        // nearly every game, so the common case stores nothing.
        (gw.venue && String(gw.venue).trim()) || null);

      const insCharge = db.prepare(`INSERT INTO charges
        (id,gameweek_id,player_id,team,is_captain,rate_type,amount,charged_to,paid,settles_cash,
         settle_contract_id,settled_from_kitty)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
      charges.forEach((ch, i) => {
        const settledBy = ch.charged_to || ch.player_id;
        // Whether this charge is cash is a fact about the night, not about the
        // person. Game Day offers it per row and used to throw the answer away,
        // so a regular player standing in as a guest was filed as settled from a
        // balance they were never going to draw on.
        // The submitted player_type is only what the form believed; the players
        // table is what is true. Trusting the payload alone meant any caller
        // that did not send it — an import, a script, a test — produced a charge
        // the server thought came off a balance.
        const settlerType = db.prepare(
          "SELECT COALESCE(player_type,'regular') t FROM players WHERE id = ?").get(settledBy)?.t;

        // Which of their balances pays, when it is not this game's own contract.
        // Somebody with Saturdays credit and nothing on Mon/Thu can play a
        // Mon/Thu game out of the Saturdays pot rather than opening a Mon/Thu
        // account at zero and going straight into the red. Stored as NULL when
        // it is the game's own contract, so an ordinary charge is untouched.
        const asked = ch.settle_contract_id && ch.settle_contract_id !== gw.contract_id
          ? ch.settle_contract_id : null;
        if (asked && !db.prepare('SELECT id FROM contracts WHERE id = ?').get(asked)) {
          throw new Error(`No such contract to settle from: ${asked}`);
        }

        // `noncontract` is read here as "no balance to draw on, so it is cash".
        // That inference has to yield to an explicit funding contract: a place
        // paid for out of another pot IS priced at the non-contract rate — the
        // member rates are what prepaying into THIS contract buys — but it
        // comes off a real balance, and filing it as cash would leave the money
        // sitting in their Saturdays credit and the club chasing them for it.
        /**
         * The club pot carrying a place.
         *
         * Decided before anything else, because it is the answer to a
         * different question: not whose balance pays, but that nobody is
         * billed at all. The pot does not pay out an expense for it — it
         * simply collects nothing for that player, which is what excluding
         * the charge from the game's income already does.
         *
         * Settling it later from the Season panel has always worked
         * (setChargeSettlement takes mode 'kitty'). It could not be said on
         * the night, which is when it is actually decided — so a sponsored
         * place had to be entered as a debt and corrected afterwards, and an
         * uncorrected one is a player chased for money nobody meant to ask
         * for.
         */
        const fromKitty = ch.settled_from_kitty ? 1 : 0;
        const cash = fromKitty ? 0
          : ch.settles_cash ? 1
          : (settlerType === 'outside'
            || (!asked
              && (ch.player_type === 'outside' || ch.rate_type === 'noncontract')
              && settledBy === ch.player_id)) ? 1 : 0;
        // Only a charge that actually comes off a balance may name which one.
        // On a cash charge the field is not unused but wrong: cashOutstanding
        // groups by it, so the debt would be chased on a contract that has
        // nothing to do with the game. A guest settles for cash however they
        // were entered, so this is the common way to reach that state.
        // The two things the audit refuses outright: a charge that is both
        // cash and kitty-funded, and a kitty-funded charge that still names a
        // contract to settle from. Nobody is billed, so there is no contract.
        const settleOn = (cash || fromKitty) ? null : asked;
        // Only somebody whose balance this actually touches gets an account.
        // Every charged player used to get a ledger row, so a guest paying cash
        // once was handed a balance they will never use, on every contract, and
        // then appeared in every list built from ledgers. What they owe is read
        // from the charges instead, so nothing is lost by leaving them out.
        // The account has to be on whichever contract actually pays.
        if (!cash && !fromKitty) ledgersRepo.ensure(settledBy, settleOn || gw.contract_id);
        insCharge.run(`c_live_${Date.now()}_${i}`, id, ch.player_id, ch.team || '',
          ch.is_captain ? 1 : 0, ch.rate_type || '', Number(ch.amount),
          settledBy, fromKitty ? 0 : (ch.paid ? 1 : 0), cash, settleOn, fromKitty);

        // Remember who covered a guest, so the next game can suggest them
        // rather than asking again — losing that link is losing who came from
        // whom. Only recorded when it is not already known, so a deliberate
        // correction on the players screen is never overwritten by one game.
        if (settledBy !== ch.player_id) {
          db.prepare(
            `UPDATE players SET introduced_by = ?
             WHERE id = ? AND introduced_by IS NULL AND id <> ?`
          ).run(settledBy, ch.player_id, settledBy);
        }
      });
      // Whoever bought the water is out of pocket for it. game_cost_paid_by was
      // recorded but nothing ever gave it back, so a player who bought the water
      // silently subsidised the game. Credit them for it as a contribution, which
      // is where the rest of their incoming money already lives.
      const payer = gw.game_cost_paid_by;
      const waterCost = Number(gw.game_cost) || 0;
      if (payer && payer !== 'self' && waterCost > 0) {
        ledgersRepo.ensure(payer, gw.contract_id);
        db.prepare(`INSERT INTO contributions (id,player_id,contract_id,amount,date,comments,created_at)
                    VALUES (?,?,?,?,?,?,?)`)
          .run(`c_water_${id}`, payer, gw.contract_id, waterCost,
            gw.date || now.slice(0, 10),
            `Bought the water for the game on ${gw.date || now.slice(0, 10)}`, now);
      }
      // Deciding later that a game did happen after all is a normal correction.
      // The date cannot be both played and not played, so recording the game
      // clears the marker rather than leaving the schedule contradicting itself.
      db.prepare('DELETE FROM no_game_days WHERE contract_id = ? AND date = ?')
        .run(gw.contract_id, gw.date || now.slice(0, 10));

      // The score belongs to the game, so it is written with it. It used to be a
      // second POST after the save had returned, which meant a game could be
      // recorded and its result quietly lost to a dropped connection.
      const res = gw.result;
      if (res?.team_a_name && res?.team_b_name
        && Number.isFinite(Number(res.goals_team_a)) && Number.isFinite(Number(res.goals_team_b))) {
        gameResultsRepo.create(db, id, res.team_a_name, res.team_b_name,
          Number(res.goals_team_a), Number(res.goals_team_b));
      }

      // The kitty is committed here, inside the same transaction as the game, so
      // the two can only ever succeed or fail together. It used to be a separate
      // confirm() in the browser after the save had already gone through, which
      // is how a game could be recorded with its money missing.
      recomputeGameKitty(id);

      // A figure typed over the calculated one is a deliberate correction — a
      // note in someone's pocket, a discount agreed on the night. Keep it as its
      // own one-off adjustment rather than overwriting the derived entry, so a
      // guest settling up later still tops the kitty up on top of it.
      if (gw.kitty_override) {
        const derived = db.prepare(
          `SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount ELSE -amount END),0) AS n
           FROM kitty WHERE scope = ?`).get(id).n;
        writeKittyRow(`k_gwadj_${id}`, round2((Number(gw.kitty_earned) || 0) - derived),
          `Manual adjustment to the game on ${gw.date || now.slice(0, 10)}`,
          gw.date || now.slice(0, 10), id);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    return this.get(id);
  },
  remove(id) {
    // Reverse any override (autoRecalculate=false) opening_balance compensations
    // before deleting, otherwise the shift is orphaned and silently inflates the
    // player's balance once the charge disappears. Only live games can carry these.
    const g = this.get(id);
    if (g && !g.historical) {
      for (const ch of g.charges) {
        const shift = db.prepare(
          `SELECT COALESCE(SUM(new_amount - original_amount), 0) AS s
           FROM charge_audit WHERE charge_id = ? AND auto_recalculate = 0`).get(ch.id).s;
        if (shift !== 0) {
          db.prepare(`UPDATE ledgers SET opening_balance = opening_balance - ?
                      WHERE player_id = ? AND contract_id = ?`)
            .run(shift, ch.player_id, g.contract_id);
        }
      }
    }
    // The water credit is a contribution keyed to this gameweek — remove it too,
    // otherwise deleting the game leaves the payer permanently in credit for it.
    db.prepare('DELETE FROM contributions WHERE id = ?').run(`c_water_${id}`);
    // Kitty rows have no foreign key to cascade on, so the game's own entries —
    // its profit, each guest's cash, any manual adjustment — are cleared by the
    // scope they all carry. Missing this would leave the pot crediting a game
    // that no longer exists.
    db.prepare('DELETE FROM kitty WHERE scope = ?').run(id);
    db.prepare('DELETE FROM gameweeks WHERE id = ?').run(id);   // charges cascade
  },

  // Update gameweek metadata (game_type, tournament_name, score, comments, etc.)
  /**
   * Change a game's descriptive fields. Only what the caller actually sent.
   *
   * This wrote every column unconditionally, defaulting anything absent to ''.
   * The Season edit form sends four fields and not the pasted team message, so
   * correcting a score silently erased the original WhatsApp text — the record
   * of who actually played, and the only thing that can rebuild a game whose
   * charges were mismatched. 20 August lost its text that way.
   *
   * The score goes through applyScore, which writes the readable sentence, the
   * numeric scoreline and the result row that statistics are built from. Setting
   * it here used to write the text alone, so an edited score read correctly and
   * counted for nothing.
   */
  updateMetadata(id, fields = {}) {
    const columns = ['game_type', 'tournament_name', 'comments', 'teams_raw', 'captains_raw',
      'venue'];
    const sets = [];
    const values = [];
    for (const col of columns) {
      if (fields[col] === undefined) continue;
      sets.push(`${col}=?`);
      values.push(col === 'tournament_name' ? (fields[col] || null) : (fields[col] ?? ''));
    }
    // How long the court was held. Its own branch because it is a number with a
    // floor, not a string: a night cannot last no time at all, and a 0 would
    // silently make a game free against the venue bundle.
    //
    // The pitch cost follows it, in PROPORTION rather than recomputed from the
    // contract's rate card. A game whose cost was corrected by hand — a night
    // the venue charged differently — must keep that correction; rebuilding
    // from the card would silently throw it away. Deciding a night ran to two
    // hours therefore doubles what it cost, which is the truth and which does
    // move the kitty for that game.
    if (fields.hours !== undefined) {
      const h = Number(fields.hours);
      if (!Number.isFinite(h) || h <= 0) throw new Error('Hours must be more than zero');
      const before = db.prepare('SELECT COALESCE(hours,1) h, cost_per_gw c FROM gameweeks WHERE id = ?')
        .get(id);
      sets.push('hours=?');
      values.push(Math.round(h * 100) / 100);
      // Saving the duration is a person looking at it, whether or not they
      // changed it. That is what stops the P&L flagging the same night for
      // ever once somebody has checked and it really was an hour.
      sets.push('hours_confirmed=1');
      if (before && before.h > 0 && h !== before.h) {
        sets.push('cost_per_gw=?');
        values.push(Math.round((before.c / before.h) * h * 100) / 100);
      }
    }
    if (sets.length) {
      db.prepare(`UPDATE gameweeks SET ${sets.join(', ')} WHERE id=?`).run(...values, id);
    }
    // The pitch just moved, so the pot has to move with it. Leaving this out is
    // how a figure written once drifts away from the charges it came from —
    // the exact failure recomputeGameKitty exists to prevent.
    if (fields.hours !== undefined) recomputeGameKitty(id);
    if (fields.score !== undefined) applyScore(id, fields.score);
    return this.get(id);
  },

  // Preview impact of charge edits (returns summary of what would change, no commit).
  // chargeEdits may be a SUBSET of the game's charges, so totalDelta is summed from
  // the per-charge deltas (not newTotal − fullGameTotal, which would be wrong for a
  // partial edit) and newTotal is derived as originalTotal + totalDelta.
  previewChargeEdits(gameweekId, chargeEdits) {
    const gameweek = this.get(gameweekId);
    const impact = {
      originalTotal: this.chargeTotal(gameweekId),
      newTotal: 0,
      totalDelta: 0,
      playerImpacts: [],
      changedCount: 0,
    };

    for (const edit of chargeEdits) {
      const charge = gameweek.charges.find(c => c.id === edit.chargeId);
      if (!charge) continue;
      const delta = edit.newAmount - charge.amount;
      if (delta !== 0) {
        impact.playerImpacts.push({
          playerId: charge.player_id,
          playerName: charge.player_name,
          oldAmount: charge.amount,
          newAmount: edit.newAmount,
          delta,
        });
        impact.totalDelta += delta;
        impact.changedCount++;
      }
    }
    impact.newTotal = impact.originalTotal + impact.totalDelta;
    return impact;
  },

  // Apply charge edits with audit trail + auto-recalculate option.
  //
  // Present balance is COMPUTED (opening + contributions − charges), so editing a
  // charge on a live game always flows into the balance by default — that is the
  // auto-recalculate (default) behaviour. When autoRecalculate is false the caller
  // wants an "override": correct only this game's recorded charge WITHOUT moving the
  // player's present balance. We achieve that by shifting opening_balance by the same
  // delta, which exactly neutralises the charge change. (Only meaningful for live
  // games; historical charges are excluded from the live balance, so there is nothing
  // to neutralise and we must NOT touch opening_balance for them.)
  /**
   * Rewrite one night's kitty row from what is on the night now.
   *
   * The row is derived from the charges, the pitch and the water, so anything
   * that moves one of those has to ask for it again. Charge edits do it
   * themselves; a change to the pitch alone had no way to.
   */
  recomputeKitty(gameweekId) {
    recomputeGameKitty(gameweekId);
    return this.get(gameweekId);
  },

  applyChargeEdits(gameweekId, chargeEdits, { reason = '', changedBy = 'system', autoRecalculate = true } = {}) {
    const gameweek = this.get(gameweekId);
    for (const edit of chargeEdits) {
      const charge = gameweek.charges.find(c => c.id === edit.chargeId);
      if (!charge || edit.newAmount === charge.amount) continue;
      if (!Number.isFinite(edit.newAmount) || edit.newAmount < 0) {
        throw new Error(`Invalid charge amount: ${edit.newAmount} (must be a number ≥ 0)`);
      }
      const delta = edit.newAmount - charge.amount;

      db.prepare('UPDATE charges SET amount=? WHERE id=?').run(edit.newAmount, edit.chargeId);
      auditRepo.create(edit.chargeId, charge.amount, edit.newAmount, reason, changedBy, autoRecalculate);
      ledgersRepo.ensure(charge.player_id, gameweek.contract_id);

      if (!autoRecalculate && !gameweek.historical) {
        // Override: keep the player's present balance unchanged.
        db.prepare(`UPDATE ledgers SET opening_balance = opening_balance + ?
                    WHERE player_id = ? AND contract_id = ?`)
          .run(delta, charge.player_id, gameweek.contract_id);
      }
    }
    recomputeGameKitty(gameweekId);
    return this.get(gameweekId);
  },

  // Update game accounting: scoreline, team assignments, result, costs
  updateGameAccounting(id, { scoreline, teams_json, whatsapp_message, game_cost, game_cost_paid_by, kitty_earned }) {
    db.prepare(`UPDATE gameweeks
      SET scoreline=?, teams_json=?, whatsapp_message=?, game_cost=?, game_cost_paid_by=?, kitty_earned=?
      WHERE id=?`).run(
      scoreline || '', teams_json || null, whatsapp_message || '',
      game_cost || 0, game_cost_paid_by || 'self', kitty_earned || 0, id);
    recomputeGameKitty(id);   // the water cost comes straight off the kitty
    return this.get(id);
  },

  // Get full game data including results and financing
  getFullGame(id) {
    const g = this.get(id);
    if (!g) return null;

    // Add game result if exists
    const result = db.prepare('SELECT * FROM game_results WHERE gameweek_id = ?').get(id);
    if (result) {
      g.result = result;
    }

    // Add financing records (water cost, kitty)
    const financing = db.prepare('SELECT * FROM game_financing WHERE gameweek_id = ? ORDER BY created_at').all(id);
    g.financing = financing;

    return g;
  },
};
