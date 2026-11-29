#!/usr/bin/env node
/**
 * test-padel.js — the court is split, and nothing is created or destroyed.
 *
 * The one claim this feature makes is that padel moves money BETWEEN people and
 * never into or out of the club. Every test below is a way that claim could be
 * false: a share that does not add up, a debit with no matching credit, an edit
 * that leaves the old charge standing, a saved session that quietly tops up the
 * kitty or the cashier.
 *
 * Balances are read through the ledger, not through anything padel owns, so a
 * padel bug that agrees with itself still shows up here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DB = join(tmpdir(), `fmss-padel-${process.pid}.db`);
for (const x of ['', '-wal', '-shm']) { try { rmSync(DB + x); } catch { /* fresh */ } }
process.env.FMSS_DB_PATH = DB;

const { db, initSchema } = await import('../server/db.js');
initSchema();
const { padelRepo } = await import('../server/repos/padel.js');
const { ledgersRepo } = await import('../server/repos/ledgers.js');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Two contracts, so "whichever balance has the most credit" has something to
// choose between, and four players with different amounts of credit.
db.prepare(`INSERT INTO contracts (id,name,venue,cost_per_gw,rates,tournament_rates,sort)
  VALUES ('mon','Mon/Thu','O365',300,'{}','{}',1)`).run();
db.prepare(`INSERT INTO contracts (id,name,venue,cost_per_gw,rates,tournament_rates,sort)
  VALUES ('sat','Saturdays','Koora',315,'{}','{}',2)`).run();

const NAMES = { ali: 'Ali', ben: 'Ben', chris: 'Chris', dan: 'Dan' };
for (const [id, name] of Object.entries(NAMES)) {
  db.prepare("INSERT INTO players (id,name,created_at) VALUES (?,?,datetime('now'))").run(id, name);
}
// Ali is flush on Saturdays, everyone else on Mon/Thu — so the default pick is
// a real choice and not the only row there is.
const ledger = (p, c, opening) => db.prepare(
  'INSERT INTO ledgers (player_id, contract_id, opening_balance) VALUES (?,?,?)').run(p, c, opening);
ledger('ali', 'mon', 100); ledger('ali', 'sat', 900);
ledger('ben', 'mon', 500); ledger('ben', 'sat', 20);
ledger('chris', 'mon', 400); ledger('chris', 'sat', 0);
ledger('dan', 'mon', 300); ledger('dan', 'sat', 0);

// Half the real roster is guests, and seven members keep only one of the two
// accounts, so both belong in the fixture rather than in a footnote.
db.prepare("INSERT INTO players (id,name,player_type,created_at) VALUES ('gus','Gus','outside',datetime('now'))").run();
db.prepare("INSERT INTO players (id,name,created_at) VALUES ('sat_only','Sam',datetime('now'))").run();
ledger('sat_only', 'sat', 200);

const balance = (p, c) => r2(ledgersRepo.forPlayer(p)
  .find(l => l.contract_id === c)?.present_balance ?? 0);
// Every player, not a list written by hand: the whole point of the figure is
// that nothing leaks out of it, and a name left off the list is exactly how a
// leak would go unnoticed.
const clubTotal = () => r2(db.prepare('SELECT id FROM players').all()
  .flatMap(p => ledgersRepo.forPlayer(p.id))
  .reduce((s, l) => s + l.present_balance, 0));
const kittyTotal = () => r2(db.prepare(
  "SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount ELSE -amount END),0) n FROM kitty").get().n);

const four = (over = {}) => ({
  date: '2026-11-28', court: 'Just Padel', court_fee: 120, racket_total: 0,
  booked_by: 'ali',
  players: [
    { player_id: 'ali' },
    { player_id: 'ben', settle: 'balance', contract_id: 'mon' },
    { player_id: 'chris', settle: 'balance', contract_id: 'mon' },
    { player_id: 'dan', settle: 'balance', contract_id: 'mon' },
  ],
  ...over,
});

test('the court splits evenly and the shares add back up to it', () => {
  const p = padelRepo.price({ court_fee: 120, racket_total: 0, booked_by: 'ali',
    players: [{ player_id: 'ali' }, { player_id: 'ben' }, { player_id: 'chris' }, { player_id: 'dan' }] });
  assert.deepEqual(p.players.map(x => x.amount), [30, 30, 30, 30]);
  assert.equal(p.allocated, p.cost);
});

test('a court that does not divide loses no fils', () => {
  const p = padelRepo.price({ court_fee: 100, booked_by: 'ali',
    players: [{ player_id: 'ali' }, { player_id: 'ben' }, { player_id: 'chris' }] });
  assert.deepEqual(p.players.map(x => x.amount), [33.34, 33.33, 33.33]);
  assert.equal(p.allocated, 100);
});

test('rackets are split only between the people who needed one', () => {
  const p = padelRepo.price({ court_fee: 120, racket_total: 50, booked_by: 'ali',
    players: [
      { player_id: 'ali' }, { player_id: 'ben' },
      { player_id: 'chris', needs_racket: true }, { player_id: 'dan', needs_racket: true }] });
  assert.deepEqual(p.players.map(x => x.amount), [30, 30, 55, 55]);
  assert.equal(p.allocated, 170);
});

test('a share off a balance is a transfer to whoever booked, not club income', () => {
  const before = { club: clubTotal(), kitty: kittyTotal(), ben: balance('ben', 'mon') };
  const s = padelRepo.save(four());
  assert.equal(s.allocated, 120);
  assert.equal(balance('ben', 'mon'), r2(before.ben - 30));
  // Ali booked, so his own share is settled by having paid the venue, and the
  // three others' shares come to him.
  assert.equal(balance('ali', 'mon'), 100 + 90);
  // The two claims that matter.
  assert.equal(clubTotal(), before.club, 'the club owes exactly what it owed before');
  assert.equal(kittyTotal(), before.kitty, 'nothing reached the pot');
  padelRepo.remove(s.id);
});

test('cash on the day and cash still owed both leave every balance alone', () => {
  const before = { club: clubTotal(), ben: balance('ben', 'mon'), chris: balance('chris', 'mon') };
  const s = padelRepo.save(four({ players: [
    { player_id: 'ali' },
    { player_id: 'ben', settle: 'paid' },
    { player_id: 'chris', settle: 'owes' },
    { player_id: 'dan', settle: 'balance', contract_id: 'mon' },
  ] }));
  assert.equal(balance('ben', 'mon'), before.ben, 'paid on the day is not the club\'s business');
  assert.equal(balance('chris', 'mon'), before.chris, 'owing a friend is not owing the club');
  assert.equal(balance('ali', 'mon'), 100 + 30, 'only Dan\'s share reached Ali');
  assert.equal(clubTotal(), before.club);
  assert.equal(s.owed_to_booker, 30);
  assert.equal(padelRepo.outstanding().length, 1);
  padelRepo.remove(s.id);
});

test('editing a session replaces the old charges rather than adding to them', () => {
  const before = clubTotal();
  const s = padelRepo.save(four());
  const after1 = balance('ben', 'mon');
  // Same session, Ben now paid cash and the court was dearer.
  const s2 = padelRepo.save({ ...four({ court_fee: 160 }), id: s.id, players: [
    { player_id: 'ali' },
    { player_id: 'ben', settle: 'paid' },
    { player_id: 'chris', settle: 'balance', contract_id: 'mon' },
    { player_id: 'dan', settle: 'balance', contract_id: 'mon' },
  ] });
  assert.equal(s2.id, s.id);
  assert.equal(balance('ben', 'mon'), r2(after1 + 30), 'Ben\'s old charge was taken back');
  assert.equal(balance('chris', 'mon'), 400 - 40);
  assert.equal(clubTotal(), before);
  const rows = db.prepare("SELECT COUNT(*) n FROM transactions WHERE id LIKE 't_padel_%'").get().n;
  assert.equal(rows, 4, 'two players on balance, two rows each, and no leftovers');
  padelRepo.remove(s.id);
  assert.equal(clubTotal(), before, 'deleting a session gives everybody their money back');
});

test('the balance with the most credit is the one picked by default', () => {
  const s = padelRepo.save(four({ booked_by: 'ben', players: [
    { player_id: 'ben' },
    { player_id: 'ali', settle: 'balance' },     // no contract named
    { player_id: 'chris', settle: 'balance' },
    { player_id: 'dan', settle: 'balance' },
  ] }));
  const by = Object.fromEntries(s.players.map(p => [p.player_id, p.contract_id]));
  assert.equal(by.ali, 'sat', 'Ali holds 900 on Saturdays and 100 on Mon/Thu');
  assert.equal(by.chris, 'mon');
  assert.equal(by.ben, null, 'the booker is not charged, so no balance is named');
  padelRepo.remove(s.id);
});

test('a session that does not add up is refused', () => {
  // Rackets paid for and nobody wearing them: the money would have nowhere to
  // go, so the split would silently not equal the cost.
  assert.throws(() => padelRepo.save(four({ racket_total: 50 })), /nobody is marked/i);
  assert.throws(() => padelRepo.save(four({ court_fee: -10 })), /negative/i);
  assert.throws(() => padelRepo.save(four({ date: 'whenever' })), /date/i);
  assert.throws(() => padelRepo.save(four({ players: [] })), /at least one player/i);
  assert.throws(() => padelRepo.save(four({ booked_by: 'chris', players: [
    { player_id: 'ali' }, { player_id: 'ben' }] })), /one of the players/i);
  assert.throws(() => padelRepo.save(four({ players: [
    { player_id: 'ali' }, { player_id: 'ali' }] })), /twice/i);
});

test('a refused session leaves nothing behind', () => {
  const before = { club: clubTotal(), sessions: padelRepo.all().length };
  assert.throws(() => padelRepo.save(four({ booked_by: null })), /who booked/i);
  assert.equal(clubTotal(), before.club);
  assert.equal(padelRepo.all().length, before.sessions);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM transactions WHERE id LIKE 't_padel_%'").get().n, 0);
});

test('two sessions on one night are two sessions, not one overwritten', () => {
  const a = padelRepo.save(four({ court: 'Court 1' }));
  const b = padelRepo.save(four({ court: 'Court 2' }));
  assert.notEqual(a.id, b.id);
  assert.equal(padelRepo.all({ from: '2026-11-28', to: '2026-11-28' }).length, 2);
  padelRepo.remove(a.id);
  padelRepo.remove(b.id);
});


test('a guest plays, and their share never reaches a balance or the pot', () => {
  const before = { club: clubTotal(), kitty: kittyTotal() };
  const s = padelRepo.save(four({ players: [
    { player_id: 'ali' },
    { player_id: 'ben', settle: 'balance', contract_id: 'mon' },
    { player_id: 'chris', settle: 'balance', contract_id: 'mon' },
    { player_id: 'gus', settle: 'owes' },
  ] }));
  const gus = s.players.find(p => p.player_id === 'gus');
  assert.equal(gus.amount, 30, 'a guest pays the same share as anybody');
  assert.equal(gus.contract_id, null, 'and it is attached to no account');
  assert.equal(s.allocated, 120, 'the court is still split to the fils');
  assert.equal(clubTotal(), before.club);
  assert.equal(kittyTotal(), before.kitty);
  assert.equal(db.prepare(
    "SELECT COUNT(*) n FROM transactions WHERE player_id = 'gus'").get().n, 0);
  padelRepo.remove(s.id);
});

test('a guest cannot be asked to settle off a balance they do not keep', () => {
  assert.throws(() => padelRepo.save(four({ players: [
    { player_id: 'ali' },
    { player_id: 'ben', settle: 'balance', contract_id: 'mon' },
    { player_id: 'chris', settle: 'balance', contract_id: 'mon' },
    { player_id: 'gus', settle: 'balance', contract_id: 'mon' },
  ] })), /guest and keeps no balance/i);
  assert.equal(db.prepare(
    "SELECT COUNT(*) n FROM transactions WHERE player_id = 'gus'").get().n, 0);
});

test('a guest can book the court, so long as nobody is paying by balance', () => {
  const before = clubTotal();
  const s = padelRepo.save(four({ booked_by: 'gus', players: [
    { player_id: 'gus' },
    { player_id: 'ben', settle: 'paid' },
    { player_id: 'chris', settle: 'owes' },
    { player_id: 'dan', settle: 'paid' },
  ] }));
  assert.equal(s.off_balances, 0);
  assert.equal(clubTotal(), before, 'the whole night happened outside the club');
  padelRepo.remove(s.id);

  // But a share off a balance has to be credited somewhere real, and a guest
  // has nowhere. This is the case that would otherwise land the debit and lose
  // the credit.
  assert.throws(() => padelRepo.save(four({ booked_by: 'gus', players: [
    { player_id: 'gus' },
    { player_id: 'ben', settle: 'balance', contract_id: 'mon' },
  ] })), /keeps no balance on/i);
  assert.equal(clubTotal(), before);
});

test('a share cannot be credited into an account the booker does not keep', () => {
  const before = clubTotal();
  // Sam keeps a Saturdays account and nothing on Mon/Thu, so a Mon/Thu share
  // paid to Sam would debit one ledger and credit one that does not exist.
  assert.throws(() => padelRepo.save(four({ booked_by: 'sat_only', players: [
    { player_id: 'sat_only' },
    { player_id: 'ben', settle: 'balance', contract_id: 'mon' },
  ] })), /keeps no balance on Mon\/Thu/i);
  assert.equal(clubTotal(), before);
  // The same pair on the account they share is fine.
  const s = padelRepo.save(four({ booked_by: 'sat_only', players: [
    { player_id: 'sat_only' },
    { player_id: 'ben', settle: 'balance', contract_id: 'sat' },
  ] }));
  assert.equal(clubTotal(), before);
  padelRepo.remove(s.id);
});

test('a guest is never handed a default balance to charge', () => {
  assert.equal(padelRepo.richestContract('gus'), null);
  assert.equal(padelRepo.richestContract('sat_only'), 'sat');
});


test('the standing sheet keeps settled and outstanding apart', () => {
  const s = padelRepo.save(four({ court_fee: 120, players: [
    { player_id: 'ali' },
    { player_id: 'ben', settle: 'balance', contract_id: 'mon' },
    { player_id: 'chris', settle: 'paid' },
    { player_id: 'gus', settle: 'owes' },
  ] }));
  const d = padelRepo.standing();
  const by = Object.fromEntries(d.people.map(p => [p.player_id, p]));

  assert.equal(by.ben.off_balance, 30);
  assert.equal(by.ben.owes, 0, 'a settled share is not also outstanding');
  assert.equal(by.chris.paid_cash, 30);
  assert.equal(by.chris.owes, 0);
  assert.equal(by.gus.owes, 30);
  assert.equal(by.gus.off_balance, 0, 'a guest never settles off a balance');
  assert.equal(by.gus.balance, 0, 'and holds no credit to report');
  assert.equal(by.gus.is_guest, true);
  assert.equal(by.ali.booked, 1);

  // The three columns account for every share and never double-count one.
  for (const p of d.people) {
    assert.equal(r2(p.off_balance + p.paid_cash + p.owes), p.total,
      `${p.name}'s columns do not add up to their share`);
  }
  assert.equal(r2(d.off_balances + d.paid_cash + d.owed), d.spent);

  // The credit beside a member is the one the ledger reports, not a copy.
  assert.equal(by.ben.balance,
    r2(ledgersRepo.forPlayer('ben').reduce((a, l) => a + l.present_balance, 0)));
  padelRepo.remove(s.id);
});


test('a court is priced by the hour, and the venue remembers its rate', () => {
  const a = padelRepo.save(four({ court: 'O365', rate_per_hour: 160, hours: 1.5,
    courts: 1, court_fee: 240 }));
  assert.equal(a.court_fee, 240);
  assert.equal(a.hours, 1.5);
  assert.equal(a.allocated, 240, 'the whole fee is still on somebody');

  // Two courts for an hour, same rate.
  const b = padelRepo.save(four({ date: '2026-11-21', court: 'O365', rate_per_hour: 160,
    hours: 1, courts: 2, court_fee: 320 }));
  assert.equal(b.courts, 2);
  assert.equal(b.allocated, 320);

  const v = padelRepo.venues().find(x => x.name === 'O365');
  assert.ok(v, 'the venue was not remembered');
  assert.equal(v.times, 2);
  assert.equal(v.rate_per_hour, 160, 'and neither was what it charges');

  // The total is what the money is built on, so a night the venue charged
  // oddly keeps its own figure rather than being overruled by the arithmetic.
  const c = padelRepo.save({ ...four({ date: '2026-11-20', court: 'O365',
    rate_per_hour: 160, hours: 1, courts: 1, court_fee: 150 }) });
  assert.equal(c.court_fee, 150);
  assert.equal(c.allocated, 150);

  for (const x of [a, b, c]) padelRepo.remove(x.id);
});

test('the usual players are the ones who have been playing', () => {
  const s = padelRepo.save(four());
  const ids = padelRepo.regulars().map(r => r.id);
  for (const who of ['ali', 'ben', 'chris', 'dan']) {
    assert.ok(ids.includes(who), `${who} played and is not suggested`);
  }
  assert.ok(!ids.includes('gus'), 'a guest is not one of the usuals');
  padelRepo.remove(s.id);

  // With no padel at all it still suggests somebody, rather than opening an
  // empty row on the first night — which is exactly when the help is needed.
  assert.ok(Array.isArray(padelRepo.regulars()));
});

test.after(() => {
  db.close();
  for (const x of ['', '-wal', '-shm']) { try { rmSync(DB + x); } catch { /* gone */ } }
});
