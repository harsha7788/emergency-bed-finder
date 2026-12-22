'use strict';
/* Admin console: one login, every hospital. Shared helpers ($, esc, ico, api, toast ...) come from ui.js */

const FIELDS = [['icu_free', 'ICU beds', 'icu'], ['general_free', 'General beds', 'general'], ['oxygen_units', 'Oxygen units', 'oxygen'], ['ambulances_free', 'Ambulances', 'ambulance']];
const NEED_COL = { icu: 'icu_free', general: 'general_free', oxygen: 'oxygen_units', ambulance: 'ambulances_free' };
const CHIP = { held: 'warn', confirmed: 'ok', completed: 'ok', failed: 'red', rejected: 'red', escalated: 'red', expired: 'red', cancelled: 'blue' };
const LABEL = { held: 'Needs you', confirmed: 'Confirmed', completed: 'Completed', failed: 'No bed found', rejected: 'Rejected', escalated: 'Timed out', expired: 'Expired', cancelled: 'Cancelled' };
const WHY = {
  escalated: 'Nobody acknowledged in time, so the bed was released and the patient was redirected to the next-best hospital.',
  rejected: 'This request was rejected. The patient was redirected and this hospital’s count for that resource was set to 0 until updated.',
  expired: 'The 20-minute hold ended and the bed was released.',
  cancelled: 'The patient cancelled. The bed was released.',
  completed: 'The patient arrived and a bed was available. This counted toward the hospital’s trust score.',
  failed: 'The patient reported no bed on arrival. The count was zeroed and the hospital’s trust score dropped.',
};

let token = sessionStorage.getItem('adminToken');
const state = { tab: 'requests', scope: 'active', q: '', requests: [], hospitals: [], sel: null, detail: null, offset: 0, dirty: false };
let socket = null, clockTimer = null, debounceTimer = null;

$('#lfeat').innerHTML = [
  ['bolt', 'Every patient request, live, in one inbox'],
  ['shield', 'Open a request to see that hospital’s real numbers'],
  ['users', 'Confirm availability or redirect the patient in one tap'],
].map(([i, t]) => `<div><span>${ico(i)}</span>${t}</div>`).join('');

const call = (path, opts = {}) => api(path, { ...opts, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(opts.headers || {}) } });
const now = () => Date.now() + state.offset;
const clock = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/* ---------------- login ---------------- */
$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const out = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: $('#email').value, password: $('#pw').value }) });
    token = out.token; sessionStorage.setItem('adminToken', token); start();
  } catch (err) { const b = $('#loginErr'); b.textContent = err.message; b.classList.remove('hidden'); }
};
$('#logout').onclick = () => { sessionStorage.removeItem('adminToken'); location.reload(); };

async function start() {
  try { await loadList(true); } catch { sessionStorage.removeItem('adminToken'); token = null; return; }
  $('#login').classList.add('hidden'); $('#app').classList.remove('hidden'); $('#logout').classList.remove('hidden');
  renderDetail();
  const first = state.requests.find((r) => r.status === 'held');
  if (first) openSel('request', first.id);

  socket = io({ auth: { token } });
  socket.on('connect', () => { $('#conn').innerHTML = '<i></i>Live'; });
  socket.on('disconnect', () => { $('#conn').innerHTML = 'Reconnecting…'; });
  socket.on('reservation:new', (p) => {
    toast('New patient request');
    loadList();
    if (!state.sel) openSel('request', p.id); else if (affects(p)) reloadDetail();
  });
  socket.on('reservation:update', (p) => { loadList(); if (affects(p)) reloadDetail(); });
  socket.on('availability:changed', (p) => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (state.tab === 'hospitals') loadList();
      if (!state.dirty && state.detail && state.detail.hospital.hospital.id === p.hospital_id) reloadDetail();
    }, 800);
  });
  clearInterval(clockTimer); clockTimer = setInterval(tickClock, 1000);
}
const affects = (p) => state.detail && (state.detail.request?.id === p.id || state.detail.hospital.hospital.id === p.hospital_id);

/* ---------------- left pane ---------------- */
document.querySelector('.nav').onclick = (e) => {
  const b = e.target.closest('button[data-tab]'); if (!b) return;
  state.tab = b.dataset.tab;
  document.querySelectorAll('.nav button').forEach((x) => x.classList.toggle('on', x === b));
  loadList();
};

async function loadList(first = false) {
  const reqs = await call('/api/admin/requests?scope=' + state.scope);
  state.offset = reqs.now - Date.now();
  state.requests = reqs.requests;
  if (state.tab === 'hospitals' || first) {
    const hs = await call('/api/admin/hospitals');
    state.hospitals = hs.hospitals;
  }
  renderList();
}

function renderList() {
  const held = state.requests.filter((r) => r.status === 'held').length;
  $('#reqBadge').textContent = held; $('#reqBadge').className = 'chip ' + (held ? 'red' : 'dark');
  $('#hosBadge').textContent = state.hospitals.length;
  const sub = $('#subnav');
  if (state.tab === 'requests') {
    sub.innerHTML = `<div class="seg" style="grid-template-columns:1fr 1fr"><button data-scope="active" class="${state.scope === 'active' ? 'on' : ''}">Active</button><button data-scope="all" class="${state.scope === 'all' ? 'on' : ''}">Last 24 h</button></div>`;
    sub.querySelectorAll('[data-scope]').forEach((b) => (b.onclick = () => { state.scope = b.dataset.scope; loadList(); }));
    $('#list').innerHTML = state.requests.length ? state.requests.map(reqRow).join('')
      : `<div class="pempty">${ico('check')}<div style="margin-top:6px">No ${state.scope === 'active' ? 'active ' : ''}requests right now.<br>New ones appear here instantly.</div></div>`;
  } else {
    if (!sub.querySelector('input')) {
      sub.innerHTML = '<input id="q" type="search" placeholder="Search hospitals…" aria-label="Search hospitals">';
      $('#q').oninput = (e) => { state.q = e.target.value.toLowerCase(); renderList(); };
      $('#q').value = state.q;
    }
    const hs = state.hospitals.filter((h) => !state.q || (h.name + ' ' + h.address).toLowerCase().includes(state.q));
    $('#list').innerHTML = hs.map(hospRow).join('') || '<div class="pempty">No match.</div>';
  }
  document.querySelectorAll('#list [data-kind]').forEach((el) => (el.onclick = () => openSel(el.dataset.kind, Number(el.dataset.id))));
  tickClock();
}

function reqRow(r) {
  const sel = state.sel && state.sel.kind === 'request' && state.sel.id === r.id;
  return `<button class="rq ${r.status} ${sel ? 'sel' : ''}" data-kind="request" data-id="${r.id}">
    <div class="r1"><span class="ic">${ico(r.need)}</span>
      <div class="t"><b>${esc(NEED_LABEL[r.need])} · ${esc(r.hospital_name)}</b><span>#${r.id} · ${clock(r.created_at)} · ${r.distance_km} km${r.eta_min != null ? ` · ~${r.eta_min} min` : ''}</span></div>
      <span class="chip ${CHIP[r.status] || 'blue'}">${LABEL[r.status] || esc(r.status)}</span></div>
    ${r.status === 'held' ? `<div data-ack="${r.id}" data-deadline="${r.ack_deadline}" data-total="${r.ack_deadline - r.created_at}"><div class="ackbar"><i style="width:100%"></i></div><div class="acktxt"></div></div>` : ''}
  </button>`;
}

function freshChip(min) {
  return min <= 15 ? '<span class="chip ok">Fresh</span>' : min <= 60 ? '<span class="chip warn">Unverified</span>' : '<span class="chip red">Hidden</span>';
}
function hospRow(h) {
  const sel = state.sel && state.sel.kind === 'hospital' && state.sel.id === h.id;
  const min = (now() - h.last_updated) / 60000;
  return `<button class="hrow ${sel ? 'sel' : ''}" data-kind="hospital" data-id="${h.id}">
    <div class="h1"><b>${esc(h.name)}</b>${freshChip(min)}</div>
    <div class="muted">${esc(h.address)} · updated ${ago(min)}${h.active_requests ? ` · <b style="color:var(--red-d)">${h.active_requests} active</b>` : ''}</div>
    <div class="nums">${FIELDS.map(([k, l]) => `<div><small>${l.split(' ')[0].toUpperCase()}</small><b>${h[k]}</b></div>`).join('')}</div>
  </button>`;
}

/* ---------------- right pane ---------------- */
async function openSel(kind, id) {
  state.sel = { kind, id }; state.dirty = false;
  renderList();
  await reloadDetail();
  document.querySelector('.detail').scrollTo({ top: 0 });
}

async function reloadDetail() {
  if (!state.sel) return;
  try {
    const { kind, id } = state.sel;
    if (kind === 'request') {
      const d = await call('/api/admin/requests/' + id);
      state.detail = { request: d.request, hospital: d.hospital };
      state.offset = d.now - Date.now();
    } else {
      const h = await call('/api/admin/hospitals/' + id);
      state.detail = { request: null, hospital: h };
      state.offset = h.now - Date.now();
    }
    renderDetail();
  } catch (e) { toast(e.message, true); }
}

function captureEdits() {
  const m = {}; document.querySelectorAll('#detail .in').forEach((i) => (m[i.dataset.k] = i.value)); return m;
}

function renderDetail() {
  const el = $('#detail');
  const d = state.detail;
  if (!d) {
    el.innerHTML = `<div class="empty-detail"><div><div class="big-ic">${ico('users')}</div><h2>Select a request</h2><p class="muted" style="margin-top:6px">Pick a patient request on the left to review it,<br>or open the Hospitals tab to see any hospital’s data.</p></div></div>`;
    return;
  }
  const edits = state.dirty ? captureEdits() : null;
  el.innerHTML = (d.request ? requestCard(d.request) : '') + hospitalCard(d.hospital, d.request?.need);
  if (edits) document.querySelectorAll('#detail .in').forEach((i) => { if (edits[i.dataset.k] !== undefined) i.value = edits[i.dataset.k]; });
  bindDetail();
  tickClock();
}

function requestCard(r) {
  const held = r.status === 'held', active = held || r.status === 'confirmed';
  return `<section class="card reqhead">
    <div class="top"><span class="big">${ico(r.need)}</span>
      <div style="flex:1;min-width:0"><div class="muted">Patient request #${r.id}</div><h2>${esc(NEED_LABEL[r.need])} for ${esc(r.hospital_name)}</h2></div>
      <span class="chip ${CHIP[r.status] || 'blue'}">${LABEL[r.status] || esc(r.status)}</span></div>
    <div class="facts">
      <div><small>Patient distance</small><b>${r.distance_km} km</b></div>
      <div><small>Arriving in</small><b>${r.eta_min != null ? '~' + r.eta_min + ' min' : 'unknown'}</b></div>
      <div><small>Requested at</small><b>${clock(r.created_at)}</b></div>
    </div>
    ${held ? `<div data-ack="${r.id}" data-deadline="${r.ack_deadline}" data-total="${r.ack_deadline - r.created_at}"><div class="ackbar"><i style="width:100%"></i></div><div class="acktxt muted"></div></div>
      <div class="banner hint">${ico('bolt')}<div><b>Check this hospital’s numbers below</b>, correct them if they’re wrong, then confirm. If you do nothing, the patient is redirected automatically.</div></div>` : ''}
    ${r.status === 'confirmed' ? `<div class="banner ok hint">${ico('shield')}<div><b>Availability confirmed.</b> The patient has been told to head to the hospital. The bed is held until ${clock(r.expires_at)}.</div></div>` : ''}
    ${!active ? `<div class="banner ${r.status === 'completed' ? 'ok' : 'err'} hint">${ico(r.status === 'completed' ? 'check' : 'alert')}<div>${WHY[r.status] || ''}</div></div>` : ''}
    ${active ? `<div class="decide" style="margin-top:14px">
      ${held ? `<button class="btn green" data-act="confirm" data-id="${r.id}">${ico('check')} Confirm availability</button>` : ''}
      <button class="btn danger-ghost" data-act="reject" data-id="${r.id}">${ico('x')} Cannot take, redirect patient</button></div>` : ''}
  </section>`;
}

function hospitalCard(v, reqNeed) {
  const h = v.hospital, a = v.availability, reqCol = reqNeed && NEED_COL[reqNeed];
  const recent = v.reservations.slice(0, 6);
  return `<section class="card" data-hid="${h.id}">
    <div class="hhead2"><div><h2>${esc(h.name)}</h2><div class="muted">${esc(h.address)} · <a href="tel:${esc(h.phone)}" style="color:inherit;font-weight:600">${ico('phone')} ${esc(h.phone)}</a></div></div>
      <div class="chips"><span class="chip ${h.trust_score >= 0.75 ? 'ok' : 'warn'}">Trust ${Math.round(h.trust_score * 100)}%</span><span class="chip blue">Hospital #${h.id}</span></div></div>
    <div class="meter"><i class="mk" style="left:0%"></i></div>
    <div class="meter-l"><span>0 min</span><span>15 min · trusted</span><span>60 min · hidden</span></div>
    <div class="fstate"><b class="fupd">–</b><span><span class="chip ok fchip">–</span> <span class="muted fnote"></span></span></div>
    <div class="grid2" style="margin-top:16px">${FIELDS.map(([k, label, need]) => `
      <div class="res ${k === reqCol ? 'requested' : ''}"><div class="top"><span class="ic ${need}">${ico(need)}</span>
        <div><b>${label}</b><div class="heldchip">${v.held[k] ? `<span class="chip warn">${v.held[k]} held for incoming</span>` : '<span class="muted">none held</span>'}${k === reqCol ? ' <span class="chip red">Requested</span>' : ''}</div></div></div>
        <div class="ctl"><button data-step="-1" data-k="${k}" aria-label="decrease ${label}">−</button>
          <input class="in" data-k="${k}" type="number" min="0" inputmode="numeric" value="${a[k]}" aria-label="${label}">
          <button data-step="1" data-k="${k}" aria-label="increase ${label}">+</button></div></div>`).join('')}</div>
    <div class="decide" style="margin-top:16px">
      <button class="btn" data-act="save" data-hid="${h.id}">${ico('bolt')} Save &amp; publish numbers</button>
      <button class="btn ghost" data-act="touch" data-hid="${h.id}">${ico('check')} Numbers unchanged, still accurate</button></div>
    ${recent.length ? `<div class="label" style="margin-top:22px">Recent requests at this hospital</div><div class="minilist">${recent.map((r) => `
      <div class="pcard ${r.status}"><div class="row1"><span class="ic">${ico(r.need)}</span><div class="grow"><b>#${r.id} · ${esc(NEED_LABEL[r.need] || r.need)}</b><div class="muted">${clock(r.created_at)}</div></div><span class="chip ${CHIP[r.status] || 'blue'}">${LABEL[r.status] || esc(r.status)}</span></div></div>`).join('')}</div>` : ''}
  </section>`;
}

function bindDetail() {
  const d = $('#detail');
  d.querySelectorAll('[data-step]').forEach((b) => (b.onclick = () => {
    const i = d.querySelector(`.in[data-k="${b.dataset.k}"]`);
    i.value = Math.max(0, (Number(i.value) || 0) + Number(b.dataset.step)); state.dirty = true;
  }));
  d.querySelectorAll('.in').forEach((i) => (i.oninput = () => { state.dirty = true; }));
  d.querySelectorAll('[data-act]').forEach((b) => (b.onclick = () => act(b.dataset.act, b)));
}

async function act(kind, btn) {
  const hid = state.detail.hospital.hospital.id;
  btn.disabled = true;
  try {
    if (kind === 'confirm') {
      await call(`/api/admin/requests/${btn.dataset.id}/confirm`, { method: 'POST', body: '{}' });
      toast('Confirmed. The patient has been told.');
    } else if (kind === 'reject') {
      if (!confirm('Reject this request? The patient is redirected, and this hospital’s count for that resource is set to 0 until you update it.')) { btn.disabled = false; return; }
      await call(`/api/admin/requests/${btn.dataset.id}/reject`, { method: 'POST', body: '{}' });
      toast('Rejected. The patient is being redirected.');
    } else if (kind === 'save') {
      const body = {}; document.querySelectorAll('#detail .in').forEach((i) => (body[i.dataset.k] = Number(i.value)));
      await call(`/api/admin/hospitals/${hid}/availability`, { method: 'PUT', body: JSON.stringify(body) });
      toast('Published. Families now see these numbers.');
    } else if (kind === 'touch') {
      await call(`/api/admin/hospitals/${hid}/availability/touch`, { method: 'POST', body: '{}' });
      toast('Marked as up to date.');
    }
    state.dirty = false;
    await Promise.all([reloadDetail(), loadList()]);
  } catch (e) { toast(e.message, true); btn.disabled = false; reloadDetail(); }
}

/* ---------------- live clocks ---------------- */
function tickClock() {
  const t = now();
  document.querySelectorAll('[data-ack]').forEach((el) => {
    const left = Number(el.dataset.deadline) - t, total = Number(el.dataset.total);
    el.querySelector('.acktxt').textContent = left > 0 ? `Respond within ${Math.ceil(left / 1000)}s or the patient is redirected` : 'Time is up. Redirecting the patient…';
    el.querySelector('i').style.width = Math.max(0, Math.min(100, (left / total) * 100)) + '%';
  });
  const d = state.detail;
  if (d) {
    const min = (t - d.hospital.availability.last_updated) / 60000;
    const root = $('#detail');
    const mk = root.querySelector('.mk'); if (!mk) return;
    mk.style.left = Math.min(100, (min / 60) * 100) + '%';
    root.querySelector('.fupd').textContent = min < 1 ? 'Updated just now' : `Updated ${Math.floor(min)} min ago`;
    const chip = root.querySelector('.fchip'), note = root.querySelector('.fnote');
    if (min <= 15) { chip.className = 'chip ok fchip'; chip.textContent = 'Fully trusted'; note.textContent = 'Ranks at full strength.'; }
    else if (min <= 60) { chip.className = 'chip warn fchip'; chip.textContent = 'Unverified'; note.textContent = 'Ranked lower. Update or confirm the numbers.'; }
    else { chip.className = 'chip red fchip'; chip.textContent = 'Hidden'; note.textContent = 'Not shown to the public until updated.'; }
  }
}

if (token) start();
