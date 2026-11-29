// db.js — SQLite connection, schema, and seed (from data/seed.json).
//
// Uses Node's built-in `node:sqlite` (Node >= 22.5) so there is nothing to
// install. The DB is a single file under data/. seed.json is produced by
// scripts/extract_excel.py from the source workbook.

import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, '..', 'data');
const DB_PATH = process.env.FMSS_DB_PATH || join(DATA_DIR, 'fmss.db');
const SEED_PATH = join(DATA_DIR, 'seed.json');

// Ensure the DB's own directory exists. Use dirname(DB_PATH) (not DATA_DIR) so a
// production FMSS_DB_PATH like /data/fmss.db works even when the app dir is
// read-only under systemd ProtectSystem=strict (only /data is writable then).
mkdirSync(dirname(DB_PATH), { recursive: true });

// Exported so the backup code can snapshot the real file, whether the path came
// from FMSS_DB_PATH or the default under data/.
export const DB_FILE = DB_PATH;

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS contracts (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  venue        TEXT,
  cost_per_gw  REAL NOT NULL DEFAULT 0,
  rates        TEXT NOT NULL DEFAULT '{}',
  sort         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS players (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  aliases     TEXT NOT NULL DEFAULT '[]',
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledgers (
  player_id        TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  contract_id      TEXT NOT NULL REFERENCES contracts(id),
  opening_balance  REAL NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (player_id, contract_id)
);

CREATE TABLE IF NOT EXISTS gameweeks (
  id               TEXT PRIMARY KEY,
  contract_id      TEXT NOT NULL REFERENCES contracts(id),
  gw_number        INTEGER,
  contract_number  INTEGER,
  date             TEXT,
  cost_per_gw      REAL NOT NULL DEFAULT 0,
  num_players      INTEGER NOT NULL DEFAULT 0,
  teams_raw        TEXT NOT NULL DEFAULT '',
  captains_raw     TEXT NOT NULL DEFAULT '',
  score            TEXT NOT NULL DEFAULT '',
  comments         TEXT NOT NULL DEFAULT '',
  historical       INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gw_contract ON gameweeks(contract_id, date);

CREATE TABLE IF NOT EXISTS charges (
  id            TEXT PRIMARY KEY,
  gameweek_id   TEXT NOT NULL REFERENCES gameweeks(id) ON DELETE CASCADE,
  player_id     TEXT NOT NULL REFERENCES players(id),
  team          TEXT NOT NULL DEFAULT '',
  is_captain    INTEGER NOT NULL DEFAULT 0,
  rate_type     TEXT NOT NULL DEFAULT '',
  amount        REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_charge_gw ON charges(gameweek_id);
CREATE INDEX IF NOT EXISTS idx_charge_player ON charges(player_id);

CREATE TABLE IF NOT EXISTS contributions (
  id            TEXT PRIMARY KEY,
  player_id     TEXT REFERENCES players(id),
  contract_id   TEXT REFERENCES contracts(id),
  name_raw      TEXT NOT NULL DEFAULT '',
  amount        REAL NOT NULL DEFAULT 0,
  date          TEXT,
  comments      TEXT NOT NULL DEFAULT '',
  historical    INTEGER NOT NULL DEFAULT 0,    -- 1 = imported; excluded from live balance
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contrib_player ON contributions(player_id, contract_id);

CREATE TABLE IF NOT EXISTS kitty (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL DEFAULT 'expense',  -- income | expense
  label       TEXT NOT NULL DEFAULT '',
  amount      REAL NOT NULL DEFAULT 0,
  date        TEXT,
  scope       TEXT NOT NULL DEFAULT '',
  historical  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TEXT
);

-- charge_id is a LOGICAL reference (no hard FK): an audit log must survive the
-- deletion of the charge/gameweek it describes. A hard FK would otherwise block
-- deleting any game that has edited charges.
CREATE TABLE IF NOT EXISTS charge_audit (
  id                 TEXT PRIMARY KEY,
  charge_id          TEXT,
  original_amount    REAL,
  new_amount         REAL,
  reason             TEXT,
  changed_by         TEXT,
  auto_recalculate   INTEGER NOT NULL DEFAULT 1,
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_charge ON charge_audit(charge_id);
CREATE INDEX IF NOT EXISTS idx_audit_created ON charge_audit(created_at);

CREATE TABLE IF NOT EXISTS auth_users (
  id            TEXT PRIMARY KEY,
  email         TEXT UNIQUE,
  password_hash TEXT NOT NULL DEFAULT '',
  pin           TEXT,                 -- current PIN (SHA-256 hashed with salt)
  pin_salt      TEXT,                 -- random salt for PIN hash
  requires_pin_change INTEGER NOT NULL DEFAULT 1,  -- 1 = must change PIN on first login
  pin_changed_at TEXT,                -- timestamp of last PIN change
  login_attempts INTEGER NOT NULL DEFAULT 0,       -- failed login count (for rate-limiting)
  last_failed_login TEXT,              -- timestamp of last failed attempt
  role          TEXT NOT NULL DEFAULT 'player' CHECK(role IN ('player', 'admin')),
  player_id     TEXT REFERENCES players(id),
  is_active     INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_email ON auth_users(email);
CREATE INDEX IF NOT EXISTS idx_auth_role ON auth_users(role);
CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_player ON auth_users(player_id);

CREATE TABLE IF NOT EXISTS pin_history (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES auth_users(id),
  old_pin_hash  TEXT NOT NULL,
  changed_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pin_history_user ON pin_history(user_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id            TEXT PRIMARY KEY,
  user_id       TEXT REFERENCES auth_users(id),
  player_id     TEXT REFERENCES players(id),  -- for actions not via auth (admin entry on player behalf)
  action        TEXT NOT NULL,                -- login, pin_change, contribution, balance_adjust, etc.
  details       TEXT,                         -- JSON with context (e.g. {"old_pin":"hash", "reason":"forgotten"})
  ip_address    TEXT,
  user_agent    TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_player ON audit_log(player_id);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at);

-- Unified transaction ledger: every balance change (contribution, charge, event, transfer, adjustment)
CREATE TABLE IF NOT EXISTS transactions (
  id            TEXT PRIMARY KEY,
  player_id     TEXT NOT NULL REFERENCES players(id),
  contract_id   TEXT REFERENCES contracts(id),
  type          TEXT NOT NULL CHECK(type IN ('contribution', 'charge', 'event_deduction', 'transfer_out', 'transfer_in', 'adjustment')),
  amount        REAL NOT NULL,              -- positive = credit, negative = debit
  description   TEXT,
  related_player_id TEXT REFERENCES players(id),  -- for transfers (from_player)
  event_id      TEXT,                       -- for external events (links to external_events table)
  game_id       TEXT REFERENCES gameweeks(id),  -- for game charges
  status        TEXT NOT NULL DEFAULT 'approved' CHECK(status IN ('pending', 'approved', 'rejected')),
  approved_by   TEXT REFERENCES auth_users(id),  -- admin who approved
  created_by    TEXT,                       -- player ID or admin ID who created
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  audit_notes   TEXT                        -- admin comments on edits
);
CREATE INDEX IF NOT EXISTS idx_txn_player ON transactions(player_id);
CREATE INDEX IF NOT EXISTS idx_txn_contract ON transactions(contract_id);
CREATE INDEX IF NOT EXISTS idx_txn_type ON transactions(type);
CREATE INDEX IF NOT EXISTS idx_txn_status ON transactions(status);
CREATE INDEX IF NOT EXISTS idx_txn_event ON transactions(event_id);
CREATE INDEX IF NOT EXISTS idx_txn_game ON transactions(game_id);
CREATE INDEX IF NOT EXISTS idx_txn_created ON transactions(created_at);

-- External events (restaurant bills, venue costs, etc.) — groups related transactions
CREATE TABLE IF NOT EXISTS external_events (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,              -- "Team lunch at XYZ", "Venue rental"
  description   TEXT,
  event_date    TEXT NOT NULL,
  event_type    TEXT NOT NULL,              -- 'meal', 'venue', 'equipment', 'other'
  -- Plain TEXT, like transactions.created_by: an admin signed in with the
  -- shared password has no auth_users row to point at.
  created_by    TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_type ON external_events(event_type);
CREATE INDEX IF NOT EXISTS idx_event_date ON external_events(event_date);

CREATE TABLE IF NOT EXISTS admin_config (
  id                   TEXT PRIMARY KEY,
  admin_password_hash  TEXT NOT NULL,
  created_at           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS contributions_pending (
  id            TEXT PRIMARY KEY,
  player_id     TEXT NOT NULL REFERENCES players(id),
  contract_id   TEXT NOT NULL REFERENCES contracts(id),
  amount        REAL NOT NULL DEFAULT 0,
  date          TEXT,
  payment_method TEXT NOT NULL DEFAULT 'cash',
  status        TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
  reviewed_by   TEXT,
  reviewed_at   TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contrib_pending_player ON contributions_pending(player_id, status);
`;



export function initSchema() {
  db.exec(SCHEMA);
  // Safe migrations: add new columns if they don't exist
  const migrations = [
    // charges: settlement tracking. The UI has read charge.paid since the
    // settlement view was built, but the column never existed — so every game
    // reported an unknown (previously a falsely "collected") status.
    () => {
      try { db.prepare('SELECT paid FROM charges LIMIT 1').get(); }
      catch { db.exec('ALTER TABLE charges ADD COLUMN paid INTEGER NOT NULL DEFAULT 0'); }
    },
    () => {
      try { db.prepare('SELECT paid_at FROM charges LIMIT 1').get(); }
      catch { db.exec('ALTER TABLE charges ADD COLUMN paid_at TEXT'); }
    },
    () => {
      try { db.prepare('SELECT paid_method FROM charges LIMIT 1').get(); }
      catch { db.exec('ALTER TABLE charges ADD COLUMN paid_method TEXT'); }
    },
    // charges: who actually carries the cost. An outside player is billed to the
    // contracted player who brought them, so the charge and the payer differ.
    () => {
      try { db.prepare('SELECT charged_to FROM charges LIMIT 1').get(); }
      catch { db.exec('ALTER TABLE charges ADD COLUMN charged_to TEXT'); }
    },
    // charges: settled in cash rather than off a balance, decided per game.
    //
    // Whether a charge was cash used to be read only from players.player_type.
    // Game Day lets you mark someone a cash player for a single night and the
    // preview honoured it, but nothing carried that choice to the server — the
    // moment the game saved they reverted to whatever their player record said,
    // and a charge the club still had to collect was filed as already settled.
    // A one-off guest should not require editing a person's permanent record.
    //
    // Additive only: a charge is cash when this flag is set OR the settler is an
    // outside player, so nothing that behaved as cash before stops doing so.
    () => {
      try { db.prepare('SELECT settles_cash FROM charges LIMIT 1').get(); }
      catch { db.exec('ALTER TABLE charges ADD COLUMN settles_cash INTEGER NOT NULL DEFAULT 0'); }
    },
    // charges: paid for out of the club pot rather than by anybody.
    //
    // A Mon/Thu regular who turns up one odd Saturday, or their plus-one, can be
    // carried by the kitty instead of being billed. The pot does not pay out a
    // separate expense for this — it simply collects nothing for that player,
    // which is exactly what excluding the charge from the game's income does.
    // Nobody owes it, so it is not cash to collect either.
    () => {
      try { db.prepare('SELECT settled_from_kitty FROM charges LIMIT 1').get(); }
      catch { db.exec('ALTER TABLE charges ADD COLUMN settled_from_kitty INTEGER NOT NULL DEFAULT 0'); }
    },
    // players: keep someone off the Standing sheet by hand.
    //
    // The sheet's own rule covers the common case, but it cannot know that
    // somebody holding a balance has left the club, or that a name is a
    // duplicate being wound down. A flag is the escape hatch for exactly those,
    // and it is about VISIBILITY only — it changes no balance, no charge and no
    // total, so hiding somebody can never quietly move money.
    () => {
      try { db.prepare('SELECT hide_from_sheet FROM players LIMIT 1').get(); }
      catch {
        db.exec('ALTER TABLE players ADD COLUMN hide_from_sheet INTEGER NOT NULL DEFAULT 0');
      }
    },
    // charges: which contract's balance pays, when it is not the game's own.
    //
    // A Mon/Thu regular turning up for a Saturday was billed against a Saturday
    // balance they do not keep, so the charge opened an account at zero and
    // pushed it straight into the red — Jules and Praveen both sat at -95 and
    // -64 on a contract they had never paid into, while holding credit on the
    // one they actually play. Their money is on Mon/Thu; the charge should come
    // off it.
    //
    // NULL means the game's own contract, so every existing charge is unchanged.
    () => {
      try { db.prepare('SELECT settle_contract_id FROM charges LIMIT 1').get(); }
      catch {
        db.exec('ALTER TABLE charges ADD COLUMN settle_contract_id TEXT REFERENCES contracts(id)');
      }
    },
    // kitty: which contract's pot this belongs to.
    //
    // There is one kitty table and it never recorded a contract, so "the Mon/Thu
    // kitty" was not something the data could express — only a single undivided
    // pot, while opening balances were being recorded per contract. Nullable,
    // because entries that genuinely belong to the club as a whole (a BBQ, an
    // annual day) belong to no contract.
    () => {
      try { db.prepare('SELECT contract_id FROM kitty LIMIT 1').get(); }
      catch { db.exec('ALTER TABLE kitty ADD COLUMN contract_id TEXT REFERENCES contracts(id)'); }
    },
    // movements: money moved without a game — the pot paying somebody out, a
    // player putting money in, credit moved between two players.
    //
    // The two legs of a movement live in the tables that already own them
    // (kitty rows and transactions). This table is the statement of intent that
    // ties them together, so reversing a movement reverses both halves and
    // neither can survive alone. Doing these by hand — a contribution here, a
    // kitty entry there — is how money got invented or lost with nothing to say
    // what was meant.
    () => {
      try { db.prepare('SELECT id FROM movements LIMIT 1').get(); }
      catch {
        db.exec(`CREATE TABLE movements (
          id          TEXT PRIMARY KEY,
          from_party  TEXT NOT NULL,   -- a players.id, or the literal 'kitty'
          to_party    TEXT NOT NULL,
          amount      REAL NOT NULL,
          contract_id TEXT REFERENCES contracts(id),
          date        TEXT NOT NULL,
          note        TEXT NOT NULL DEFAULT '',
          created_by  TEXT,
          created_at  TEXT NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_mv_date ON movements(date)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_mv_contract ON movements(contract_id)');
      }
    },
    // NOTE ON QUOTING: string literals in DDL must use SINGLE quotes. Double
    // quotes denote an IDENTIFIER in SQL; SQLite only accepts them as strings
    // via a deprecated fallback for unresolvable identifiers. That fallback is
    // not applied when the schema is re-parsed strictly, so a double-quoted
    // DEFAULT makes VACUUM fail outright with
    //   no such column: "regular" - should this be a string literal in single-quotes?
    // which disables VACUUM-based backup and maintenance for the whole database.
    //
    // gameweeks: add game_type, tournament_name
    () => {
      try {
        db.prepare('SELECT game_type FROM gameweeks LIMIT 1').get();
      } catch {
        db.exec("ALTER TABLE gameweeks ADD COLUMN game_type TEXT NOT NULL DEFAULT 'regular'");
      }
    },
    () => {
      try {
        db.prepare('SELECT tournament_name FROM gameweeks LIMIT 1').get();
      } catch {
        db.exec('ALTER TABLE gameweeks ADD COLUMN tournament_name TEXT');
      }
    },
    // players: add special_role
    () => {
      try {
        db.prepare('SELECT special_role FROM players LIMIT 1').get();
      } catch {
        db.exec('ALTER TABLE players ADD COLUMN special_role TEXT');
      }
    },
    // contracts: add tournament_rates
    () => {
      try {
        db.prepare('SELECT tournament_rates FROM contracts LIMIT 1').get();
      } catch {
        db.exec("ALTER TABLE contracts ADD COLUMN tournament_rates TEXT NOT NULL DEFAULT '{}'");
      }
    },
    // charge_audit: drop the hard FK to charges so deleting a game with edited
    // charges no longer fails. Rebuild the table only if a FK is still present.
    () => {
      const fks = db.prepare('PRAGMA foreign_key_list(charge_audit)').all();
      if (fks.length === 0) return;
      db.exec('PRAGMA foreign_keys = OFF;');
      db.exec(`CREATE TABLE charge_audit_new (
        id TEXT PRIMARY KEY, charge_id TEXT, original_amount REAL, new_amount REAL,
        reason TEXT, changed_by TEXT, auto_recalculate INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL);`);
      db.exec(`INSERT INTO charge_audit_new
        SELECT id, charge_id, original_amount, new_amount, reason, changed_by,
               auto_recalculate, created_at FROM charge_audit;`);
      db.exec('DROP TABLE charge_audit;');
      db.exec('ALTER TABLE charge_audit_new RENAME TO charge_audit;');
      db.exec('CREATE INDEX IF NOT EXISTS idx_audit_charge ON charge_audit(charge_id);');
      db.exec('CREATE INDEX IF NOT EXISTS idx_audit_created ON charge_audit(created_at);');
      db.exec('PRAGMA foreign_keys = ON;');
    },
    // auth_users: exists (created in SCHEMA above)
    () => {
      try {
        db.prepare('SELECT id FROM auth_users LIMIT 1').get();
      } catch {
        // Already created in SCHEMA
      }
    },
    // auth_users.pin: add for the name+PIN player login model
    () => {
      try {
        db.prepare('SELECT pin FROM auth_users LIMIT 1').get();
      } catch {
        db.exec('ALTER TABLE auth_users ADD COLUMN pin TEXT');
      }
      // One login per player (idempotent).
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_player ON auth_users(player_id)');
    },
    // auth_users: add PIN security columns (pin_salt, requires_pin_change, pin_changed_at, login_attempts, last_failed_login)
    () => {
      const cols = db.prepare('PRAGMA table_info(auth_users)').all();
      const hasPin_salt = cols.some(c => c.name === 'pin_salt');
      if (!hasPin_salt) {
        db.exec(`ALTER TABLE auth_users ADD COLUMN pin_salt TEXT`);
        db.exec(`ALTER TABLE auth_users ADD COLUMN requires_pin_change INTEGER NOT NULL DEFAULT 1`);
        db.exec(`ALTER TABLE auth_users ADD COLUMN pin_changed_at TEXT`);
        db.exec(`ALTER TABLE auth_users ADD COLUMN login_attempts INTEGER NOT NULL DEFAULT 0`);
        db.exec(`ALTER TABLE auth_users ADD COLUMN last_failed_login TEXT`);
      }
    },
    // pin_history: track old PINs to prevent reuse
    () => {
      try {
        db.prepare('SELECT id FROM pin_history LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE pin_history (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES auth_users(id),
          old_pin_hash TEXT NOT NULL, changed_at TEXT NOT NULL)`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_pin_history_user ON pin_history(user_id)');
      }
    },
    // audit_log: track all auth, balance, and contribution changes
    () => {
      try {
        db.prepare('SELECT id FROM audit_log LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE audit_log (
          id TEXT PRIMARY KEY, user_id TEXT REFERENCES auth_users(id),
          player_id TEXT REFERENCES players(id),
          action TEXT NOT NULL, details TEXT, ip_address TEXT, user_agent TEXT, created_at TEXT NOT NULL)`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_audit_player ON audit_log(player_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at)');
      }
    },
    // admin_config: exists (created in SCHEMA above)
    () => {
      try {
        db.prepare('SELECT id FROM admin_config LIMIT 1').get();
      } catch {
        // Already created in SCHEMA
      }
    },
    // contributions_pending: exists (created in SCHEMA above)
    () => {
      try {
        db.prepare('SELECT id FROM contributions_pending LIMIT 1').get();
      } catch {
        // Already created in SCHEMA
      }
    },
    // transactions: unified ledger for all balance changes
    () => {
      try {
        db.prepare('SELECT id FROM transactions LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE transactions (
          id TEXT PRIMARY KEY, player_id TEXT NOT NULL REFERENCES players(id),
          contract_id TEXT REFERENCES contracts(id),
          type TEXT NOT NULL CHECK(type IN ('contribution', 'charge', 'event_deduction', 'transfer_out', 'transfer_in', 'adjustment')),
          amount REAL NOT NULL, description TEXT, related_player_id TEXT REFERENCES players(id),
          event_id TEXT, game_id TEXT REFERENCES gameweeks(id),
          status TEXT NOT NULL DEFAULT 'approved' CHECK(status IN ('pending', 'approved', 'rejected')),
          approved_by TEXT REFERENCES auth_users(id), created_by TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, audit_notes TEXT)`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_txn_player ON transactions(player_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_txn_contract ON transactions(contract_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_txn_type ON transactions(type)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_txn_status ON transactions(status)');
      }
    },
    // external_events: groups related transactions (restaurant bills, venue costs, etc.)
    () => {
      try {
        db.prepare('SELECT id FROM external_events LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE external_events (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, event_date TEXT NOT NULL,
          event_type TEXT NOT NULL, created_by TEXT NOT NULL REFERENCES auth_users(id),
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_event_type ON external_events(event_type)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_event_date ON external_events(event_date)');
      }
    },
    // players: add is_sandbox flag for test players that can be deleted without affecting data
    () => {
      const cols = db.prepare('PRAGMA table_info(players)').all();
      const hasSandbox = cols.some(c => c.name === 'is_sandbox');
      if (!hasSandbox) {
        db.exec('ALTER TABLE players ADD COLUMN is_sandbox INTEGER NOT NULL DEFAULT 0');
        db.exec('CREATE INDEX IF NOT EXISTS idx_players_sandbox ON players(is_sandbox)');
      }
    },
    // opening_balances_snapshot: immutable record of opening balance imports (1 Aug baseline per contract)
    () => {
      try {
        db.prepare('SELECT id FROM opening_balances_snapshot LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE opening_balances_snapshot (
          id TEXT PRIMARY KEY,
          contract_id TEXT NOT NULL REFERENCES contracts(id),
          player_id TEXT NOT NULL REFERENCES players(id),
          opening_balance REAL NOT NULL,
          imported_by TEXT NOT NULL REFERENCES auth_users(id),
          import_batch TEXT NOT NULL,
          locked_at TEXT NOT NULL,
          notes TEXT
        )`);
        db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_snapshot_contract_player ON opening_balances_snapshot(contract_id, player_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_snapshot_batch ON opening_balances_snapshot(import_batch)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_snapshot_locked ON opening_balances_snapshot(locked_at)');
      }
    },
    // ledgers: add is_opening_balanced flag (immutable once set) for data integrity
    () => {
      const cols = db.prepare('PRAGMA table_info(ledgers)').all();
      const hasLocked = cols.some(c => c.name === 'is_opening_balanced');
      if (!hasLocked) {
        db.exec('ALTER TABLE ledgers ADD COLUMN is_opening_balanced INTEGER NOT NULL DEFAULT 0');
        db.exec('ALTER TABLE ledgers ADD COLUMN opening_balanced_at TEXT');
      }
    },
    // players: add relationship fields (introduced_by, player_type, outside_cost)
    () => {
      const cols = db.prepare('PRAGMA table_info(players)').all();
      const hasIntroducedBy = cols.some(c => c.name === 'introduced_by');
      if (!hasIntroducedBy) {
        db.exec('ALTER TABLE players ADD COLUMN introduced_by TEXT REFERENCES players(id)'); // Who brought them in
        db.exec("ALTER TABLE players ADD COLUMN player_type TEXT NOT NULL DEFAULT 'regular' CHECK(player_type IN ('regular', 'outside'))");
        db.exec('ALTER TABLE players ADD COLUMN outside_cost REAL'); // 35 or 40 for outside players
        db.exec('ALTER TABLE players ADD COLUMN balance_group_id TEXT'); // Shared balance group (e.g., "aws_ali")
      }
    },

    // player_balance_groups: manage linked/shared balances (Aws & Ali as one)
    () => {
      try {
        db.prepare('SELECT id FROM player_balance_groups LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE player_balance_groups (
          id TEXT PRIMARY KEY,
          group_name TEXT NOT NULL,
          contract_id TEXT NOT NULL REFERENCES contracts(id),
          description TEXT,
          created_at TEXT NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_balance_groups_contract ON player_balance_groups(contract_id)');
      }
    },

    // kitty_opening_balance: one-time immutable kitty balance snapshot (like player opening_balances)
    () => {
      try {
        db.prepare('SELECT id FROM kitty_opening_balance LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE kitty_opening_balance (
          id TEXT PRIMARY KEY,
          contract_id TEXT NOT NULL UNIQUE REFERENCES contracts(id),
          snapshot_date TEXT NOT NULL,
          opening_amount REAL NOT NULL,
          imported_by TEXT,
          locked_at TEXT NOT NULL,
          notes TEXT
        )`);
        db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_kitty_opening_contract ON kitty_opening_balance(contract_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_kitty_opening_locked ON kitty_opening_balance(locked_at)');
      }
    },

    // gameweeks: add game accounting fields (scoreline, teams, message, costs, kitty)
    () => {
      const cols = db.prepare('PRAGMA table_info(gameweeks)').all();
      const hasScoreline = cols.some(c => c.name === 'scoreline');
      if (!hasScoreline) {
        db.exec('ALTER TABLE gameweeks ADD COLUMN scoreline TEXT'); // e.g., "5-3"
        db.exec('ALTER TABLE gameweeks ADD COLUMN teams_json TEXT'); // JSON: [{ player_id, team }]
        db.exec('ALTER TABLE gameweeks ADD COLUMN whatsapp_message TEXT'); // Original message
        db.exec('ALTER TABLE gameweeks ADD COLUMN game_cost REAL NOT NULL DEFAULT 0'); // Water, facility cost
        db.exec('ALTER TABLE gameweeks ADD COLUMN game_cost_paid_by TEXT'); // Player ID or 'self'
        db.exec('ALTER TABLE gameweeks ADD COLUMN kitty_earned REAL NOT NULL DEFAULT 0'); // Additional money collected
      }
    },
    // game_results: team-level results (Team A vs Team B, score, goals)
    () => {
      try {
        db.prepare('SELECT id FROM game_results LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE game_results (
          id TEXT PRIMARY KEY,
          gameweek_id TEXT NOT NULL REFERENCES gameweeks(id) ON DELETE CASCADE,
          team_a_name TEXT NOT NULL,          -- "Team A", "Blue", etc.
          team_b_name TEXT NOT NULL,
          goals_team_a INTEGER NOT NULL DEFAULT 0,
          goals_team_b INTEGER NOT NULL DEFAULT 0,
          result TEXT NOT NULL CHECK(result IN ('draw', 'a_wins', 'b_wins')),
          created_at TEXT NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_game_results_gw ON game_results(gameweek_id)');
      }
    },
    // game_financing: track who paid water cost and provisional amounts
    () => {
      try {
        db.prepare('SELECT id FROM game_financing LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE game_financing (
          id TEXT PRIMARY KEY,
          gameweek_id TEXT NOT NULL REFERENCES gameweeks(id) ON DELETE CASCADE,
          contract_id TEXT NOT NULL REFERENCES contracts(id),
          category TEXT NOT NULL CHECK(category IN ('water_cost', 'kitty_collection')),
          payer_id TEXT REFERENCES players(id),             -- who paid/collected
          amount REAL NOT NULL,
          status TEXT NOT NULL DEFAULT 'provisional' CHECK(status IN ('provisional', 'settled')),
          settled_at TEXT,
          notes TEXT,
          created_at TEXT NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_financing_gw ON game_financing(gameweek_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_financing_contract ON game_financing(contract_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_financing_category ON game_financing(category)');
      }
    },

    // external_events: turn a flat split-the-bill record into a budgeted programme
    // (an Onam night, a tour) that can be planned before it happens, priced per
    // head by tier, and closed once the money is in.
    () => {
      const cols = db.prepare('PRAGMA table_info(external_events)').all().map(c => c.name);
      const add = (sql) => db.exec(`ALTER TABLE external_events ADD COLUMN ${sql}`);
      // Which ledger a balance-charged attendee is billed against.
      if (!cols.includes('contract_id')) add('contract_id TEXT REFERENCES contracts(id)');
      // What it was expected to cost, versus what it actually cost.
      if (!cols.includes('budget_amount')) add('budget_amount REAL NOT NULL DEFAULT 0');
      if (!cols.includes('actual_amount')) add('actual_amount REAL NOT NULL DEFAULT 0');
      // Who fronted the real spend, if anyone — they get credited for it.
      if (!cols.includes('paid_by_player_id')) add('paid_by_player_id TEXT REFERENCES players(id)');
      // Per-head price list, e.g. {"adult":150,"child":75,"infant":0}. Held as
      // JSON because it is small, per-event, and only ever read whole.
      if (!cols.includes('tiers')) add("tiers TEXT NOT NULL DEFAULT '{}'");
      if (!cols.includes('status')) {
        add("status TEXT NOT NULL DEFAULT 'planning' CHECK(status IN ('planning', 'open', 'closed'))");
      }
      if (!cols.includes('closed_at')) add('closed_at TEXT');
    },

    // external_events.created_by was NOT NULL REFERENCES auth_users(id), which an
    // admin signed in with the shared password can never satisfy — they have no
    // auth_users row, so req.user.id is undefined and every insert died on the
    // binding. transactions.created_by is plain nullable TEXT for exactly this
    // reason; match it. Rebuilt rather than altered because SQLite cannot drop a
    // NOT NULL in place.
    () => {
      const fk = db.prepare('PRAGMA foreign_key_list(external_events)').all();
      const createdBy = db.prepare('PRAGMA table_info(external_events)').all()
        .find(c => c.name === 'created_by');
      if (!createdBy || (createdBy.notnull === 0 && fk.every(f => f.from !== 'created_by'))) return;

      // RENAME re-parses the whole schema, so on a database still carrying the
      // double-quoted literals that be95df1 describes it fails on an unrelated
      // table. That is a repairable condition (scripts/fix-schema-quoting.js),
      // not a reason to take the app down at boot — leave the old shape in place
      // and say so. createEvent still works; it just cannot record a password
      // admin as the author until the database is repaired.
      try {
      db.exec('PRAGMA foreign_keys = OFF;');
      db.exec(`CREATE TABLE external_events_new (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT,
        event_date TEXT NOT NULL, event_type TEXT NOT NULL,
        contract_id TEXT REFERENCES contracts(id),
        budget_amount REAL NOT NULL DEFAULT 0,
        actual_amount REAL NOT NULL DEFAULT 0,
        paid_by_player_id TEXT REFERENCES players(id),
        tiers TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'planning' CHECK(status IN ('planning', 'open', 'closed')),
        closed_at TEXT,
        created_by TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
      db.exec(`INSERT INTO external_events_new
        (id, title, description, event_date, event_type, contract_id, budget_amount,
         actual_amount, paid_by_player_id, tiers, status, closed_at, created_by, created_at, updated_at)
        SELECT id, title, description, event_date, event_type, contract_id, budget_amount,
               actual_amount, paid_by_player_id, tiers, status, closed_at, created_by, created_at, updated_at
        FROM external_events`);
      db.exec('DROP TABLE external_events;');
      db.exec('ALTER TABLE external_events_new RENAME TO external_events;');
      db.exec('CREATE INDEX IF NOT EXISTS idx_event_type ON external_events(event_type)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_event_date ON external_events(event_date)');
      } catch (e) {
        console.warn('[migrate] could not relax external_events.created_by:', e.message);
        try { db.exec('DROP TABLE IF EXISTS external_events_new;'); } catch { /* nothing to undo */ }
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    },

    // Season schedule. A contract plays on fixed weekdays, so the dates a game
    // SHOULD exist on are derivable — which means a missing week can be spotted
    // instead of quietly never being entered. game_days holds JS weekday numbers
    // (0 Sun … 6 Sat); season_start is the date tracking begins.
    () => {
      const cols = db.prepare('PRAGMA table_info(contracts)').all().map(c => c.name);
      if (!cols.includes('game_days')) db.exec("ALTER TABLE contracts ADD COLUMN game_days TEXT NOT NULL DEFAULT '[]'");
      if (!cols.includes('season_start')) db.exec('ALTER TABLE contracts ADD COLUMN season_start TEXT');

      // Seed from the contract's own name rather than its id, because the id is
      // spelled differently in different databases (mon_thu vs monthu).
      for (const c of db.prepare('SELECT id, name, game_days, season_start FROM contracts').all()) {
        if (c.game_days && c.game_days !== '[]' && c.season_start) continue;
        const n = (c.name || '').toLowerCase();
        const days = [];
        if (/\bsun/.test(n)) days.push(0);
        if (/\bmon/.test(n)) days.push(1);
        if (/\btue/.test(n)) days.push(2);
        if (/\bwed/.test(n)) days.push(3);
        if (/\bthu/.test(n)) days.push(4);
        if (/\bfri/.test(n)) days.push(5);
        if (/\bsat/.test(n)) days.push(6);
        db.prepare('UPDATE contracts SET game_days = ?, season_start = COALESCE(season_start, ?) WHERE id = ?')
          .run(JSON.stringify(days), '2026-08-03', c.id);
      }
    },

    // An identity for the shared-password admin.
    //
    // Admin tokens carried only { role, adminMode }, so req.user.id was
    // undefined everywhere — which broke external event creation, the
    // opening-balance snapshot and transfer approval in turn, each discovered
    // only when somebody opened that screen. Three tables also hold a foreign
    // key to auth_users for "who did this", and none of them could ever be
    // filled in.
    //
    // This row is an anchor for attribution, not a credential: the password in
    // the environment remains the only way to sign in as admin. It carries no
    // PIN and an empty password hash, so nothing can authenticate as it through
    // the player path — which additionally requires role = 'player'.
    //
    // It is deliberately one shared identity, because that is what a shared
    // password is. Naming individual admins would need real per-person
    // credentials, and this does not foreclose that.
    () => {
      db.prepare(
        `INSERT OR IGNORE INTO auth_users
           (id, email, password_hash, pin, pin_salt, requires_pin_change, role, player_id, is_active, created_at)
         VALUES ('admin', NULL, '', NULL, NULL, 0, 'admin', NULL, 1, ?)`
      ).run(new Date().toISOString());
    },

    // One bank transfer can be split across contracts, which writes a row per
    // contract. Without something joining them, two unrelated-looking entries
    // are all that is left of a single payment — and reconciling them back to a
    // statement means remembering that 1000 and 500 were once 1500.
    () => {
      const cols = db.prepare('PRAGMA table_info(contributions)').all().map(c => c.name);
      if (!cols.includes('split_group')) {
        db.exec('ALTER TABLE contributions ADD COLUMN split_group TEXT');
        db.exec('CREATE INDEX IF NOT EXISTS idx_contrib_split ON contributions(split_group)');
      }
    },

    /*
     * paid_by — who handed the money over, when that is not whose balance it
     * lands on.
     *
     * Abhi pays 175 and wants 75 of it on Nihas's balance and 43 on Shone's.
     * The only way to record that was to credit Nihas and Shone and type
     * "from Abhi" into the comment, which is how the log actually reads
     * today — "Nihas 75 from Abhi", "Shone 43 from Abhi", "Got 355 from
     * Charles and 303 from Rakesh". Three of thirty-five payments, with the
     * payer's name living in prose: nothing on Abhi's own record says he
     * paid anything, and nothing can be counted or checked.
     *
     * It changes no balance. Which balance a payment credits is still
     * player_id, so every ledger query is correct untouched; this only says
     * whose hand it came out of.
     */
    () => {
      const cols = db.prepare('PRAGMA table_info(contributions)').all().map(c => c.name);
      if (!cols.includes('paid_by')) {
        db.exec('ALTER TABLE contributions ADD COLUMN paid_by TEXT REFERENCES players(id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_contrib_paidby ON contributions(paid_by)');
      }
    },

    // Games that predate the contract's baseline and never billed anybody were
    // tracked on the credit sheets, not in here. They carry a charge row per
    // player worth 0 — an attendance record — and the opening balance already
    // nets their money out. `historical` is the flag that means exactly that,
    // and it had never been set on them, so they read as ordinary games that
    // nobody had got round to billing.
    //
    // Deliberately narrow: only games BEFORE season_start, and only where not a
    // single charge carries an amount. A real game can never match, so this
    // cannot quietly write off money.
    () => {
      db.prepare(
        `UPDATE gameweeks SET historical = 1
         WHERE historical = 0
           AND date < (SELECT season_start FROM contracts WHERE contracts.id = gameweeks.contract_id)
           AND NOT EXISTS (
             SELECT 1 FROM charges ch WHERE ch.gameweek_id = gameweeks.id AND ch.amount > 0)`
      ).run();
    },

    // A date the fixture was not played. Without this there is no way to tell
    // "no game that week" apart from "nobody has entered it yet", and the whole
    // point of tracking the schedule is telling those two apart.
    () => {
      try {
        db.prepare('SELECT id FROM no_game_days LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE no_game_days (
          id TEXT PRIMARY KEY,
          contract_id TEXT NOT NULL REFERENCES contracts(id),
          date TEXT NOT NULL,
          reason TEXT,
          created_at TEXT NOT NULL
        )`);
        db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_nogame_contract_date ON no_game_days(contract_id, date)');
      }
    },

    // opening_balances_snapshot.imported_by has the same flaw external_events
    // had: NOT NULL REFERENCES auth_users(id), which an admin signed in with the
    // shared password cannot satisfy. Nothing has ever written to this table,
    // and that is why. Same treatment, same defensive wrapper.
    () => {
      const col = db.prepare('PRAGMA table_info(opening_balances_snapshot)').all()
        .find(c => c.name === 'imported_by');
      const fk = db.prepare('PRAGMA foreign_key_list(opening_balances_snapshot)').all();
      if (!col || (col.notnull === 0 && fk.every(f => f.from !== 'imported_by'))) return;

      try {
        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec(`CREATE TABLE obs_new (
          id TEXT PRIMARY KEY,
          contract_id TEXT NOT NULL REFERENCES contracts(id),
          player_id TEXT NOT NULL REFERENCES players(id),
          opening_balance REAL NOT NULL,
          imported_by TEXT,
          import_batch TEXT NOT NULL,
          locked_at TEXT NOT NULL,
          notes TEXT)`);
        db.exec(`INSERT INTO obs_new SELECT id, contract_id, player_id, opening_balance,
                 imported_by, import_batch, locked_at, notes FROM opening_balances_snapshot`);
        db.exec('DROP TABLE opening_balances_snapshot;');
        db.exec('ALTER TABLE obs_new RENAME TO opening_balances_snapshot;');
        db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_snapshot_contract_player ON opening_balances_snapshot(contract_id, player_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_snapshot_batch ON opening_balances_snapshot(import_batch)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_snapshot_locked ON opening_balances_snapshot(locked_at)');
      } catch (e) {
        console.warn('[migrate] could not relax opening_balances_snapshot.imported_by:', e.message);
        try { db.exec('DROP TABLE IF EXISTS obs_new;'); } catch { /* nothing to undo */ }
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    },

    // venue_contracts / venue_payments — what the club actually buys, and what
    // the cashier actually paid for it.
    //
    // The books already carry the pitch as an ACCRUAL: every gameweek deducts
    // cost_per_gw from the pot, so the kitty is profit and loss on a per-game
    // basis. What was nowhere was the CASH: the cashier signs a block booking
    // with O365 or Koora, pays it up front out of their own pocket, and is
    // repaid over the following weeks as players top up. Those two never met, so
    // "am I up or down, and by how much" had no answer, and "is this contract
    // actually making the 15 a game we price it at" had no answer either.
    //
    // THESE TABLES MUST NEVER WRITE TO THE KITTY. The pitch is already charged
    // to the pot once, per game. Booking the payment as a kitty expense as well
    // would charge the club twice for one booking — once as it is played, once
    // as it is paid — which is the single easiest way to destroy the P&L this
    // exists to produce. A payment here is cash leaving the cashier's hands
    // against a cost the books have already taken.
    //
    // sessions_total and end_date are both nullable, because a contract can be
    // open-ended: the Saturday booking runs loose until it is renewed, and a
    // renewal entered later should not require inventing a session count now.
    () => {
      try {
        db.prepare('SELECT id FROM venue_contracts LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE venue_contracts (
          id             TEXT PRIMARY KEY,
          contract_id    TEXT NOT NULL REFERENCES contracts(id),
          vendor         TEXT NOT NULL,
          start_date     TEXT NOT NULL,
          end_date       TEXT,
          sessions_total INTEGER,
          amount_total   REAL NOT NULL DEFAULT 0,
          notes          TEXT NOT NULL DEFAULT '',
          created_at     TEXT NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_vc_contract ON venue_contracts(contract_id, start_date)');
      }
    },
    // issue_reports — a player saying "that is not what happened".
    //
    // The results are entered by one person from a WhatsApp message, and the
    // people who would spot a mistake are the twelve who were on the pitch. Up
    // to now they had nowhere to say so inside the app, so a wrong score either
    // reached the cashier as a message he had to act on from memory, or it
    // stood. Both of those are worse than a row in a table.
    //
    // `field` names the exact stat, from a fixed list, so a report is
    // actionable rather than "something is wrong with last Thursday". Nothing
    // here changes a result: a report is a message with a subject line, and an
    // admin still makes the correction.
    () => {
      try {
        db.prepare('SELECT id FROM issue_reports LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE issue_reports (
          id           TEXT PRIMARY KEY,
          player_id    TEXT NOT NULL REFERENCES players(id),
          gameweek_id  TEXT REFERENCES gameweeks(id) ON DELETE CASCADE,
          field        TEXT NOT NULL,
          says         TEXT NOT NULL DEFAULT '',
          should_be    TEXT NOT NULL DEFAULT '',
          status       TEXT NOT NULL DEFAULT 'open'
                       CHECK(status IN ('open', 'resolved', 'declined')),
          resolution   TEXT NOT NULL DEFAULT '',
          resolved_by  TEXT,
          resolved_at  TEXT,
          created_at   TEXT NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_issue_status ON issue_reports(status, created_at)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_issue_player ON issue_reports(player_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_issue_gw ON issue_reports(gameweek_id)');
      }
    },

    // login_devices — where an account has signed in from before.
    //
    // Not for blocking anything. It exists so the app can say "this is the
    // first time you have signed in from here", which is the one moment a
    // person can notice that somebody else has their PIN. Club PINs travel
    // over WhatsApp and are known to whoever passed them on, so noticing is
    // most of the defence available.
    //
    // The address is stored as a SALTED HASH, never in the clear. The club
    // does not need to know where anybody lives to answer "have I seen this
    // before", and a plain IP log is a thing that can leak.
    () => {
      try {
        db.prepare('SELECT id FROM login_devices LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE login_devices (
          id          TEXT PRIMARY KEY,
          user_id     TEXT NOT NULL REFERENCES auth_users(id),
          ip_hash     TEXT NOT NULL,
          first_seen  TEXT NOT NULL,
          last_seen   TEXT NOT NULL,
          logins      INTEGER NOT NULL DEFAULT 1
        )`);
        db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_device_user_ip ON login_devices(user_id, ip_hash)');
      }
    },

    // gameweeks: how long the pitch was booked for.
    //
    // A venue bundle is sold in HOURS — O365's is "20 + 3hrs free" — and an
    // ordinary night is one of them. A tournament night is not: more than
    // twelve turn up, they play three teams at 5- or 6-a-side, and the court is
    // held for an hour and a half or two. That night eats two hours of the
    // bundle while looking exactly like every other row, so counting games
    // instead of hours would say twenty-three nights were bought when the pack
    // is actually spent after twenty.
    //
    // Defaults to 1, which is what every game recorded so far was, so nothing
    // that exists changes. Deliberately NOT derived from the headcount: a
    // guessed duration is a guessed cost, and the club would find out about it
    // in the P&L rather than being asked.
    () => {
      const cols = db.prepare('PRAGMA table_info(gameweeks)').all().map(c => c.name);
      if (!cols.includes('hours')) {
        db.exec('ALTER TABLE gameweeks ADD COLUMN hours REAL NOT NULL DEFAULT 1');
      }
      // Whether a person has actually looked at the duration.
      //
      // The P&L flags a night with more than two teams out that is recorded as
      // one hour, because that is usually a game that ran long. Sometimes it
      // is not — thirteen turned up and they played an hour — and without
      // somewhere to record "yes, I checked, it was an hour", the same game is
      // flagged every time the screen is opened. A warning that cannot be
      // answered is a warning that gets ignored, including on the day it is
      // right. Saving the duration, whatever value is saved, sets this.
      if (!cols.includes('hours_confirmed')) {
        db.exec('ALTER TABLE gameweeks ADD COLUMN hours_confirmed INTEGER NOT NULL DEFAULT 0');
      }
      // WHERE it was played, which is not the same as which contract it
      // belongs to.
      //
      // The pitch is bought by the ground: O365 sells a block of hours, Koora
      // sells another, and an hour is only used up at the ground it was bought
      // from. Pricing from the CONTRACT assumed the two never crossed — so a
      // Mon/Thu-contract game played at Koora ate an O365 hour it had nothing
      // to do with, and cost whatever Mon/Thu costs rather than what Koora
      // charged.
      //
      // NULL means the contract's own venue, which is nearly every game, so
      // nothing existing changes.
      if (!cols.includes('venue')) {
        db.exec('ALTER TABLE gameweeks ADD COLUMN venue TEXT');
      }
    },

    // venue_contracts: sessions thrown in free.
    //
    // O365 sells a bundle of "20 + 3hrs free": twenty-three nights for the price
    // of twenty. What a night actually costs is therefore the total over
    // TWENTY-THREE, not over twenty — 217.39 rather than 250 — and using the
    // paid count would overstate the pitch by 15% and turn a contract that is
    // making money into one that looks like it is losing it. Koora sells twenty
    // with nothing free, so this is 0 there and the two are priced by the same
    // rule rather than by two different ones.
    () => {
      const cols = db.prepare('PRAGMA table_info(venue_contracts)').all().map(c => c.name);
      if (!cols.includes('free_sessions')) {
        db.exec('ALTER TABLE venue_contracts ADD COLUMN free_sessions INTEGER NOT NULL DEFAULT 0');
      }
    },
    () => {
      try {
        db.prepare('SELECT id FROM venue_payments LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE venue_payments (
          id                TEXT PRIMARY KEY,
          venue_contract_id TEXT NOT NULL REFERENCES venue_contracts(id) ON DELETE CASCADE,
          amount            REAL NOT NULL,
          date              TEXT NOT NULL,
          paid_by           TEXT REFERENCES players(id),
          method            TEXT NOT NULL DEFAULT 'bank',
          note              TEXT NOT NULL DEFAULT '',
          created_at        TEXT NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_vp_contract ON venue_payments(venue_contract_id, date)');
      }
    },

    // event_attendees: one row per head, member or guest. A guest may hang off a
    // host member (a wife, kids) or stand alone if they settle directly, so
    // player_id and host_player_id are both nullable but never both absent
    // without a guest_name to identify the row.
    () => {
      try {
        db.prepare('SELECT id FROM event_attendees LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE event_attendees (
          id TEXT PRIMARY KEY,
          event_id TEXT NOT NULL REFERENCES external_events(id) ON DELETE CASCADE,
          player_id TEXT REFERENCES players(id),
          guest_name TEXT,
          host_player_id TEXT REFERENCES players(id),
          tier TEXT NOT NULL DEFAULT 'adult',
          amount_due REAL NOT NULL DEFAULT 0,
          pay_method TEXT NOT NULL DEFAULT 'cash' CHECK(pay_method IN ('cash', 'balance', 'kitty')),
          paid INTEGER NOT NULL DEFAULT 0,
          paid_at TEXT,
          notes TEXT,
          created_at TEXT NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_att_event ON event_attendees(event_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_att_player ON event_attendees(player_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_att_host ON event_attendees(host_player_id)');
      }
    },
    /*
     * contributions_removed — the bin a deleted payment sits in.
     *
     * One click on ✕ took a payment off somebody's balance for good, with no
     * confirmation and nothing to undo it. A removed payment is now moved
     * here rather than destroyed, and can be put back exactly as it was.
     *
     * A SEPARATE TABLE, not a deleted_at flag on contributions. Fourteen
     * queries across the repos, the routes, the audit and the fuzzer read
     * that table, and a flag would have to be excluded in every one of them:
     * the balance, the statement, the standing sheet, the export, the
     * period report. Missing one would not break — it would quietly show a
     * payment that no longer counts, or count one that is not shown. Moving
     * the row out means every reader is correct without being touched, and
     * the balance drops on removal exactly as it always has.
     *
     * payload is the whole original row as JSON, so a restore is the row
     * that was taken away rather than a reconstruction of it — same id, so
     * a split payment keeps its group.
     *
     * No foreign keys: this outlives the player and the contract on purpose.
     * A row whose player has since been deleted is still a record of what
     * happened, and an FK would make deleting that player fail instead.
     */
    () => {
      try { db.prepare('SELECT id FROM contributions_removed LIMIT 1').get(); }
      catch {
        db.exec(`CREATE TABLE contributions_removed (
          id          TEXT PRIMARY KEY,
          player_id   TEXT,
          player_name TEXT,
          contract_id TEXT,
          amount      REAL NOT NULL,
          date        TEXT,
          removed_at  TEXT NOT NULL,
          removed_by  TEXT,
          reason      TEXT NOT NULL DEFAULT '',
          payload     TEXT NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_cr_when ON contributions_removed(removed_at)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_cr_player ON contributions_removed(player_id)');
      }
    },
    /**
     * event_attendees: how the money actually reached you.
     *
     * pay_method answers one question — does this touch their ledger? — and it
     * is the question the money code turns on, so it stays as it is (and its
     * CHECK with it; widening that means rebuilding the table).
     *
     * "Cash in my pocket" and "a transfer sitting in my bank" are the same
     * answer to that question and completely different answers to the one the
     * collector actually asks at the end of the night: what am I holding, and
     * where is it? That was unaskable, so a whip-round came out as one
     * undifferentiated "cash" figure covering notes, bank transfers, and money
     * still to arrive.
     *
     * Null for a balance payer, who hands over nothing.
     */
    () => {
      const cols = db.prepare('PRAGMA table_info(event_attendees)').all();
      if (cols.length && !cols.some(c => c.name === 'received_via')) {
        db.exec("ALTER TABLE event_attendees ADD COLUMN received_via TEXT NOT NULL DEFAULT 'cash'");
      }
    },
    /**
     * event_attendees: the club pot can carry somebody's share.
     *
     * A third answer to "whose money is this", and the only one that costs
     * the club anything. A balance payer spends money the club already holds,
     * so the pot does not move. A sponsored player spends money the pot has —
     * which is a real expense and the one case here that must reduce it.
     *
     * CHECK constraints cannot be widened in place, so the table is rebuilt.
     * Same recipe as the external_events rebuild above, including leaving the
     * old shape alone and saying so if the rename fails: a database that
     * cannot take the new value still runs, it just cannot record a
     * sponsorship until it is repaired.
     */
    () => {
      const sql = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='event_attendees'").get()?.sql;
      if (!sql || sql.includes("'kitty'")) return;
      try {
        db.exec('PRAGMA foreign_keys = OFF;');
        db.exec(`CREATE TABLE event_attendees_new (
          id TEXT PRIMARY KEY,
          event_id TEXT NOT NULL REFERENCES external_events(id) ON DELETE CASCADE,
          player_id TEXT REFERENCES players(id),
          guest_name TEXT,
          host_player_id TEXT REFERENCES players(id),
          tier TEXT NOT NULL DEFAULT 'adult',
          amount_due REAL NOT NULL DEFAULT 0,
          pay_method TEXT NOT NULL DEFAULT 'cash'
            CHECK(pay_method IN ('cash', 'balance', 'kitty')),
          received_via TEXT NOT NULL DEFAULT 'cash',
          paid INTEGER NOT NULL DEFAULT 0,
          paid_at TEXT,
          notes TEXT,
          created_at TEXT NOT NULL)`);
        db.exec(`INSERT INTO event_attendees_new
          (id, event_id, player_id, guest_name, host_player_id, tier, amount_due,
           pay_method, received_via, paid, paid_at, notes, created_at)
          SELECT id, event_id, player_id, guest_name, host_player_id, tier, amount_due,
                 pay_method, COALESCE(received_via, 'cash'), paid, paid_at, notes, created_at
          FROM event_attendees`);
        db.exec('DROP TABLE event_attendees;');
        db.exec('ALTER TABLE event_attendees_new RENAME TO event_attendees;');
        db.exec('CREATE INDEX IF NOT EXISTS idx_att_event ON event_attendees(event_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_att_player ON event_attendees(player_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_att_host ON event_attendees(host_player_id)');
      } catch (e) {
        console.warn('[migrate] could not widen event_attendees.pay_method:', e.message);
        try { db.exec('DROP TABLE IF EXISTS event_attendees_new;'); } catch { /* nothing to undo */ }
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    },
    /**
     * contract_rate_cards — what a place cost, and from when.
     *
     * The rate card lived in one column on the contract, so it had exactly one
     * value: today's. Change it and every game ever played is retrospectively
     * priced at the new figure by anything that re-reads it, and the night the
     * club actually changed its prices is recorded nowhere at all. That is
     * fine while prices never move. They moved on 17 October, when the Koora
     * booking dropped from 346 a night to 315, and there was no way to say so
     * without rewriting the past.
     *
     * So a card carries the date it came into force, and a game is priced by
     * the card in force on the night it was played.
     *
     * THERE IS NO end_date COLUMN, deliberately. A card runs until the next
     * one starts, which is derived. Storing both ends invites the two states
     * this must never be in — a gap, where a night has no price at all, and an
     * overlap, where it has two. Neither is representable here.
     *
     * pitch_per_game sits on the card for the same reason the player rates do:
     * what the ground charged is a fact with a date on it. contracts.rates and
     * contracts.cost_per_gw remain as a mirror of the card in force TODAY, so
     * every screen that asks "what does a game cost" keeps working unchanged.
     */
    () => {
      try {
        db.prepare('SELECT id FROM contract_rate_cards LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE contract_rate_cards (
          id             TEXT PRIMARY KEY,
          contract_id    TEXT NOT NULL REFERENCES contracts(id),
          effective_from TEXT NOT NULL,
          rates          TEXT NOT NULL DEFAULT '{}',
          pitch_per_game REAL NOT NULL DEFAULT 0,
          water_per_game REAL NOT NULL DEFAULT 0,
          notes          TEXT NOT NULL DEFAULT '',
          created_at     TEXT NOT NULL,
          UNIQUE (contract_id, effective_from)
        )`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_crc_contract
                 ON contract_rate_cards(contract_id, effective_from)`);
      }
      // Seed one card per contract from what the contract says now, so the
      // history starts complete rather than starting empty and leaving every
      // game played so far with no card behind it. Dated from the season
      // start, which is the earliest night it could have applied to.
      const missing = db.prepare(`SELECT c.id, c.rates, c.cost_per_gw, c.season_start
        FROM contracts c WHERE NOT EXISTS (
          SELECT 1 FROM contract_rate_cards r WHERE r.contract_id = c.id)`).all();
      const ins = db.prepare(`INSERT INTO contract_rate_cards
        (id, contract_id, effective_from, rates, pitch_per_game, water_per_game, notes, created_at)
        VALUES (?,?,?,?,?,?,?,?)`);
      for (const c of missing) {
        ins.run(`crc_${c.id}_seed`, c.id, c.season_start || '0000-01-01',
          c.rates || '{}', Number(c.cost_per_gw) || 0, 0,
          'The card as it stood when rate history began', new Date().toISOString());
      }
    },
    // Looking after padel, without looking after everything else.
    //
    // A CAPABILITY, not a third role. Rony runs the padel side — he books the
    // courts and pays for them — and needs to record a session and move the
    // balances it implies. He has no business in the football ledger, the
    // kitty, the cashier or anybody's PIN, and a 'padel_admin' role would have
    // meant rebuilding the role check, re-deciding every screen's tier, and
    // leaving a second kind of administrator for somebody to confuse with the
    // first. One flag on one account says exactly what it means, and he stays
    // an ordinary player everywhere else.
    //
    // Read per request rather than carried in the token, so granting it or
    // taking it away takes effect at once instead of whenever he next signs in.
    () => {
      const cols = db.prepare('PRAGMA table_info(auth_users)').all();
      if (!cols.some(c => c.name === 'can_admin_padel')) {
        db.exec('ALTER TABLE auth_users ADD COLUMN can_admin_padel INTEGER NOT NULL DEFAULT 0');
      }
    },

    // padel: how the court fee was arrived at, rather than just what it was.
    //
    // A court is priced by the hour and the club plays one hour some weeks and
    // an hour and a half others, occasionally on two courts at once. Storing
    // only the total meant retyping the arithmetic every week and losing the
    // one fact worth keeping: what that venue charges per hour. Kept beside the
    // total rather than instead of it — the total stays the figure the money is
    // built on, because a venue that charges something odd one night must not
    // be overruled by a multiplication.
    () => {
      try {
        const cols = db.prepare('PRAGMA table_info(padel_sessions)').all();
        if (cols.length && !cols.some(c => c.name === 'hours')) {
          db.exec('ALTER TABLE padel_sessions ADD COLUMN hours REAL NOT NULL DEFAULT 1');
          db.exec('ALTER TABLE padel_sessions ADD COLUMN courts INTEGER NOT NULL DEFAULT 1');
          db.exec('ALTER TABLE padel_sessions ADD COLUMN rate_per_hour REAL NOT NULL DEFAULT 0');
        }
      } catch { /* the table arrives with these columns on a fresh install */ }
    },

    // padel: a court booked by one person and split between whoever turned up.
    //
    // Deliberately NOT a contract with gameweeks. Football and padel look alike
    // from a distance — people turn up, somebody pays, everyone owes a share —
    // but the money runs the other way. In football the CLUB buys the pitch and
    // sells places, so a night has takings, a cost and a profit that belongs in
    // the kitty. In padel one of the players books the court on their own card
    // and the others owe HIM, not the club. The club is only the bookkeeper of
    // who holds credit, so a padel night must move money BETWEEN balances and
    // never into the pot or through the cashier. Modelled as gameweeks it would
    // have written a kitty line on every session and quietly invented club
    // income out of four people splitting a court.
    () => {
      try {
        db.prepare('SELECT id FROM padel_sessions LIMIT 1').get();
      } catch {
        db.exec(`CREATE TABLE padel_sessions (
          id            TEXT PRIMARY KEY,
          date          TEXT NOT NULL,
          court         TEXT NOT NULL DEFAULT '',
          court_fee     REAL NOT NULL DEFAULT 0,
          -- How that total was arrived at: a court is priced by the hour, the
          -- club plays one or one and a half, and now and then on two courts.
          hours         REAL NOT NULL DEFAULT 1,
          courts        INTEGER NOT NULL DEFAULT 1,
          rate_per_hour REAL NOT NULL DEFAULT 0,
          racket_total  REAL NOT NULL DEFAULT 0,
          booked_by     TEXT REFERENCES players(id),
          notes         TEXT NOT NULL DEFAULT '',
          created_at    TEXT NOT NULL
        )`);
        db.exec(`CREATE TABLE padel_players (
          id            TEXT PRIMARY KEY,
          session_id    TEXT NOT NULL REFERENCES padel_sessions(id) ON DELETE CASCADE,
          player_id     TEXT NOT NULL REFERENCES players(id),
          needs_racket  INTEGER NOT NULL DEFAULT 0,
          -- How this person's share is settled. 'balance' moves credit from
          -- them to whoever booked; 'paid' is cash handed over on the day and
          -- touches nothing; 'owes' is cash promised and not yet handed over,
          -- which is between the two of them and so also touches nothing.
          settle        TEXT NOT NULL DEFAULT 'balance'
                        CHECK (settle IN ('balance', 'paid', 'owes')),
          -- Which of their balances it comes off, for 'balance' only.
          contract_id   TEXT REFERENCES contracts(id),
          -- Stored, not recomputed on read: a share is a division with a
          -- remainder in it, and the figure somebody was actually charged must
          -- not change because a later edit moved the rounding somewhere else.
          amount        REAL NOT NULL DEFAULT 0,
          UNIQUE (session_id, player_id)
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_padel_sess_date ON padel_sessions(date)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_padel_pl_session ON padel_players(session_id)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_padel_pl_player ON padel_players(player_id)');
      }
    },
  ];
  for (const mig of migrations) mig();
}

// Apply persistent business rules that must hold regardless of seed state.
// Idempotent — safe to run on every startup. Currently: Vijay is the cashier
// (custodian of funds) and is excluded from contributions for audit integrity.
export function applyRoles() {
  db.prepare(
    `UPDATE players SET special_role = 'cashier'
     WHERE special_role IS NULL AND (id = 'vijay' OR LOWER(name) = 'vijay')`
  ).run();
}

export function seed({ force = false } = {}) {
  initSchema();
  const n = db.prepare('SELECT COUNT(*) AS n FROM contracts').get().n;
  if (n > 0 && !force) {
    console.log('Seed skipped — data already exists. Use --reseed to wipe & reload.');
    return;
  }
  if (force) {
    for (const t of ['charge_audit', 'charges', 'gameweeks', 'contributions', 'kitty',
                      'ledgers', 'players', 'contracts', 'meta']) {
      db.exec(`DELETE FROM ${t};`);
    }
  }
  if (!existsSync(SEED_PATH)) {
    console.error(`No seed file at ${SEED_PATH}. Run: python scripts/extract_excel.py`);
    return;
  }
  const data = JSON.parse(readFileSync(SEED_PATH, 'utf-8'));
  const now = new Date().toISOString();

  const insContract = db.prepare(
    'INSERT INTO contracts (id,name,venue,cost_per_gw,rates,tournament_rates,sort) VALUES (?,?,?,?,?,?,?)');
  for (const c of data.contracts)
    insContract.run(c.id, c.name, c.venue, c.cost_per_gw, JSON.stringify(c.rates),
      JSON.stringify(c.tournament_rates || {}), c.sort);

  const insPlayer = db.prepare(
    'INSERT INTO players (id,name,aliases,special_role,created_at) VALUES (?,?,?,?,?)');
  for (const p of data.players)
    insPlayer.run(p.id, p.name, JSON.stringify(p.aliases || []), p.special_role || null, now);

  const insLedger = db.prepare(
    'INSERT OR REPLACE INTO ledgers (player_id,contract_id,opening_balance,status) VALUES (?,?,?,?)');
  for (const l of data.ledgers)
    insLedger.run(l.player_id, l.contract_id, l.opening_balance, l.status || '');

  const insGw = db.prepare(`INSERT INTO gameweeks
    (id,contract_id,gw_number,contract_number,date,cost_per_gw,num_players,
     teams_raw,captains_raw,score,comments,game_type,tournament_name,historical,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insCharge = db.prepare(`INSERT INTO charges
    (id,gameweek_id,player_id,team,is_captain,rate_type,amount) VALUES (?,?,?,?,?,?,?)`);
  let ci = 0;
  for (const g of data.gameweeks) {
    insGw.run(g.id, g.contract_id, g.gw_number, g.contract_number, g.date,
      g.cost_per_gw, g.num_players, g.teams_raw, g.captains_raw, g.score,
      g.comments || '', g.game_type || 'regular', g.tournament_name || null,
      g.historical ?? 1, now);
    for (const ch of g.charges || [])
      insCharge.run(`c_${ci++}`, g.id, ch.player_id, ch.team || '',
        ch.is_captain ? 1 : 0, ch.rate_type || 'historical', ch.amount);
  }

  const insContrib = db.prepare(`INSERT INTO contributions
    (id,player_id,contract_id,name_raw,amount,date,comments,historical,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  let qi = 0;
  for (const c of data.contributions)
    insContrib.run(`q_${qi++}`, c.player_id, c.contract_id || null, c.name_raw || '',
      c.amount, c.date, c.comments || '', c.historical ?? 1, now);

  const insKitty = db.prepare(`INSERT INTO kitty
    (id,kind,label,amount,date,scope,historical,created_at) VALUES (?,?,?,?,?,?,?,?)`);
  let ki = 0;
  for (const k of data.kitty)
    insKitty.run(`k_${ki++}`, k.kind, k.label, k.amount, k.date, k.scope || '',
      k.historical ?? 1, now);

  const insMeta = db.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)');
  for (const [key, value] of Object.entries(data.meta || {}))
    insMeta.run(key, String(value));

  console.log(`Seeded ${data.contracts.length} contracts, ${data.players.length} players, `
    + `${data.gameweeks.length} gameweeks, ${data.contributions.length} contributions, `
    + `${data.kitty.length} kitty entries.`);
}

// CLI: node server/db.js --seed | --reseed
if (process.argv[1] && process.argv[1].endsWith('db.js')) {
  if (process.argv.includes('--reseed')) seed({ force: true });
  else if (process.argv.includes('--seed')) seed();
}
