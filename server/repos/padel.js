// padel.js — a court, split between whoever turned up.
//
// WHY THIS IS NOT A GAMEWEEK, in one paragraph, because it is the only thing
// about this file that is not obvious. Football and padel look alike from a
// distance: people turn up, somebody pays, everybody owes a share. The money
// runs the other way round. In football the CLUB buys the pitch and sells
// places, so a night has takings, a cost, and a profit that belongs in the
// kitty. In padel one of the players books the court on their own card and the
// others owe HIM. The club is nothing but the bookkeeper of who holds credit.
// So a padel session moves money BETWEEN balances and must never touch the pot
// or the cashier — built on gameweeks it would have written a kitty line every
// session and invented club income out of four people splitting a court.
//
// The money rules, in one place so they can be checked against:
//
//   - The cost of a session is the court fee plus any rackets hired. Every
//     fils of it is allocated to the people who played; nothing is left over
//     and nothing is created.
//   - The court fee splits between everyone. The racket total splits only
//     between the people who needed one.
//   - Whoever booked it paid the venue, so their own share is already settled
//     by definition. They are never charged and never credited for it.
//   - A player settling 'balance' is debited their share and the BOOKER is
//     credited the same amount, as a matched transfer pair. The club's total
//     liability is unchanged, which is the arithmetic proof that this is a
//     transfer and not revenue.
//   - A player settling 'paid' handed cash to the booker on the day. Nothing
//     enters the app — it was never the club's money.
//   - A player settling 'owes' said they would pay the booker and has not yet.
//     Also nothing in the app: it is a debt between two people, and writing it
//     into a balance would make the club a party to it. It is reported so the
//     booker can chase it, and becomes 'paid' or 'balance' when it settles.
//   - A GUEST plays on the same terms as anyone, and settles in cash — always
//     'paid' or 'owes', never off a balance, because they keep none. Nothing
//     they do reaches a ledger or the pot. Half the roster is guests, so this
//     is the common case and not an exception: refusing them a game would have
//     meant keeping padel on paper.
//
// Everything a session owns is rewritten from scratch on every save — delete
// then insert, under deterministic ids — so an edit can never leave a stale
// debit behind, and saving twice can never charge anybody twice.
import { db } from '../db.js';
import { ledgersRepo } from './ledgers.js';

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const cents = (n) => Math.round((Number(n) || 0) * 100);

/**
 * Divide an amount between n people so that the parts add back up to it.
 *
 * In cents, deliberately. 100 / 3 in money is 33.33 three times over, which is
 * 99.99, and the missing fils has to land on somebody rather than quietly not
 * existing — three people splitting a court is the common case here, not an
 * edge one. The remainder goes to the earliest players in the list, which is
 * arbitrary but consistent, and it is a single fils.
 */
function splitEvenly(total, n) {
  if (n <= 0) return [];
  const t = cents(total);
  const base = Math.trunc(t / n);
  let rem = t - base * n;
  return Array.from({ length: n }, () => {
    const extra = rem > 0 ? 1 : 0;
    rem -= extra;
    return (base + extra) / 100;
  });
}

// One pair of rows per balance-settling player, under ids derived from the
// participant row. Rewriting a session deletes by session and inserts again, so
// these never accumulate.
const outId = (rowId) => `t_padel_out_${rowId}`;
const inId = (rowId) => `t_padel_in_${rowId}`;

/**
 * The day the money moved is the day they played, not the day it was typed in.
 *
 * Midday rather than midnight so a date rendered west of Greenwich does not
 * fall back onto the day before — the same reasoning, and the same bug, as the
 * programmes in external_events.
 */
const onDay = (date) => (/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))
  ? `${date}T12:00:00.000Z`
  : new Date().toISOString());

const sessionRow = (s) => s && ({ ...s, court_fee: Number(s.court_fee) || 0,
  racket_total: Number(s.racket_total) || 0,
  hours: Number(s.hours) || 1, courts: Number(s.courts) || 1,
  rate_per_hour: Number(s.rate_per_hour) || 0 });

export const padelRepo = {
  /**
   * Which of a player's balances has the most credit in it.
   *
   * The default for a new participant, so the share comes off the pot that can
   * absorb it rather than pushing somebody who is flush on Saturdays into the
   * red on Mon/Thu. Only ever a default — the form offers the choice, and a
   * person who wants it off a particular account says so.
   *
   * Reads the live balance the same way the rest of the app does, through the
   * ledger view, so there is one answer to "what do they hold" and this is not
   * a second opinion on it.
   */
  richestContract(playerId) {
    const rows = ledgersRepo.forPlayer(playerId) || [];
    const best = rows.slice().sort((a, b) =>
      (b.present_balance - a.present_balance)
      || String(a.contract_id).localeCompare(String(b.contract_id)))[0];
    // No fallback to "the first contract there is". A guest holds no ledger at
    // all, and naming one anyway would write a debit against a balance that
    // does not exist — a row no screen can show and no total can include, which
    // is money quietly destroyed. Null means they have nothing to charge, and
    // save() says so rather than guessing.
    return best?.contract_id || null;
  },

  /**
   * The places the club has played, newest first, each with what it charged.
   *
   * Built from the sessions themselves rather than a list somebody maintains:
   * a venue list that has to be kept up to date is a venue list that is out of
   * date. Typing a new name once is all it takes to add it, and picking it
   * again brings back what it cost per hour last time — which is the only
   * thing anybody would have had to remember.
   */
  venues() {
    return db.prepare(`
      SELECT s.court AS name, COUNT(*) AS times, MAX(s.date) AS last_played,
             (SELECT s2.rate_per_hour FROM padel_sessions s2
               WHERE s2.court = s.court AND s2.rate_per_hour > 0
               ORDER BY s2.date DESC, s2.created_at DESC LIMIT 1) AS rate_per_hour,
             (SELECT s3.hours FROM padel_sessions s3 WHERE s3.court = s.court
               ORDER BY s3.date DESC, s3.created_at DESC LIMIT 1) AS hours,
             (SELECT s4.courts FROM padel_sessions s4 WHERE s4.court = s.court
               ORDER BY s4.date DESC, s4.created_at DESC LIMIT 1) AS courts
      FROM padel_sessions s WHERE TRIM(s.court) <> ''
      GROUP BY s.court ORDER BY last_played DESC`).all();
  },

  /**
   * Who to offer first when building a session.
   *
   * Whoever plays padel most, which on the first night is nobody — so it falls
   * back to who has been turning up to the football lately. A list of names
   * written into the code would be right this month and wrong by March, and
   * nobody would think to come and change it.
   */
  regulars(limit = 8) {
    const played = db.prepare(`
      SELECT p.player_id AS id, COUNT(*) AS n FROM padel_players p
      JOIN players pl ON pl.id = p.player_id
      WHERE COALESCE(pl.player_type, 'regular') <> 'outside'
      GROUP BY p.player_id ORDER BY n DESC LIMIT ?`).all(limit);
    const out = played.map(r => ({ id: r.id, sessions: r.n }));
    if (out.length >= limit) return out;

    const have = new Set(out.map(r => r.id));
    const recent = db.prepare(`
      SELECT ch.player_id AS id, COUNT(*) AS n FROM charges ch
      JOIN gameweeks g ON g.id = ch.gameweek_id
      JOIN players pl ON pl.id = ch.player_id
      WHERE g.historical = 0 AND COALESCE(pl.player_type, 'regular') <> 'outside'
        AND g.date >= date('now', '-60 days')
      GROUP BY ch.player_id ORDER BY n DESC LIMIT ?`).all(limit * 2);
    for (const r of recent) {
      if (out.length >= limit) break;
      if (!have.has(r.id)) out.push({ id: r.id, sessions: 0 });
    }
    return out;
  },

  all({ from, to } = {}) {
    const where = [];
    const args = [];
    if (from) { where.push('s.date >= ?'); args.push(from); }
    if (to) { where.push('s.date <= ?'); args.push(to); }
    const rows = db.prepare(`
      SELECT s.*, b.name AS booked_by_name,
             (SELECT COUNT(*) FROM padel_players p WHERE p.session_id = s.id) AS players,
             (SELECT COALESCE(SUM(p.amount), 0) FROM padel_players p
               WHERE p.session_id = s.id AND p.settle = 'owes') AS owed_to_booker
      FROM padel_sessions s
      LEFT JOIN players b ON b.id = s.booked_by
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY s.date DESC, s.created_at DESC`).all(...args);
    return rows.map(sessionRow);
  },

  get(id) {
    const s = sessionRow(db.prepare(`SELECT s.*, b.name AS booked_by_name
      FROM padel_sessions s LEFT JOIN players b ON b.id = s.booked_by
      WHERE s.id = ?`).get(id));
    if (!s) return null;
    s.players = db.prepare(`
      SELECT p.*, pl.name AS player_name, c.name AS contract_name
      FROM padel_players p
      JOIN players pl ON pl.id = p.player_id
      LEFT JOIN contracts c ON c.id = p.contract_id
      WHERE p.session_id = ?
      ORDER BY pl.name`).all(id);
    s.cost = round2(s.court_fee + s.racket_total);
    s.allocated = round2(s.players.reduce((a, p) => a + (Number(p.amount) || 0), 0));
    s.owed_to_booker = round2(s.players
      .filter(p => p.settle === 'owes').reduce((a, p) => a + (Number(p.amount) || 0), 0));
    s.off_balances = round2(s.players
      .filter(p => p.settle === 'balance').reduce((a, p) => a + (Number(p.amount) || 0), 0));
    return s;
  },

  /**
   * Work out what each person owes, without writing anything.
   *
   * Exposed because the screen shows the split BEFORE it is committed — the
   * whole question on the night is "so what do I owe you", and an answer that
   * only appears after you have charged four people is the wrong way round.
   * save() calls this too, so what was shown is exactly what is written.
   */
  price({ court_fee = 0, racket_total = 0, booked_by = null, players = [] }) {
    const list = players.filter(p => p && p.player_id);
    const courtParts = splitEvenly(court_fee, list.length);
    const racketeers = list.filter(p => p.needs_racket);
    const racketParts = splitEvenly(racket_total, racketeers.length);
    let r = 0;
    const priced = list.map((p, i) => {
      const racket = p.needs_racket ? (racketParts[r++] ?? 0) : 0;
      return {
        ...p,
        court_share: courtParts[i] ?? 0,
        racket_share: racket,
        amount: round2((courtParts[i] ?? 0) + racket),
      };
    });
    // The booker paid the venue, so their own share is settled by the act of
    // paying. Charging them and crediting them the same figure nets to nothing
    // and puts two confusing rows on their statement.
    for (const p of priced) if (p.player_id === booked_by) p.settle = 'paid';
    return {
      cost: round2((Number(court_fee) || 0) + (Number(racket_total) || 0)),
      allocated: round2(priced.reduce((a, p) => a + p.amount, 0)),
      players: priced,
    };
  },

  /**
   * Write a session and everything it implies, in one transaction.
   *
   * Takes the whole session every time rather than patching parts of it: the
   * split depends on who played and who needed a racket, so changing any one
   * participant re-prices all of them, and a partial save would leave the
   * shares not adding up to the court fee. The ledger rows are rebuilt from
   * scratch for the same reason.
   */
  save(payload = {}, { createdBy = null } = {}) {
    const {
      id, date, court = '', court_fee = 0, racket_total = 0,
      hours = 1, courts = 1, rate_per_hour = 0,
      booked_by = null, notes = '', players = [],
    } = payload;

    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
      throw new Error('A session needs the date it was played (YYYY-MM-DD)');
    }
    const list = (players || []).filter(p => p && p.player_id);
    if (!list.length) throw new Error('A session needs at least one player');
    const seen = new Set();
    for (const p of list) {
      if (seen.has(p.player_id)) throw new Error('Somebody is in this session twice');
      seen.add(p.player_id);
    }
    if (Number(court_fee) < 0 || Number(racket_total) < 0) {
      throw new Error('A cost cannot be negative');
    }
    const hrs = Number(hours) > 0 ? Math.round(Number(hours) * 100) / 100 : 1;
    const cts = Number(courts) > 0 ? Math.round(Number(courts)) : 1;
    const rate = Number(rate_per_hour) > 0 ? round2(rate_per_hour) : 0;
    if (booked_by && !seen.has(booked_by)) {
      // Not a rule of the world — somebody can book a court they do not play on
      // — but it is nearly always a mis-click, and the alternative is a session
      // where the person being credited is not on the list of people splitting
      // it, which reads as a mistake to anybody who sees it later.
      throw new Error('Whoever booked it has to be one of the players');
    }
    if (Number(racket_total) > 0 && !list.some(p => p.needs_racket)) {
      throw new Error('Rackets were paid for but nobody is marked as needing one');
    }

    const priced = this.price({ court_fee, racket_total, booked_by, players: list });
    // The arithmetic proof, taken before anything is written rather than
    // trusted: every fils of what the night cost is on somebody, and no fils
    // that was not spent is on anybody.
    if (Math.abs(priced.allocated - priced.cost) > 0.001) {
      throw new Error(`The shares come to ${priced.allocated} but the night cost ${priced.cost}`);
    }

    const sessionId = id || `pd_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 8)}`;
    const now = new Date().toISOString();

    db.exec('BEGIN');
    try {
      const existing = db.prepare('SELECT id FROM padel_sessions WHERE id = ?').get(sessionId);
      if (existing) {
        db.prepare(`UPDATE padel_sessions SET date=?, court=?, court_fee=?, racket_total=?,
          hours=?, courts=?, rate_per_hour=?, booked_by=?, notes=? WHERE id=?`)
          .run(date, String(court || '').trim(), round2(court_fee), round2(racket_total),
            hrs, cts, rate, booked_by || null, String(notes || '').trim(), sessionId);
      } else {
        db.prepare(`INSERT INTO padel_sessions
          (id, date, court, court_fee, racket_total, hours, courts, rate_per_hour,
           booked_by, notes, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
          .run(sessionId, date, String(court || '').trim(), round2(court_fee),
            round2(racket_total), hrs, cts, rate, booked_by || null,
            String(notes || '').trim(), now);
      }

      // Everything below the session is rebuilt, so an edit cannot leave a
      // debit behind for somebody who is no longer on the list.
      for (const old of db.prepare('SELECT id FROM padel_players WHERE session_id = ?')
        .all(sessionId)) {
        db.prepare('DELETE FROM transactions WHERE id IN (?, ?)').run(outId(old.id), inId(old.id));
      }
      db.prepare('DELETE FROM padel_players WHERE session_id = ?').run(sessionId);

      const insPlayer = db.prepare(`INSERT INTO padel_players
        (id, session_id, player_id, needs_racket, settle, contract_id, amount)
        VALUES (?,?,?,?,?,?,?)`);
      const insTxn = db.prepare(`INSERT INTO transactions
        (id, player_id, contract_id, type, amount, description, related_player_id,
         status, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,'approved',?,?,?)`);

      for (const p of priced.players) {
        const rowId = `pp_${sessionId}_${p.player_id}`;
        const settle = ['balance', 'paid', 'owes'].includes(p.settle) ? p.settle : 'balance';
        const contractId = settle === 'balance'
          ? (p.contract_id || this.richestContract(p.player_id)) : null;
        insPlayer.run(rowId, sessionId, p.player_id, p.needs_racket ? 1 : 0,
          settle, contractId, p.amount);

        if (settle === 'balance' && isGuest(p.player_id)) {
          throw new Error(`${playerName(p.player_id)} is a guest and keeps no balance`
            + ' — settle their share in cash, paid or still owed');
        }
        if (settle !== 'balance' || p.amount <= 0) continue;
        if (!booked_by) {
          throw new Error('Say who booked the court — a share off a balance has to be '
            + 'credited to whoever paid the venue');
        }
        if (!contractId) throw new Error(`${playerName(p.player_id)} has no balance to charge`);
        // The credit has to land somewhere real. The booker is credited on the
        // SAME contract the share came off (see below), so a booker who keeps no
        // account there would be credited into a ledger that does not exist —
        // the debit would land and the credit would vanish, which is the one way
        // this feature could actually lose money. Seven members hold only one of
        // the two contracts, so this is reachable, not theoretical.
        if (!holdsLedger(booked_by, contractId)) {
          throw new Error(`${playerName(booked_by)} keeps no balance on `
            + `${contractName(contractId)}, so ${playerName(p.player_id)}'s share `
            + 'cannot be credited there — pick another of their balances, '
            + 'or settle it in cash');
        }

        const where = `${court ? `${court}, ` : ''}${date}`;
        // Two rows, not one. A debit with no matching credit is money leaving
        // the club's books, and the whole claim this file makes is that padel
        // creates none and destroys none.
        //
        // Both legs land on the SAME contract — the payer's, not the booker's.
        // Crediting the booker on whichever pot he happens to be richest in
        // would still balance club-wide while quietly moving liability from
        // Mon/Thu to Saturdays, and a contract total that moves with no event
        // behind it is exactly the kind of drift that takes a day to explain.
        // Every contract stays flat, not just the club.
        insTxn.run(outId(rowId), p.player_id, contractId, 'transfer_out', -p.amount,
          `Padel ${where} — share paid to ${bookerName(booked_by)}`, booked_by,
          createdBy, onDay(date), now);
        insTxn.run(inId(rowId), booked_by, contractId, 'transfer_in', p.amount,
          `Padel ${where} — ${playerName(p.player_id)}'s share`, p.player_id,
          createdBy, onDay(date), now);
      }

      // The books must be flat. Taken from the rows as they now stand in the
      // database rather than from the figures above, because the question is
      // what was actually written.
      const net = db.prepare(`SELECT COALESCE(SUM(amount), 0) n FROM transactions
        WHERE id LIKE ? OR id LIKE ?`)
        .get(`t_padel_out_pp_${sessionId}_%`, `t_padel_in_pp_${sessionId}_%`).n;
      if (Math.abs(net) > 0.001) {
        throw new Error(`Padel moved ${round2(net)} into existence, so nothing was saved`);
      }

      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return this.get(sessionId);
  },

  remove(id) {
    db.exec('BEGIN');
    try {
      for (const old of db.prepare('SELECT id FROM padel_players WHERE session_id = ?').all(id)) {
        db.prepare('DELETE FROM transactions WHERE id IN (?, ?)').run(outId(old.id), inId(old.id));
      }
      db.prepare('DELETE FROM padel_players WHERE session_id = ?').run(id);
      db.prepare('DELETE FROM padel_sessions WHERE id = ?').run(id);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return { ok: true };
  },


  /**
   * Where everybody stands on padel — the sheet that gets sent to the group.
   *
   * Three different things can be true of one person and they must not be
   * added together, so they are three columns and never a single "owes":
   *
   *   off balances — already settled. Their football credit paid for it and
   *                  the money is where it should be. Nothing to do.
   *   paid on the day — already settled, in cash, and never in the app.
   *   still owed    — the only live number. Cash promised to whoever booked
   *                   and not yet handed over. This is the chase list.
   *
   * A guest can only ever appear in the last two, which is the whole of what
   * "settled offline, but tracked" means: the club holds none of their money
   * and has no claim on them, and the sheet still says who owes what.
   *
   * The balance shown beside a member is their football credit, because it is
   * what the next share can come off — the one fact a padel organiser needs
   * before telling somebody to put it on their account, and the one he would
   * otherwise have to go and look up on another screen.
   */
  standing({ from, to } = {}) {
    const where = [];
    const args = [];
    if (from) { where.push('s.date >= ?'); args.push(from); }
    if (to) { where.push('s.date <= ?'); args.push(to); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const rows = db.prepare(`
      SELECT p.player_id, pl.name, COALESCE(pl.player_type, 'regular') AS player_type,
             COUNT(*) AS sessions,
             COALESCE(SUM(p.amount), 0) AS total,
             COALESCE(SUM(CASE WHEN p.settle = 'balance' THEN p.amount ELSE 0 END), 0) AS off_balance,
             COALESCE(SUM(CASE WHEN p.settle = 'paid' THEN p.amount ELSE 0 END), 0) AS paid_cash,
             COALESCE(SUM(CASE WHEN p.settle = 'owes' THEN p.amount ELSE 0 END), 0) AS owes,
             MAX(s.date) AS last_played,
             SUM(CASE WHEN s.booked_by = p.player_id THEN 1 ELSE 0 END) AS booked
      FROM padel_players p
      JOIN padel_sessions s ON s.id = p.session_id
      JOIN players pl ON pl.id = p.player_id
      ${clause}
      GROUP BY p.player_id
      ORDER BY pl.name`).all(...args);

    // What each of them holds on the football side, which is what a further
    // share could come off. Read through the ledger so there is one answer to
    // "what have they got" and this is not a second opinion on it.
    const people = rows.map((r) => {
      const ledgers = r.player_type === 'outside' ? [] : (ledgersRepo.forPlayer(r.player_id) || []);
      return {
        ...r,
        total: round2(r.total),
        off_balance: round2(r.off_balance),
        paid_cash: round2(r.paid_cash),
        owes: round2(r.owes),
        is_guest: r.player_type === 'outside',
        balances: ledgers.map(l => ({
          contract_id: l.contract_id, name: contractName(l.contract_id),
          balance: round2(l.present_balance),
        })),
        balance: round2(ledgers.reduce((a, l) => a + (Number(l.present_balance) || 0), 0)),
      };
    });

    const sessions = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(court_fee + racket_total), 0) spent
      FROM padel_sessions s ${clause}`).get(...args);

    return {
      from: from || null,
      to: to || null,
      sessions: sessions.n,
      spent: round2(sessions.spent),
      owed: round2(people.reduce((a, p) => a + p.owes, 0)),
      off_balances: round2(people.reduce((a, p) => a + p.off_balance, 0)),
      paid_cash: round2(people.reduce((a, p) => a + p.paid_cash, 0)),
      people,
    };
  },

  /**
   * One person's padel, for their own page.
   *
   * Their money, so they should be able to read it without asking anybody —
   * and "why is my balance 60 lighter" has an answer that is nowhere else on
   * their statement, which says only that credit moved to whoever booked.
   */
  forPlayer(playerId) {
    const rows = db.prepare(`
      SELECT s.id, s.date, s.court, s.court_fee, s.racket_total, s.hours, s.courts,
             s.booked_by, b.name AS booked_by_name,
             p.amount, p.settle, p.needs_racket, p.contract_id,
             c.name AS contract_name,
             (SELECT COUNT(*) FROM padel_players x WHERE x.session_id = s.id) AS players
      FROM padel_players p
      JOIN padel_sessions s ON s.id = p.session_id
      LEFT JOIN players b ON b.id = s.booked_by
      LEFT JOIN contracts c ON c.id = p.contract_id
      WHERE p.player_id = ?
      ORDER BY s.date DESC`).all(playerId);
    const sum = (f) => round2(rows.filter(f).reduce((a, r) => a + (Number(r.amount) || 0), 0));
    return {
      sessions: rows.map(r => ({ ...r, booked_it: r.booked_by === playerId })),
      played: rows.length,
      total: sum(() => true),
      off_balance: sum(r => r.settle === 'balance'),
      paid_cash: sum(r => r.settle === 'paid'),
      owes: sum(r => r.settle === 'owes'),
      booked: rows.filter(r => r.booked_by === playerId).length,
    };
  },

  /**
   * What is still owed in cash, by whom, to whom.
   *
   * None of it is on a balance — it is money between two people — so it exists
   * nowhere else in the app and would simply be forgotten without this.
   */
  outstanding() {
    return db.prepare(`
      SELECT s.id AS session_id, s.date, s.court, p.amount,
             pl.name AS player_name, b.name AS booked_by_name
      FROM padel_players p
      JOIN padel_sessions s ON s.id = p.session_id
      JOIN players pl ON pl.id = p.player_id
      LEFT JOIN players b ON b.id = s.booked_by
      WHERE p.settle = 'owes' AND p.amount > 0
      ORDER BY s.date DESC, pl.name`).all();
  },
};

function playerName(id) {
  return db.prepare('SELECT name FROM players WHERE id = ?').get(id)?.name || 'somebody';
}
const bookerName = playerName;

function contractName(id) {
  return db.prepare('SELECT name FROM contracts WHERE id = ?').get(id)?.name || id;
}

/** Someone from outside the club: plays, pays cash, keeps no account. */
function isGuest(id) {
  return db.prepare('SELECT player_type FROM players WHERE id = ?').get(id)?.player_type
    === 'outside';
}

/** Whether this player actually keeps an account on this contract. */
function holdsLedger(playerId, contractId) {
  return !!db.prepare('SELECT 1 FROM ledgers WHERE player_id = ? AND contract_id = ?')
    .get(playerId, contractId);
}
