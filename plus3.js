'use strict';
// ===== Just Us Three · plus3 layer (loads AFTER plus2.js; adds only) =====
(() => {
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
const msgBox = $('messages');

// ---------- fast start: remember the chat list, and never leave the app screen over the login screen ----------
const _showAuth = showAuth;
showAuth = function () { $('app').classList.add('hidden'); document.documentElement.classList.remove('fastboot'); _showAuth(); };
const _loadChats = loadChats;
loadChats = async function () { try { return await _loadChats(); } finally { document.documentElement.classList.remove('fastboot'); } };
const ul = $('userList');
let saveT = null;
const saveCache = () => {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    try {
      if (!me || !ul.children.length || document.documentElement.classList.contains('fastboot')) return;
      const h = ul.innerHTML;
      if (h.length < 250000) { localStorage.setItem('j3_cache_list', h); localStorage.setItem('j3_cache_me', JSON.stringify({ av: $('meAv').innerHTML, name: $('meName').textContent })); }
    } catch (e) {}
  }, 1200);
};
new MutationObserver(saveCache).observe(ul, { childList: true });

// ---------- sign up with any name: capital letters allowed (login still ignores capitals) ----------
$('signupBtn').onclick = async () => {
  const u = $('username').value.trim();
  const p = $('password').value, code = $('invite').value.trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(u)) return say('Name: 3-20 letters, numbers or _ (capital letters are fine)');
  if (p.length < 6) return say('Password must be at least 6 characters');
  if (!code) return say('Enter the invite code');
  say('Creating account...');
  const { data, error } = await db.auth.signUp({ email: fakeEmail(u.toLowerCase()), password: p, options: { data: { invite: code } } });
  if (error) return say(error.message.includes('Database error') ? 'Wrong invite code' : error.message);
  if (!data.session) return say('Turn OFF "Confirm email" in Supabase.');
  const { error: e2 } = await db.from('profiles').insert({ id: data.user.id, username: u });
  if (e2) return say(e2.message);
  start(data.user);
};

// ---------- change the capital letters of your name (profile) ----------
const nameBox = document.createElement('div');
nameBox.innerHTML = '<div class="lab">Your name (you can change capital letters)</div><input id="nameEdit" maxlength="20" autocomplete="off"><div class="wallrow"><button type="button" class="secondary" id="nameSave">Update name</button></div>';
$('hapToggle').closest('label').before(nameBox);
$('meBtn').addEventListener('click', () => { $('nameEdit').value = me.username; });
$('nameSave').onclick = async () => {
  const n = $('nameEdit').value.trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(n)) return toast('Use 3-20 letters, numbers or _');
  if (n.toLowerCase() !== me.username.toLowerCase()) return toast('Only capital letters can change (your login uses the spelling)');
  if (n === me.username) return toast('Already your name');
  const { error } = await db.from('profiles').update({ username: n }).eq('id', me.id);
  if (error) return toast('Could not change: ' + error.message);
  me.username = n; renderMe(); loadChats(); toast('Name updated');
};

// ---------- read ticks in group chats (needs group-reads.sql in Supabase) ----------
const gReads = {};
let lastTouch = 0, paintQ = 0;
const others = g => (members[g.gid] || []).map(r => r.user_id).filter(id => id !== me.id);
function readState(m) {
  const g = current, rd = gReads[g.gid] || {}, t = new Date(m.created_at).getTime(), o = others(g);
  return { read: o.filter(id => (rd[id] || 0) >= t), total: o };
}
function paintGroupTicks() {
  paintQ = 0;
  if (!current || !current.isGroup) return;
  msgBox.querySelectorAll('.msg.mine[data-id]').forEach(n => {
    const m = msgs[n.dataset.id]; if (!m || !m.group_id) return;
    let k = n.querySelector('.tick');
    if (!k) { const t = n.querySelector('.time'); if (!t) return; k = el('span', 'tick'); t.appendChild(k); }
    const s = readState(m), all = s.total.length > 0 && s.read.length === s.total.length;
    k.className = 'tick' + (all ? ' read' : '');
    k.innerHTML = s.read.length > 0 ? TICK2 : TICK1;
  });
}
const queuePaint = () => { if (!paintQ) paintQ = requestAnimationFrame(paintGroupTicks); };
async function loadGReads(g) {
  try {
    const { data, error } = await db.from('group_reads').select('user_id,last_read').eq('group_id', String(g.gid));
    if (error || !data) return;
    const o = {}; data.forEach(r => { o[r.user_id] = new Date(r.last_read).getTime(); });
    gReads[g.gid] = o; if (current === g) queuePaint();
  } catch (e) {}
}
async function touchGroup() {
  if (!current || !current.isGroup || document.hidden || me.read_receipts === false) return;
  const n = Date.now(); if (n - lastTouch < 3000) return; lastTouch = n;
  try { await db.rpc('touch_group_read', { gid: String(current.gid) }); } catch (e) {}
}
const _oc = openChat;
openChat = function (u, j) {
  const p = _oc(u, j);
  if (u.isGroup) { loadGReads(u); touchGroup(); }
  return p;
};
new MutationObserver(list => list.forEach(r => r.addedNodes.forEach(n => {
  if (!n.classList || !n.classList.contains('msg') || !current || !current.isGroup) return;
  if (n.classList.contains('mine')) queuePaint(); else touchGroup();
}))).observe(msgBox, { childList: true });
document.addEventListener('visibilitychange', () => { if (!document.hidden && current && current.isGroup) { touchGroup(); loadGReads(current); } });
try {
  db.channel('j3-greads').on('postgres_changes', { event: '*', schema: 'public', table: 'group_reads' }, p => {
    const r = p.new; if (!r || !r.group_id) return;
    const g = (typeof groups !== 'undefined' ? groups : []).find(x => String(x.gid) === String(r.group_id)); if (!g) return;
    (gReads[g.gid] = gReads[g.gid] || {})[r.user_id] = new Date(r.last_read).getTime();
    if (current === g) queuePaint();
  }).subscribe();
} catch (e) {}
const _info = $('infoBtn').onclick;
$('infoBtn').onclick = () => {
  const m = sheetMsg;
  _info();
  if (m && m.group_id && m.sender_id === me.id && current && current.isGroup) {
    const s = readState(m), body = $('infoBody');
    const names = ids => ids.length ? ids.map(nameOf).join(', ') : '—';
    body.appendChild(el('div', 'pv', 'Read by: ' + names(s.read)));
    body.appendChild(el('div', 'pv', 'Not read yet: ' + names(s.total.filter(id => !s.read.includes(id)))));
  }
};

// ---------- Watch Party: clearer picture, quality menu, resizable screen ----------
const box = $('partyBox'), stage = $('partyStage');
const Q = [['Low · 360p', 360, 0.7e6], ['Medium · 480p', 480, 1.3e6], ['Standard · 540p', 540, 1.8e6], ['High · 720p', 720, 3e6]];
let qi = Math.min(Math.max(ls.get('j3_pq', 2), 0), Q.length - 1);
const hostPcs = new Set();
function boost(sdp) {
  const q = Q[qi], x = `x-google-min-bitrate=${Math.round(q[2] * .5 / 1000)};x-google-start-bitrate=${Math.round(q[2] * .8 / 1000)};x-google-max-bitrate=${Math.round(q[2] / 1000)}`;
  return sdp.split('\r\nm=').map(sec => {
    if (!/^video/.test(sec) && !/^m=video/.test(sec)) return sec;
    const lines = sec.split('\r\n'), pts = new Set(), hasF = new Set();
    lines.forEach(l => { let m = /^a=rtpmap:(\d+) (VP8|VP9|H264|AV1|H265)\//.exec(l); if (m) pts.add(m[1]); m = /^a=fmtp:(\d+) /.exec(l); if (m) hasF.add(m[1]); });
    const out = [];
    lines.forEach(l => {
      const f = /^a=fmtp:(\d+) /.exec(l), r = /^a=rtpmap:(\d+) /.exec(l);
      if (f && pts.has(f[1])) out.push(l + ';' + x);
      else { out.push(l); if (r && pts.has(r[1]) && !hasF.has(r[1])) out.push('a=fmtp:' + r[1] + ' ' + x); }
    });
    return out.join('\r\n');
  }).join('\r\nm=');
}
const RPC = window.RTCPeerConnection;
if (RPC) {
  const at = RPC.prototype.addTrack;
  RPC.prototype.addTrack = function (t, ...r) { if (box.classList.contains('host') && t && t.kind === 'video') hostPcs.add(this); return at.call(this, t, ...r); };
  const srd = RPC.prototype.setRemoteDescription;
  RPC.prototype.setRemoteDescription = function (d, ...r) {
    try { if (d && d.type === 'answer' && hostPcs.has(this)) d = { type: d.type, sdp: boost(d.sdp) }; } catch (e) {}
    return srd.call(this, d, ...r);
  };
}
function applyQ() {
  if (!box.classList.contains('host')) return;
  const q = Q[qi], h = $('partyVid').videoHeight || q[1], scale = Math.max(1, h / q[1]);
  hostPcs.forEach(pc => {
    if (pc.connectionState === 'closed') { hostPcs.delete(pc); return; }
    pc.getSenders().forEach(s => {
      if (!s.track || s.track.kind !== 'video') return;
      try {
        s.track.contentHint = 'detail';
        const p = s.getParameters();
        if (!p.encodings || !p.encodings.length) p.encodings = [{}];
        const e = p.encodings[0];
        if (e.maxBitrate === q[2] && Math.abs((e.scaleResolutionDownBy || 1) - scale) < .01) return;
        e.maxBitrate = q[2]; e.scaleResolutionDownBy = scale;
        s.setParameters(p).catch(() => {});
      } catch (er) {}
    });
  });
}
setInterval(applyQ, 2500);

// screen size: presets + drag the bar under the video
const SZ = [['Small', ''], ['Medium', '46dvh'], ['Large', '60dvh'], ['Huge', '72dvh']];
const setH = v => { if (v) box.style.setProperty('--ph', v); else box.style.removeProperty('--ph'); ls.set('j3_ph', v || ''); };
const saved = ls.get('j3_ph', ''); if (saved) box.style.setProperty('--ph', saved);
const grip = el('div'); grip.id = 'partyGrip'; grip.appendChild(el('i')); box.appendChild(grip);
let dr = null;
grip.addEventListener('pointerdown', e => { dr = { y: e.clientY, h: stage.getBoundingClientRect().height }; grip.setPointerCapture(e.pointerId); e.preventDefault(); });
grip.addEventListener('pointermove', e => {
  if (!dr) return;
  box.style.setProperty('--ph', Math.round(Math.max(140, Math.min(innerHeight - 250, dr.h + e.clientY - dr.y))) + 'px');
});
const endDrag = () => { if (dr) { dr = null; ls.set('j3_ph', box.style.getPropertyValue('--ph')); } };
grip.addEventListener('pointerup', endDrag); grip.addEventListener('pointercancel', endDrag);

const gear = el('button', 'sq', '⚙'); gear.id = 'partyGear'; gear.type = 'button';
$('partyTop').appendChild(gear);
const menu = el('div', 'hidden'); menu.id = 'pqMenu'; stage.appendChild(menu);
function buildMenu() {
  menu.innerHTML = '';
  const row = (label, on, fn) => { const b = el('button', on ? 'on' : '', label); b.type = 'button'; b.onclick = e => { e.stopPropagation(); fn(); }; menu.appendChild(b); };
  if (box.classList.contains('host')) {
    menu.appendChild(el('div', 't', 'Video quality'));
    Q.forEach((q, i) => row(q[0], i === qi, () => { qi = i; ls.set('j3_pq', i); applyQ(); buildMenu(); toast('Quality: ' + q[0]); }));
    menu.appendChild(el('div', 'hint', 'Higher quality needs more upload speed from the host.'));
  } else menu.appendChild(el('div', 'hint', 'The host chooses the video quality.'));
  menu.appendChild(el('div', 't', 'Screen size'));
  const cur = box.style.getPropertyValue('--ph');
  SZ.forEach(s => row(s[0], cur === s[1], () => { setH(s[1]); buildMenu(); }));
  menu.appendChild(el('div', 'hint', 'Tip: drag the bar under the video to size it freely.'));
}
gear.onclick = e => { e.stopPropagation(); const open = menu.classList.contains('hidden'); menu.classList.toggle('hidden', !open); if (open) buildMenu(); };
document.addEventListener('click', e => { if (!e.target.closest('#pqMenu,#partyGear')) menu.classList.add('hidden'); });
})();
