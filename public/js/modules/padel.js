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
import { $, esc, fmtDate, openModal, closeModal } from '../util.js';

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

  $('pdAdd').innerHTML = `<option value="">Add somebody…</option>${addOptions()}`;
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
  draft = existing
    ? {
      id: existing.id,
      date: existing.date,
      court: existing.court || '',
      court_fee: Number(existing.court_fee) || 0,
      racket_total: Number(existing.racket_total) || 0,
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
      court: '', court_fee: 0, racket_total: 0, booked_by: null, notes: '', players: [],
    };

  // A share can only come off an account its owner keeps, and only be credited
  // to a booker who keeps the same one, so the form needs to know who keeps
  // what before it can offer the choice honestly.
  holds = new Map();
  try {
    for (const l of await api.get('/ledgers')) {
      if (!holds.has(l.player_id)) holds.set(l.player_id, new Set());
      holds.get(l.player_id).add(l.contract_id);
    }
  } catch { /* the server refuses anything that does not add up anyway */ }

  openModal(existing ? `Padel · ${fmtDate(existing.date)}` : 'New padel session', `
    <div class="gw-detail">
      <div class="quick-row">
        <div class="form-group" style="flex:1 1 150px">
          <label for="pdDate">Date</label>
          <input type="date" id="pdDate" value="${esc(draft.date)}">
        </div>
        <div class="form-group" style="flex:2 1 180px">
          <label for="pdCourt">Court</label>
          <input type="text" id="pdCourt" value="${esc(draft.court)}" autocomplete="off"
            placeholder="Where you played">
        </div>
        <div class="form-group" style="flex:1 1 120px">
          <label for="pdFee">Court fee</label>
          <input type="number" id="pdFee" min="0" step="0.5" value="${draft.court_fee || ''}"
            placeholder="0">
        </div>
        <div class="form-group" style="flex:1 1 120px">
          <label for="pdRackets">Rackets, in total</label>
          <input type="number" id="pdRackets" min="0" step="0.5" value="${draft.racket_total || ''}"
            placeholder="0">
        </div>
      </div>
      <p class="hint" style="margin:-0.3rem 0 0.8rem">
        The court splits between everyone here. The racket money splits only between
        the people ticked for one — put in what the rackets cost altogether, not each.</p>

      <div class="panel"><div class="panel-body" id="pdSummary"></div></div>

      <div class="pd-sheet">
        <div class="charge-head" style="margin-top:.8rem">
          <span>Player</span><span>Settles</span><span class="num">Share</span>
          <span>From</span><span>Racket</span><span></span>
        </div>
        <div id="pdRows"></div>
      </div>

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
  $('pdDate').addEventListener('change', () => { draft.date = $('pdDate').value; });
  $('pdCourt').addEventListener('input', () => { draft.court = $('pdCourt').value; });
  $('pdFee').addEventListener('input', () => { draft.court_fee = num('pdFee'); renderRows(); });
  $('pdRackets').addEventListener('input', () => {
    draft.racket_total = num('pdRackets'); renderRows();
  });

  $('pdAdd').addEventListener('change', async (e) => {
    const id = e.target.value;
    if (!id) return;
    draft.players.push(isGuest(id)
      ? { player_id: id, needs_racket: false, settle: 'owes', contract_id: null }
      : { player_id: id, needs_racket: false, settle: 'balance',
        contract_id: await defaultContract(id) });
    // The first person added booked it, until somebody says otherwise. It is
    // right more often than not and it means the Save button is live from the
    // start instead of refusing with a message about a radio nobody saw.
    if (!draft.booked_by) draft.booked_by = id;
    renderRows();
  });

  $('pdCancel').addEventListener('click', closeModal);
  $('pdSave').addEventListener('click', async () => {
    $('pdSave').disabled = true;
    try {
      const body = { ...draft, players: priced().map(p => ({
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

  renderRows();
}

async function render() {
  const host = $('pdList');
  if (!host) return;
  let sessions = [];
  try { sessions = await api.get('/padel'); } catch (e) { toast(e.message, true); return; }

  if (!sessions.length) {
    host.innerHTML = `<p class="hint">No padel yet. Record a session and the court splits
      between whoever played, off the balances they already hold.</p>`;
    return;
  }

  const owed = sessions.reduce((a, s) => a + (Number(s.owed_to_booker) || 0), 0);
  const spent = sessions.reduce((a, s) =>
    a + (Number(s.court_fee) || 0) + (Number(s.racket_total) || 0), 0);

  host.innerHTML = `
    <div class="filter-bar">
      <div class="hint" style="flex:1">
        <strong>${sessions.length}</strong> session(s) · ${fils(spent)} of court and rackets split
        ${owed > 0 ? `· <strong>${fils(owed)}</strong> still owed in cash to whoever booked` : ''}
      </div>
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
            <td class="row-actions"><button class="btn btn-sm" data-edit="${esc(s.id)}"
              style="padding:0.3rem 0.6rem">✏️</button></td>
          </tr>`).join('')}</tbody>
      </table>
    </div>`;

  const open = async (id) => {
    try { await sessionForm(await api.get(`/padel/${id}`)); }
    catch (e) { toast(e.message, true); }
  };
  host.querySelectorAll('tr[data-open]').forEach(tr =>
    tr.addEventListener('click', () => open(tr.dataset.open)));
}

export function initPadel() {
  $('pdNew')?.addEventListener('click', () => {
    sessionForm(null).catch(e => toast(e.message, true));
  });
}

export function loadPadel() {
  return render();
}
