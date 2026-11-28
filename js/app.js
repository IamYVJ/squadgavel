/* Squadgavel app: PeerJS networking (host-authoritative), auction logic, and UI. */
(() => {
const PREFIX = 'squadgavel-';
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ';
const COLORS = ['#f5c451', '#22d3a0', '#ff5d73', '#6aa8ff', '#c084fc', '#fb923c', '#2dd4ee', '#a3e635', '#f472b6', '#94a3b8'];
const MAX_MEMBERS = 10;
const $app = document.getElementById('app');

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} }
};
let cid = store.get('sqgv-cid');
if (!cid) { cid = Math.random().toString(36).slice(2, 10) + Date.now().toString(36); store.set('sqgv-cid', cid); }
// Secret that proves a client owns its cid. The cid itself is public (it's in the broadcast state),
// so the host only accepts a join/rejoin for a cid together with the token it first registered.
let tok = store.get('sqgv-tok');
if (!tok) { tok = Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12) + Date.now().toString(36); store.set('sqgv-tok', tok); }
const toks = {};            // host only, never broadcast: cid -> token

let S = null;               // shared game state (host-authoritative)
let isHost = false;
let peer = null, hostConn = null;
const conns = new Map();    // host side: cid -> DataConnection
let ui = { busy: false, error: '', viewing: null, status: '', showHow: false, tab: 'squad' };
let joinTimer = null, retryTimer = null, retries = 0, leaving = false, gen = 0;
let tickHandle = null, tvMode = false, visitors = null;
const favs = new Set(store.get('sqgv-favs') || []);   // shortlisted player names (private, this device)
const pv = { q: '', role: 'all', sort: 'ovr', fav: false };

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const me = () => S && S.members.find(m => m.id === cid);
const memberById = id => S && S.members.find(m => m.id === id);
const genCode = () => Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

let toastEl = null, toastT = null;
function toast(msg) {
  if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'toast'; document.body.appendChild(toastEl); }
  toastEl.textContent = msg; toastEl.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

/* =========================================================
   Host: state + auction logic
   ========================================================= */
function poolPids() {
  const sel = POOLS.filter(p => S.settings.pools.includes(p.id));
  const set = new Set();
  sel.forEach(pl => PLAYERS.forEach(p => { if (pl.f(p)) set.add(p.id); }));
  return [...set];
}
const iplIndNeed = () => S.settings.ipl ? (S.settings.size - S.settings.os) * S.members.length : 0;
function lotCount(poolSize) {
  const need = S.settings.size * S.members.length;
  const mult = { quick: 1.7, standard: 2.6, full: 999 }[S.settings.lots] || 2.6;
  return Math.min(poolSize, Math.max(Math.ceil(need * mult), need + 4));
}

function commit() {
  if (isHost && S) {
    const a = S.auction;
    if (a && a.lot && !a.lot.paused && a.lot.state === 'bidding') a.lot.left = Math.max(0, a.lot.endsAt - Date.now());
    if (a && a.lot && a.lot.state === 'rtm') a.lot.left = Math.max(0, a.lot.rtmEnds - Date.now());
    S._t = Date.now();
    store.set('sqgv-host', { S, toks });
    conns.forEach(c => { if (c.open) { try { c.send({ t: 'state', s: S }); } catch {} } });
  }
  render();
}

const nextAmt = lot => lot.bid ? bidAfter(lot.bid) : PLAYERS[lot.pid].base;
// A bid may jump n increments above the next bid (the "+" button).
const ladderAmt = (lot, n) => { let a = nextAmt(lot); for (let i = 0; i < n; i++) a = bidAfter(a); return a; };
const onLadder = (lot, amt) => { for (let i = 0; i <= 30; i++) if (ladderAmt(lot, i) === amt) return true; return false; };
const bidCap = () => (S.settings.cap ? Math.round(S.settings.purse * S.settings.cap / 100) : Infinity);
const maxBid = m => Math.min(bidCap(), m.purse - Math.max(0, S.settings.size - m.squad.length - 1) * MIN_BASE);
// IPL format: at most S.settings.os overseas (non-Indian) players per squad.
const isOS = pid => PLAYERS[pid].cty !== 'IND';
const osFull = (m, pid) => !!S.settings.ipl && pid != null && isOS(pid) && m.squad.filter(x => isOS(x.pid)).length >= S.settings.os;
const canBid = (m, amt, pid) => m.squad.length < S.settings.size && amt <= maxBid(m) && !osFull(m, pid);

function checkQuick() {
  const lot = S.auction && S.auction.lot;
  if (!lot || lot.state !== 'bidding' || lot.paused) return;
  const amt = nextAmt(lot);
  const elig = S.members.filter(m => m.connected && !lot.passes.includes(m.id) && m.id !== lot.bidder && canBid(m, amt, lot.pid));
  if (!elig.length) lot.endsAt = Math.min(lot.endsAt, Date.now() + 1600);
}

function startAuction() {
  if (S.members.length < 2) return toast('Wait for at least one friend to join');
  const pool = poolPids();
  const need = S.settings.size * S.members.length;
  if (pool.length < need) return toast(`Pool too small: need ${need} players, only ${pool.length}`);
  const needInd = iplIndNeed(), haveInd = pool.filter(i => !isOS(i)).length;
  if (S.settings.ipl && haveInd < needInd) return toast(`IPL format needs ${needInd} Indian players in the pool, only ${haveInd}`);
  const order = buildOrder(pool);
  if (S.settings.preview) {
    S.members.forEach(m => { m.ready = false; });
    S.phase = 'preview'; S.preview = { order };
    return commit();
  }
  beginAuction(order);
}
function toggleReady(id) {
  const m = memberById(id);
  if (!m || !S || S.phase !== 'preview') return;
  m.ready = !m.ready;
  if (!checkReady()) commit();
}
function checkReady() {
  if (!S || S.phase !== 'preview') return false;
  const live = S.members.filter(m => m.connected);
  if (live.length < 2 || !live.every(m => m.ready)) return false;
  beginAuction(S.preview.order);
  return true;
}
/* Optional grouping of lots into sets (role / country / era), like an IPL auction's sets. */
const GROUPS = {
  role: { key: p => p.role, label: k => ROLE_NAME[k] + 's', order: ['BAT', 'WK', 'AR', 'BOWL'] },
  cty: { key: p => p.cty, label: k => CTY[k].name, order: Object.keys(CTY) },
  era: { key: p => p.era, label: k => k === 'L' ? 'Legends' : 'Current stars', order: ['L', 'C'] }
};
const grpOf = (p, mode = S && S.settings.group) => GROUPS[mode] ? GROUPS[mode].key(p) : null;
const grpRank = (p, mode = S && S.settings.group) => GROUPS[mode] ? GROUPS[mode].order.indexOf(grpOf(p, mode)) : 0;
// "Set: Batters 3 / 12": position of the current player within its set, then the set's size.
const setTag = p => {
  const g = GROUPS[S.settings.group]; if (!g) return '';
  const k = g.key(p), a = S.auction;
  const inSet = a.order.filter(i => g.key(PLAYERS[i]) === k);
  const pos = inSet.indexOf(a.order[a.idx]) + 1;
  return ` · Set: <b>${esc(g.label(k))}</b> ${pos} / ${inSet.length}`;
};
function buildOrder(pool) {
  let picked;
  if (S.settings.ipl) {
    // keep enough Indian players in the lots for everyone to fill their non-overseas slots
    const cnt = lotCount(pool.length), ind = shuffle(pool.filter(i => !isOS(i))), ovs = shuffle(pool.filter(isOS));
    const ovsTake = Math.min(ovs.length, S.settings.os * S.members.length + 4);
    picked = ind.slice(0, Math.max(0, cnt - ovsTake)).concat(ovs.slice(0, ovsTake));
  } else picked = shuffle(pool.slice()).slice(0, lotCount(pool.length));
  picked.sort((a, b) => PLAYERS[b].ovr - PLAYERS[a].ovr);
  const mode = S.settings.group, order = [];
  const sets = GROUPS[mode] ? GROUPS[mode].order.map(k => picked.filter(i => grpOf(PLAYERS[i], mode) === k)) : [picked];
  sets.forEach(set => {
    if (S.settings.shuffle) order.push(...shuffle(set.slice()));
    else for (let i = 0; i < set.length; i += 6) order.push(...shuffle(set.slice(i, i + 6)));
  });
  return order;
}
function beginAuction(order) {
  S.members.forEach(m => { m.purse = S.settings.purse; m.squad = []; m.rtmUsed = false; delete m.ready; });
  S.preview = null;
  S.phase = 'auction';
  S.auction = { order, idx: -1, lot: null, history: [] };
  startLot(0);
  commit();
}

function startLot(idx) {
  const a = S.auction;
  if (idx >= a.order.length || !S.members.some(m => canBid(m, MIN_BASE))) return endAuction();
  a.idx = idx;
  a.lot = { pid: a.order[idx], bid: 0, bidder: null, state: 'bidding', passes: [], paused: false, endsAt: Date.now() + S.settings.timer * 1000 + (idx === 0 ? 3000 : 0), left: 0, nextAt: 0 };
  ui.viewing = null;
  checkQuick();
}
function endAuction() { S.phase = 'results'; S.auction.lot = null; commit(); }

/* ---- RTM (Right to Match): after a sale, each other player may match the price once per auction ---- */
const RTM_MS = 5000;
const rtmCan = (m, lot) => !!m && !m.rtmUsed && m.id !== lot.bidder && canBid(m, lot.bid, lot.pid);
const rtmWaiting = lot => S.members.filter(m => m.connected && !lot.rtmSkips.includes(m.id) && rtmCan(m, lot));
function resolveLot() {
  const lot = S.auction.lot;
  if (lot.bidder && S.settings.rtm) {
    lot.state = 'rtm'; lot.rtmSkips = []; lot.rtmEnds = Date.now() + RTM_MS; lot.left = RTM_MS;
    if (rtmWaiting(lot).length) return commit();
  }
  finalizeSale();
}
function doRtm(id) {
  const lot = S && S.auction && S.auction.lot, m = memberById(id);
  if (!lot || lot.state !== 'rtm' || !rtmCan(m, lot) || lot.rtmSkips.includes(id)) return;
  m.rtmUsed = true; lot.bidder = id; lot.matched = true;
  finalizeSale();
}
function doRtmSkip(id) {
  const lot = S && S.auction && S.auction.lot;
  if (!lot || lot.state !== 'rtm' || lot.rtmSkips.includes(id)) return;
  lot.rtmSkips.push(id);
  if (!rtmWaiting(lot).length) finalizeSale(); else commit();
}
function finalizeSale() {
  const a = S.auction, lot = a.lot;
  if (lot.bidder) {
    const m = memberById(lot.bidder);
    m.purse -= lot.bid; m.squad.push({ pid: lot.pid, price: lot.bid });
    lot.state = 'sold';
    a.history.unshift({ pid: lot.pid, buyer: m.id, price: lot.bid, rtm: !!lot.matched });
  } else {
    lot.state = 'unsold';
    a.history.unshift({ pid: lot.pid, buyer: null, price: 0 });
  }
  lot.left = 0; lot.nextAt = Date.now() + (lot.matched ? 4500 : 3200);
  commit();
}

function hostTick() {
  if (!isHost || !S || S.phase !== 'auction' || !S.auction.lot) return;
  const lot = S.auction.lot, now = Date.now();
  if (lot.state === 'bidding' && !lot.paused && now >= lot.endsAt) resolveLot();
  else if (lot.state === 'rtm') { if (now >= lot.rtmEnds) finalizeSale(); }
  else if (lot.state !== 'bidding' && now >= lot.nextAt) { startLot(S.auction.idx + 1); if (S.phase === 'auction') commit(); }
}

function doBid(id, amt) {
  if (!S || S.phase !== 'auction') return;
  const lot = S.auction.lot, m = memberById(id);
  if (!lot || !m || lot.state !== 'bidding' || lot.paused) return;
  if (lot.bidder === id || lot.passes.includes(id) || !onLadder(lot, amt) || !canBid(m, amt, lot.pid)) return;
  lot.bid = amt; lot.bidder = id;
  lot.endsAt = Date.now() + S.settings.timer * 1000;
  checkQuick(); commit();
}
function doPass(id) {
  const lot = S && S.auction && S.auction.lot;
  if (!lot || lot.state !== 'bidding' || lot.paused || lot.bidder === id) return;
  const i = lot.passes.indexOf(id);
  if (i >= 0) lot.passes.splice(i, 1); // clicking Pass again un-passes; the timer is left untouched
  else { lot.passes.push(id); checkQuick(); }
  commit();
}

/* ---- host connection handling ---- */
function onHostData(conn, d) {
  if (!d || !S) return;
  if (d.t === 'watch') {
    if (!conn.tvKey) { conn.tvKey = 'tv-' + Math.random().toString(36).slice(2); conns.set(conn.tvKey, conn); }
    commit(); return;
  }
  if (d.t === 'join') {
    // cid ends up unescaped in data-id attributes on every client, so only accept plain ids
    if (typeof d.cid !== 'string' || !/^[a-z0-9]{4,40}$/.test(d.cid)) { conn.send({ t: 'err', msg: 'Invalid player id. Clear site data and retry.' }); setTimeout(() => conn.close(), 300); return; }
    if (typeof d.tok !== 'string' || !/^[a-z0-9]{8,64}$/.test(d.tok)) { conn.send({ t: 'err', msg: 'Invalid player token. Reload the page and retry.' }); setTimeout(() => conn.close(), 300); return; }
    if (toks[d.cid] && toks[d.cid] !== d.tok) { conn.send({ t: 'err', msg: 'That player is already in this room on another device.' }); setTimeout(() => conn.close(), 300); return; }
    let m = memberById(d.cid);
    if (!m) {
      if (S.phase !== 'lobby') { conn.send({ t: 'err', msg: 'This auction has already started.' }); setTimeout(() => conn.close(), 300); return; }
      if (S.members.length >= MAX_MEMBERS) { conn.send({ t: 'err', msg: 'Room is full.' }); setTimeout(() => conn.close(), 300); return; }
      let name = String(d.name || 'Player').trim().slice(0, 16) || 'Player', n = name, i = 2;
      while (S.members.some(x => x.name.toLowerCase() === n.toLowerCase())) n = name + ' ' + i++;
      const used = new Set(S.members.map(x => x.color));
      const color = COLORS.findIndex((_, k) => !used.has(k));
      m = { id: d.cid, name: n, connected: true, host: false, color: color < 0 ? S.members.length % COLORS.length : color, purse: 0, squad: [] };
      S.members.push(m);
    } else m.connected = true;
    toks[d.cid] = d.tok;
    const old = conns.get(d.cid);
    if (old && old !== conn) { old.__replaced = true; try { old.close(); } catch {} }
    conns.set(d.cid, conn); conn.cid = d.cid;
    commit(); checkQuick(); return;
  }
  if (!conn.cid) return;
  if (d.t === 'bid') doBid(conn.cid, d.amt);
  else if (d.t === 'pass') doPass(conn.cid);
  else if (d.t === 'rtm') doRtm(conn.cid);
  else if (d.t === 'rtmskip') doRtmSkip(conn.cid);
  else if (d.t === 'ready') toggleReady(conn.cid);
}
function onHostClose(conn) {
  if (conn.tvKey) { conns.delete(conn.tvKey); return; }
  if (conn.__replaced || !conn.cid || conns.get(conn.cid) !== conn || !S) return;
  conns.delete(conn.cid);
  const m = memberById(conn.cid);
  if (!m) return;
  if (S.phase === 'lobby') S.members = S.members.filter(x => x.id !== conn.cid);
  else { m.connected = false; checkQuick(); if (checkReady()) return; }
  commit();
}

function openHostPeer(code, restored, attempt = 0) {
  setBusy('Opening room…');
  peer = new Peer(PREFIX + code);
  peer.on('open', () => {
    isHost = true;
    S = restored || newState(code);
    if (!restored) Object.keys(toks).forEach(k => delete toks[k]);
    toks[cid] = tok;
    store.set('sqgv-session', { code, host: true });
    ui.busy = false; ui.error = '';
    startTick(); commit();
  });
  peer.on('connection', conn => {
    conn.on('data', d => onHostData(conn, d));
    conn.on('close', () => onHostClose(conn));
    conn.on('error', () => onHostClose(conn));
  });
  peer.on('disconnected', () => { try { peer.reconnect(); } catch {} });
  peer.on('error', e => {
    if (e.type === 'unavailable-id') {
      peer.destroy();
      if (!restored) return openHostPeer(genCode(), null);
      if (attempt < 8) { setBusy('Reclaiming room…'); return void setTimeout(() => openHostPeer(code, restored, attempt + 1), 2500); }
      S = null; setError('Could not reclaim that room. It may still be active elsewhere.');
    } else if (e.type !== 'peer-unavailable') {
      console.warn('peer error', e);
      if (!S) setError('Network error: ' + e.type);
    }
  });
}
function newState(code) {
  return {
    code, phase: 'lobby', _t: Date.now(),
    settings: { pools: ['all'], purse: 10000, size: 13, timer: 12, lots: 'standard', format: 'all', cap: 25, preview: false, group: 'none', shuffle: false, live: false, ipl: false, os: 4, tourney: false, rtm: false },
    members: [{ id: cid, name: ui.name, connected: true, host: true, color: 0, purse: 0, squad: [] }],
    auction: null
  };
}

/* =========================================================
   Client connection
   ========================================================= */
function joinRoom(code, name, tv = false) {
  code = code.toUpperCase();
  tvMode = tv;
  leaving = false;
  const g = ++gen;
  setBusy('Connecting…');
  if (peer) { try { peer.destroy(); } catch {} }
  clearTimeout(joinTimer);
  peer = new Peer();
  joinTimer = setTimeout(() => { if (!S) { teardown(); setError('Room not found. Check the code and try again.'); } }, 12000);
  peer.on('open', () => {
    const conn = peer.connect(PREFIX + code, { reliable: true });
    hostConn = conn;
    conn.on('open', () => {
      if (tv) conn.send({ t: 'watch' });
      else { conn.send({ t: 'join', cid, tok, name }); store.set('sqgv-session', { code, host: false, name }); }
    });
    conn.on('data', d => {
      if (g !== gen) return;
      if (d.t === 'state') {
        clearTimeout(joinTimer); retries = 0;
        const first = !S;
        S = d.s; S._t = Date.now(); isHost = false; ui.busy = false; ui.error = ''; ui.status = '';
        if (first) startTick();
        render();
      } else if (d.t === 'err') {
        clearTimeout(joinTimer); leaving = true; teardown(); setError(d.msg);
      } else if (d.t === 'closed') {
        leaving = true; teardown(); store.del('sqgv-session'); setError('The host closed the room.');
      }
    });
    conn.on('close', () => { if (g === gen) handleClientDrop(code, name); });
    conn.on('error', () => { if (g === gen) handleClientDrop(code, name); });
  });
  peer.on('error', e => {
    if (g !== gen) return;
    if (e.type === 'peer-unavailable') {
      if (S) return handleClientDrop(code, name);
      clearTimeout(joinTimer); teardown(); setError('Room not found. Check the code and try again.');
    } else if (e.type === 'network' || e.type === 'disconnected' || e.type === 'server-error' || e.type === 'socket-error') {
      if (S) handleClientDrop(code, name); else { clearTimeout(joinTimer); teardown(); setError('Could not reach the matchmaking server.'); }
    }
  });
}
function handleClientDrop(code, name) {
  if (leaving || !S) return;
  if (retries++ > 40) { teardown(); setError('Lost connection to the host.'); return; }
  ui.status = 'Reconnecting…'; render();
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { if (!leaving) joinRoom(code, name, tvMode); }, 2000);
  // keep S so the UI stays visible while we retry; joinRoom() resets busy flag
  ui.busy = false;
}

function send(msg) { if (hostConn && hostConn.open) hostConn.send(msg); }

function teardown() {
  clearInterval(tickHandle); tickHandle = null; releaseAwake();
  clearTimeout(retryTimer); clearTimeout(joinTimer);
  if (peer) { try { peer.destroy(); } catch {} }
  peer = null; hostConn = null; conns.clear(); S = null; isHost = false; tvMode = false; ui.busy = false; ui.status = '';
}
function setBusy(msg) { ui.busy = msg; ui.error = ''; render(); }
function setError(msg) { ui.busy = false; ui.error = msg; render(); }
function leave() {
  leaving = true;
  if (isHost) { conns.forEach(c => { try { c.send({ t: 'closed' }); } catch {} }); store.del('sqgv-host'); }
  store.del('sqgv-session');
  teardown(); ui.error = ''; render();
}

/* Keep the screen awake while in a room: a sleeping host tab stops the auction clock, and a sleeping guest drops off. */
let wakeLock = null;
async function keepAwake() {
  if (!S || !navigator.wakeLock || document.visibilityState !== 'visible' || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { wakeLock = null; }
}
function releaseAwake() { if (wakeLock) { try { wakeLock.release(); } catch {} wakeLock = null; } }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });

function startTick() {
  keepAwake();
  clearInterval(tickHandle);
  tickHandle = setInterval(() => { hostTick(); updateTimer(); }, 150);
}

/* =========================================================
   Actions
   ========================================================= */
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function act(a, el) {
  const d = el ? el.dataset : {};
  switch (a) {
    case 'host': {
      const name = readName(); if (!name) return;
      ui.name = name; store.set('sqgv-name', name);
      store.del('sqgv-host'); openHostPeer(genCode(), null); break;
    }
    case 'join': {
      const name = readName(); if (!name) return;
      const code = (document.getElementById('code').value || '').trim().toUpperCase();
      if (code.length !== 4) return setError('Enter the 4-letter room code.');
      ui.code = code; ui.name = name; store.set('sqgv-name', name); joinRoom(code, name); break;
    }
    case 'watch': {
      const code = (document.getElementById('code').value || '').trim().toUpperCase();
      if (code.length !== 4) return setError('Enter the 4-letter room code to watch.');
      ui.code = code; joinRoom(code, '', true); break;
    }
    case 'rejoin': { const s = store.get('sqgv-session'); if (s) joinRoom(s.code, s.name || ui.name); break; }
    case 'resume': {
      const h = store.get('sqgv-host'); if (!h) return;
      const saved = h.S; Object.assign(toks, h.toks || {});
      saved.members.forEach(m => { m.connected = m.id === cid; });
      const lot = saved.auction && saved.auction.lot;
      // The saved time left can be stale (it's only saved on state changes), so restart the lot's timer in full.
      if (lot && lot.state === 'bidding') { lot.paused = true; lot.left = saved.settings.timer * 1000; }
      else if (lot) lot.nextAt = Date.now() + 2000;
      ui.name = (saved.members.find(m => m.id === cid) || {}).name || ui.name;
      openHostPeer(saved.code, saved);
      break;
    }
    case 'leave': if (confirm(isHost ? 'Close the room for everyone?' : 'Leave this room?')) leave(); break;
    case 'dismiss': ui.error = ''; render(); break;
    case 'how': ui.showHow = !ui.showHow; render(); break;
    case 'copy': copyText(d.v, d.m || 'Copied'); break;

    /* lobby settings (host) */
    case 'pool': {
      const ps = S.settings.pools, i = ps.indexOf(d.id);
      if (i >= 0) { if (ps.length > 1) ps.splice(i, 1); } else ps.push(d.id);
      commit(); break;
    }
    case 'purse': S.settings.purse = +d.v; commit(); break;
    case 'size': S.settings.size = clamp(S.settings.size + +d.d, 11, 16); commit(); break;
    case 'timer': S.settings.timer = +d.v; commit(); break;
    case 'lots': S.settings.lots = d.v; commit(); break;
    case 'cap': S.settings.cap = +d.v; commit(); break;
    case 'format': S.settings.format = d.v; commit(); break;
    case 'live': S.settings.live = d.v === '1'; commit(); break;
    case 'shuffle': S.settings.shuffle = d.v === '1'; commit(); break;
    case 'group': S.settings.group = d.v; commit(); break;
    case 'rtmopt': S.settings.rtm = d.v === '1'; commit(); break;
    case 'tourney': S.settings.tourney = d.v === '1'; commit(); break;
    case 'ipl': S.settings.ipl = d.v === '1'; S.settings.os = S.settings.os || 4; commit(); break;
    case 'os': S.settings.os = clamp(+d.v, 4, 6); commit(); break;
    case 'preview': S.settings.preview = d.v === '1'; commit(); break;
    case 'ready': if (isHost) toggleReady(cid); else send({ t: 'ready' }); break;
    case 'go': if (isHost && S.phase === 'preview') beginAuction(S.preview.order); break;
    case 'fav': {
      if (favs.has(d.n)) favs.delete(d.n); else favs.add(d.n);
      store.set('sqgv-favs', [...favs]); render(); break;
    }
    case 'pvq': break;
    case 'pvf': pv[d.k] = d.k === 'fav' ? !pv.fav : d.v; render(); break;
    case 'kick': {
      const c = conns.get(d.id); if (c) { c.send({ t: 'err', msg: 'You were removed by the host.' }); setTimeout(() => c.close(), 200); }
      S.members = S.members.filter(m => m.id !== d.id); conns.delete(d.id); commit(); break;
    }
    case 'start': startAuction(); break;

    /* auction */
    case 'bid': {
      const lot = S.auction.lot; if (!lot) return;
      const amt = ladderAmt(lot, ui.extra || 0);
      if (isHost) doBid(cid, amt); else send({ t: 'bid', amt });
      break;
    }
    case 'raise': {
      const lot = S.auction.lot, mm = me(); if (!lot || lot.state !== 'bidding') return;
      const n = clamp((ui.extra || 0) + +d.d, 0, 30);
      if (+d.d > 0 && mm && !canBid(mm, ladderAmt(lot, n), lot.pid)) return toast('Bid cap or purse limit reached');
      ui.extra = n; ui.want = n ? ladderAmt(lot, n) : 0; render(); break;
    }
    case 'pass': if (isHost) doPass(cid); else send({ t: 'pass' }); break;
    case 'rtm': if (isHost) doRtm(cid); else send({ t: 'rtm' }); break;
    case 'rtmskip': if (isHost) doRtmSkip(cid); else send({ t: 'rtmskip' }); break;
    case 'pause': {
      const lot = S.auction.lot; if (!lot || lot.state !== 'bidding') return;
      if (lot.paused) { lot.paused = false; lot.endsAt = Date.now() + lot.left; }
      else { lot.left = Math.max(0, lot.endsAt - Date.now()); lot.paused = true; }
      commit(); break;
    }
    case 'skip': {
      const lot = S.auction.lot; if (!lot || lot.state !== 'bidding') return;
      lot.bid = 0; lot.bidder = null; lot.paused = false; resolveLot(); break;
    }
    case 'end': if (confirm('End the auction now and go to results?')) endAuction(); break;
    case 'view': ui.viewing = ui.viewing === d.id ? null : d.id; render(); break;
    case 'tab': ui.tab = d.v; render(); break;
    case 'again': {
      S.phase = 'lobby'; S.auction = null; S.preview = null;
      S.members = S.members.filter(m => m.host || m.connected);
      S.members.forEach(m => { m.squad = []; m.purse = 0; delete m.ready; }); commit(); break;
    }
  }
}
function readName() {
  const el = document.getElementById('name'); const v = (el.value || '').trim().slice(0, 16);
  if (!v) { setError('Pick a name first.'); return null; }
  return v;
}
function copyText(text, msg) {
  const done = () => toast(msg);
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => prompt('Copy this:', text));
  else prompt('Copy this:', text);
}
$app.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (el && !el.disabled) act(el.dataset.act, el);
});
$app.addEventListener('input', e => { if (e.target.id === 'pq') { pv.q = e.target.value; render(); } });
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.id === 'code') act('join');
  else if (e.key === 'Enter' && e.target.id === 'name') act(document.getElementById('code').value ? 'join' : 'host');
});

/* =========================================================
   Rendering
   ========================================================= */
function lotLeft() {
  const lot = S && S.auction && S.auction.lot;
  if (!lot || (lot.state !== 'bidding' && lot.state !== 'rtm')) return 0;
  if (lot.paused) return lot.left;
  return Math.max(0, lot.left - (Date.now() - S._t));
}
function updateTimer() {
  const f = document.getElementById('tfill'), t = document.getElementById('ttext');
  if (!f || !S || !S.auction || !S.auction.lot) return;
  const left = lotLeft(), total = S.auction.lot.state === 'rtm' ? RTM_MS : S.settings.timer * 1000;
  f.style.width = clamp(left / total * 100, 0, 100) + '%';
  t.textContent = S.auction.lot.paused ? 'PAUSED' : Math.ceil(left / 1000) + 's';
  f.parentElement.classList.toggle('urgent', left < 4000 && !S.auction.lot.paused && S.auction.lot.state === 'bidding');
}

const avatar = (m, cls = '') => `<span class="av ${cls}" style="--c:${COLORS[m.color % COLORS.length]}">${esc(m.name.charAt(0).toUpperCase())}</span>`;
const logo = `<svg class="logo" viewBox="0 0 64 64" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6"><g transform="rotate(-35 32 32)"><rect x="14" y="10" width="30" height="16"/><path d="M29 26v30M35 26v30"/></g><path d="M10 58h44"/></svg>`;
const ctyTag = p => `<span class="tag cty" style="--h:${CTY[p.cty].hue}">${p.cty}</span>`;
const roleTag = p => `<span class="tag role r-${p.role}">${ROLE_NAME[p.role]}</span>`;

function render() {
  const fmt = (S && S.settings && S.settings.format) || 'all';
  if (fmt !== CUR_FORMAT) applyFormat(fmt);
  document.body.classList.toggle('tv', !!(tvMode && S));
  if (!S) $app.innerHTML = viewLanding();
  else if (tvMode) $app.innerHTML = viewTV();
  else if (S.phase === 'lobby') $app.innerHTML = viewLobby();
  else if (S.phase === 'preview') {
    const ae = document.activeElement, keep = ae && ae.id === 'pq' ? [ae.selectionStart, ae.selectionEnd] : null;
    $app.innerHTML = viewPreview();
    if (keep) { const q = document.getElementById('pq'); q.focus(); try { q.setSelectionRange(keep[0], keep[1]); } catch {} }
  }
  else if (S.phase === 'auction') $app.innerHTML = viewAuction();
  else $app.innerHTML = viewResults();
  if (S && !tvMode) $app.insertAdjacentHTML('beforeend', `<footer class="roomfoot" data-act="copy" data-v="${esc(S.code)}" data-m="Code copied" title="Copy room code">Room <b>${esc(S.code)}</b></footer>`);
  updateTimer();
}

function viewLanding() {
  const sess = store.get('sqgv-session'), hosted = store.get('sqgv-host');
  const qroom = (new URLSearchParams(location.search).get('room') || '').toUpperCase().slice(0, 4);
  const nameVal = ui.name || store.get('sqgv-name') || '';
  const busy = ui.busy;
  return `
  <main class="landing">
    <div class="hero">
      ${logo}
      <h1>Squad<span>gavel</span></h1>
      <p class="tag-line">Host a cricket auction. Bid against your friends. Build the best XI.</p>
    </div>
    <section class="card entry">
      ${ui.error ? `<div class="alert" data-act="dismiss">${esc(ui.error)}</div>` : ''}
      <label class="lbl" for="name">Your name</label>
      <input id="name" maxlength="16" autocomplete="off" placeholder="e.g. Chintu" value="${esc(nameVal)}" ${busy ? 'disabled' : ''}>
      <button class="btn primary big" data-act="host" ${busy ? 'disabled' : ''}>${busy || 'Host a room'}</button>
      <div class="or"><span>or join a friend</span></div>
      <div class="row">
        <input id="code" class="code-in" maxlength="4" autocomplete="off" placeholder="CODE" value="${esc(ui.code || qroom)}" ${busy ? 'disabled' : ''} oninput="this.value=this.value.toUpperCase()">
        <button class="btn" data-act="join" ${busy ? 'disabled' : ''}>Join</button>
      </div>
      <button class="btn ghost wide" data-act="watch" ${busy ? 'disabled' : ''}>Watch on TV · enter code above</button>
      ${sess && !sess.host ? `<button class="btn ghost wide" data-act="rejoin">Rejoin room ${esc(sess.code)}</button>` : ''}
      ${hosted ? `<button class="btn ghost wide" data-act="resume">Resume your room ${esc(hosted.S.code)}</button>` : ''}
    </section>
    <button class="linkbtn" data-act="how">${ui.showHow ? 'Hide' : 'How it works'}</button>
    ${ui.showHow ? `
    <section class="card how">
      <ol>
        <li><b>Host</b> creates a room and shares the 4-letter code.</li>
        <li>Pick a <b>player pool</b> (India All-Time, SENA, World Greats…), purse and squad size.</li>
        <li>Players go under the hammer one by one. <b>Outbid</b> your friends, or <b>pass</b>.</li>
        <li>When the dust settles, our algorithm picks each squad's <b>Best XI</b> and crowns a champion.</li>
      </ol>
    </section>` : ''}
    <footer>Peer-to-peer · no accounts · no servers of ours${visitors != null ? `<br><span class="visitors"><b>${visitors}</b> visitors</span>` : ''}</footer>
  </main>`;
}

function topbar() {
  const m = me();
  return `<header class="top">
    <div class="brand">${logo}<span>Squad<b>gavel</b></span></div>
    <div class="room" data-act="copy" data-v="${esc(S.code)}" data-m="Code copied" title="Copy room code">ROOM <b>${esc(S.code)}</b></div>
    <div class="who">${m ? avatar(m) : ''}<button class="btn ghost sm" data-act="leave">${isHost ? 'Close' : 'Leave'}</button></div>
  </header>${ui.status ? `<div class="banner">${esc(ui.status)}</div>` : ''}`;
}

function chips(items, cur, act, key = 'v') {
  return items.map(([v, label]) => `<button class="chip ${String(cur) === String(v) ? 'on' : ''}" data-act="${act}" data-${key}="${v}" ${isHost ? '' : 'disabled'}>${label}</button>`).join('');
}

function viewLobby() {
  const st = S.settings, pool = poolPids(), need = st.size * S.members.length;
  const indOk = !st.ipl || pool.filter(i => !isOS(i)).length >= iplIndNeed();
  const ok = pool.length >= need && S.members.length >= 2 && indOk;
  const link = location.origin + location.pathname + '?room=' + S.code;
  const top = pool.map(i => PLAYERS[i]).sort((a, b) => b.ovr - a.ovr).slice(0, 10);
  return `${topbar()}
  <main class="lobby">
    <section class="card share">
      <div class="lbl">Room code</div>
      <div class="bigcode" data-act="copy" data-v="${esc(S.code)}" data-m="Code copied">${esc(S.code)}</div>
      <div class="row center">
        <button class="btn sm" data-act="copy" data-v="${esc(link)}" data-m="Invite link copied">Copy invite link</button>
        <button class="btn sm" data-act="copy" data-v="${esc(link + '&tv=1')}" data-m="TV link copied">Copy TV link</button>
      </div>
      <h3>Players <small>${S.members.length}/${MAX_MEMBERS}</small></h3>
      <ul class="plist">
        ${S.members.map(m => `<li>${avatar(m)}<span class="nm">${esc(m.name)}${m.id === cid ? ' <em>(you)</em>' : ''}</span>${m.host ? '<span class="pill">HOST</span>' : (isHost ? `<button class="x" title="Remove" data-act="kick" data-id="${m.id}">✕</button>` : '')}</li>`).join('')}
      </ul>
      ${S.members.length < 2 ? '<p class="muted">Share the code with friends — they join from this page.</p>' : ''}
      ${isHost ? '<p class="muted">Keep this tab open and in front while hosting: the auction clock runs here.</p>' : ''}
    </section>
    <section class="card setup">
      <h2>${isHost ? 'Auction setup' : 'Auction setup <small>(host controls this)</small>'}</h2>
      <div class="lbl">Format <small>(re-rates every player and changes how teams are scored)</small></div>
      <div class="chips">${chips(Object.entries(FORMATS).map(([k, v]) => [k, v.label]), st.format || 'all', 'format')}</div>
      <div class="muted fdesc">${FORMATS[st.format || 'all'].desc}</div>
      <div class="lbl">Player pool <small>(combine as many as you like)</small></div>
      <div class="pools">
        ${POOLS.map(pl => `<button class="pool ${st.pools.includes(pl.id) ? 'on' : ''}" data-act="pool" data-id="${pl.id}" ${isHost ? '' : 'disabled'}>
          <span class="pn">${pl.name}</span><span class="pc">${pl.count}</span><span class="pd">${pl.desc}</span></button>`).join('')}
      </div>
      <div class="poolinfo ${pool.length >= need ? '' : 'bad'}">
        <b>${pool.length}</b> players in pool · need at least <b>${need}</b> (${st.size} × ${S.members.length})
        <div class="top-names">${top.map(p => `<span title="${p.ovr} OVR">${esc(p.name)}</span>`).join('')}</div>
      </div>
      <div class="grid2">
        <div><div class="lbl">Purse per player</div><div class="chips">${chips([[5000, '₹50 Cr'], [7500, '₹75 Cr'], [10000, '₹100 Cr'], [15000, '₹150 Cr']], st.purse, 'purse')}</div></div>
        <div><div class="lbl">Squad size</div>
          <div class="stepper"><button data-act="size" data-d="-1" ${isHost ? '' : 'disabled'}>−</button><b>${st.size}</b><button data-act="size" data-d="1" ${isHost ? '' : 'disabled'}>+</button></div></div>
        <div><div class="lbl">Bid timer</div><div class="chips">${chips([[8, '8s'], [12, '12s'], [20, '20s'], [30, '30s']], st.timer, 'timer')}</div></div>
        <div><div class="lbl">Max bid per player</div><div class="chips">${chips([[0, 'No cap'], [10, '10%'], [25, '25%'], [50, '50%']], st.cap || 0, 'cap')}</div>
          <div class="muted fdesc">${st.cap ? 'Capped at ' + fmtMoney(Math.round(st.purse * st.cap / 100)) + ' of the purse' : 'Bids limited only by purse'}</div></div>
        <div><div class="lbl">Player preview</div><div class="chips">${chips([[0, 'Off'], [1, 'On']], st.preview ? 1 : 0, 'preview')}</div>
          <div class="muted fdesc">${st.preview ? 'Everyone browses every player, shortlists favourites, then readies up' : 'Jump straight into bidding'}</div></div>
        <div><div class="lbl">Group players into sets</div><div class="chips">${chips([['none', 'Off'], ['role', 'Role'], ['cty', 'Country'], ['era', 'Legend / Current']], st.group || 'none', 'group')}</div>
          <div class="muted fdesc">${{ none: 'Players come up in mixed order, best tiers first', role: 'Batters, then keepers, all-rounders, bowlers', cty: 'One country at a time', era: 'Legends first, then current stars' }[st.group || 'none']}</div></div>
        <div><div class="lbl">Lot order</div><div class="chips">${chips([[0, 'Best first'], [1, 'Shuffled']], st.shuffle ? 1 : 0, 'shuffle')}</div>
          <div class="muted fdesc">${st.shuffle ? 'Fully random order' : 'Top-rated tiers first, mixed within each tier'}${st.group && st.group !== 'none' ? ' · applied within each set' : ''}</div></div>
        <div><div class="lbl">Live team score</div><div class="chips">${chips([[0, 'Hidden'], [1, 'Show']], st.live ? 1 : 0, 'live')}</div>
          <div class="muted fdesc">${st.live ? 'Each player sees their own squad rating as they build it (private)' : 'Ratings are revealed only at the end'}</div></div>
        <div><div class="lbl">IPL format</div><div class="chips">${chips([[0, 'Off'], [1, 'On']], st.ipl ? 1 : 0, 'ipl')}</div>
          ${st.ipl ? `<div class="lbl sublbl">Max overseas per squad</div><div class="chips">${chips([[4, '4'], [5, '5'], [6, '6']], st.os, 'os')}</div>` : ''}
          <div class="muted fdesc">${st.ipl ? `Up to ${st.os} overseas players per squad, the other ${st.size - st.os}+ must be Indian` : 'No limit on overseas players'}</div></div>
        <div><div class="lbl">Right to Match (RTM)</div><div class="chips">${chips([[0, 'Off'], [1, 'On']], st.rtm ? 1 : 0, 'rtmopt')}</div>
          <div class="muted fdesc">${st.rtm ? 'After each sale, every other player gets one RTM per auction: match the price within 5s and take the player' : 'Sold means sold'}</div></div>
        <div><div class="lbl">Tournament at the end</div><div class="chips">${chips([[0, 'Off'], [1, 'On']], st.tourney ? 1 : 0, 'tourney')}</div>
          <div class="muted fdesc">${st.tourney ? (S.members.length > 5 ? 'Round robin between every pair, then semi-finals (top 4) and a final' : 'Round robin between every pair, then a final (top 2)') : 'Just the ratings table'}</div></div>
        <div><div class="lbl">Auction length</div><div class="chips">${chips([['quick', 'Quick'], ['standard', 'Standard'], ['full', 'Full pool']], st.lots, 'lots')}</div></div>
      </div>
      ${isHost
        ? `<button class="btn primary big" data-act="start" ${ok ? '' : 'disabled'}>${S.members.length < 2 ? 'Waiting for friends…' : pool.length < need ? 'Pool too small' : !indOk ? 'Not enough Indian players' : st.preview ? 'Open player preview' : 'Start the auction'}</button>`
        : '<div class="waiting"><span class="dots"><i></i><i></i><i></i></span> Waiting for the host to start…</div>'}
    </section>
  </main>`;
}

function viewPreview() {
  const m = me(), order = S.preview.order, q = pv.q.trim().toLowerCase();
  const key = { ovr: p => -p.ovr, bat: p => -p.bat, bowl: p => -p.bowl, base: p => -p.base, name: p => p.name }[pv.sort] || (p => -p.ovr);
  let list = order.map(i => PLAYERS[i]);
  const total = list.length, nfav = list.filter(p => favs.has(p.name)).length;
  if (q) list = list.filter(p => p.name.toLowerCase().includes(q) || CTY[p.cty].name.toLowerCase().includes(q) || p.cty.toLowerCase() === q);
  if (pv.role !== 'all') list = list.filter(p => p.role === pv.role);
  if (pv.fav) list = list.filter(p => favs.has(p.name));
  list.sort((a, b) => grpRank(a) - grpRank(b) || (() => { const x = key(a), y = key(b); return x < y ? -1 : x > y ? 1 : b.ovr - a.ovr; })());
  const gm = GROUPS[S.settings.group];
  const grpHead = (p, prev) => !gm || (prev && gm.key(prev) === gm.key(p)) ? '' : `<div class="pvgrp">${esc(gm.label(gm.key(p)))} <small>${list.filter(x => gm.key(x) === gm.key(p)).length}</small></div>`;
  const chip = (k, v, label, on) => `<button class="chip ${on ? 'on' : ''}" data-act="pvf" data-k="${k}" data-v="${v}">${label}</button>`;
  const live = S.members.filter(m => m.connected), rd = live.filter(m => m.ready).length;
  return `${topbar()}
  <main class="preview">
    <div class="pvhead">
      <div><div class="lbl">Player preview</div><h2>The pool <small>${total} players · ${FORMATS[S.settings.format || 'all'].label}</small></h2>
        <div class="muted">Study the stats and ☆ shortlist your targets. Shortlists are private to you. The auction starts when everyone is ready.</div></div>
    </div>
    <div class="pvtools">
      <input id="pq" class="pvq" type="search" placeholder="Search player or country" value="${esc(pv.q)}" autocomplete="off" data-act="pvq">
      <div class="chips">${[['all', 'All'], ['BAT', 'Batters'], ['BOWL', 'Bowlers'], ['AR', 'All-rounders'], ['WK', 'Keepers']].map(([v, l]) => chip('role', v, l, pv.role === v)).join('')}</div>
      <div class="chips"><span class="lbl inl">Sort</span>${[['ovr', 'OVR'], ['bat', 'Bat'], ['bowl', 'Bowl'], ['base', 'Base'], ['name', 'A–Z']].map(([v, l]) => chip('sort', v, l, pv.sort === v)).join('')}
        ${chip('fav', 1, `★ Shortlist (${nfav})`, pv.fav)}</div>
    </div>
    <div class="pvtable">
      <div class="pvrow hd"><span>Player</span><span>OVR</span><span>Bat</span><span>Bowl</span><span>Base</span><span></span></div>
      ${list.map((p, i) => grpHead(p, list[i - 1]) + `<div class="pvrow ${favs.has(p.name) ? 'fav' : ''}">
        <span class="pn"><b>${esc(p.name)}</b><span class="tags">${ctyTag(p)}${roleTag(p)}<span class="tag era">${p.era === 'L' ? 'Legend' : 'Active'}</span></span></span>
        <span class="n o">${p.ovr}</span><span class="n"><i class="meter bat"><i style="width:${p.bat}%"></i></i>${p.bat}</span><span class="n"><i class="meter bowl"><i style="width:${p.bowl}%"></i></i>${p.bowl}</span>
        <span class="n b">${fmtMoney(p.base)}</span>
        <button class="star ${favs.has(p.name) ? 'on' : ''}" data-act="fav" data-n="${esc(p.name)}" title="Shortlist" aria-label="Shortlist ${esc(p.name)}">${favs.has(p.name) ? '★' : '☆'}</button></div>`).join('')
        || '<div class="pvempty muted">No players match.</div>'}
    </div>
    <div class="pvbar">
      <div class="pvwho">${S.members.map(x => `<span class="${x.ready ? 'ok' : ''} ${x.connected ? '' : 'off'}" title="${esc(x.name)}">${avatar(x)}<em>${x.ready ? '✓' : '…'}</em></span>`).join('')}<small>${rd}/${live.length} ready</small></div>
      <div class="row">
        ${m ? `<button class="btn ${m.ready ? '' : 'primary'}" data-act="ready">${m.ready ? 'Not ready' : "I'm ready"}</button>` : ''}
        ${isHost ? '<button class="btn" data-act="go">Start now</button>' : ''}
      </div>
    </div>
  </main>`;
}

const can_ = (m, lot) => lot.state === 'bidding' && !lot.paused && lot.bidder !== m.id && !lot.passes.includes(m.id) && m.squad.length < S.settings.size;
function viewAuction() {
  const a = S.auction, lot = a.lot, p = PLAYERS[lot.pid], m = me();
  const leader = lot.bidder ? memberById(lot.bidder) : null;
  const rk = lot.pid + ':' + lot.bid;
  if (ui.rk !== rk) {
    // New lot: start from the next bid. Same lot but someone else bid: keep the amount I dialled in
    // (ui.want) as long as it's still above the next bid, instead of snapping back.
    const sameLot = ui.rk && ui.rk.split(':')[0] === String(lot.pid);
    ui.rk = rk; ui.extra = 0;
    if (!sameLot) ui.want = 0;
    else if (ui.want) {
      while (ui.extra < 30 && ladderAmt(lot, ui.extra) < ui.want) ui.extra++;
      if (ladderAmt(lot, ui.extra) < ui.want) { ui.extra = 0; ui.want = 0; }
    }
  }
  if (m) while (ui.extra > 0 && !canBid(m, ladderAmt(lot, ui.extra), lot.pid)) ui.extra--;
  const amt = ladderAmt(lot, ui.extra || 0);
  const canRaise = !!m && can_(m, lot) && canBid(m, ladderAmt(lot, (ui.extra || 0) + 1), lot.pid);
  let btnLabel = `Bid ${fmtMoney(amt)}`, can = true, why = '';
  if (!m) { can = false; why = 'Spectating'; }
  else if (lot.state !== 'bidding') { can = false; }
  else if (lot.paused) { can = false; why = 'Auction paused'; }
  else if (lot.bidder === cid) { can = false; why = "You're the highest bidder"; }
  else if (lot.passes.includes(cid)) { can = false; why = 'You passed on this player'; }
  else if (m.squad.length >= S.settings.size) { can = false; why = 'Your squad is full'; }
  else if (osFull(m, lot.pid)) { can = false; why = `Overseas limit (${S.settings.os}) reached`; }
  else if (amt > maxBid(m)) { can = false; why = amt > bidCap() ? 'Bid cap reached' : 'Not enough purse (slots reserved)'; }
  const bar = (v, cls) => `<div class="stat"><span>${cls === 'bat' ? 'Batting' : 'Bowling'}</span><div class="meter ${cls}"><i style="width:${v}%"></i></div><b>${v}</b></div>`;
  const view = ui.viewing && memberById(ui.viewing);
  const side = view || m;
  return `${topbar()}
  <main class="auction">
    <section class="stage">
      <div class="lotmeta">Lot <b>${a.idx + 1}</b> / ${a.order.length}${setTag(p)} · ${FORMATS[S.settings.format || 'all'].label} · Squad size ${S.settings.size}${S.settings.ipl ? ` · IPL: max ${S.settings.os} overseas` : ''}</div>
      <div class="pcard">
        <div class="ovr" style="--v:${p.ovr}"><span>${p.ovr}</span><small>OVR</small></div>
        <div class="pinfo">
          <h2>${esc(p.name)}</h2>
          <div class="tags">${ctyTag(p)}${roleTag(p)}<span class="tag era">${p.era === 'L' ? 'Legend' : 'Active'}</span></div>
          <div class="stats">${bar(p.bat, 'bat')}${bar(p.bowl, 'bowl')}</div>
          <button class="favbtn ${favs.has(p.name) ? 'on' : ''}" data-act="fav" data-n="${esc(p.name)}">${favs.has(p.name) ? '★ On your shortlist' : '☆ Shortlist'}</button>
        </div>
        <div class="base"><small>Base price</small><b>${fmtMoney(p.base)}</b></div>
      </div>
      <div class="bidbox ${lot.state === 'rtm' ? 'sold' : lot.state}">
        ${lot.state === 'rtm' ? `<div class="stamp sold">SOLD<small>to ${esc(leader ? leader.name : '?')} for ${fmtMoney(lot.bid)}</small></div>
            <div class="timer"><div id="tfill"></div><span id="ttext"></span></div>
            ${m && rtmCan(m, lot) && !lot.rtmSkips.includes(cid)
              ? `<div class="btns rtmbtns"><button class="btn primary big" data-act="rtm">Match ${fmtMoney(lot.bid)} · Use RTM</button><button class="btn" data-act="rtmskip">Skip</button></div>`
              : `<div class="muted center">Right to Match window…${m && m.rtmUsed ? ' (you already used yours)' : ''}</div>`}`
          : lot.state === 'sold' ? `${lot.matched ? `<div class="rtmflash">RTM USED<small>${esc(leader ? leader.name : '?')} matched ${fmtMoney(lot.bid)}</small></div>` : ''}<div class="stamp sold">SOLD<small>to ${esc(leader ? leader.name : '?')} for ${fmtMoney(lot.bid)}</small></div>`
          : lot.state === 'unsold' ? `<div class="stamp unsold">UNSOLD</div>`
          : `<div class="curbid"><small>${lot.bid ? 'Current bid' : 'Opening bid'}</small><b>${fmtMoney(lot.bid || p.base)}</b>
              <div class="leader">${leader ? `${avatar(leader, 'sm')} <span style="color:${COLORS[leader.color % COLORS.length]}">${esc(leader.name)}</span>` : '<span class="muted">No bids yet</span>'}</div></div>
            <div class="timer"><div id="tfill"></div><span id="ttext"></span></div>
            <div class="btns ${lot.passes.includes(cid) ? 'passed' : ''}">
              <button class="btn raise" data-act="raise" data-d="-1" title="Lower bid" aria-label="Lower bid" ${can && ui.extra > 0 ? '' : 'disabled'}>−</button>
              <button class="btn primary big" data-act="bid" ${can ? '' : 'disabled'}>${can ? btnLabel : (why || btnLabel)}</button>
              <button class="btn raise" data-act="raise" data-d="1" title="Raise bid" aria-label="Raise bid" ${can && canRaise ? '' : 'disabled'}>+</button>
              <button class="btn" data-act="pass" ${m && !lot.paused && lot.bidder !== cid && m.squad.length < S.settings.size ? '' : 'disabled'}>${lot.passes.includes(cid) ? 'Unpass · rejoin' : 'Pass'}</button>
            </div>`}
      </div>
      ${isHost ? `<div class="hostbar">
        <button class="btn sm" data-act="pause">${lot.paused ? 'Resume' : 'Pause'}</button>
        <button class="btn sm" data-act="skip" ${lot.state === 'bidding' ? '' : 'disabled'}>Skip lot</button>
        <button class="btn sm danger" data-act="end">End auction</button></div>` : ''}
      <div class="history"><h3>Recent</h3>
        ${a.history.slice(0, 6).map(h => { const hp = PLAYERS[h.pid], b = h.buyer && memberById(h.buyer);
          return `<div class="hrow"><span>${esc(hp.name)}</span>${b ? `<span class="sold-to" style="color:${COLORS[b.color % COLORS.length]}">${esc(b.name)} · ${fmtMoney(h.price)}</span>` : '<span class="muted">Unsold</span>'}</div>`; }).join('') || '<div class="muted">Nothing sold yet</div>'}
      </div>
    </section>
    <aside class="side">
      <div class="card teams"><h3>Teams</h3>
        ${S.members.map(t => `<div class="trow ${t.id === (side && side.id) ? 'sel' : ''} ${t.connected ? '' : 'off'}" data-act="view" data-id="${t.id}">
          ${avatar(t)}<div class="tm"><b>${esc(t.name)}${t.id === cid ? ' (you)' : ''}</b>
          <div class="slots">${Array.from({ length: S.settings.size }, (_, i) => `<i class="${i < t.squad.length ? 'f' : ''}"></i>`).join('')}</div></div>
          <div class="pr"><b>${fmtMoney(t.purse)}</b><small>${t.squad.length}/${S.settings.size}${S.settings.rtm ? (t.rtmUsed ? ' · RTM used' : ' · RTM') : ''}${t.connected ? '' : ' · offline'}</small></div></div>`).join('')}
      </div>
      ${S.settings.live && m ? (() => { const ev = evaluateSquad(m.squad.map(x => x.pid)); return `<div class="card livescore"><div class="lbl">Your team score <small>· only you see this</small></div>
        <div class="ls"><b>${ev.rating.toFixed(1)}</b><span>Bat ${ev.bat.toFixed(0)} · Bowl ${ev.bowl.toFixed(0)}</span></div>
        <div class="muted">${m.squad.length < 11 ? `Best XI so far (${m.squad.length}/11 players)` : 'Based on your best XI'}</div></div>`; })() : ''}
      ${side ? `<div class="card squad"><h3>${side.id === cid ? 'Your squad' : esc(side.name) + "'s squad"}${side.id === cid ? `<small>Max bid ${fmtMoney(Math.max(0, maxBid(side)))}</small>` : ''}</h3>
        ${side.squad.length ? side.squad.map(s => { const sp = PLAYERS[s.pid]; return `<div class="srow">${ctyTag(sp)}<span class="sn">${esc(sp.name)}</span><span class="pill r-${sp.role}">${sp.role}</span><b>${fmtMoney(s.price)}</b></div>`; }).join('') : '<div class="muted">No players yet</div>'}
      </div>` : ''}
    </aside>
  </main>`;
}

function viewTV() {
  const url = location.host + location.pathname.replace(/index\.html$/, '').replace(/\/$/, '');
  const head = (right) => `<header class="tvtop"><div class="brand">${logo}<span>Squad<b>gavel</b></span></div><div class="tvmeta">${right}</div><div class="tvroom">Room <b>${esc(S.code)}</b></div></header>${ui.status ? `<div class="banner">${esc(ui.status)}</div>` : ''}`;
  if (S.phase === 'lobby') {
    const st = S.settings, pools = POOLS.filter(p => st.pools.includes(p.id)).map(p => p.name).join(' · ');
    return `<div class="tvwrap">${head('Lobby')}
      <div class="tvlobby">
        <div class="tvjoin"><div class="lbl">Join at</div><div class="tvurl">${esc(url)}</div><div class="lbl">Room code</div><div class="tvcode">${esc(S.code)}</div></div>
        <div class="tvside">
          <div class="lbl">Players ${S.members.length}/${MAX_MEMBERS}</div>
          ${S.members.map(m => `<div class="tvp">${avatar(m)}<span>${esc(m.name)}</span>${m.host ? '<span class="pill">Host</span>' : ''}</div>`).join('')}
          <div class="lbl">Setup</div>
          <div class="tvsetup">${FORMATS[st.format || 'all'].label} · ${pools}<br>${fmtMoney(st.purse)} purse · ${st.size} per squad · ${st.timer}s timer</div>
        </div>
      </div></div>`;
  }
  if (S.phase === 'preview') {
    const top = S.preview.order.map(i => PLAYERS[i]).sort((a, b) => b.ovr - a.ovr).slice(0, 8), rd = S.members.filter(m => m.ready).length;
    return `<div class="tvwrap">${head('Player preview')}
      <div class="tvlobby">
        <div class="tvjoin"><div class="lbl">Browsing the pool</div><div class="tvurl">${S.preview.order.length} players go under the hammer</div>
          <div class="lbl">Ready</div><div class="tvcode">${rd}/${S.members.length}</div></div>
        <div class="tvside"><div class="lbl">Players</div>
          ${S.members.map(m => `<div class="tvp">${avatar(m)}<span>${esc(m.name)}</span><span class="pill ${m.ready ? 'ok' : ''}">${m.ready ? 'Ready' : 'Browsing'}</span></div>`).join('')}
          <div class="lbl">Headliners</div><div class="tvsetup">${top.map(p => `${esc(p.name)} <b>${p.ovr}</b>`).join(' · ')}</div></div>
      </div></div>`;
  }
  if (S.phase === 'auction') {
    const a = S.auction, lot = a.lot, p = PLAYERS[lot.pid], leader = lot.bidder ? memberById(lot.bidder) : null;
    return `<div class="tvwrap">${head(`Lot ${a.idx + 1} / ${a.order.length} · ${a.order.length - a.idx - 1} remaining${setTag(p)} · ${FORMATS[S.settings.format || 'all'].label}`)}
      <div class="tvmain">
        <section class="tvstage">
          <div class="tvplayer">
            <div class="ovr"><span>${p.ovr}</span><small>OVR</small></div>
            <div><h2>${esc(p.name)}</h2><div class="tags">${ctyTag(p)}${roleTag(p)}<span class="tag era">${p.era === 'L' ? 'Legend' : 'Active'}</span></div>
              <div class="tvstats">Batting <b>${p.bat}</b> &nbsp; Bowling <b>${p.bowl}</b> &nbsp; Base <b>${fmtMoney(p.base)}</b></div></div>
          </div>
          <div class="tvbid ${lot.state === 'rtm' ? 'sold' : lot.state}">
            ${lot.state === 'rtm' ? `<div class="stamp sold">SOLD<small>to ${esc(leader ? leader.name : '?')} for ${fmtMoney(lot.bid)} · Right to Match?</small></div>`
              : lot.state === 'sold' ? `${lot.matched ? `<div class="rtmflash">RTM USED<small>${esc(leader ? leader.name : '?')} matched ${fmtMoney(lot.bid)}</small></div>` : ''}<div class="stamp sold">SOLD<small>to ${esc(leader ? leader.name : '?')} for ${fmtMoney(lot.bid)}</small></div>`
              : lot.state === 'unsold' ? '<div class="stamp unsold">UNSOLD</div>'
              : `<small>${lot.bid ? 'Current bid' : 'Opening bid'}</small><b>${fmtMoney(lot.bid || p.base)}</b>
                 <div class="leader">${leader ? `${avatar(leader, 'sm')}<span style="color:${COLORS[leader.color % COLORS.length]}">${esc(leader.name)}</span>` : '<span class="muted">No bids yet</span>'}</div>`}
          </div>
          <div class="timer"><div id="tfill"></div><span id="ttext"></span></div>
        </section>
        <aside class="tvteams">${S.members.map(t => `<div class="tvt ${lot.bidder === t.id ? 'lead' : ''} ${t.connected ? '' : 'off'}">
          ${avatar(t)}<div class="tm"><b>${esc(t.name)}</b><div class="slots">${Array.from({ length: S.settings.size }, (_, i) => `<i class="${i < t.squad.length ? 'f' : ''}"></i>`).join('')}</div></div>
          <div class="pr"><b>${fmtMoney(t.purse)}</b><small>${t.squad.length}/${S.settings.size}${S.settings.rtm ? (t.rtmUsed ? ' · RTM used' : ' · RTM') : ''}</small></div></div>`).join('')}</aside>
      </div>
      <footer class="tvticker">${a.history.slice(0, 5).map(h => { const hp = PLAYERS[h.pid], b = h.buyer && memberById(h.buyer);
        return `<span><b>${esc(hp.name)}</b> ${b ? `<em style="color:${COLORS[b.color % COLORS.length]}">${esc(b.name)} · ${fmtMoney(h.price)}</em>` : '<em>unsold</em>'}</span>`; }).join('') || '<span class="muted">Nothing sold yet</span>'}</footer></div>`;
  }
  const rows = S.members.map(m => ({ m, ev: evaluateSquad(m.squad.map(s => s.pid)), spent: m.squad.reduce((x, s) => x + s.price, 0) })).sort((a, b) => b.ev.rating - a.ev.rating);
  const champ = rows[0] && rows[0].ev.rating > 0 ? rows[0] : null;
  return `<div class="tvwrap">${head('Results')}
    <div class="tvres">
      <section class="tvchamp">${champ ? `<div class="lbl">Champion squad</div><h1>${esc(champ.m.name)}</h1><div class="crating">${champ.ev.rating.toFixed(1)}<small>team rating</small></div>
        <div class="tvxi">${champ.ev.xi.map((p, k) => `<div><span class="n">${k + 1}</span><span class="sn">${esc(p.name)}</span><b>${p.ovr}</b></div>`).join('')}</div>`
        : '<div class="lbl">No champion</div><h1>No squads built</h1>'}</section>
      ${S.settings.tourney ? tourneyHtml(rows, true) : ''}
      <section class="tvrank" ${S.settings.tourney ? 'style="display:none"' : ''}>${rows.map((r, i) => `<div class="tvt"><span class="rank">${i + 1}</span>${avatar(r.m)}<div class="tm"><b>${esc(r.m.name)}</b><small>Spent ${fmtMoney(r.spent)}</small></div><div class="rt" style="--c:${COLORS[r.m.color % COLORS.length]}">${r.ev.rating.toFixed(1)}</div></div>`).join('')}</section>
    </div></div>`;
}

/* ---- Tournament (host toggle): every pair plays once, favourite (higher team rating) wins ---- */
function playMatch(a, b) {
  const pa = winChance(a.ev.rating, b.ev.rating);
  const w = a.ev.rating >= b.ev.rating ? a : b, l = w === a ? b : a;
  return { a, b, w, l, pa: Math.round(pa * 100) };
}
function runTournament(rows) {
  const t = rows.filter(r => r.ev.rating > 0).map(r => ({ ...r, w: 0, l: 0 }));
  if (t.length < 2) return null;
  const matches = [];
  for (let i = 0; i < t.length; i++) for (let j = i + 1; j < t.length; j++) {
    const m = playMatch(t[i], t[j]); m.w.w++; m.l.l++; matches.push(m);
  }
  const table = t.slice().sort((x, y) => y.w - x.w || y.ev.rating - x.ev.rating);
  const semis = table.length > 5 ? [playMatch(table[0], table[3]), playMatch(table[1], table[2])] : null;
  const final = semis ? playMatch(semis[0].w, semis[1].w) : playMatch(table[0], table[1]);
  return { matches, table, semis, final };
}
function tourneyHtml(rows, tv = false) {
  const T = runTournament(rows);
  if (!T) return '';
  const nm = r => `<span style="color:${COLORS[r.m.color % COLORS.length]}">${esc(r.m.name)}</span>`;
  const mrow = (x, lab) => `<div class="tmatch">${lab ? `<small>${lab}</small>` : ''}<span class="${x.w === x.a ? 'win' : ''}">${nm(x.a)}</span><em>vs</em><span class="${x.w === x.b ? 'win' : ''}">${nm(x.b)}</span><b>${nm(x.w)} wins <small>${x.w === x.a ? x.pa : 100 - x.pa}%</small></b></div>`;
  return `<section class="${tv ? 'tvtour' : 'card tour'}">
    <h3>Tournament</h3>
    <div class="ttable"><div class="ttrow th"><span>#</span><span>Team</span><span>W</span><span>L</span><span>Pts</span></div>
      ${T.table.map((r, i) => `<div class="ttrow ${i < (T.semis ? 4 : 2) ? 'q' : ''}"><span>${i + 1}</span><span>${nm(r)}</span><span>${r.w}</span><span>${r.l}</span><span>${r.w * 2}</span></div>`).join('')}</div>
    ${T.semis ? `<div class="tstage"><h4>Semi-finals</h4>${mrow(T.semis[0], 'SF 1 · 1st v 4th')}${mrow(T.semis[1], 'SF 2 · 2nd v 3rd')}</div>` : ''}
    <div class="tstage"><h4>Final</h4>${mrow(T.final)}</div>
    <div class="tchamp">Tournament winner <b>${nm(T.final.w)}</b></div>
    ${tv ? '' : `<details class="tall"><summary>All ${T.matches.length} league matches</summary>${T.matches.map(x => mrow(x)).join('')}</details>`}
  </section>`;
}

function viewResults() {
  const rows = S.members.map(m => {
    const ev = evaluateSquad(m.squad.map(s => s.pid));
    return { m, ev, spent: m.squad.reduce((a, s) => a + s.price, 0) };
  }).sort((a, b) => b.ev.rating - a.ev.rating);
  const champ = rows[0] && rows[0].ev.rating > 0 ? rows[0] : null;
  const all = S.members.flatMap(m => m.squad.map(s => ({ ...s, m, p: PLAYERS[s.pid] })));
  const priciest = all.slice().sort((a, b) => b.price - a.price)[0];
  const steal = all.filter(x => x.p.ovr >= 80 && x !== priciest).sort((a, b) => (a.price / a.p.base) - (b.price / b.p.base) || b.p.ovr - a.p.ovr)[0];
  const medals = [];
  return `${topbar()}
  <main class="results">
    <section class="champ card">
            ${champ ? `<div class="lbl">Champion squad</div>
      <h1>${esc(champ.m.name)}</h1>
      <div class="crating">${champ.ev.rating.toFixed(1)}<small>team rating</small></div>`
      : `<div class="lbl">No champion</div><h1>No squads built</h1><p class="muted">The auction ended before anyone built a team.</p>`}
      <div class="awards">
        ${priciest ? `<div class="award"><small>Most expensive</small><b>${esc(priciest.p.name)}</b><span>${fmtMoney(priciest.price)} · ${esc(priciest.m.name)}</span></div>` : ''}
        ${steal ? `<div class="award"><small>Steal of the auction</small><b>${esc(steal.p.name)}</b><span>${fmtMoney(steal.price)} (base ${fmtMoney(steal.p.base)}) · ${esc(steal.m.name)}</span></div>` : ''}
      </div>
    </section>
    ${S.settings.tourney ? tourneyHtml(rows) : ''}
    ${rows.map((r, i) => {
      const e = r.ev, c = COLORS[r.m.color % COLORS.length];
      const chance = i === 0 || !champ ? null : Math.round(winChance(e.rating, champ.ev.rating) * 100);
      const price = id => (r.m.squad.find(s => s.pid === id) || {}).price || 0;
      return `<section class="card team ${i === 0 ? 'gold' : ''}" style="--c:${c}">
        <div class="thead">
          <div class="rank">${medals[i] || (i + 1)}</div>
          ${avatar(r.m)}
          <div class="tn"><h2>${esc(r.m.name)}${r.m.id === cid ? ' <em>(you)</em>' : ''}</h2><small>Spent ${fmtMoney(r.spent)} · ${fmtMoney(r.m.purse)} left${chance !== null ? ` · ${chance}% to beat the champion` : ''}</small></div>
          <div class="rt">${e.rating.toFixed(1)}</div>
        </div>
        <div class="parts">
          <div><small>Batting</small><div class="meter bat"><i style="width:${e.bat}%"></i></div><b>${e.bat.toFixed(1)}</b></div>
          <div><small>Bowling</small><div class="meter bowl"><i style="width:${e.bowl}%"></i></div><b>${e.bowl.toFixed(1)}</b></div>
          <div><small>Synergy</small><b class="${e.bonus >= 0 ? 'pos' : 'neg'}">${e.bonus >= 0 ? '+' : ''}${e.bonus.toFixed(1)}</b></div>
        </div>
        <div class="xi">${e.xi.map((p, k) => `<div class="xrow"><span class="n">${k + 1}</span>${ctyTag(p)}<span class="sn">${esc(p.name)}${p.id === e.captain ? ' <i class="cap">C</i>' : ''}${p.role === 'WK' ? ' <i class="cap wk">WK</i>' : ''}</span><span class="pill r-${p.role}">${p.role}</span><b class="ov">${p.ovr}</b><span class="pp">${fmtMoney(price(p.id))}</span></div>`).join('') || '<div class="muted">Empty squad</div>'}</div>
        ${e.bench.length ? `<div class="bench"><small>Bench:</small> ${e.bench.map(p => esc(p.name)).join(', ')}</div>` : ''}
        ${e.notes.length ? `<ul class="notes">${e.notes.map(n => `<li class="${n.v === null ? 'neg' : n.v >= 0 ? 'pos' : 'neg'}">${esc(n.t)}${n.v === null ? '' : ` <b>${n.v > 0 ? '+' : ''}${n.v.toFixed(1)}</b>`}</li>`).join('')}</ul>` : ''}
      </section>`;
    }).join('')}
    <section class="card algo"><h3>How the rating works</h3>
      <p>For every squad we test <b>every possible XI</b> and keep the strongest. An XI blends <b>batting and bowling</b> (50/50; Tests lean 55% on bowling) in the chosen format, where the top order and front-line bowlers carry the most weight, then adjusts for balance: a specialist keeper, at least four real bowling options, all-rounders, and national-team chemistry. Spend doesn't matter — only the team you built.</p>
    </section>
    <div class="actions">
      ${isHost ? '<button class="btn primary" data-act="again">New auction · same room</button>' : '<div class="muted">Waiting for host to start a new auction…</div>'}
      <button class="btn ghost" data-act="leave">${isHost ? 'Close room' : 'Leave'}</button>
    </div>
  </main>`;
}

/* ---- boot ---- */
ui.name = store.get('sqgv-name') || '';
window.addEventListener('beforeunload', () => { if (isHost && S) store.set('sqgv-host', { S, toks }); });
render();
// Visitor count from the shared GoatCounter site (per-path, all-time). Decorative: silent on failure.
fetch('https://yvj.goatcounter.com/counter/' + encodeURIComponent(location.pathname) + '.json?start=2026-01-01')
  .then(r => r.ok ? r.json() : Promise.reject())
  .then(d => { if (d && d.count != null) { visitors = d.count; const f = !S && document.querySelector('footer'); if (f) f.insertAdjacentHTML('beforeend', `<br><span class="visitors"><b>${visitors}</b> visitors</span>`); } })
  .catch(() => {});
{
  const q = new URLSearchParams(location.search), room = (q.get('room') || '').toUpperCase();
  if (q.get('tv') && room.length === 4) joinRoom(room, '', true);
}
})();
