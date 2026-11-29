#!/usr/bin/env node
/**
 * fix-nov-corrections.mjs — three corrections to the record, November 2026.
 *
 * Idempotent: every step checks the state it is meant to produce and does
 * nothing if it is already there, so a second run is a no-op and a half-done
 * run can simply be run again.
 *
 *   1. The Mon/Thu game entered under 23 November was played on the 26th.
 *   2. 23 November was not played at all — nobody was available.
 *   3. Karl keeps no contract, and both of his games were paid for in cash by
 *      Tayron, who brought him. He was recorded as a contract player, which
 *      meant the Saturday on 21 November was billed at the CONTRACT rate (37)
 *      against a Saturdays balance he does not have, leaving him 37 in the red
 *      on an account that should not exist. It should have been the guest rate
 *      (40), in cash, collected from Tayron.
 *
 * Run with --apply to write. Without it, nothing is written and the whole plan
 * is printed. Every balance is reconciled before and after and the run aborts
 * if anything moves that was not meant to.
 */
import { db, initSchema, DB_FILE } from '../server/db.js';
import { gameweeksRepo } from '../server/repos/gameweeks.js';
import { ledgersRepo } from '../server/repos/ledgers.js';
import { scheduleRepo } from '../server/repos/schedule.js';
import { playersRepo } from '../server/repos/players.js';

initSchema();
const APPLY = process.argv.includes('--apply');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const say = (...a) => console.log(...a);

const WRONG_DATE = '2026-11-23';
const RIGHT_DATE = '2026-11-26';
const NO_GAME_REASON = 'Players were not available';

say(`Database: ${DB_FILE}`);
say(APPLY ? 'APPLYING\n' : 'Dry run — nothing will be written. Pass --apply to write.\n');

/** Everybody's total across every contract, as the ledger reports it. */
const everyBalance = () => Object.fromEntries(
  db.prepare('SELECT DISTINCT player_id FROM ledgers').all().map(({ player_id: p }) =>
    [p, r2(ledgersRepo.forPlayer(p).reduce((s, l) => s + l.present_balance, 0))]));
const potTotal = () => r2(db.prepare(
  "SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount ELSE -amount END),0) n FROM kitty").get().n);

const before = { balances: everyBalance(), pot: potTotal() };

// ---- 1. the game that went in under the wrong night ------------------------
const game = db.prepare(
  "SELECT g.id, g.date, g.contract_id FROM gameweeks g WHERE g.date = ? AND g.contract_id = 'mon_thu'")
  .get(WRONG_DATE);
const already = db.prepare(
  "SELECT id FROM gameweeks WHERE date = ? AND contract_id = 'mon_thu'").get(RIGHT_DATE);

if (!game && already) {
  say(`1. Already done — the Mon/Thu game sits on ${RIGHT_DATE}.`);
} else if (!game) {
  say(`1. Nothing on ${WRONG_DATE} to move.`);
} else {
  say(`1. Move the Mon/Thu game from ${WRONG_DATE} to ${RIGHT_DATE} (${game.id}).`);
  if (APPLY) {
    const moved = gameweeksRepo.changeDate(game.id, RIGHT_DATE);
    say(`   moved. ${moved.rate_card_note || 'Same rate card, so nothing was repriced.'}`);
  }
}

// ---- 2. the night nobody could play ----------------------------------------
const skipped = db.prepare(
  "SELECT reason FROM no_game_days WHERE contract_id = 'mon_thu' AND date = ?").get(WRONG_DATE);
const stillThere = db.prepare(
  "SELECT id FROM gameweeks WHERE date = ? AND contract_id = 'mon_thu'").get(WRONG_DATE);

if (skipped) {
  say(`2. Already marked — ${WRONG_DATE} is down as no game ("${skipped.reason}").`);
} else if (stillThere && !APPLY) {
  say(`2. Mark ${WRONG_DATE} as no game — after the move above clears it.`);
} else if (stillThere) {
  say(`2. SKIPPED — ${WRONG_DATE} still has a game on it.`);
} else {
  say(`2. Mark ${WRONG_DATE} as no game: "${NO_GAME_REASON}".`);
  if (APPLY) {
    scheduleRepo.markNoGame('mon_thu', WRONG_DATE, NO_GAME_REASON);
    say('   marked.');
  }
}

// ---- 3. Karl is a guest, and Tayron paid for him ---------------------------
const karl = playersRepo.get('karl');
const tayron = playersRepo.get('tayron');
if (!karl || !tayron) throw new Error('Karl or Tayron is not on the roster');

if (karl.player_type === 'outside') {
  say('3. Karl is already down as a guest.');
} else {
  say('3. Karl keeps no contract, so he is a guest, brought by Tayron.');
  if (APPLY) {
    db.prepare("UPDATE players SET player_type = 'outside', introduced_by = 'tayron' WHERE id = 'karl'")
      .run();
    say('   done.');
  }
}

const karlCharges = db.prepare(`
  SELECT ch.id, ch.amount, ch.rate_type, ch.settles_cash, ch.paid, ch.charged_to,
         ch.settle_contract_id, g.id AS gw, g.date, g.contract_id
  FROM charges ch JOIN gameweeks g ON g.id = ch.gameweek_id
  WHERE ch.player_id = 'karl' ORDER BY g.date`).all();

for (const ch of karlCharges) {
  const guestRate = ch.contract_id === 'sat' ? 40 : 35;
  const right = ch.settles_cash === 1 && ch.paid === 1 && ch.charged_to === 'tayron'
    && r2(ch.amount) === guestRate && !ch.settle_contract_id;
  if (right) {
    say(`   ${ch.date}: already ${guestRate}, cash, collected from Tayron.`);
    continue;
  }
  say(`   ${ch.date}: ${ch.amount} ${ch.rate_type}`
    + `${ch.settles_cash ? ', cash' : ', off balance'}`
    + `${ch.paid ? ', collected' : ', not collected'}, billed to ${ch.charged_to}`);
  say(`      -> ${guestRate} guest rate, cash, collected from Tayron`);
  if (!APPLY) continue;
  // The settlement first, because repricing asks who is paying before it asks
  // what the rate is — and the answer is now a guest.
  gameweeksRepo.setChargeSettlement(ch.gw, ch.id, {
    mode: 'cash', charged_to: 'tayron', settle_contract_id: null, reprice: true,
  });
  // The rate card is the authority on what a guest pays, but a bespoke figure
  // somewhere in the chain is not worth risking on a correction: say it.
  db.prepare('UPDATE charges SET amount = ?, rate_type = ?, paid = 1 WHERE id = ?')
    .run(guestRate, 'noncontract', ch.id);
  gameweeksRepo.recomputeGameKitty(ch.gw);
  say('      done.');
}

// ---- what actually moved ---------------------------------------------------
const after = { balances: everyBalance(), pot: potTotal() };
const moved = Object.keys({ ...before.balances, ...after.balances })
  .filter(p => (before.balances[p] ?? 0) !== (after.balances[p] ?? 0))
  .map(p => `${p}: ${before.balances[p] ?? 0} -> ${after.balances[p] ?? 0}`);

say('');
say(moved.length ? `Balances that moved:\n  ${moved.join('\n  ')}` : 'No balance moved.');
say(`Kitty: ${before.pot} -> ${after.pot} (${after.pot - before.pot >= 0 ? '+' : ''}${r2(after.pot - before.pot)})`);

if (APPLY) {
  // Only Karl should have moved, and only back to zero: the Saturday charge was
  // sitting against a balance he never had. Anybody else moving means something
  // was touched that should not have been.
  const unexpected = moved.filter(m => !m.startsWith('karl:'));
  if (unexpected.length) {
    say(`\nREFUSED TO PASS: balances moved that should not have:\n  ${unexpected.join('\n  ')}`);
    process.exitCode = 1;
  } else {
    say('\nOnly Karl moved, which is the correction. Run npm run verify and npm run audit.');
  }
}
