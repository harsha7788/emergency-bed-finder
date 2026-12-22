'use strict';
/* Public search page. Shared helpers ($, esc, ico, api, toast ...) come from ui.js */

const state = { lat: 17.4156, lng: 78.4347, need: 'icu', radius: 10, lastSearch: false, resv: null, active: false, offset: 0, timer: null, data: null };
try { state.resv = JSON.parse(localStorage.getItem('resv') || 'null'); } catch { /* ignore */ }

/* ---------- static UI bits ---------- */
const NEED_SUB = { icu: 'Critical care', oxygen: 'Cylinders / supply', ambulance: 'Transport', general: 'Ward bed' };
$('#needs').innerHTML = ['icu', 'oxygen', 'ambulance', 'general'].map((k) =>
  `<button class="need ${k === 'icu' ? 'on' : ''}" data-need="${k}"><span class="ic">${ico(k)}</span><span><b>${NEED_LABEL[k]}</b><small>${NEED_SUB[k]}</small></span></button>`).join('');
$('#locate').innerHTML = `${ico('locate')} Use my location`;
$('#go').innerHTML = `${ico('search')} Find nearest hospital`;

/* ---------- map ---------- */
const map = L.map('map', { zoomControl: false }).setView([state.lat, state.lng], 12);
L.control.zoom({ position: 'topright' }).addTo(map);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  attribution: '© OpenStreetMap contributors', maxZoom: 19,
}).addTo(map);
const meIcon = L.divIcon({ className: '', html: '<div class="me"><i></i></div>', iconSize: [22, 22], iconAnchor: [11, 11] });
const me = L.marker([state.lat, state.lng], { draggable: true, icon: meIcon, zIndexOffset: 1000 }).addTo(map).bindTooltip('Patient location', { direction: 'top' });
const hospLayer = L.layerGroup().addTo(map);
let pins = {};

function setLoc(lat, lng, text) {
  state.lat = lat; state.lng = lng;
  me.setLatLng([lat, lng]);
  $('#locText').textContent = text || `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
}
map.on('click', (e) => setLoc(e.latlng.lat, e.latlng.lng));
me.on('dragend', () => { const p = me.getLatLng(); setLoc(p.lat, p.lng); });

$('#locate').onclick = () => {
  if (!navigator.geolocation) return toast('Geolocation not supported. Tap the map instead.', true);
  $('#locText').textContent = 'Locating…';
  navigator.geolocation.getCurrentPosition(
    (p) => { setLoc(p.coords.latitude, p.coords.longitude, 'Using your current location'); map.setView([state.lat, state.lng], 13); search(); },
    () => { $('#locText').textContent = 'or tap the map to place the pin'; toast('Could not get your location. Tap the map to set it.', true); },
    { enableHighAccuracy: true, timeout: 8000 },
  );
};
$('#needs').onclick = (e) => {
  const b = e.target.closest('.need'); if (!b) return;
  state.need = b.dataset.need;
  document.querySelectorAll('.need').forEach((x) => x.classList.toggle('on', x === b));
  if (state.lastSearch) search();
};
$('#radiusSeg').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  state.radius = Number(b.dataset.r);
  document.querySelectorAll('#radiusSeg button').forEach((x) => x.classList.toggle('on', x === b));
  if (state.lastSearch) search();
};
$('#go').onclick = () => search();

/* ---------- search ---------- */
async function search() {
  state.lastSearch = true;
  $('#results').innerHTML = '<div class="skel" style="margin:12px"></div><div class="skel" style="margin:12px"></div>';
  try {
    const q = new URLSearchParams({ lat: state.lat, lng: state.lng, need: state.need, radius: state.radius });
    state.data = await api('/api/search?' + q);
    renderResults(state.data);
  } catch (e) {
    $('#results').innerHTML = `<div class="banner err">${ico('alert')}<div>${esc(e.message)}</div></div>`;
  }
}

function availClass(n) { return n === 1 ? 'last' : n <= 3 ? 'low' : ''; }

function cardHtml(h, need, rank, best) {
  const trust = Math.round(h.trust * 100);
  return `<article class="hcard ${best ? 'best' : ''}" data-hid="${h.id}" style="animation-delay:${rank * 60}ms">
    ${best ? '<span class="ribbon">BEST MATCH</span>' : ''}
    <div class="htop">
      <div class="rank">${rank}</div>
      <div class="hhead"><h3>${esc(h.name)}</h3><div class="sub">${esc(h.address)}</div></div>
      ${h.verified ? `<span class="chip ok">${ico('shield')} Verified</span>` : `<span class="chip warn">${ico('alert')} Unverified</span>`}
    </div>
    <div class="metrics">
      <div class="m"><small>${ico('route')} Distance</small><b>${h.distance_km} km</b></div>
      <div class="m"><small>${ico('clock')} ETA${h.eta_source === 'estimated' ? ' (est.)' : ''}</small><b>${h.eta_minutes} min</b></div>
      <div class="m avail ${availClass(h.free)}"><small>${ico(need)} ${h.free === 1 ? 'Last one' : 'Free'}</small><b>${h.free}</b></div>
    </div>
    <div class="fresh-row">
      <span>${ico('clock')} Updated ${ago(h.updated_min_ago)}${h.verified ? '' : ' · call to confirm'}</span>
      <span class="trust" title="Trust score from past patient outcomes">Trust <span><i style="width:${trust}%"></i></span> ${trust}%</span>
    </div>
    <div class="actions">
      <button class="btn" data-reserve="${h.id}" data-eta="${h.eta_minutes}">${ico('bolt')} Reserve &amp; notify</button>
      <a class="btn ghost" href="tel:${esc(h.phone)}">${ico('phone')} Call</a>
    </div>
  </article>`;
}

function pinIcon(n, best) {
  return L.divIcon({ className: '', html: `<div class="pin ${best ? 'best' : ''}"><span>${n}</span></div>`, iconSize: [34, 42], iconAnchor: [17, 42] });
}

function renderResults(data) {
  hospLayer.clearLayers(); pins = {};
  const box = $('#results');
  if (!data.results.length) {
    box.innerHTML = `<div class="sec empty"><div class="big-ic">${ico('alert')}</div>
      <h3>No ${esc(NEED_LABEL[data.need])} available within ${data.radius_used} km</h3>
      <p class="muted" style="margin-top:6px">No hospital there reports capacity with fresh data. Call <b>108</b> or <b>112</b> now, or try a different need.</p></div>`;
    return;
  }
  const bounds = [[state.lat, state.lng]];
  data.results.forEach((h, i) => {
    const m = L.marker([h.lat, h.lng], { icon: pinIcon(i + 1, i === 0) }).addTo(hospLayer).bindTooltip(h.name, { direction: 'top', offset: [0, -34] });
    m.on('click', () => focusCard(h.id));
    pins[h.id] = m;
    bounds.push([h.lat, h.lng]);
  });
  map.fitBounds(bounds, { paddingTopLeft: [window.innerWidth > 860 ? 480 : 30, 50], paddingBottomRight: [40, 50], maxZoom: 14 });
  box.innerHTML =
    `<div class="label" style="margin:14px 14px 4px">${data.results.length} hospitals · ${data.radius_used} km</div>` +
    (data.widened ? `<div class="banner">${ico('alert')}<div>Nothing close by, so the search widened to <b>${data.radius_used} km</b>.</div></div>` : '') +
    data.results.map((h, i) => cardHtml(h, data.need, i + 1, i === 0)).join('');
  bindCards(box, data.need);
  setTimeout(() => box.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
}

function bindCards(root, need) {
  root.querySelectorAll('[data-reserve]').forEach((b) => (b.onclick = () => reserve(Number(b.dataset.reserve), need, Number(b.dataset.eta), b)));
  root.querySelectorAll('.hcard').forEach((c) => {
    const id = c.dataset.hid;
    c.onmouseenter = () => pins[id]?.getElement()?.querySelector('.pin')?.classList.add('hot');
    c.onmouseleave = () => pins[id]?.getElement()?.querySelector('.pin')?.classList.remove('hot');
  });
}
function focusCard(id) {
  const c = document.querySelector(`.hcard[data-hid="${id}"]`); if (!c) return;
  c.scrollIntoView({ behavior: 'smooth', block: 'center' });
  c.classList.remove('flash'); void c.offsetWidth; c.classList.add('flash');
}

async function reserve(hospitalId, need, eta, btn) {
  if (state.active && !confirm('You already have an active reservation. Reserve another and keep the old one?')) return;
  btn.disabled = true;
  try {
    const out = await api('/api/reservations', {
      method: 'POST',
      headers: { 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ lat: state.lat, lng: state.lng, need, hospital_id: hospitalId, eta_min: eta }),
    });
    state.resv = { id: out.id, token: out.token, need };
    localStorage.setItem('resv', JSON.stringify(state.resv));
    watch();
    await loadReservation();
    $('.panel').scrollTo({ top: 0, behavior: 'smooth' }); window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (e) {
    toast(e.status === 409 ? 'Someone just took the last one. Showing updated options.' : e.message, true);
    search();
  }
}

/* ---------- reservation panel ---------- */
async function loadReservation() {
  if (!state.resv) return renderReservation(null);
  try {
    const v = await api(`/api/reservations/${state.resv.id}`, { headers: { 'x-token': state.resv.token } });
    state.offset = v.now - Date.now();
    renderReservation(v);
  } catch (e) { if (e.status === 404) clearReservation(); }
}
function clearReservation() {
  state.resv = null; state.active = false; localStorage.removeItem('resv'); clearInterval(state.timer); renderReservation(null);
}

const RING = 2 * Math.PI * 52;
function stepsHtml(status) {
  const done = status === 'confirmed' ? 3 : 1;
  const labels = ['Bed reserved for you', 'Hospital notified', 'Hospital confirmed', 'You arrive & get care'];
  return `<ol class="steps">${labels.map((l, i) => `<li class="${i < done ? 'done' : i === done ? 'now' : ''}">${l}</li>`).join('')}</ol>`;
}

function renderReservation(v) {
  const el = $('#resv'); clearInterval(state.timer);
  if (!v) { state.active = false; el.classList.add('hidden'); $('#searchCard').classList.remove('hidden'); $('#results').classList.remove('hidden'); return; }
  el.classList.remove('hidden');
  const h = v.hospital;
  const active = v.status === 'held' || v.status === 'confirmed';
  state.active = active;
  $('#searchCard').classList.toggle('hidden', active);
  $('#results').classList.toggle('hidden', active);
  const dir = `https://www.google.com/maps/dir/?api=1&destination=${h.lat},${h.lng}`;
  const head = (tag, cls) => `<div class="rhead"><span class="chip ${cls}">${tag}</span> <span class="chip dark" style="background:rgba(255,255,255,.12)">${esc(NEED_LABEL[v.need])} · #${v.id}</span>
      <h2>${esc(h.name)}</h2><div class="sub">${esc(h.address)}</div></div>`;
  let html;
  if (active) {
    html = `<div class="rcard">${head(v.status === 'confirmed' ? `${ico('shield')} Confirmed` : `${ico('bolt')} Reserved`, v.status === 'confirmed' ? 'ok' : 'warn')}
      <div class="rbody">
        <div class="rflex">
          <div class="ringwrap"><svg class="ring" viewBox="0 0 120 120"><defs><linearGradient id="rg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ef3b4a"/><stop offset="1" stop-color="#ff7a45"/></linearGradient></defs>
            <circle class="bg" cx="60" cy="60" r="52"/><circle class="fg" id="ringfg" cx="60" cy="60" r="52" stroke-dasharray="${RING}" stroke-dashoffset="0"/></svg>
            <div class="ringtxt"><b id="hold">--:--</b><small>HOLD LEFT</small></div></div>
          ${stepsHtml(v.status)}
        </div>
        <div id="stat" class="banner statusline ${v.status === 'confirmed' ? 'ok' : ''}"></div>
        <div class="actions"><a class="btn" href="${dir}" target="_blank" rel="noopener">${ico('nav')} Directions</a>
          <a class="btn ghost" href="tel:${esc(h.phone)}">${ico('phone')} Call</a></div>
        <div class="divider"></div>
        <div class="label" style="margin:0">When you reach the hospital</div>
        <div class="fbrow"><button class="btn green" data-fb="1">${ico('check')} Bed was available</button>
          <button class="btn danger-ghost" data-fb="0">${ico('x')} No bed there</button></div>
        <button class="btn ghost block" id="cancel" style="margin-top:8px">Cancel reservation</button>
      </div></div>`;
  } else if (['escalated', 'rejected', 'expired'].includes(v.status)) {
    const why = { escalated: `${h.name} did not respond in time`, rejected: `${h.name} could not take the patient`, expired: 'The 20-minute hold ended' }[v.status];
    const nb = v.next_best;
    html = `<div class="rcard">${head(`${ico('alert')} Released`, 'red')}<div class="rbody">
        <div class="banner err">${ico('alert')}<div>${esc(why)}. The bed was released. Here are your next best options:</div></div></div></div>` +
      (nb && nb.results.length ? nb.results.map((x, i) => cardHtml(x, v.need, i + 1, i === 0)).join('') : `<div class="sec empty"><p class="muted">No other hospital has capacity. Call <b>108</b> / <b>112</b>.</p></div>`) +
      `<button class="btn ghost block" id="dismiss" style="width:calc(100% - 24px)">Start a new search</button>`;
  } else {
    const msg = { completed: 'Thanks. Marked as successful.', failed: 'Thanks. We flagged this hospital’s data as wrong.', cancelled: 'Reservation cancelled.' }[v.status] || v.status;
    html = `<div class="rcard">${head('Closed', 'blue')}<div class="rbody"><div class="banner ok">${ico('check')}<div>${esc(msg)}</div></div>
      <button class="btn block" id="dismiss" style="margin-top:12px">Start a new search</button></div></div>`;
  }
  el.innerHTML = html;
  bindCards(el, v.need);
  el.querySelectorAll('[data-fb]').forEach((b) => (b.onclick = () => send('feedback', { ok: b.dataset.fb === '1' })));
  const c = el.querySelector('#cancel'); if (c) c.onclick = () => send('cancel');
  const d = el.querySelector('#dismiss'); if (d) d.onclick = clearReservation;
  if (active && state.mapFor !== v.id) { // focus the map on the reserved hospital once
    state.mapFor = v.id; hospLayer.clearLayers(); pins = {};
    L.marker([h.lat, h.lng], { icon: L.divIcon({ className: '', html: '<div class="pin best"><span>+</span></div>', iconSize: [34, 42], iconAnchor: [17, 42] }) }).addTo(hospLayer);
    L.polyline([[state.lat, state.lng], [h.lat, h.lng]], { color: '#ef3b4a', weight: 4, dashArray: '2 9', lineCap: 'round' }).addTo(hospLayer);
    map.fitBounds([[state.lat, state.lng], [h.lat, h.lng]], { paddingTopLeft: [window.innerWidth > 860 ? 480 : 30, 80], paddingBottomRight: [60, 80], maxZoom: 15 });
  }
  if (active) {
    const total = v.expires_at - v.created_at;
    const tickFn = () => {
      const now = Date.now() + state.offset;
      const left = v.expires_at - now;
      el.querySelector('#hold').textContent = mmss(left);
      el.querySelector('#ringfg').style.strokeDashoffset = String(RING * (1 - Math.max(0, Math.min(1, left / total))));
      el.querySelector('#stat').innerHTML = v.status === 'confirmed'
        ? `${ico('shield')}<div><b>Hospital confirmed</b> and is expecting you. Head there now.</div>`
        : `${ico('bolt')}<div><b>Hospital notified.</b> Waiting for acknowledgement (${mmss(v.ack_deadline - now)}), then we redirect you if there is no reply.</div>`;
    };
    tickFn(); state.timer = setInterval(tickFn, 1000);
  }
}
async function send(action, body) {
  try {
    await api(`/api/reservations/${state.resv.id}/${action}`, { method: 'POST', headers: { 'x-token': state.resv.token }, body: JSON.stringify(body || {}) });
    await loadReservation();
  } catch (e) { toast(e.message, true); loadReservation(); }
}

/* ---------- real time ---------- */
const socket = io();
function watch() { if (state.resv) socket.emit('watch', { id: state.resv.id, token: state.resv.token }); }
socket.on('connect', watch);
socket.on('reservation:update', () => loadReservation());
let t;
socket.on('availability:changed', () => { // someone's counts changed: refresh the list shortly
  if (!state.lastSearch || state.active) return;
  clearTimeout(t); t = setTimeout(() => { if (!state.active) search(); }, 800);
});
setInterval(() => { if (state.resv) loadReservation(); }, 30000); // safety net if a socket event is missed
loadReservation();
