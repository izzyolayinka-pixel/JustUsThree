'use strict';
// ===== Just Us Three · plus4 layer (loads AFTER plus3.js; adds only) =====
(() => {
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };

// ---------- display names: anything you like (needs display-name.sql in Supabase) ----------
const showName = p => { if (p && p.display_name && !p.handle) { p.handle = p.username; p.username = p.display_name; } };
const _renderChats = renderChats;
renderChats = function () { try { friends.forEach(showName); } catch (e) {} _renderChats(); };
const myName = () => (me && me.display_name) || me.username;
const paintMe = () => { try { $('meName').textContent = myName(); $('pName').textContent = myName(); } catch (e) {} };
const _loadChats = loadChats;
loadChats = async function () { const r = await _loadChats(); paintMe(); return r; };
$('meBtn').addEventListener('click', () => { paintMe(); $('nameEdit').value = myName(); });
const lab = document.querySelector('#nameEdit').previousElementSibling;
if (lab) lab.textContent = 'Your display name (anything you like)';
$('nameEdit').maxLength = 30;
$('nameSave').onclick = async () => {
  const n = $('nameEdit').value.trim().slice(0, 30);
  if (n === myName()) return toast('Already your name');
  const { error } = await db.from('profiles').update({ display_name: n || null }).eq('id', me.id);
  if (error) return toast(/display_name/.test(error.message) ? 'Run display-name.sql in Supabase first' : 'Could not change: ' + error.message);
  me.display_name = n || null; paintMe(); toast('Name updated. Friends see it next time they open the app');
};

// ---------- pinned messages stay pinned, even when they are far back in the chat ----------
const pinCache = {};
let pinnedAll = new Set();
const inChat = (m, c) => c.isGroup ? String(m.group_id) === String(c.gid)
  : (m.sender_id === me.id && m.receiver_id === c.id) || (m.sender_id === c.id && m.receiver_id === me.id);
const _loadPins = loadPins;
loadPins = async function () {
  await _loadPins();
  const chat = current; if (!chat) return;
  try {
    const { data: p } = await db.from('pins').select('message_id').limit(300);
    if (!p || current !== chat) return;
    const ids = p.map(r => r.message_id);
    if (!ids.length) { pinnedAll = new Set(); renderPinBar(); return; }
    const { data: ms } = await db.from('messages').select('*').in('id', ids);
    if (!ms || current !== chat) return;
    pinnedAll = new Set();
    ms.forEach(m => { if (inChat(m, chat)) { pinCache[m.id] = m; pinnedAll.add(m.id); } });
    renderPinBar();
  } catch (e) {}
};
renderPinBar = function () {
  const arr = [...new Set([...pinned, ...pinnedAll])].filter(id => msgs[id] || pinCache[id]).sort((a, b) => b - a);
  const bar = $('pinBar');
  if (!arr.length) { bar.classList.add('hidden'); return; }
  pinIdx = pinIdx % arr.length;
  const m = msgs[arr[pinIdx]] || pinCache[arr[pinIdx]];
  bar.textContent = '📌 ' + (arr.length > 1 ? `${pinIdx + 1}/${arr.length} · ` : '') + snip(m);
  bar.classList.remove('hidden');
  bar.onclick = async () => {
    if (!msgs[m.id]) { try { await ensureLoaded(m.id); } catch (e) {} }
    jumpTo(m.id); pinIdx = (pinIdx + 1) % arr.length; renderPinBar();
  };
};
const _openChat = openChat;
openChat = function (u, j) { pinnedAll = new Set(); return _openChat(u, j); };
$('sPin').addEventListener('click', () => { if (sheetMsg && pinned.has(sheetMsg.id)) pinnedAll.delete(sheetMsg.id); }, true);

// ---------- pinned CHATS: saved to your account at once, and again when you leave the app ----------
const KEYS = ['j3_pinchats', 'j3_archived', 'j3_muted', 'j3_forced'];
let dirty = false;
async function pushNow() {
  if (!me || !navigator.onLine) return;
  const p = { ts: ls.get('j3_prefs_ts', Date.now()) };
  KEYS.forEach(k => { p[k] = ls.get(k, []); });
  try { const { error } = await db.auth.updateUser({ data: { j3_prefs: p } }); if (!error) dirty = false; } catch (e) {}
}
const _lsSet = ls.set;
ls.set = (k, v) => { const r = _lsSet(k, v); if (KEYS.includes(k)) { dirty = true; setTimeout(pushNow, 300); } return r; };
document.addEventListener('visibilitychange', () => { if (document.hidden && dirty) pushNow(); });
window.addEventListener('pagehide', () => { if (dirty) pushNow(); });
window.addEventListener('online', () => { if (dirty) pushNow(); });

// ---------- "typing…" shows on the chat list ----------
const _setSub = setSub;
setSub = function () {
  _setSub();
  try {
    let expired = false;
    Object.keys(typing).forEach(k => {
      const row = document.querySelector(`.user[data-cid="${k}"] .pv`); if (!row) return;
      if (typing[k].until > Date.now()) { if (!row.classList.contains('typingnow')) { row.classList.add('typingnow'); row.textContent = 'typing…'; } }
      else if (row.classList.contains('typingnow')) expired = true;
    });
    if (expired) renderChats();
  } catch (e) {}
};

// ---------- small smoothness helpers ----------
new MutationObserver(list => list.forEach(r => r.addedNodes.forEach(n => {
  if (n.querySelectorAll) n.querySelectorAll('img').forEach(i => { i.decoding = 'async'; });
}))).observe($('messages'), { childList: true });
})();
