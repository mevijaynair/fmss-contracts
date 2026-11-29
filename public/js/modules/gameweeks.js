// gameweeks.js — game history list + detail modal.
import { api } from '../api.js';
import { store, toast, defaultContract, refreshContracts } from '../store.js';
import { $, esc, money, fmtDate, contractSeg, openModal, closeModal, rosterOptions } from '../util.js';
import { fixtureDate, dayName, describeDays, loadSchedule, markNoGame, reopenDate } from '../schedule-ui.js';

// undefined = not chosen yet, resolved on first load from defaultContract().
// null = deliberately BOTH contracts. Two different values on purpose: with
// both spelled null, `??=` reads "the user asked for both" as "nothing chosen
// yet" and puts them back on one contract every time they leave and return.
let contractId;

/**
 * The season as a run of fixture dates, so a week that was never entered is
 * visible instead of simply absent. A date is played, explicitly not played, or
 * unaccounted for — and it is the last of those this panel exists to surface.
 */
async function renderSchedule() {
  const host = $('gwSchedule');
  if (!host) return;

  // A fixture day belongs to one contract: Mon/Thu plays on Mondays, Saturdays
  // on Saturdays, and "which days should we have played" has no answer for the
  // two of them at once. The list above reads across both perfectly well; this
  // does not, so it says so rather than showing one contract's fixtures under a
  // heading that claims to cover both.
  if (!contractId) {
    host.innerHTML = `<p class="hint" style="margin:0 0 1rem;">
      Pick a single contract to see its fixture days — Mon/Thu and Saturdays
      keep different calendars, so there is no combined schedule.</p>`;
    return;
  }

  const s = await loadSchedule(contractId);
  if (!s) {
    host.innerHTML = `<p class="hint" style="margin:0 0 1rem;">
      No fixture days set for this contract, so the season cannot be tracked.</p>`;
    return;
  }

  const { expected, played, no_game: noGame, missing } = s.counts;
  const pct = expected ? Math.round(((played + noGame) / expected) * 100) : 100;
  const playsOn = describeDays(s.game_days);

  const pill = (d) => {
    const label = fixtureDate(d.date);
    if (d.state === 'played') {
      return `<button class="sched-pill is-played" data-open-gw="${d.gameweek_id}"
        title="Game recorded — ${d.num_players || 0} players. Click to open.">✓ ${label}</button>`;
    }
    if (d.state === 'no_game') {
      return `<button class="sched-pill is-skipped" data-undo-nogame="${d.date}"
        title="${d.reason ? esc(d.reason) : 'No game'} — click to undo">— ${label}</button>`;
    }
    return `<button class="sched-pill is-missing" data-missing="${d.date}"
      title="Nothing recorded for this date">? ${label}</button>`;
  };

  host.innerHTML = `
    <div class="sched-panel">
      <div class="sched-head">
        <div>
          <strong>Season so far</strong>
          <span class="hint"> · plays ${esc(playsOn)} · from ${fixtureDate(s.season_start)}</span>
        </div>
        <div class="hint">
          ${played} played · ${noGame} no game ·
          <strong style="color:${missing ? 'var(--warning)' : 'var(--success)'}">${missing} unaccounted for</strong>
        </div>
      </div>
      <div class="sched-bar" title="${pct}% of fixture dates accounted for">
        <span style="width:${pct}%"></span>
      </div>
      ${s.next_missing ? `
        <div class="sched-next">
          <div>Next to account for: <strong>${fixtureDate(s.next_missing)}</strong>
            <span class="hint">(${dayName(s.next_missing)})</span></div>
          <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
            <button class="btn btn-sm" data-enter="${s.next_missing}">Enter this game</button>
            <button class="btn btn-secondary btn-sm" data-nogame="${s.next_missing}">No game that day</button>
          </div>
        </div>` : `
        <p class="hint" style="margin:0.6rem 0 0;">Every fixture date up to today is accounted for.</p>`}
      <div class="sched-pills">${s.days.map(pill).join('')}</div>
      ${s.off_schedule.length ? `<p class="hint" style="margin:0.7rem 0 0;">
        Also recorded off the usual days: ${s.off_schedule.map(g => fixtureDate(g.date)).join(', ')}</p>` : ''}
    </div>`;

  const refresh = () => { renderSchedule(); render(); };

  host.querySelectorAll('[data-open-gw]').forEach(b =>
    b.addEventListener('click', () => detail(b.dataset.openGw)));

  host.querySelectorAll('[data-nogame], [data-missing]').forEach(b =>
    b.addEventListener('click', async () => {
      if (await markNoGame(contractId, b.dataset.nogame || b.dataset.missing)) refresh();
    }));

  host.querySelectorAll('[data-undo-nogame]').forEach(b =>
    b.addEventListener('click', async () => {
      if (await reopenDate(contractId, b.dataset.undoNogame)) refresh();
    }));

  host.querySelectorAll('[data-enter]').forEach(b =>
    b.addEventListener('click', () => {
      // Game Day is where a game is actually entered; carry the date across so
      // it does not have to be retyped.
      sessionStorage.setItem('fmss:gameDate', b.dataset.enter);
      document.querySelector('nav button[data-view="gameday"]')?.click();
    }));
}

/* ---- What a game is still missing -------------------------------------- */
// Which games are short of something is a question you can only answer today by
// opening each one in turn. These are the three things a game needs before it
// counts for anything: who was on which side, who led each of them, and how it
// finished. An imported game is judged on the same three — a bulk import is
// exactly where a captain goes missing.
// Two wordings each, because the two places they appear read differently: a
// tag on a row is a verdict on that game ("No captain"), while an option in a
// dropdown is a thing to go looking for ("no captain").
const GAPS = [
  { key: 'score', label: 'No result', want: 'result', missing: g => !g.has_result },
  { key: 'captains', label: 'No captain', want: 'captain', missing: g => !g.has_captains },
  { key: 'teams', label: 'No sides', want: 'sides', missing: g => !g.has_teams },
  // A fourth, because it is the one that cannot be reconstructed later. A
  // missing captain can be remembered; the message that says who played is
  // gone off somebody's phone within the week.
  { key: 'text', label: 'No text', want: 'original text', missing: g => !g.has_text },
];
const gapsFor = (g) => GAPS.filter(f => f.missing(g));

/** A contract's rate card, whatever shape the store holds it in. */
function rateCardOf(id) {
  const c = (store.contracts || []).find(x => x.id === id);
  if (!c) return {};
  return typeof c.rates === 'string'
    ? (() => { try { return JSON.parse(c.rates || '{}'); } catch { return {}; } })()
    : (c.rates || {});
}

// What the list is showing. Three answers, not nine: everything, the games
// with money still to collect, or the games missing something.
let filterMode = 'all';           // 'all' | 'money' | 'gaps'
let gapKind = 'any';              // 'any' | one of GAPS[].key, within 'gaps'

// Which night. Mon/Thu is two different games in one contract — six Mondays and
// seven Thursdays, different people free on each — and until now there was no
// way to look at one of them.
//
// Built from the dates rather than from a "Monday and Thursday" written into
// the code, so it is right for whatever a contract actually plays: Saturdays
// gets no control at all, because splitting one day into one day is a button
// that does nothing.
let dayFilter = 'all';            // 'all' | a getUTCDay() number as a string

// Parsed as UTC. `new Date('2026-09-07')` is already UTC midnight, but
// `new Date('2026-09-07 00:00')` is local — and west of Greenwich that lands on
// the 6th, which would file every Monday game under Sunday.
const dayOf = (iso) => new Date(`${String(iso).slice(0, 10)}T00:00:00Z`).getUTCDay();
const DAY_LABEL = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays',
  'Thursdays', 'Fridays', 'Saturdays'];

/**
 * The filter bar: which night, and which games.
 *
 * It had grown to nine controls in two rows of chips — every night, each night,
 * All, Needs data, and one chip per kind of gap — which is a lot of furniture
 * for a question with three answers. Worse, the gap chips were the loudest
 * thing on the screen while the one genuinely urgent question, who still owes
 * money, had no control at all.
 *
 * So: one dropdown for the night (a SCOPE — it narrows everything else), three
 * buttons for what you are looking at, and the kind of gap demoted to a second
 * dropdown that only appears once you have asked for gaps at all. Four controls
 * at the widest, two most of the time.
 *
 * `all` is every game on the current contract; `games` is what the night has
 * left of it. The counts are of the latter, because the night narrows
 * everything — while the three buttons are a filter WITHIN that scope, and a
 * count that shrinks when you click it is not a count.
 */
function showFilterBar(all, games) {
  const bar = $('gwGapBar');
  if (!bar) return;
  const incomplete = games.filter(g => gapsFor(g).length);
  const owing = games.filter(g => Number(g.pending_amount) > 0);
  const owed = owing.reduce((s, g) => s + (Number(g.pending_amount) || 0), 0);

  // A view with nothing in it is not worth clicking — but the one already
  // selected stays live, or narrowing to a night where it happens to be empty
  // leaves the active button disabled and no way back off it.
  const chip = (key, label, n) =>
    `<button data-mode="${key}" class="${filterMode === key ? 'active' : ''}"
       ${n === 0 && key !== 'all' && filterMode !== key ? 'disabled' : ''}>${label} <strong>${n}</strong></button>`;

  // Only the days this contract actually plays on, and only when there is more
  // than one of them to choose between: splitting Saturdays into Saturdays is a
  // control that does nothing.
  const byDay = new Map();
  for (const g of all) byDay.set(dayOf(g.date), (byDay.get(dayOf(g.date)) ?? 0) + 1);
  const days = [...byDay.keys()].sort((a, b) => a - b);

  // One sentence, and it answers the two questions the bar exists for before
  // anybody touches a control.
  const saysGaps = incomplete.length
    ? `<strong>${incomplete.length}</strong> of ${games.length} games are missing something.`
    : `All ${games.length} games have sides, captains, a result and their original text.`;
  const saysMoney = owed > 0
    ? ` <strong>${money(owed)}</strong> is still to collect.`
    : ' Nothing is left to collect.';

  bar.innerHTML = `
    <div class="hint" style="flex:3 1 17rem">${saysGaps}${games.length ? saysMoney : ''}</div>
    ${days.length > 1 ? `
      <select id="gwDaySel" title="Which night to look at. It narrows everything else.">
        <option value="all">Every night (${all.length})</option>
        ${days.map(d => `<option value="${d}"${dayFilter === String(d) ? ' selected' : ''}
          >${DAY_LABEL[d]} (${byDay.get(d)})</option>`).join('')}
      </select>` : ''}
    <span class="seg" id="gwModeSeg">
      ${chip('all', 'All', games.length)}
      ${chip('money', 'To collect', owing.length)}
      ${chip('gaps', 'Needs data', incomplete.length)}
    </span>
    ${filterMode === 'gaps' ? `
      <select id="gwGapSel" title="Which gap to look for">
        <option value="any">missing anything (${incomplete.length})</option>
        ${GAPS.map((f) => {
    const n = games.filter(f.missing).length;
    return `<option value="${f.key}"${gapKind === f.key ? ' selected' : ''}${
      n === 0 && gapKind !== f.key ? ' disabled' : ''}>no ${f.want} (${n})</option>`;
  }).join('')}
      </select>` : ''}`;

  bar.querySelector('#gwDaySel')?.addEventListener('change', (e) => {
    dayFilter = e.target.value; render();
  });
  bar.querySelectorAll('#gwModeSeg button').forEach(b =>
    b.addEventListener('click', () => {
      filterMode = b.dataset.mode;
      // Leaving the gaps view and coming back to it should not land on whatever
      // single gap was being chased last time.
      if (filterMode !== 'gaps') gapKind = 'any';
      render();
    }));
  bar.querySelector('#gwGapSel')?.addEventListener('change', (e) => {
    gapKind = e.target.value; render();
  });
}

async function render() {
  const rows = await api.gameweeks(contractId);
  // NOT `all`: this function already declares one further down for the
  // select-all checkbox, and the collision is a parse error that takes the
  // whole bundle — and therefore the whole app — with it.
  const allGames = Array.isArray(rows) ? rows : [];
  const gwTable = $('gwTable');
  if (!gwTable || !gwTable.querySelector('tbody')) return;

  // A day that this contract does not play on is not a filter, it is an empty
  // screen. Switching from Mon/Thu to Saturdays leaves "Mondays" selected
  // against a season that has none, so the scope falls back to every night.
  if (dayFilter !== 'all' && !allGames.some(g => String(dayOf(g.date)) === dayFilter)) {
    dayFilter = 'all';
  }
  const inScope = dayFilter === 'all'
    ? allGames : allGames.filter(g => String(dayOf(g.date)) === dayFilter);

  // Gap counts are of the current night, so narrowing the scope narrows them —
  // but they do not change as you click between the gaps themselves.
  // A gap with nothing left in it under the night now chosen is a filter onto
  // an empty screen, so it falls back to the whole question rather than
  // leaving the reader looking at nothing with no clue why.
  if (filterMode === 'gaps' && gapKind !== 'any'
      && !inScope.some(GAPS.find(f => f.key === gapKind)?.missing || (() => false))) {
    gapKind = 'any';
  }
  showFilterBar(allGames, inScope);
  const rowsList = filterMode === 'money'
    ? inScope.filter(g => Number(g.pending_amount) > 0)
    : filterMode === 'gaps'
      ? (gapKind === 'any' ? inScope.filter(g => gapsFor(g).length)
        : inScope.filter(GAPS.find(f => f.key === gapKind).missing))
      : inScope;

  // Two columns earn their place only sometimes, and a column of dashes is
  // worse than no column: it takes width from the ones that are saying
  // something and invites the reader to look for money that is not owed.
  const anyOutstanding = inScope.some(g => Number(g.pending_amount) > 0);
  const showContract = !contractId;
  $('gwHead').innerHTML = `<tr>
    <th style="width:2rem"><input type="checkbox" id="gwSelectAll" title="Select all"></th>
    <th>Date</th>
    ${showContract ? '<th>Contract</th>' : ''}
    <th class="num" title="Which game of the season this was, counted from the first one played">GW</th>
    <th class="num">Players</th><th class="num">Charged</th>
    <th>Settlement</th><th class="num">Collected</th>
    ${anyOutstanding ? '<th>To collect</th>' : ''}
    <th>Captains</th><th>Result</th><th></th></tr>`;

  const contractName = (id) =>
    (store.contracts || []).find(c => c.id === id)?.name || id;

  const tbody = gwTable.querySelector('tbody');
  tbody.innerHTML = rowsList.map(g => {
    // The gameweeks LIST used to carry no payment-status data at all — only
    // num_players and a charged total — so Settlement/Collected had nothing to
    // work with and showed "—" on every row, even for games with real charges.
    // The repo now computes paid_count/pending_amount per row the same way it
    // already computes charged/charges_count, so the list can show real status
    // without fetching every game's full charge detail.
    // Prefer charges_count over num_players — the latter counts everyone named in
    // the original message, including unmatched people who were never billed.
    const playerCount = g.charges_count ?? Number(g.num_players) ?? 0;
    const totalCharged = Number(g.charged) || 0;

    const known = playerCount > 0;
    const paidCount = Number(g.paid_count) || 0;
    const pendingAmount = Number(g.pending_amount) || 0;
    // A game can carry charges that are all worth 0 — the bulk-imported seasons
    // are attendance records, not bills. pending_amount is 0 for those too, so
    // without this they read as "✓ Collected" when nothing was ever billed.
    const billed = totalCharged > 0;
    const collectionRate = known && billed ? Math.round((paidCount / playerCount) * 100) : null;

    // A pre-baseline game was settled on the credit sheets before any of this
    // existed. Saying "no charges" about it invites someone to go looking for
    // the missing money; saying where it was settled does not.
    const statusColor = !known || !billed ? 'var(--text-muted)'
      : pendingAmount === 0 ? 'var(--success)'
        : pendingAmount < totalCharged / 2 ? 'var(--warning)' : 'var(--danger)';
    // Who still owes, and how much each. A total says money is out there without
    // saying whose pocket it is in, which is the one thing you need in order to
    // go and get it — and the names ride along in the row the total came from.
    const owing = (g.pending_names || '').split(';').filter(Boolean)
      .map((pair) => {
        const cut = pair.lastIndexOf('|');
        return { name: pair.slice(0, cut), amount: Number(pair.slice(cut + 1)) || 0 };
      })
      .sort((a, b) => b.amount - a.amount);

    const statusText = g.historical && !billed
      ? '<span title="Played before this app tracked money. Settled on the credit sheets, and already inside the opening balances.">settled in the sheets</span>'
      : !known ? '—'
        : !billed ? 'no charges'
          : pendingAmount === 0 ? '✓ Collected' : `⏳ ${money(pendingAmount)} pending`;

    return `
      <tr data-gw="${g.id}" style="cursor:pointer;">
        <td><input type="checkbox" class="gw-pick" data-id="${g.id}" title="Select for bulk delete"></td>
        <td class="num"><strong>${esc(fmtDate(g.date))}</strong></td>
        ${showContract ? `<td>${esc(contractName(g.contract_id))}</td>` : ''}
        <td class="num">${g.gw_index ? `#${g.gw_index}` : '<span class="hint">—</span>'}</td>
        <td class="num">${playerCount} players</td>
        <td class="num"><strong>${money(totalCharged)}</strong></td>
        <td><span style="color: ${statusColor}; font-weight: 600;">${statusText}</span></td>
        <td class="num" style="font-size: 0.85rem; color: var(--text-muted);">${collectionRate === null ? '—' : collectionRate + '%'}</td>
        ${anyOutstanding ? `<td>${owing.length
    ? owing.map(o => `<div style="white-space:nowrap">${esc(o.name)}
          <strong style="color: var(--danger)">${money(o.amount)}</strong></div>`).join('')
    : '<span class="hint">—</span>'}</td>` : ''}
        <td>${(() => {
    // Side and name, so "who led the Reds" is answerable from the list. A
    // side with nobody wearing the armband is called out rather than left to
    // be inferred from a short list.
    const capts = (g.captain_names || '').split(';').filter(Boolean)
      .map((pair) => { const cut = pair.indexOf('|');
        return { team: pair.slice(0, cut), name: pair.slice(cut + 1) }; })
      .sort((a, b) => a.team.localeCompare(b.team));
    if (!capts.length) return '<span class="tag tag-due">none</span>';
    const short = capts.map(c => `<div style="white-space:nowrap">${
      c.team ? `<span class="team-dot team-${esc(c.team)}"></span>` : ''}${esc(c.name)}</div>`).join('');
    return short + (g.teams_count > capts.length
      ? ` <span class="tag tag-due">${g.teams_count - capts.length} side(s) without</span>` : '');
  })()}</td>
        <td>${(() => {
    const gaps = gapsFor(g);
    const score = g.score ? esc(g.score) : '';
    if (!gaps.length) return score || '<span class="hint">—</span>';
    // Say what is missing rather than leaving a dash to be interpreted. A score
    // that is present but unreadable is worth showing beside the warning — it is
    // usually a wording problem, not a missing one.
    return (score ? `${score} ` : '')
      + gaps.map(f => `<span class="tag tag-due">${f.label}</span>`).join(' ');
  })()}</td>
        <td class="row-actions">
          ${!g.historical ? `<button class="btn btn-sm" data-gw-edit="${g.id}" style="padding: 0.3rem 0.6rem;">✏️</button>` : '<span class="hint">📋</span>'}
        </td>
      </tr>`;
  }).join('') || `<tr><td colspan="${
    // Counted from the header rather than written as a literal, which is how it
    // came to say 10 while the header grew to 11: a short colspan leaves the
    // message boxed into one column with empty cells beside it.
    gwTable.querySelectorAll('thead th').length
  }" class="hint">No gameweeks recorded.</td></tr>`;

  gwTable.querySelectorAll('tr[data-gw]').forEach(tr => {
    tr.addEventListener('click', (e) => {
      if (!e.target.closest('[data-gw-edit]')) detail(tr.dataset.gw);
    });
  });

  // Bulk delete — imported seasons often need a re-do, and removing 30 games one
  // dialog at a time is unusable.
  const picks = () => [...gwTable.querySelectorAll('.gw-pick:checked')].map(c => c.dataset.id);
  const syncBulk = () => {
    const n = picks().length;
    const bar = $('gwBulkBar');
    if (bar) { bar.hidden = n === 0; }
    const count = $('gwSelCount');
    if (count) count.textContent = String(n);
  };
  gwTable.querySelectorAll('.gw-pick').forEach(cb => {
    cb.addEventListener('click', (e) => e.stopPropagation());
    cb.addEventListener('change', syncBulk);
  });
  const all = $('gwSelectAll');
  if (all) {
    all.checked = false;
    all.onclick = (e) => e.stopPropagation();
    all.onchange = () => {
      gwTable.querySelectorAll('.gw-pick').forEach(cb => { cb.checked = all.checked; });
      syncBulk();
    };
  }
  syncBulk();
  const del = $('gwBulkDelete');
  if (del) del.onclick = () => confirmBulkDelete(picks(), rowsList);

  gwTable.querySelectorAll('[data-gw-edit]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      // Opens the same game panel the row itself opens. This used to open a
      // separate Record Payments modal that was handed a LIST row — which
      // carries no charges — so it bailed out with a toast every time and had
      // been unreachable for as long as the list stopped returning them.
      detail(btn.dataset.gwEdit);
    });
  });
}

// Deleting a game reverses its charges, so say plainly what is going to happen.
function confirmBulkDelete(ids, rowsList) {
  if (!ids.length) { toast('Nothing selected', true); return; }
  const games = rowsList.filter(g => ids.includes(g.id));
  const charged = games.reduce((s, g) => s + (Number(g.charged) || 0), 0);

  openModal(`Delete ${ids.length} game(s)?`, `
    <div class="panel panel-danger">
      <div class="panel-title">⚠️ This cannot be undone</div>
      <div class="panel-body">
        ${ids.length} game(s) and every charge on them will be removed.
        ${charged ? `<strong>${money(charged)} AED</strong> of charges will be reversed, so the
           players involved will see their balances change.`
          : 'These carry no charges, so no balance will move.'}
      </div>
    </div>
    <div class="panel-scroll">
      ${games.map(g => `<div class="panel-row"><strong>${esc(fmtDate(g.date))}</strong>
        <span class="hint">${g.charges_count ?? g.num_players ?? 0} players</span>
        <span class="hint">${money(Number(g.charged) || 0)}</span></div>`).join('')}
    </div>
    <label class="confirm-check">
      <input type="checkbox" id="gwDelOk">
      <span>Yes, delete these ${ids.length} game(s)</span>
    </label>
    <div class="btn-row mt">
      <button class="btn btn-danger" id="gwDelGo" disabled>Delete</button>
      <button class="btn btn-secondary" id="gwDelCancel">Cancel</button>
    </div>`);

  $('gwDelOk').addEventListener('change', (e) => { $('gwDelGo').disabled = !e.target.checked; });
  $('gwDelCancel').addEventListener('click', closeModal);
  $('gwDelGo').addEventListener('click', async () => {
    $('gwDelGo').disabled = true;
    let ok = 0;
    const failed = [];
    for (const id of ids) {
      try { await api.deleteGameweek(id); ok++; }
      catch (e) { failed.push(`${id}: ${e.message}`); }
    }
    closeModal();
    toast(failed.length ? `Deleted ${ok}, ${failed.length} failed` : `✓ Deleted ${ok} game(s)`, !!failed.length);
    if (failed.length) console.error('bulk delete failures', failed);
    render();
  });
}

// Gameweek detail — shows the ORIGINAL pasted text alongside the linked players,
// so names the importer could not match can be spotted and added by hand.
async function detail(id) {
  const g = await api.gameweek(id);
  const contract = (store.contracts.find(c => c.id === g.contract_id) || {}).name || '';
  const charges = g.charges || [];
  const teams = [...new Set(charges.map(c => c.team).filter(Boolean))];
  const total = charges.reduce((s, c) => s + (Number(c.amount) || 0), 0);
  const toCollect = charges
    .filter(c => c.is_cash && !c.paid)
    .reduce((s, c) => s + (Number(c.amount) || 0), 0);

  // Which names in the raw text have no linked player? Rough, but it is the
  // whole point of showing the raw text — it points at what to add.
  const linked = new Set(charges.map(c => String(c.player_name || '').toLowerCase()));
  const rawWords = (g.teams_raw || '').split(/[\s,:]+/)
    .map(w => w.replace(/[^\p{L}\p{N}'-]/gu, '').trim())
    .filter(w => w.length > 2 && !/^(red|blue|white|black|green|yellow|team|vs|game|no|capt)$/i.test(w));
  const possiblyMissing = [...new Set(rawWords.filter(w =>
    ![...linked].some(n => n.includes(w.toLowerCase()) || w.toLowerCase().includes(n))))];

  const teamOptions = (sel) => ['', ...teams, 'Red', 'Blue', 'White']
    .filter((t, i, a) => a.indexOf(t) === i)
    .map(t => `<option value="${esc(t)}" ${t === sel ? 'selected' : ''}>${esc(t || '—')}</option>`).join('');

  // Only a guest settling their own charge has anything to collect. A contract
  // player's charge came off a balance the club already holds the moment the
  // game was saved, and their `paid` flag is never set by anything — so showing
  // every row as an unticked "owes" box said the whole team still owed for a
  // game that was already paid for, and offered a tickbox that changed nothing.
  const settleCell = (c) => {
    // An imported game was settled on the credit sheets before any of this
    // existed, so none of the three modes describes it and saying "on balance"
    // would claim a deduction that never happened.
    if (g.historical) {
      return `<span class="hint"
               title="Played before this app tracked money. Settled on the credit sheets and already inside the opening balances.">settled in the sheets</span>`;
    }
    if (c.settle_mode === 'kitty') {
      return `<span class="tag"
               title="The club pot carries this place: nobody is billed and nobody owes it.">kitty covers it</span>`;
    }
    if (!c.is_cash) {
      const elsewhere = c.settled_by !== c.player_id;
      return `<span class="hint"
               title="Came off ${esc(elsewhere ? `${c.settler_name || 'someone else'}'s` : 'their own')} balance when this game was recorded. Nothing to collect.">${
  elsewhere ? `${esc(c.settler_name || 'someone else')} pays` : 'on balance'}</span>`;
    }
    return `<label class="tag ${c.paid ? 'tag-paid' : 'tag-due'}"
             style="display:inline-flex;align-items:center;gap:.35rem;cursor:pointer"
             title="${c.paid
    ? 'Cash collected' + (c.paid_method ? ' by ' + esc(c.paid_method) : '') + ' — untick to put it back to owed.'
    : 'Cash still to collect. Tick it once you have the money and the kitty tops up.'}">
        <input type="checkbox" class="ch-paid" data-charge="${c.id}" ${c.paid ? 'checked' : ''}>
        ${c.paid ? 'collected' : 'to collect'}
      </label>`;
  };

  // Who carries this charge. Anyone can, including someone who did not play —
  // a member covering a guest is usually not on the pitch that night.
  const payerOptions = (c) =>
    `<option value="" ${c.settled_by === c.player_id ? 'selected' : ''}>themselves</option>`
    + rosterOptions(store.players, c.settled_by, { includeGuests: false });

  const rows = charges.map(c => {
    const owing = c.is_cash && !c.paid;
    // An imported game is an attendance record behind a closed baseline: its
    // charges are all worth 0 and move nothing. Offering settlement controls on
    // it invites edits that cannot mean anything, and printing "0.00" twelve
    // times is noise standing in for information.
    const readOnly = g.historical;
    // One cell per column, in the order the header above announces them, so on a
    // desktop the twelve rows read as a table and the eye can run down any one
    // control. They stack back into a card on a narrow screen.
    return `
    <div class="charge-row${owing ? ' is-owing' : ''}${readOnly ? ' is-readonly' : ''}"
         data-charge="${c.id}">
      <div class="cr-name">${esc(c.player_name)}${
  c.is_captain ? ' <span class="tag">C</span>' : ''}</div>
      <div class="cr-settles">${settleCell(c)}</div>
      <div class="cr-amount num">${readOnly && !c.amount
    ? '<span class="hint">—</span>' : money(c.amount)}</div>
      ${readOnly ? '' : `
      <div class="cr-cell" data-label="How">
        <select class="ch-mode" data-charge="${c.id}"
                title="Off a contract balance, cash still to collect, or carried by the club pot">
          <option value="balance" ${c.settle_mode === 'balance' ? 'selected' : ''}>off balance</option>
          <option value="cash" ${c.settle_mode === 'cash' ? 'selected' : ''}>cash to collect</option>
          <option value="kitty" ${c.settle_mode === 'kitty' ? 'selected' : ''}>kitty covers it</option>
        </select>
      </div>
      <div class="cr-cell" data-label="Whose money">
        <select class="ch-payer" data-charge="${c.id}"
                title="Whose money settles this charge">${payerOptions(c)}</select>
      </div>
      <div class="cr-cell" data-label="From">${
  // A guest keeps no balance on any contract, so there is nothing for this to
  // choose between — the server drops whatever it is told and the control
  // would snap back on the next read. Say why instead of offering a dead one.
  (store.players || []).find(p => p.id === c.settled_by)?.player_type === 'outside'
    ? '<span class="hint" title="A guest keeps no balance on any contract — they pay cash on the day">cash on the day</span>'
    : `
        <select class="ch-fund" data-charge="${c.id}"
                title="Which of their balances it comes off. Naming another contract makes this a balance settlement at that game's out-of-contract rate — somebody with Saturdays credit and nothing on Mon/Thu can pay for a Mon/Thu place out of the pot they actually have.">
          ${(store.contracts || []).map(ct => `<option value="${esc(ct.id)}"${
  ct.id === c.settle_contract_id ? ' selected' : ''}>from ${esc(ct.name)}</option>`).join('')}
        </select>`}
      </div>
      <div class="cr-cell" data-label="Side">
        <select class="ch-team" data-charge="${c.id}">${teamOptions(c.team)}</select>
      </div>
      <div class="cr-actions">
        <label class="hint" title="Wears the armband for their side">
          <input type="checkbox" class="ch-capt" data-charge="${c.id}" ${c.is_captain ? 'checked' : ''}> C
        </label>
        <button class="link-btn" data-remove="${c.id}" title="Remove from this game">✕</button>
      </div>`}
    </div>`;
  }).join('');

  const players = (store.players || []).filter(p => !charges.some(c => c.player_id === p.id));

  openModal(`${fmtDate(g.date)} · ${esc(contract)}`, `
   <div class="gw-detail">
    <!-- The two things you READ sit side by side at the top, so the twelve rows
         you WORK in get the full width underneath rather than sharing it with a
         rail. At 520px this was one column and each player needed three stacked
         rows; the whole game did not fit on a screen. -->
    <div class="gw-brief">
      <div class="gw-brief-col">
        ${g.historical
    ? (g.score ? `<h4 class="mini-h">Result</h4><p class="muted">${esc(g.score)}</p>` : '')
    : `
        <!-- The night it was played. A date typed wrong is the easiest
             mistake there is and until now the only cure was deleting the
             game and entering twelve people again — so it sat wrong, the
             real night read as never played, and twelve people's "last
             played" was out by three days. -->
        <div class="form-group">
          <label for="gwDate">Played on</label>
          <input type="date" id="gwDate" value="${esc(String(g.date).slice(0, 10))}">
          <p class="hint" id="gwDateNote" style="margin:0.3rem 0 0">
            Change it if the game went in under the wrong night. Nobody is charged
            anything different — only the date moves.</p>
        </div>
        <!-- The score used to be two modals deep, in a form built for bulk
             charge surgery. It is one short line of text about the game you
             already have open, so it belongs here. -->
        <div class="form-group">
          <label for="gwScore">Result</label>
          <input type="text" id="gwScore" value="${esc(g.score || '')}"
                 placeholder="7-5, or Blue win 7-5" autocomplete="off">
          <p class="hint" id="gwScoreNote" style="margin:0.3rem 0 0">
            Type the goals and it works the rest out. Naming the winner is optional —
            "Blue win 7-5" and "7-5" both land. Empty clears the result.</p>
        </div>`}
        ${possiblyMissing.length ? `
          <div class="panel panel-warn mt">
            <div class="panel-title">${possiblyMissing.length} name(s) in the text with no linked player</div>
            <div class="panel-body">${possiblyMissing.map(esc).join(' · ')}</div>
          </div>` : ''}
      </div>
      <div class="gw-brief-col">
        <h4 class="mini-h">Original text</h4>
        <!-- Editable, because the message is the one thing here that gets lost:
             a game entered in a hurry, or imported from a sheet, arrives with
             nothing in it and the text is still sitting in the chat for a day
             or two. Typing it in moves no money — it is the record of who was
             there, and what the sides can be read back from. -->
        <textarea id="gwRawText" class="raw-edit" rows="7" spellcheck="false"
          placeholder="Paste the message from the group — the one with the sides in it."
          >${esc(g.teams_raw || '')}</textarea>
        <div class="quick-row" style="margin:.4rem 0 0">
          <button type="button" class="btn btn-sm" id="gwRawSave" disabled
            title="Saves the text only. Nobody is charged, nothing is re-split.">Save text</button>
          <span class="hint" id="gwRawNote">${g.teams_raw
    ? 'Saved with the game.' : 'No message recorded for this game yet.'}</span>
        </div>
        ${g.captains_raw ? `<p class="hint">Captains column: ${esc(g.captains_raw)}</p>` : ''}
        <!-- The sides are twelve dropdowns to fix one at a time, and the
             message that says who was with whom is sitting right above. One
             button, and it only ever changes sides — never what anybody
             owes. -->
        ${g.historical || !String(g.teams_raw || '').trim() ? '' : `
          <button type="button" class="btn btn-secondary btn-sm mt" id="gwResplit"
            title="Read the sides again from the message above. Moves nobody's money.">
            ⇄ Set the sides from this text</button>`}
      </div>
    </div>

    <div class="gw-players-head">
      <h4 class="mini-h" style="margin:0">Players (${charges.length}${total ? ` · ${money(total)} AED` : ''})</h4>
      ${g.historical ? '' : `<span class="hint">${toCollect > 0
    ? `${money(total - toCollect)} off balances · <strong>${money(toCollect)}</strong> guest cash to collect`
    : 'Saved as you go — nothing to submit'}</span>`}
    </div>
    ${g.historical
    ? `<p class="hint">Imported from the results sheet — who played, not what it cost.
        These games were settled on the credit sheets and are already inside the
        opening balances, so there is nothing here to change.</p>`
    : `
      <!-- Folded away rather than deleted: it is the one thing about this screen
           that is not self-evident, and it was three paragraphs above the rows
           it describes, pushing them off the screen on every visit. -->
      <details class="gw-help">
        <summary>What the three money controls do</summary>
        <p><strong>How</strong> it settles — off a balance, cash you collect, or the
          kitty covering it. <strong>Whose</strong> money pays it, which need not be
          the player: a member covering a guest is usually not on the pitch.
          <strong>Which</strong> of their balances it comes off, so a Mon/Thu regular
          playing one odd Saturday can pay from their Mon/Thu credit.</p>
        <p>Every change is saved the moment you make it — balances and the kitty
          follow straight away.</p>
      </details>`}
    ${g.historical ? '' : `
    <div class="charge-head">
      <span>Player</span><span>Settles</span><span class="num">Amount</span>
      <span>How</span><span>Whose money</span><span>From</span><span>Side</span><span></span>
    </div>`}
    <div id="gwCharges">${rows || '<p class="hint">Nobody linked yet.</p>'}</div>

    ${g.historical ? '' : `
    <h4 class="mini-h mt">Add a player</h4>
    <div class="quick-row">
      <select id="gwAddPlayer" style="flex:1 1 150px">
        <option value="">Select player…</option>
        ${rosterOptions(players)}
      </select>
      <select id="gwAddTeam" style="flex:0 1 110px">${teamOptions(teams[0] || '')}</select>
      <label class="hint" style="display:flex;align-items:center;gap:.3rem"><input type="checkbox" id="gwAddCapt"> Captain</label>
      <input type="number" id="gwAddAmount" class="qw-amount" min="0" step="0.5"
        placeholder="rate" title="Filled in from the rate card once you pick somebody. 0 records the appearance without charging.">
      <button class="btn btn-sm" id="gwAddBtn">Add</button>
    </div>
    <p class="hint" id="gwAddNote">Pick somebody and the rate fills itself in — a guest gets the
      guest rate, a captain gets the captain rate. Type over it to charge something else, or 0
      to record the appearance without moving any balance.</p>

    <div class="quick-row mt">
      <button class="btn btn-secondary" onclick="window.editGameweekClick('${g.id}')">Edit charge amounts</button>
      <span class="cr-spacer"></span>
      <button class="btn" data-gw-done>Done</button>
    </div>`}
   </div>`, { wide: true });

  const reopen = () => detail(id);

  // Nothing to save — every control writes as it changes — but a panel with no
  // way out but the ✕ reads as an unfinished form. Done just closes it.
  document.querySelector('[data-gw-done]')?.addEventListener('click', closeModal);

  /**
   * Moving a game to the night it was actually played.
   *
   * Confirmed first, unlike the score beside it: a score is a label and this
   * re-files the whole night — the fixture list, the pot's entry, and twelve
   * people's record of when they last turned out. The server reconciles every
   * balance and rolls the move back if one shifts, so the risk is to the
   * record rather than to the money, but it is still not a thing to do by
   * tabbing past a field.
   */
  const dateBox = $('gwDate');
  if (dateBox) {
    const was = String(g.date).slice(0, 10);
    dateBox.addEventListener('change', async () => {
      const to = dateBox.value;
      if (!to || to === was) return;
      if (!confirm(`Move this game from ${fmtDate(was)} to ${fmtDate(to)}?`
        + '\n\nNobody is charged anything different. The game simply moves to the'
        + ' other night, and the one it came from goes back to being unaccounted for.')) {
        dateBox.value = was;
        return;
      }
      try {
        const moved = await api.post(`/gameweeks/${id}/date`, { date: to });
        toast(`Moved to ${fmtDate(to)} ✓`);
        if (moved?.rate_card_note) toast(moved.rate_card_note);
        closeModal();
        render();
        renderSchedule();
      } catch (e) {
        dateBox.value = was;
        toast(e.message, true);
      }
    });
  }

  const scoreBox = $('gwScore');
  if (scoreBox) {
    const saveScore = async () => {
      if (scoreBox.value === (g.score || '')) return;      // nothing typed
      try {
        const updated = await api.put(`/gameweeks/${id}`, { metadata: { score: scoreBox.value } });
        // Echo back what the server made of it, so a typo shows up here rather
        // than as silently missing analytics later.
        const saved = updated?.score || '';
        g.score = saved;
        scoreBox.value = saved;
        $('gwScoreNote').textContent = saved
          ? `Saved as "${saved}".`
          : 'Cleared — this game now has no recorded result.';
        render();
      } catch (e) { toast(e.message, true); }
    };
    scoreBox.addEventListener('change', saveScore);
    scoreBox.addEventListener('keydown', (e) => { if (e.key === 'Enter') scoreBox.blur(); });
  }

  /**
   * The message the game came from — add it, correct it, or paste it in late.
   *
   * Deliberately NOT auto-saved like the controls below it. A long block of
   * text is edited in passes, and a save on every keystroke would store half a
   * message; worse, this is the field a mis-click can empty, and the empty
   * version is unrecoverable in a way a wrong score is not. So: an explicit
   * button, live only once something has actually changed.
   *
   * Saving the text re-splits nobody and charges nobody. Reading the sides
   * back out of it is the separate button underneath, which only appears once
   * there is text to read — which is why this reopens the panel afterwards.
   */
  const rawBox = $('gwRawText');
  if (rawBox) {
    const rawNote = $('gwRawNote');
    const rawSave = $('gwRawSave');
    const dirty = () => rawBox.value.trim() !== String(g.teams_raw || '').trim();
    rawBox.addEventListener('input', () => {
      rawSave.disabled = !dirty();
      if (rawNote) {
        rawNote.textContent = dirty()
          ? 'Not saved yet.'
          : (g.teams_raw ? 'Saved with the game.' : 'No message recorded for this game yet.');
      }
    });
    rawSave?.addEventListener('click', async () => {
      const text = rawBox.value.trim();
      // Clearing it throws away the only record of who played, and the button
      // that does it looks exactly like the one that saves a correction.
      if (!text && String(g.teams_raw || '').trim()
          && !confirm('Remove the original message from this game? '
            + 'It is the only record of who was named that night.')) return;
      rawSave.disabled = true;
      try {
        await api.put(`/gameweeks/${id}`, { metadata: { teams_raw: text } });
        toast(text ? 'Text saved ✓' : 'Text cleared');
        render();
        reopen();
      } catch (e) {
        rawSave.disabled = false;
        toast(e.message, true);
      }
    });
  }

  /**
   * Fill the amount in from who was picked, so the rate is seen before it is
   * committed rather than discovered in somebody's balance.
   *
   * The box used to default to 0, so a guest added to an already-recorded
   * game was charged nothing. The server prices it now when no amount is
   * sent, but the person doing it should still be able to see what that is
   * and change it — hence prefilled, not hidden.
   */
  const priceAdd = () => {
    const pid = $('gwAddPlayer')?.value;
    const box = $('gwAddAmount');
    const note = $('gwAddNote');
    if (!box) return;
    if (!pid) { box.value = ''; delete box.dataset.touched; return; }
    if (box.dataset.touched === '1') return;    // a typed figure is a decision
    const p = (store.players || []).find(x => x.id === pid);
    const rates = rateCardOf(g.contract_id);
    const bucket = (g.charges?.length ?? 0) + 1 >= 11 ? '12' : '10';
    const guest = (p?.player_type || 'regular') === 'outside';
    const capt = $('gwAddCapt')?.checked;
    const amount = guest
      ? (Number(p?.outside_cost) > 0 ? Number(p.outside_cost) : Number(rates.noncontract ?? 0))
      : capt
        ? Number(rates[`captain_${bucket}`] ?? rates[`contracted_${bucket}`] ?? 0)
        : Number(rates[`contracted_${bucket}`] ?? rates.noncontract ?? 0);
    box.value = amount;
    if (note) {
      note.textContent = `${esc(p?.name || 'They')} is on the ${guest ? 'guest'
        : capt ? 'captain' : 'contract'} rate for this game: ${money(amount)}. `
        + 'Type over it to charge something else, or 0 to record the appearance only.';
    }
  };
  $('gwAddPlayer')?.addEventListener('change', priceAdd);
  $('gwAddCapt')?.addEventListener('change', priceAdd);
  $('gwAddAmount')?.addEventListener('input', (e) => { e.target.dataset.touched = '1'; });

  $('gwAddBtn')?.addEventListener('click', async () => {
    const pid = $('gwAddPlayer').value;
    if (!pid) { toast('Pick a player', true); return; }
    const typed = $('gwAddAmount').value;
    try {
      await api.addCharge(id, {
        player_id: pid,
        team: $('gwAddTeam').value,
        is_captain: $('gwAddCapt').checked,
        // Blank means "you work it out" — the server prices it from who they
        // are. Anything typed, including 0, is a decision and is sent as one.
        amount: typed === '' ? null : Number(typed),
      });
      toast('Player added ✓'); reopen(); render();
    } catch (e) { toast(e.message, true); }
  });

  document.querySelectorAll('[data-remove]').forEach(b =>
    b.addEventListener('click', async () => {
      try { await api.removeCharge(id, b.dataset.remove); toast('Removed'); reopen(); render(); }
      catch (e) { toast(e.message, true); }
    }));

  /**
   * Save a row's side and armband — and, if the armband moved, ask about the
   * rate.
   *
   * The captain rate is a discount the contract pays for. Game Day applies it
   * on the night; setting the armband afterwards did not, so naming a captain
   * weeks later left them paying the full contract rate and the charge
   * labelled as one rate while carrying another. Asked rather than applied,
   * because this is a game that has been played and settled and moving money
   * on it is a decision, not a side effect of ticking a box.
   */
  const patch = async (chargeId) => {
    const team = document.querySelector(`.ch-team[data-charge="${chargeId}"]`).value;
    const capt = document.querySelector(`.ch-capt[data-charge="${chargeId}"]`).checked;
    try {
      const out = await api.updateCharge(id, chargeId, { team, is_captain: capt });
      const r = out?.captain_rate;
      if (!r) { toast('Updated'); return; }
      const apply = confirm(
        `${capt ? 'Captain' : 'Ordinary'} rate on this contract is ${money(r.would_be)}, `
        + `and they are charged ${money(r.was)}.\n\nApply it?\n\n`
        + `${capt ? 'The armband is a discount the contract pays for' : 'They are no longer '
          + 'getting the captain discount'} — this moves ${money(Math.abs(r.would_be - r.was))} `
        + 'on a game already played, and goes on the audit trail. '
        + 'Cancel to set the armband and leave the money alone.');
      if (apply) {
        await api.updateCharge(id, chargeId, { team, is_captain: capt, reprice: true });
        toast(`Armband set and re-priced to ${money(r.would_be)}`);
      } else {
        toast('Armband set — the charge is unchanged');
      }
      reopen(); render();
    } catch (e) { toast(e.message, true); }
  };
  document.querySelectorAll('.ch-paid').forEach(el =>
    el.addEventListener('change', async () => {
      try {
        await api.setChargePaid(id, el.dataset.charge, el.checked, el.checked ? 'cash' : null);
        toast(el.checked ? 'Marked paid' : 'Marked unpaid');
        reopen(); render();
      } catch (e) { toast(e.message, true); el.checked = !el.checked; }
    }));

  // Shown before it is done, because it moves people and the text it reads
  // may not be what the person remembers pasting.
  $('gwResplit')?.addEventListener('click', async () => {
    try {
      const plan = await api.get(`/gameweeks/${id}/sides`);
      if (!plan.moves.length) {
        toast(plan.unknown.length
          ? `Everyone the text names is already on the right side. Not in the text: ${
            plan.unknown.join(', ')}`
          : 'Everyone is already on the side the text says.');
        return;
      }
      const lines = plan.moves.map(m =>
        `  ${m.name}: ${m.from || '(no side)'} → ${m.to}`).join('\n');
      if (!confirm(`Move ${plan.moves.length} player(s) to the side the message says:\n\n${
        lines}\n\n${plan.unknown.length
        ? `Left alone — not named in the text: ${plan.unknown.join(', ')}\n\n` : ''
      }Sides only. Nobody's balance changes, and the move is refused if it would.`)) return;
      const out = await api.post(`/gameweeks/${id}/sides`, {});
      toast(`${out.moves.length} moved · ${out.sides.join(' v ')}`);
      reopen(); render();
    } catch (e) { toast(e.message, true); }
  });

  document.querySelectorAll('.ch-team').forEach(el =>
    el.addEventListener('change', () => patch(el.dataset.charge)));
  document.querySelectorAll('.ch-capt').forEach(el =>
    el.addEventListener('change', () => patch(el.dataset.charge)));

  // Both corrections go through one call, because they are one decision: how
  // this charge is settled. Sending them separately would briefly leave the
  // charge in a state neither control asked for.
  const resettle = async (chargeId) => {
    const mode = document.querySelector(`.ch-mode[data-charge="${chargeId}"]`);
    const payer = document.querySelector(`.ch-payer[data-charge="${chargeId}"]`);
    const fund = document.querySelector(`.ch-fund[data-charge="${chargeId}"]`);

    // Naming another contract IS choosing to settle off a balance — there is no
    // such thing as a cash charge that comes out of a pot. The From control used
    // to be disabled until How had been set to "off balance", which made the one
    // case it exists for a two-step edit: the first step charged the game's own
    // contract, which is the wrong pot, and anyone interrupted between the two
    // left it there. One control, one decision, one write.
    const fromOther = fund && fund.value !== g.contract_id;
    const wanted = fromOther ? 'balance' : mode.value;

    try {
      const res = await api.setChargeSettlement(id, chargeId, {
        mode: wanted,
        charged_to: payer.value || null,
        // Only send it when it differs from the game's own contract, so an
        // ordinary charge keeps a NULL and behaves exactly as before.
        settle_contract_id: fromOther ? fund.value : null,
        // Moving a place onto another contract's pot changes what it costs, and
        // moving it back changes it again. The server only does it when asked,
        // and tells us what it did so the message can name the figure rather
        // than let it move quietly under a "saved".
        reprice: true,
      });
      const where = fromOther
        ? `off their ${fund.selectedOptions[0].textContent.replace(/^from\s+/, '')} balance`
        : null;
      if (res?.repriced) {
        toast(`${where ? `Now ${where} · ` : ''}`
          + `re-priced ${money(res.repriced.from)} → ${money(res.repriced.amount)} `
          + `(${res.repriced.rate_type === 'noncontract' ? 'out of contract' : 'contract rate'})`);
      } else {
        toast(where ? `Now ${where}`
          : { cash: 'Now cash to collect', kitty: 'The kitty covers this place',
            balance: 'Now settled off a balance' }[wanted]);
      }
    } catch (e) {
      toast(e.message, true);
    }
    // Re-read either way. On success the balances and the kitty have moved; on
    // failure the controls must go back to what the server actually holds
    // rather than sit there showing a change it refused.
    reopen(); render();
  };
  document.querySelectorAll('.ch-mode, .ch-payer, .ch-fund').forEach(el =>
    el.addEventListener('change', () => resettle(el.dataset.charge)));
}

// The Record Payments modal that stood here is gone. Every part of it was
// either dead or wrong: it read `charges` off a list row that has none, so it
// never rendered; its "Mark Paid" button only raised a toast and changed
// nothing; and its "Add to Ledger" wrote a CONTRIBUTION equal to the charge,
// which for guest cash credited the guest's balance instead of putting the money
// in the kitty — inventing a balance for someone who does not keep one.
//
// The game panel does all of it properly: collect a guest's cash, move a charge
// between cash and a balance, change who settles it, and the kitty follows.

// Edit gameweek — populate and show modal
window.editGameweekClick = async (gameweekId) => {
  try {
    const g = await api.gameweek(gameweekId);
    editGameweekModal(g);
  } catch (e) {
    toast(`Failed to load game: ${e.message}`, true);
  }
};

function editGameweekModal(g) {
  const modal = $('editGameweekModal');
  $('egTitle').textContent = `Edit ${fmtDate(g.date)}`;
  $('egGameType').value = g.game_type || 'regular';
  $('egTournamentName').value = g.tournament_name || '';
  // A duration the list has never carried reads as 1, which is what every game
  // recorded before this existed actually was.
  if ($('egHours')) $('egHours').value = String(Number(g.hours) || 1);
  $('egScore').value = g.score || '';
  $('egComments').value = g.comments || '';

  // Populate charges table
  const tbody = $('egChargesTable').querySelector('tbody');
  tbody.innerHTML = (g.charges || []).map(ch => `
    <tr>
      <td>${esc(ch.player_name)}</td>
      <td>${ch.team || '—'}</td>
      <td>${ch.is_captain ? '✓' : ''}</td>
      <td><input type="text" class="input-mini" value="${ch.rate_type}" disabled></td>
      <td class="num"><span class="muted">${money(ch.amount)}</span></td>
      <td class="num"><input type="number" class="input-mini" value="${ch.amount}" data-charge-id="${ch.id}" step="1"></td>
      <td class="num"><span class="charge-delta" data-charge-id="${ch.id}">0</span></td>
    </tr>
  `).join('');

  // Wire up preview
  $('egPreview').onclick = () => previewImpact(g.id);
  $('egSave').onclick = () => saveGameweekEdits(g.id);
  $('egClose').onclick = () => { modal.hidden = true; };

  modal.hidden = false;
}

async function previewImpact(gameweekId) {
  try {
    const edits = Array.from($('egChargesTable').querySelectorAll('input[type="number"]')).map(inp => ({
      chargeId: inp.dataset.chargeId,
      newAmount: Number(inp.value),
    }));

    const impact = await api.get(`/gameweeks/${gameweekId}/impact?chargeEdits=${JSON.stringify(edits)}`);
    const preview = $('egImpactPreview');
    preview.style.display = 'block';
    const diff = impact.totalDelta;
    $('egImpactText').innerHTML = `
      <strong>${impact.changedCount} charge${impact.changedCount === 1 ? '' : 's'} would change</strong><br>
      The game was ${money(impact.originalTotal)} and becomes ${money(impact.newTotal)} —
      ${diff === 0 ? 'no difference overall'
    : `${money(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'}`}.<br>
      ${impact.playerImpacts.map(pi => `<div class="hint">${esc(pi.playerName)}: ${
  money(pi.oldAmount)} → ${money(pi.newAmount)}</div>`).join('')}
    `;
  } catch (e) {
    toast(`Failed to calculate impact: ${e.message}`, true);
  }
}

async function saveGameweekEdits(gameweekId) {
  try {
    const edits = Array.from($('egChargesTable').querySelectorAll('input[type="number"]')).map(inp => ({
      chargeId: inp.dataset.chargeId,
      newAmount: Number(inp.value),
    }));

    await api.put(`/gameweeks/${gameweekId}`, {
      metadata: {
        game_type: $('egGameType').value,
        tournament_name: $('egTournamentName').value,
        score: $('egScore').value,
        comments: $('egComments').value,
        hours: Number($('egHours')?.value) || 1,
      },
      chargeEdits: edits,
      reason: 'Web UI edit',
      autoRecalculate: $('egAutoRecalc').checked,
    });

    $('editGameweekModal').hidden = true;
    toast('Game updated with audit trail ✓');
    render();
  } catch (e) {
    toast(`Failed to save: ${e.message}`, true);
  }
}

export function initGameweeks() {}

/**
 * What players have said is wrong with a result.
 *
 * On this screen because this is where a result gets corrected, and above the
 * fixture list because it is a queue with people waiting at the end of it.
 * Each report names the exact stat, so the admin can see in one line whether
 * they agree before opening anything.
 *
 * Closing a report changes no result. The correction is made in the game
 * itself; this only says the message has been dealt with, so the person who
 * sent it is not left wondering.
 */
async function renderIssues() {
  const host = $('gwIssues');
  if (!host || store.user?.role !== 'admin') return;
  let reports = [];
  try { reports = await api.get('/admin/issues?status=open'); }
  catch { host.innerHTML = ''; return; }

  if (!reports.length) { host.innerHTML = ''; return; }
  host.innerHTML = `<div class="panel panel-warn">
    <div class="panel-title">${reports.length} thing${reports.length === 1 ? '' : 's'}
      a player says ${reports.length === 1 ? 'is' : 'are'} wrong</div>
    <div class="panel-scroll">
      ${reports.map(r => `<div class="panel-row">
        <span><strong>${esc(r.player_name)}</strong> ·
          ${esc(r.field_label)}${r.game_date ? ` on ${fmtDate(r.game_date)}` : ''}
          ${r.contract_name ? `<span class="hint">${esc(r.contract_name)}</span>` : ''}<br>
          <span class="hint">app has: ${esc(r.says || '—')} · they say:
            <strong>${esc(r.should_be)}</strong></span></span>
        <span class="row-actions">
          ${r.gameweek_id
    ? `<button class="btn btn-sm" data-issue-open="${esc(r.gameweek_id)}">Open game</button>` : ''}
          <button class="btn btn-secondary btn-sm" data-issue-fixed="${esc(r.id)}">Fixed</button>
          <button class="link-btn" data-issue-no="${esc(r.id)}" title="No change needed">✕</button>
        </span>
      </div>`).join('')}
    </div>
  </div>`;

  host.querySelectorAll('[data-issue-open]').forEach(b =>
    b.addEventListener('click', () => window.editGameweekClick(b.dataset.issueOpen)));
  const close = async (id, status) => {
    try {
      await api.post(`/admin/issues/${id}/resolve`, { status });
      toast(status === 'resolved' ? 'Marked fixed' : 'Closed');
      renderIssues();
    } catch (e) { toast(e.message, true); }
  };
  host.querySelectorAll('[data-issue-fixed]').forEach(b =>
    b.addEventListener('click', () => close(b.dataset.issueFixed, 'resolved')));
  host.querySelectorAll('[data-issue-no]').forEach(b =>
    b.addEventListener('click', () => {
      if (confirm('Close this without changing anything?')) close(b.dataset.issueNo, 'declined');
    }));
}

export function loadGameweeks() {
  if (contractId === undefined) contractId = defaultContract();
  // This screen prices too — the amount offered when somebody is added to a
  // game already recorded comes off the rate card. Same staleness, same fix.
  refreshContracts(api);
  // Both, like Results: a season read across the two nights answers "what have
  // we actually played" without asking twice. The fixture panel below cannot
  // follow — see renderSchedule — because a fixture day belongs to one contract.
  contractSeg($('gwContractSeg'), store.contracts, contractId, (id) => {
    contractId = id || null; render(); renderSchedule();
  }, { allLabel: 'Both' });
  return Promise.all([render(), renderSchedule(), renderIssues()]);
}
