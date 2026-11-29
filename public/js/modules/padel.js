// padel.js — a court, and who owes whom for it.
//
// Not a cut-down Game Day. Football asks "what does a place cost tonight" and
// reads the answer off a rate card; padel asks "what did the court cost, and
// between how many of us", and the answer is a division. So the screen is a
// bill-splitter: the cost at the top, the people underneath, and the share
// updating as you change either — because the question on the night is "what
// do I owe you", and an answer that only appears after four people have been
// charged is the wrong way round.
import { api } from '../api.js';
import { store, toast } from '../store.js';
import { $, esc, fmtDate, balCell, openModal, closeModal } from '../util.js';

/**
 * Money, to the fils, because here it has to add up on screen.
 *
 * The shared money() caps at one decimal, which is right everywhere else: a
 * football rate is a whole number and a balance to the fils is noise. A court
 * split three ways is 33.34 and 33.33 twice, and shown to one decimal those
 * read 33.3 three times, which is 99.9 — somebody will do that sum and ask
 * where the fils went. Two decimals only when there are any.
 */
const fils = (n) => {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return v.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(v) ? 0 : 2,
    maximumFractionDigits: 2,
  });
};

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Divide an amount so the parts add back up to it.
 *
 * The same rule as the server's, in cents for the same reason: three people
 * splitting 100 is 33.33 each and a fils that has to land on somebody. This
 * copy is for showing the split as it is typed; the server re-does it on save
 * and refuses anything that does not add up, so it is the authority and this
 * can only ever be wrong on screen, never in a balance.
 */
function splitEvenly(total, n) {
  if (n <= 0) return [];
  const t = Math.round((Number(total) || 0) * 100);
  const base = Math.trunc(t / n);
  let rem = t - base * n;
  return Array.from({ length: n }, () => {
    const extra = rem > 0 ? 1 : 0;
    rem -= extra;
    return (base + extra) / 100;
  });
}

// Which accounts each player actually keeps, player id -> Set of contract ids.
// Loaded with the form, because two of the questions it answers cannot be
// guessed from the roster: a guest keeps none at all, and seven members keep
// only one of the two. A share can only come off an account its owner holds,
// and can only be credited to a booker who holds the same one.
let holds = new Map();

// Whether this person may record a session, or is only reading. An ordinary
// member can open the screen — it is their money — but only the admin and
// whoever looks after padel can write.
let canEdit = false;

// Where the club has played before, with what each place charged, and who
// tends to play. Both read off past sessions, so neither is a list anybody
// has to maintain. Loaded with the form.
let venues = [];
let regulars = [];

// 'sessions' is the working list; 'standing' is the sheet that goes to the
// group. Two shapes of the same money, the way Contributions already does it.
let shape = 'sessions';

const isGuest = (id) =>
  ((store.players || []).find(p => p.id === id)?.player_type || 'regular') === 'outside';

// What a guest may do: cash, settled or not. Never a balance — they keep none,
// and the club is not a party to what they owe whoever booked.
const CASH_ONLY = ['paid', 'owes'];

// What is being edited. Held here rather than read back off the form on every
// keystroke: the tick boxes and the selects all change the split, and rebuilding
// the rows from the DOM they are inside is how a half-typed figure gets lost.
let draft = null;

const SETTLE = [
  ['balance', 'off balance'],
  ['paid', 'paid on the day'],
  ['owes', 'owes it still'],
];

/**
 * The ways this person could settle. Everyone can hand over cash; credit needs
 * an account they and the booker BOTH keep, since both legs land on the same
 * one. A guest keeps none, and when a guest books, nobody can pay by balance —
 * so the option is not offered rather than offered and refused on save.
 */
const settleFor = (playerId, booker) => (fundsFor(playerId, booker).length
  ? SETTLE : SETTLE.filter(([v]) => CASH_ONLY.includes(v)));

/**
 * Which accounts a share could come off: ones the payer keeps AND the booker
 * keeps too. Both legs land on the same contract, so an account only one of
 * them holds would credit a ledger that does not exist.
 */
const fundsFor = (playerId, booker) => (playerId === booker ? [] :
  (store.contracts || []).filter(c =>
    holds.get(playerId)?.has(c.id) && holds.get(booker)?.has(c.id)));

/** The share each person carries, recomputed from the draft as it stands. */
function priced() {
  const list = draft.players;
  const court = splitEvenly(draft.court_fee, list.length);
  const racketeers = list.filter(p => p.needs_racket);
  const rackets = splitEvenly(draft.racket_total, racketeers.length);
  let r = 0;
  return list.map((p, i) => ({
    ...p,
    court_share: court[i] ?? 0,
    racket_share: p.needs_racket ? (rackets[r++] ?? 0) : 0,
    amount: r2((court[i] ?? 0) + (p.needs_racket ? (rackets[r - 1] ?? 0) : 0)),
  }));
}

const nameOf = (id) => (store.players || []).find(p => p.id === id)?.name || 'somebody';

/**
 * Who could still be added. Everyone, guests included — half the roster is
 * guests and padel is four people on a court, not a contract. A guest settles
 * in cash with whoever booked and touches no balance; the row says so rather
 * than offering a choice that would be refused.
 */
function addOptions() {
  const taken = new Set(draft.players.map(p => p.player_id));
  const of = (list, label) => (list.length
    ? `<optgroup label="${label}">${list.map(p =>
      `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</optgroup>` : '');
  const free = (store.players || []).filter(p => !taken.has(p.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  return of(free.filter(p => !isGuest(p.id)), 'Members')
    + of(free.filter(p => isGuest(p.id)), 'Guests');
}

/** Put somebody in the session, from a chip or from the dropdown. */
async function addPlayer(id) {
  if (draft.players.some(p => p.player_id === id)) return;
  draft.players.push(isGuest(id)
    ? { player_id: id, needs_racket: false, settle: 'owes', contract_id: null }
    : { player_id: id, needs_racket: false, settle: 'balance',
      contract_id: await defaultContract(id) });
  // The first person added booked it, until somebody says otherwise. It is
  // right more often than not and it means the Save button is live from the
  // start instead of refusing with a message about a radio nobody saw.
  if (!draft.booked_by) draft.booked_by = id;
  renderRows();
}

/**
 * The names you will almost certainly want, as chips you tap.
 *
 * The same five or six play most weeks, and opening a dropdown five times to
 * pick them is five times slower than five names already on screen. Who they
 * are comes from who has been playing rather than from a list in the code,
 * which would be right this month and wrong by March.
 */
function renderQuickPick() {
  const host = $('pdQuick');
  if (!host) return;
  const inSession = new Set(draft.players.map(p => p.player_id));
  const suggested = regulars.map(r => r.id).filter(id =>
    (store.players || []).some(p => p.id === id));
  if (!suggested.length) { host.innerHTML = ''; return; }
  const missing = suggested.filter(id => !inSession.has(id));

  host.innerHTML = `<span class="hint">Usual players</span>
    ${suggested.map(id => `<button type="button" class="pd-chip${
  inSession.has(id) ? ' is-on' : ''}" data-who="${esc(id)}"
      title="${inSession.has(id) ? 'In this session — tap to take them out' : 'Tap to add them'}"
      >${inSession.has(id) ? '✓ ' : ''}${esc(nameOf(id))}</button>`).join('')}
    ${missing.length > 1 ? `<button type="button" class="pd-chip is-all" data-who-all="1"
      title="Add everybody left in this row">+ all ${missing.length}</button>` : ''}`;

  host.querySelectorAll('[data-who]').forEach(b => b.addEventListener('click', async () => {
    const id = b.dataset.who;
    if (inSession.has(id)) {
      draft.players = draft.players.filter(p => p.player_id !== id);
      if (draft.booked_by === id) draft.booked_by = draft.players[0]?.player_id || null;
      renderRows();
    } else await addPlayer(id);
  }));
  host.querySelector('[data-who-all]')?.addEventListener('click', async () => {
    for (const id of missing) await addPlayer(id);
  });
}

/**
 * Who hired a racket, in one row instead of one tick per player.
 *
 * The tick is also on each player's row, where it belongs — but once you have
 * typed what the rackets cost, the very next thing is saying who they were
 * for, and making somebody hunt down four rows to do it is the kind of small
 * friction that ends with the rackets being split between everyone.
 */
function renderRacketPick() {
  const host = $('pdRacketPick');
  if (!host) return;
  if (!(draft.racket_total > 0) || !draft.players.length) {
    host.innerHTML = '';
    return;
  }
  const on = draft.players.filter(p => p.needs_racket).length;
  host.innerHTML = `<span class="hint">Rackets for</span>
    ${draft.players.map(p => `<button type="button" class="pd-chip${
  p.needs_racket ? ' is-on' : ''}" data-racket="${esc(p.player_id)}"
      title="${p.needs_racket ? 'Hired a racket — tap to take it off them' : 'Tap if they hired one'}"
      >${p.needs_racket ? '✓ ' : ''}${esc(nameOf(p.player_id))}</button>`).join('')}
    ${on ? `<span class="hint">${fils(draft.racket_total / on)} each</span>`
    : '<span class="hint" style="color:var(--danger)">nobody picked yet — the rackets have nowhere to go</span>'}`;

  host.querySelectorAll('[data-racket]').forEach(b => b.addEventListener('click', () => {
    const p = draft.players.find(x => x.player_id === b.dataset.racket);
    p.needs_racket = !p.needs_racket;
    renderRows();
  }));
}

function renderRows() {
  const host = $('pdRows');
  if (!host) return;
  const booker = draft.booked_by;

  // A share can only come off an account both of them keep. Somebody set to
  // pay by balance who shares none with whoever booked is not a choice the
  // form can honour — it is a session that cannot be saved — so it drops to
  // the cautious reading, still owed, and the summary says it happened. The
  // commonest way in is a guest booking the court: nobody can pay a guest by
  // balance, because there is no account to credit.
  let moved = 0;
  for (const p of draft.players) {
    if (p.player_id === booker || p.settle !== 'balance') continue;
    if (fundsFor(p.player_id, booker).length) continue;
    p.settle = 'owes';
    p.contract_id = null;
    moved++;
  }
  const rows = priced();

  host.innerHTML = rows.map(p => {
    const isBooker = p.player_id === booker;
    const guest = isGuest(p.player_id);
    const funds = guest || isBooker ? [] : fundsFor(p.player_id, booker);
    return `
    <div class="charge-row" data-player="${esc(p.player_id)}">
      <div class="cr-name">${esc(nameOf(p.player_id))}${
  isBooker ? ' <span class="tag">booked it</span>' : ''}${
  guest ? ' <span class="tag tag-due">guest</span>' : ''}</div>
      <div class="cr-settles">${isBooker
    ? `<span class="hint" title="They paid the venue, so their own share is settled by that. Charging them and crediting them the same figure would be two rows that cancel.">paid the court</span>`
    : `<select class="pd-settle" data-player="${esc(p.player_id)}"
         title="${guest
    ? 'A guest keeps no balance here, so their share is cash with whoever booked — settled on the day, or still owed.'
    : 'Off a balance moves credit to whoever booked. The other two are cash between the pair of you and touch nothing here.'}">
        ${settleFor(p.player_id, booker).map(([v, l]) =>
    `<option value="${v}"${p.settle === v ? ' selected' : ''}>${l}</option>`).join('')}
      </select>`}</div>
      <div class="cr-amount num" ${p.racket_share
    ? `title="${fils(p.court_share)} of the court and ${fils(p.racket_share)} of the rackets"` : ''}>
        <strong>${fils(p.amount)}</strong>${
  p.racket_share ? `<span class="hint"> +${fils(p.racket_share)} racket</span>` : ''}</div>
      <div class="cr-cell" data-label="From">${isBooker || p.settle !== 'balance'
    ? `<span class="hint"${guest
      ? ' title="A guest keeps no account with the club — settle it between yourselves"' : ''
    }>${guest ? 'cash with the booker' : '—'}</span>`
    : funds.length
      ? `<select class="pd-fund" data-player="${esc(p.player_id)}"
           title="Which of their balances it comes off. Starts on whichever holds the most, and lists only the accounts whoever booked keeps too — the credit has to land somewhere real.">
          ${funds.map(c => `<option value="${esc(c.id)}"${
  c.id === p.contract_id ? ' selected' : ''}>from ${esc(c.name)}</option>`).join('')}
        </select>`
      : `<span class="hint" style="color:var(--danger)"
           title="They share no account with whoever booked, so there is nothing to move the credit into. Settle this one in cash.">no shared account</span>`}</div>
      <div class="cr-cell" data-label="Racket">
        <label class="hint" title="Hired a racket, so a share of the racket money is theirs">
          <input type="checkbox" class="pd-racket" data-player="${esc(p.player_id)}"
            ${p.needs_racket ? 'checked' : ''}> racket
        </label>
      </div>
      <div class="cr-actions">
        <label class="hint" title="They booked and paid the venue">
          <input type="radio" name="pdBooker" class="pd-booker" data-player="${esc(p.player_id)}"
            ${isBooker ? 'checked' : ''}> booked
        </label>
        <button class="link-btn" data-drop="${esc(p.player_id)}" title="Not in this one">✕</button>
      </div>
    </div>`;
  }).join('') || '<p class="hint">Nobody added yet.</p>';

  const cost = r2(draft.court_fee + draft.racket_total);
  const allocated = r2(rows.reduce((a, p) => a + p.amount, 0));
  const toBooker = r2(rows.filter(p => p.settle === 'balance' && p.player_id !== booker)
    .reduce((a, p) => a + p.amount, 0));
  const cash = r2(rows.filter(p => p.settle === 'owes' && p.player_id !== booker)
    .reduce((a, p) => a + p.amount, 0));

  $('pdSummary').innerHTML = rows.length
    ? `<strong>${fils(cost)}</strong> between ${rows.length}
       ${draft.racket_total ? `(court ${fils(draft.court_fee)} + rackets ${fils(draft.racket_total)})` : ''}
       ${allocated === cost ? '' : `<span style="color:var(--danger)">— the shares come to ${fils(allocated)}</span>`}
       ${booker ? `· <strong>${fils(toBooker)}</strong> comes off balances to ${esc(nameOf(booker))}` : ''}
       ${cash ? `· <strong>${fils(cash)}</strong> still owed to them in cash` : ''}
       ${moved ? `<div class="hint" style="margin-top:.35rem">${moved} share(s) keep no
         account in common with ${esc(nameOf(booker))}, so they are down as cash between
         you${isGuest(booker) ? ' — a guest holds no balance for the credit to land in' : ''}.</div>` : ''}`
    : 'Add whoever played and the court splits between them.';

  $('pdAdd').innerHTML = `<option value="">Anybody else…</option>${addOptions()}`;
  renderQuickPick();
  renderRacketPick();
  $('pdSave').disabled = !rows.length || !booker;

  host.querySelectorAll('.pd-settle').forEach(el => el.addEventListener('change', () => {
    const p = draft.players.find(x => x.player_id === el.dataset.player);
    p.settle = el.value;
    // The account they were on may not be one the booker keeps. Land on the
    // first that both of them hold, so the row is never showing a choice that
    // the server is going to refuse.
    if (p.settle === 'balance') {
      const funds = fundsFor(p.player_id, draft.booked_by);
      if (!funds.some(c => c.id === p.contract_id)) p.contract_id = funds[0]?.id || null;
    }
    renderRows();
  }));
  host.querySelectorAll('.pd-fund').forEach(el => el.addEventListener('change', () => {
    draft.players.find(x => x.player_id === el.dataset.player).contract_id = el.value;
  }));
  host.querySelectorAll('.pd-racket').forEach(el => el.addEventListener('change', () => {
    draft.players.find(x => x.player_id === el.dataset.player).needs_racket = el.checked;
    renderRows();
  }));
  host.querySelectorAll('.pd-booker').forEach(el => el.addEventListener('change', async () => {
    // Whoever booked is shown as having settled by paying the venue. Hand the
    // booking to somebody else and the previous one has not paid anything, so
    // they go back to owing a share like everybody else — left alone they
    // would quietly stay marked as settled and the court would be short by
    // their part of it.
    const was = draft.booked_by;
    draft.booked_by = el.dataset.player;
    const old = draft.players.find(p => p.player_id === was);
    if (old && was !== draft.booked_by) {
      // A guest goes back to owing cash, not to a balance they do not keep:
      // sending them through 'balance' first only for the rule below to push
      // them off it again reports a correction that never really happened.
      old.settle = isGuest(was) ? 'owes' : 'balance';
      old.contract_id = isGuest(was) ? null : (old.contract_id || await defaultContract(was));
    }
    renderRows();
  }));
  host.querySelectorAll('[data-drop]').forEach(el => el.addEventListener('click', () => {
    draft.players = draft.players.filter(x => x.player_id !== el.dataset.drop);
    if (draft.booked_by === el.dataset.drop) draft.booked_by = null;
    renderRows();
  }));
}

/**
 * Which balance a share should come off unless somebody says otherwise: the one
 * with the most credit in it. Asked of the server, because "what do they hold"
 * is the ledger's question and a second opinion computed here would be a second
 * answer.
 */
async function defaultContract(playerId) {
  try {
    return (await api.get(`/padel-default-contract/${playerId}`))?.contract_id || null;
  } catch {
    return (store.contracts || [])[0]?.id || null;
  }
}

async function sessionForm(existing) {
  // A share can only come off an account its owner keeps, and only be credited
  // to a booker who keeps the same one, so the form needs to know who keeps
  // what before it can offer the choice honestly.
  holds = new Map();
  try {
    const [ledgers, places, usual] = await Promise.all([
      api.get('/ledgers'), api.get('/padel/venues'), api.get('/padel/regulars'),
    ]);
    for (const l of ledgers) {
      if (!holds.has(l.player_id)) holds.set(l.player_id, new Set());
      holds.get(l.player_id).add(l.contract_id);
    }
    venues = places || [];
    regulars = usual || [];
  } catch { /* the server refuses anything that does not add up anyway */ }

  draft = existing
    ? {
      id: existing.id,
      date: existing.date,
      court: existing.court || '',
      court_fee: Number(existing.court_fee) || 0,
      racket_total: Number(existing.racket_total) || 0,
      hours: Number(existing.hours) || 1,
      courts: Number(existing.courts) || 1,
      rate_per_hour: Number(existing.rate_per_hour) || 0,
      // An existing session's fee is whatever was saved. Only a fee that still
      // equals the multiplication may be recomputed; one that was typed over
      // stays typed over.
      feeTyped: Number(existing.court_fee) !== Number(existing.rate_per_hour)
        * (Number(existing.hours) || 1) * (Number(existing.courts) || 1),
      booked_by: existing.booked_by || null,
      notes: existing.notes || '',
      players: (existing.players || []).map(p => ({
        player_id: p.player_id,
        needs_racket: !!p.needs_racket,
        settle: p.settle,
        contract_id: p.contract_id,
      })),
    }
    : {
      date: new Date().toISOString().slice(0, 10),
      court: '', court_fee: 0, racket_total: 0, hours: 1, courts: 1,
      // The last place played, and what it charged. Most weeks it is the same
      // court at the same rate, and a form that starts empty every time asks
      // the same four questions it already knows the answers to.
      rate_per_hour: 0, feeTyped: false,
      booked_by: null, notes: '', players: [],
    };
  // Most weeks it is the same court for the same money, so a new session opens
  // on the last place played at the rate it charged. Everything is editable;
  // this only saves retyping the four things that rarely change.
  if (!existing && venues[0]) {
    draft.court = venues[0].name;
    draft.rate_per_hour = Number(venues[0].rate_per_hour) || 0;
    draft.hours = Number(venues[0].hours) || 1;
    draft.courts = Number(venues[0].courts) || 1;
    draft.court_fee = r2(draft.rate_per_hour * draft.hours * draft.courts);
  }

  openModal(existing ? `Padel · ${fmtDate(existing.date)}` : 'New padel session', `
    <div class="gw-detail">
      <div class="quick-row">
        <div class="form-group" style="flex:1 1 150px">
          <label for="pdDate">Date</label>
          <input type="date" id="pdDate" value="${esc(draft.date)}">
        </div>
        <div class="form-group" style="flex:2 1 190px">
          <label for="pdCourt">Where you played</label>
          <input type="text" id="pdCourt" value="${esc(draft.court)}" autocomplete="off"
            list="pdVenues" placeholder="Type it once and it is remembered">
          <datalist id="pdVenues">${venues.map(v =>
    `<option value="${esc(v.name)}">${v.rate_per_hour ? `${fils(v.rate_per_hour)}/hr` : ''}</option>`).join('')}</datalist>
        </div>
      </div>
      <!-- A court is priced by the hour, so that is what gets typed: the rate,
           how long you played, and how many courts. The fee below is the
           multiplication, and stays editable for the night a venue charges
           something of its own. -->
      <div class="quick-row">
        <div class="form-group" style="flex:1 1 110px">
          <label for="pdRate">Per hour</label>
          <input type="number" id="pdRate" min="0" step="5" value="${draft.rate_per_hour || ''}"
            placeholder="160">
        </div>
        <div class="form-group" style="flex:1 1 110px">
          <label for="pdHours">Hours</label>
          <select id="pdHours">${[0.5, 1, 1.5, 2, 2.5, 3].map(h =>
    `<option value="${h}"${Number(draft.hours) === h ? ' selected' : ''}>${h}</option>`).join('')}</select>
        </div>
        <div class="form-group" style="flex:1 1 110px">
          <label for="pdCourts">Courts</label>
          <select id="pdCourts">${[1, 2, 3].map(c =>
    `<option value="${c}"${Number(draft.courts) === c ? ' selected' : ''}>${c}</option>`).join('')}</select>
        </div>
        <div class="form-group" style="flex:1 1 130px">
          <label for="pdFee">Court fee</label>
          <input type="number" id="pdFee" min="0" step="0.5" value="${draft.court_fee || ''}"
            placeholder="0">
        </div>
        <div class="form-group" style="flex:1 1 130px">
          <label for="pdRackets">Rackets, in total</label>
          <input type="number" id="pdRackets" min="0" step="0.5" value="${draft.racket_total || ''}"
            placeholder="0">
        </div>
      </div>
      <p class="hint" id="pdCostNote" style="margin:-0.3rem 0 0.6rem"></p>
      <div id="pdRacketPick" class="pd-chips"></div>

      <div class="panel"><div class="panel-body" id="pdSummary"></div></div>

      <div class="pd-sheet">
        <div class="charge-head" style="margin-top:.8rem">
          <span>Player</span><span>Settles</span><span class="num">Share</span>
          <span>From</span><span>Racket</span><span></span>
        </div>
        <div id="pdRows"></div>
      </div>

      <!-- One tap each. A dropdown you open five times is five times slower
           than five names you can see, and the same five play most weeks. -->
      <div id="pdQuick" class="pd-chips"></div>
      <div class="quick-row mt">
        <select id="pdAdd" style="flex:1 1 180px"></select>
        <span class="cr-spacer"></span>
        ${existing ? '<button class="btn btn-danger btn-sm" id="pdDelete">Delete session</button>' : ''}
        <button class="btn btn-secondary" id="pdCancel">Cancel</button>
        <button class="btn" id="pdSave">Save</button>
      </div>
      <p class="hint">Off a balance moves that person's credit to whoever booked, so the
        club owes the same in total as it did before — padel never pays into the kitty
        and never passes through the cashier. Cash settled on the day, or still owed, is
        between the two of you and is recorded here without touching any balance.</p>
    </div>`, { wide: true });

  const num = (id) => Math.max(0, Number($(id).value) || 0);

  /**
   * The fee follows the rate, the hours and the courts — until somebody types
   * a fee of their own, and then it stops. A venue that charges an odd figure
   * for one night is a fact about that night, and a multiplication quietly
   * overwriting it is how the record stops matching the receipt.
   */
  const recost = () => {
    const product = r2(draft.rate_per_hour * draft.hours * draft.courts);
    if (!draft.feeTyped && product > 0) {
      draft.court_fee = product;
      $('pdFee').value = product;
    }
    const note = $('pdCostNote');
    if (note) {
      const sum = draft.rate_per_hour > 0
        ? `${fils(draft.rate_per_hour)} an hour × ${draft.hours} hour${draft.hours === 1 ? '' : 's'}`
          + `${draft.courts > 1 ? ` × ${draft.courts} courts` : ''} = ${fils(product)}.`
        : '';
      note.innerHTML = `${sum ? `${sum} ` : ''}${draft.feeTyped && product > 0 && product !== draft.court_fee
        ? `<strong>The fee is typed in as ${fils(draft.court_fee)}</strong>, so that is what is used. `
        : ''}The court splits between everyone here. The racket money splits only
        between the people ticked for one — put in what the rackets cost altogether,
        not each.`;
    }
    renderRows();
  };

  $('pdDate').addEventListener('change', () => { draft.date = $('pdDate').value; });
  $('pdCourt').addEventListener('input', () => {
    draft.court = $('pdCourt').value;
    // Picking a place played before brings back what it charged, which is the
    // one thing nobody should have to remember week to week.
    const known = venues.find(v => v.name.toLowerCase() === draft.court.trim().toLowerCase());
    if (known && Number(known.rate_per_hour) > 0 && !draft.feeTyped) {
      draft.rate_per_hour = Number(known.rate_per_hour);
      $('pdRate').value = draft.rate_per_hour;
      recost();
    }
  });
  $('pdRate').addEventListener('input', () => { draft.rate_per_hour = num('pdRate'); recost(); });
  $('pdHours').addEventListener('change', () => {
    draft.hours = Number($('pdHours').value) || 1; recost();
  });
  $('pdCourts').addEventListener('change', () => {
    draft.courts = Number($('pdCourts').value) || 1; recost();
  });
  $('pdFee').addEventListener('input', () => {
    draft.court_fee = num('pdFee');
    draft.feeTyped = draft.court_fee !== r2(draft.rate_per_hour * draft.hours * draft.courts);
    recost();
  });
  $('pdRackets').addEventListener('input', () => {
    draft.racket_total = num('pdRackets'); renderRows();
  });

  $('pdAdd').addEventListener('change', async (e) => {
    const id = e.target.value;
    if (id) await addPlayer(id);
  });

  $('pdCancel').addEventListener('click', closeModal);
  $('pdSave').addEventListener('click', async () => {
    $('pdSave').disabled = true;
    try {
      const body = { ...draft, court_fee: draft.court_fee, players: priced().map(p => ({
        player_id: p.player_id, needs_racket: p.needs_racket,
        settle: p.settle, contract_id: p.contract_id,
      })) };
      if (draft.id) await api.put(`/padel/${draft.id}`, body);
      else await api.post('/padel', body);
      toast('Session saved ✓');
      closeModal();
      render();
    } catch (err) {
      $('pdSave').disabled = false;
      toast(err.message, true);
    }
  });

  $('pdDelete')?.addEventListener('click', async () => {
    if (!confirm('Delete this session? Every share it moved goes back where it came from.')) return;
    try {
      await api.delete(`/padel/${draft.id}`);
      toast('Session deleted');
      closeModal();
      render();
    } catch (err) { toast(err.message, true); }
  });

  recost();
}

/**
 * What this screen is, for somebody opening it for the first time.
 *
 * Folded away after the first visit rather than deleted, because the person
 * running padel may be new to the whole app and the alternative to saying it
 * here is him guessing at what 'off balance' does to somebody else's money.
 * Reopens from the summary line at any time, and the browser remembers.
 */
function helpPanel() {
  let seen = false;
  try { seen = localStorage.getItem('fmss:padelHelp') === 'read'; } catch { /* private mode */ }
  return `
    <details class="pd-help" id="pdHelp"${seen ? '' : ' open'}>
      <summary>How this works</summary>
      <div class="pd-help-body">

        <p class="pd-lede">The club is not in the middle of this. One of you books
          the court and pays for it, and everybody else owes <strong>that person</strong>.
          This screen works out the shares and keeps track of who has settled.</p>

        <ol class="pd-steps">
          <li><strong>Put in what it cost.</strong> The rate per hour, how long you
            played, and how many courts. It does the arithmetic. If you hired rackets,
            put in what they cost <em>altogether</em> — not each.</li>
          <li><strong>Add who played.</strong> Tap the names. The court splits between
            everyone; the racket money only between the people you tick for one. The
            shares update as you go, so you can read out what each person owes before
            you save anything.</li>
          <li><strong>Say how each of them settled.</strong> Three choices, below.</li>
        </ol>

        <dl class="pd-ways">
          <div>
            <dt><span class="tag">off balance</span></dt>
            <dd>They have football credit and want to use it. <strong>Their credit
              goes down, yours goes up by the same</strong> — you are the one out of
              pocket. Nothing else in the club moves.</dd>
          </div>
          <div>
            <dt><span class="tag tag-paid">paid on the day</span></dt>
            <dd>They handed you cash. Settled; the app just notes that it happened.</dd>
          </div>
          <div>
            <dt><span class="tag tag-due">owes it still</span></dt>
            <dd>They will pay you later. Nothing moves, and they stay on the list
              until you come back and change it.</dd>
          </div>
        </dl>

        <div class="pd-help-notes">
          <p><strong>Guests can play.</strong> They keep no account with the club, so
            they always settle in cash with you — paid, or still owed. It is tracked
            so nothing is forgotten, but no balance is involved.</p>
          <p><strong>Two things you cannot get wrong</strong>, because the screen will
            not let you: the shares always add up to exactly what the night cost, and
            credit can only move between two people who both keep the same account.
            If somebody shows <em>no shared account</em>, settle that one in cash.</p>
          <p><strong>When you are done</strong>, open <em>Standing sheet</em> at the
            top. It lists who has settled and who still owes you, ready to copy into
            the group.</p>
        </div>
      </div>
    </details>`;
}
/**
 * Shown once, then folded away.
 *
 * Marked read as soon as it has been SHOWN, not when it is closed. Waiting for
 * the close meant somebody who read it and navigated away got the whole thing
 * again on every visit, standing between them and the sessions it describes —
 * which is the one job this panel must not do. It is a summary line away
 * whenever they want it back.
 */
function wireHelp() {
  const box = $('pdHelp');
  if (!box) return;
  const remember = (state) => {
    try { localStorage.setItem('fmss:padelHelp', state); }
    catch { /* private mode: it simply opens every time */ }
  };
  if (box.open) remember('read');
  box.addEventListener('toggle', () => remember('read'));
}

/** The two shapes of the same money: the working list, and the sheet. */
function shapeBar() {
  return `<span class="seg" id="pdShape">
    ${[['sessions', 'Sessions', 'Every night, and who settled how'],
    ['standing', 'Standing sheet', 'Where each person stands, ready to send']]
.map(([id, label, why]) => `<button data-shape="${id}" title="${why}"
      class="${shape === id ? 'active' : ''}">${label}</button>`).join('')}
  </span>`;
}

async function render() {
  const host = $('pdList');
  if (!host) return;
  if (shape === 'standing') return renderStanding();
  let sessions = [];
  try { sessions = await api.get('/padel'); } catch (e) { toast(e.message, true); return; }

  if (!sessions.length) {
    host.innerHTML = helpPanel() + `<p class="hint" style="margin-top:.8rem">
      No padel recorded yet.${canEdit
    ? ' Press <strong>New session</strong> above and put in what the court cost and who played.'
    : ' Nothing to show you yet.'}</p>`;
    wireHelp();
    return;
  }

  const owed = sessions.reduce((a, s) => a + (Number(s.owed_to_booker) || 0), 0);
  const spent = sessions.reduce((a, s) =>
    a + (Number(s.court_fee) || 0) + (Number(s.racket_total) || 0), 0);

  host.innerHTML = helpPanel() + `
    <div class="filter-bar">
      <div class="hint" style="flex:1">
        <strong>${sessions.length}</strong> session(s) · ${fils(spent)} of court and rackets split
        ${owed > 0 ? `· <strong>${fils(owed)}</strong> still owed in cash to whoever booked` : ''}
      </div>
      ${shapeBar()}
    </div>
    <div class="table-scroll">
      <table class="sams-table">
        <thead><tr><th>Date</th><th>Court</th><th class="num">Cost</th>
          <th class="num">Players</th><th>Booked by</th><th>Still owed</th><th></th></tr></thead>
        <tbody>${sessions.map(s => `
          <tr data-open="${esc(s.id)}" style="cursor:pointer">
            <td class="num"><strong>${esc(fmtDate(s.date))}</strong></td>
            <td>${esc(s.court || '—')}</td>
            <td class="num"><strong>${fils((Number(s.court_fee) || 0) + (Number(s.racket_total) || 0))}</strong>${
  Number(s.racket_total) ? `<span class="hint"> incl. ${fils(s.racket_total)} rackets</span>` : ''}</td>
            <td class="num">${s.players}</td>
            <td>${esc(s.booked_by_name || '—')}</td>
            <td>${Number(s.owed_to_booker) > 0
    ? `<span style="color:var(--warning);font-weight:600">${fils(s.owed_to_booker)}</span>`
    : '<span class="hint">—</span>'}</td>
            <td class="row-actions">${canEdit
    ? `<button class="btn btn-sm" data-edit="${esc(s.id)}"
              style="padding:0.3rem 0.6rem" title="Open and change this session">✏️</button>`
    : '<span class="hint" title="Reading only — the admin and whoever looks after padel record these">👁</span>'}</td>
          </tr>`).join('')}</tbody>
      </table>
    </div>`;

  wireHelp();
  wireShape(host);
  const open = async (id) => {
    try {
      const session = await api.get(`/padel/${id}`);
      if (canEdit) await sessionForm(session);
      else readOnly(session);
    } catch (e) { toast(e.message, true); }
  };
  host.querySelectorAll('tr[data-open]').forEach(tr =>
    tr.addEventListener('click', () => open(tr.dataset.open)));
}

/** Switch between the working list and the sheet. */
function wireShape(host) {
  host.querySelectorAll('#pdShape button').forEach(b =>
    b.addEventListener('click', () => { shape = b.dataset.shape; render(); }));
}

/**
 * A session as a member sees it: what it cost, who played, what each owed and
 * how they settled. No controls, because they have nothing to change — but
 * also no secrets, because it is their money in the list.
 */
function readOnly(s) {
  const how = { balance: 'off balance', paid: 'paid on the day', owes: 'still to pay' };
  openModal(`Padel · ${fmtDate(s.date)}`, `
    <p class="hint">${esc(s.court || 'Padel')} · ${fils(s.cost)} between ${s.players.length}
      ${s.racket_total ? `(court ${fils(s.court_fee)} + rackets ${fils(s.racket_total)})` : ''}
      ${s.booked_by_name ? `· booked and paid by <strong>${esc(s.booked_by_name)}</strong>` : ''}</p>
    <div class="panel-scroll">
      ${s.players.map(p => `<div class="panel-row">
        <strong>${esc(p.player_name)}</strong>
        <span class="hint">${p.player_id === s.booked_by
    ? 'paid the court' : esc(how[p.settle] || p.settle)}</span>
        <span>${fils(p.amount)}</span></div>`).join('')}
    </div>`);
}


/**
 * Where everybody stands — the sheet that goes to the group.
 *
 * Three columns that must never be added together, because they mean three
 * different things: what came off a balance and is settled, what was handed
 * over in cash and is settled, and what is still owed. Only the last one is a
 * number anybody has to act on, so it is the one that is coloured and the one
 * the sheet is sorted by.
 *
 * Beside each member, the football credit they have left — because the next
 * question after "what do you owe me" is "can you put it on your account",
 * and the answer would otherwise be on a different screen.
 */
async function renderStanding() {
  const host = $('pdList');
  let d;
  try { d = await api.get('/padel/standing'); } catch (e) { toast(e.message, true); return; }

  const people = (d.people || []).slice()
    .sort((a, b) => (b.owes - a.owes) || a.name.localeCompare(b.name));

  host.innerHTML = helpPanel() + `
    <div class="filter-bar">
      <div class="hint" style="flex:1">
        <strong>${d.sessions}</strong> session(s) · ${fils(d.spent)} of court and rackets
        · ${fils(d.off_balances)} off balances · ${fils(d.paid_cash)} in cash
        ${d.owed > 0 ? `· <strong style="color:var(--warning)">${fils(d.owed)} still to come in</strong>`
    : '· <strong style="color:var(--success)">everybody has settled</strong>'}
      </div>
      ${shapeBar()}
      <button class="btn btn-sm btn-secondary" id="pdCopy"
        title="The same sheet as plain text, ready to paste into the group">Copy as text</button>
    </div>
    <div class="table-scroll">
      <table class="sams-table">
        <thead><tr><th>Player</th><th class="num">Played</th>
          <th class="num" title="Their share of every court and racket">Their share</th>
          <th class="num" title="Settled: it came off their football credit">Off balance</th>
          <th class="num" title="Settled: handed over in cash on the day">Cash paid</th>
          <th class="num" title="Not settled: still owed to whoever booked">Still owes</th>
          <th class="num" title="What is left on their football account, which a future share could come off">Football credit</th>
        </tr></thead>
        <tbody>${people.map(p => `
          <tr>
            <td><strong>${esc(p.name)}</strong>${
  p.is_guest ? ' <span class="tag tag-due">guest</span>' : ''}${
  p.booked ? ` <span class="hint" title="Booked and paid for ${p.booked} of them">booked ${p.booked}</span>` : ''}</td>
            <td class="num">${p.sessions}</td>
            <td class="num">${fils(p.total)}</td>
            <td class="num"><span class="hint">${p.off_balance ? fils(p.off_balance) : '—'}</span></td>
            <td class="num"><span class="hint">${p.paid_cash ? fils(p.paid_cash) : '—'}</span></td>
            <td class="num">${p.owes
    ? `<strong style="color:var(--warning)">${fils(p.owes)}</strong>`
    : '<span class="hint">—</span>'}</td>
            <td class="num">${p.is_guest
    ? '<span class="hint" title="A guest keeps no account with the club">—</span>'
    : balCell(p.balance)}</td>
          </tr>`).join('')}</tbody>
      </table>
    </div>
    <p class="hint">Off balance and cash paid are both <strong>settled</strong> — they are
      there so the sheet shows what somebody has put in, not because anything is
      outstanding. <strong>Still owes</strong> is the only column to act on. Football
      credit is what each person has left with the club, which is what a future share
      could come off.</p>
    ${d.owed > 0 ? `<p class="hint">Somebody has paid you since? Open their session
      and change <em>owes it still</em> to <em>paid on the day</em>, or to
      <em>off balance</em> if they would rather it came off their credit.</p>` : ''}`;

  wireHelp();
  wireShape(host);
  $('pdCopy')?.addEventListener('click', async (e) => {
    const text = standingText(d, people);
    try {
      await navigator.clipboard.writeText(text);
      toast('Sheet copied — paste it into the group');
    } catch {
      const box = document.createElement('textarea');
      box.className = 'st-fallback';
      box.value = text;
      e.target.after(box);
      box.select();
      toast('Copy did not work here — the text is selected, copy it by hand', true);
    }
  });
}

/** The same sheet as plain text, because where it is going is WhatsApp. */
function standingText(d, people) {
  const out = [`FMSS Padel — ${d.sessions} session(s), ${fils(d.spent)} of court and rackets`];
  const owing = people.filter(p => p.owes > 0.005);
  const settled = people.filter(p => p.owes <= 0.005);
  if (owing.length) {
    out.push('', `Still to settle — ${fils(d.owed)}`);
    for (const p of owing) {
      out.push(`  ${p.name}${p.is_guest ? ' (guest)' : ''}  ${fils(p.owes)}`
        + (p.is_guest ? '' : `   (football credit ${fils(p.balance)})`));
    }
  } else {
    out.push('', 'Everybody has settled — nothing outstanding.');
  }
  if (settled.length) {
    out.push('', 'Settled');
    for (const p of settled) {
      const how = [p.off_balance ? `${fils(p.off_balance)} off balance` : '',
        p.paid_cash ? `${fils(p.paid_cash)} cash` : ''].filter(Boolean).join(' + ');
      out.push(`  ${p.name}  ${p.sessions} session(s), ${fils(p.total)}${how ? `  — ${how}` : ''}`);
    }
  }
  out.push('', 'The court is split between whoever played; rackets only between',
    'the people who hired one. Off balance means it came off football credit.');
  return out.join('\n');
}
export function initPadel({ canEdit: mayEdit = false } = {}) {
  canEdit = !!mayEdit;
  // A button that cannot do anything is worse than no button: an ordinary
  // member pressing it would get a refusal from the server and no idea why.
  const add = $('pdNew');
  if (add) add.hidden = !canEdit;
  add?.addEventListener('click', () => {
    sessionForm(null).catch(e => toast(e.message, true));
  });
}

export function loadPadel() {
  return render();
}
