'use strict';
// ===== Just Us Three · smooth layer (loads LAST; adds to the app, removes nothing) =====
//  1. The keyboard stays open when you tap Send
//  2. WhatsApp-style long-press: the message is selected, a top bar shows the main actions,
//     a reaction bar floats above the message, "⋮" holds the rest, tap more messages to select several
//  3. Steadier app: settings no longer rebuild/bounce, the chat list updates in place
(() => {
const $q = (s, r = document) => r.querySelector(s);
const el = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
const buzz = ms => { try { navigator.vibrate && navigator.vibrate(ms); } catch (e) {} };
const ico = d => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
const P = {
  close: 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
  reply: 'M10 9V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z',
  star: 'M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z',
  del: 'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z',
  fwd: 'M12 8V4l8 8-8 8v-4H4V8z',
  edit: 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z',
  more: 'M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z'
};
const msgBox = $('messages'), pane = $('chatPane'), ta = $('msgInput'), ab = $('actionBtn');

// =====================================================================================
// 1. Keyboard stays open after Send
// =====================================================================================
// A tapped button normally takes focus from the text box, and that is what hides the keyboard.
ab.tabIndex = -1;
ab.addEventListener('mousedown', e => e.preventDefault());
const _abClick = ab.onclick;
ab.onclick = function (e) {
  const hadFocus = document.activeElement === ta;
  const sending = !!(ta.value.trim() || pendingFile || editing);
  const r = _abClick ? _abClick.call(this, e) : undefined;
  if (sending && hadFocus) { try { ta.focus({ preventScroll: true }); } catch (er) {} }
  return r;
};

// =====================================================================================
// 2. WhatsApp-style message selection
// =====================================================================================
const sel = new Set();                 // ids of the selected messages
let selOn = false, scrolled = false, fwdList = null;

const bar = el('div', 'hidden'); bar.id = 'waBar';
const bBtn = (a, p, t) => { const b = el('button'); b.type = 'button'; b.dataset.a = a; b.title = t; b.setAttribute('aria-label', t); b.innerHTML = ico(p); return b; };
bar.append(bBtn('x', P.close, 'Cancel'), el('b', '', '1'), el('span', 'grow'),
  bBtn('reply', P.reply, 'Reply'), bBtn('edit', P.edit, 'Edit'), bBtn('star', P.star, 'Star'), bBtn('del', P.del, 'Delete'), bBtn('fwd', P.fwd, 'Forward'), bBtn('more', P.more, 'More'));
const emo = el('div', 'hidden'); emo.id = 'waEmo';
const more = el('div', 'hidden'); more.id = 'waMore';
pane.append(bar, emo, more);
bar.addEventListener('mousedown', e => e.preventDefault());

// Edit is used far more than Star, so when a message can be edited, Edit takes Star's place in the top bar (Star moves into the ⋮ menu)
const canEdit = m => !!m && m.sender_id === me.id && !!m.content && !m.media_type && Date.now() - new Date(m.created_at) < EDIT_MS;
const idOf = n => Number(n.dataset.id);
const nodeOf = id => $q(`#messages .msg[data-id="${id}"]`);
const list = () => [...sel].map(i => msgs[i]).filter(Boolean).sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

function paint() {
  msgBox.querySelectorAll('.msg.waSel').forEach(n => { if (!sel.has(idOf(n))) n.classList.remove('waSel'); });
  sel.forEach(id => { const n = nodeOf(id); if (n && !n.classList.contains('waSel')) n.classList.add('waSel'); });
}
const hideMore = () => more.classList.add('hidden');
const hideEmo = () => { emo.classList.add('hidden'); emo.classList.remove('picking'); };

function refresh() {
  const L = list();
  if (!L.length) return off();
  selOn = true;
  bar.classList.remove('hidden');
  bar.querySelector('b').textContent = L.length;
  bar.querySelector('[data-a="reply"]').classList.toggle('hidden', L.length !== 1);
  const ed = L.length === 1 && canEdit(L[0]);
  bar.querySelector('[data-a="edit"]').classList.toggle('hidden', !ed);
  const allStar = L.every(m => starred.has(m.id));
  const sb = bar.querySelector('[data-a="star"]');
  sb.classList.toggle('hidden', ed);
  sb.classList.toggle('on', allStar); sb.title = allStar ? 'Remove star' : 'Star';
  hideMore();
  paint();
  if (L.length === 1 && !scrolled) showEmo(L[0]); else hideEmo();
}
function off() {
  sel.clear(); selOn = false; scrolled = false;
  bar.classList.add('hidden'); hideEmo(); hideMore(); paint();
}
function toggle(id) {
  if (sel.has(id)) sel.delete(id); else sel.add(id);
  buzz(8); scrolled = false; refresh();
}

// long-press (or right-click) a message: select it. While selecting, a press or tap toggles messages.
openFor = function (node) {
  const id = idOf(node), m = msgs[id];
  if (!m || m.media_type === 'call') return;
  lpFired = Date.now(); buzz(14);
  if (selOn) return toggle(id);
  sel.add(id); scrolled = false; refresh();
};
msgBox.addEventListener('click', e => {
  if (!selOn) return;
  const n = e.target.closest('.msg[data-id]:not(.callmsg)');
  e.stopPropagation(); e.preventDefault();
  if (n) toggle(idOf(n));
}, true);
msgBox.addEventListener('scroll', () => {
  if (selOn && !emo.classList.contains('hidden')) { scrolled = true; hideEmo(); }
}, { passive: true });
new MutationObserver(() => { if (sel.size) paint(); }).observe(msgBox, { childList: true });

// ---------- the reaction bar floating above the message ----------
const QUICK = (typeof EMOJIS !== 'undefined' && EMOJIS.length) ? EMOJIS : ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const MORE_EMOJI = '😀 😃 😄 😁 😆 😅 🤣 😂 🙂 😉 😊 😇 🥰 😍 🤩 😘 😋 😜 🤪 😎 🤗 🤔 🫡 🤭 😐 😏 😒 🙄 😬 😌 😔 😴 🤒 🤯 🥳 🥺 🥹 😭 😤 😡 😱 😨 🫠 🫶 👏 🙌 🤝 👍 👎 👌 ✌️ 🤞 💪 🙏 🔥 ✨ 🎉 💯 ❤️ 🧡 💛 💚 💙 💜 🖤 💔 😈 💀 👀 🤌 🤦 🤷 🙋 🍚 🌶️ 🍕 🍰 ☕ 🍻 ⚽ 🎮 🎧 🎬 🌍 🌹 🌞 ⭐ 🇳🇬'.split(' ');
function pickEmoji(e) { const id = [...sel][0]; off(); if (id != null) react(id, e); }
function buildEmo(m) {
  emo.classList.remove('picking'); emo.textContent = '';
  const mineR = (reacts[m.id] || []).find(r => r.user_id === me.id);
  QUICK.forEach((e, i) => {
    const b = el('button', 'emo' + (mineR && mineR.emoji === e ? ' on' : ''), e);
    b.type = 'button'; b.style.setProperty('--i', i); b.onclick = () => pickEmoji(e); emo.appendChild(b);
  });
  const p = el('button', 'emo more', '＋'); p.type = 'button'; p.style.setProperty('--i', QUICK.length); p.onclick = openPicker;
  emo.appendChild(p);
}
function openPicker() {
  emo.classList.add('picking'); emo.textContent = '';
  MORE_EMOJI.forEach(e => { const b = el('button', 'emo', e); b.type = 'button'; b.style.animation = 'none'; b.onclick = () => pickEmoji(e); emo.appendChild(b); });
  placeEmo();
}
function showEmo(m) {
  if (!m || m.media_type === 'call') return hideEmo();
  buildEmo(m);
  emo.classList.remove('hidden');
  placeEmo();
}
function placeEmo() {
  if (emo.classList.contains('hidden')) return;
  const n = nodeOf([...sel][0]); if (!n) return hideEmo();
  const pr = pane.getBoundingClientRect(), r = n.getBoundingClientRect(), mb = msgBox.getBoundingClientRect();
  const w = emo.offsetWidth, h = emo.offsetHeight, mine = n.classList.contains('mine');
  const topLimit = bar.offsetHeight + 6, botLimit = mb.bottom - pr.top - 6;   // offsetHeight: correct even while the bar is still sliding in
  let top = r.top - pr.top - h - 8;                                   // above the message
  if (top < topLimit) top = r.bottom - pr.top + 8;                    // not enough room: below it
  if (top + h > botLimit) top = Math.max(topLimit, botLimit - h);     // very tall message: keep it on screen
  let left = mine ? r.right - pr.left - w : r.left - pr.left;
  left = Math.max(8, Math.min(left, pr.width - w - 8));
  emo.style.top = Math.round(top) + 'px'; emo.style.left = Math.round(left) + 'px';
}

// ---------- the actions ----------
function copyText(t) {
  if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(t);
  return new Promise((res, rej) => {
    const x = el('textarea'); x.value = t; x.style.cssText = 'position:fixed;opacity:0;top:0';
    document.body.appendChild(x); x.select();
    try { document.execCommand('copy') ? res() : rej(); } catch (e) { rej(e); } x.remove();
  });
}
function waSheet(title, items) {                                         // bottom sheet (same look as the chat-list one)
  const prev = $q('.psheet'); if (prev) prev.remove();
  const o = el('div', 'psheet'), box = el('div', 'pbox'), t0 = Date.now();
  const close = () => { o.classList.add('out'); setTimeout(() => o.remove(), 190); };
  o.addEventListener('click', e => { if (Date.now() - t0 < 380) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
  o.onclick = e => { if (e.target === o) close(); };
  box.append(el('div', 'grab'));
  if (title) box.append(el('div', 't', title));
  items.forEach(([ic, lb, fn, bad]) => {
    const b = el('button', bad ? 'red' : ''); b.innerHTML = `<i>${ic}</i><b></b>`; b.lastChild.textContent = lb;
    b.onclick = () => { close(); fn(); }; box.append(b);
  });
  o.append(box); document.body.append(o);
}
const viaSheet = (m, btn) => { sheetMsg = m; off(); $(btn).click(); };   // reuse the app's own single-message actions

async function doStar(L) {
  const ids = L.map(m => m.id), add = L.filter(m => !starred.has(m.id));
  if (add.length) {
    const { error } = await db.from('stars').insert(add.map(m => ({ message_id: m.id, user_id: me.id })));
    if (error) return alert(error.message);
    add.forEach(m => starred.add(m.id)); toast('Starred ⭐');
  } else {
    await db.from('stars').delete().in('message_id', ids).eq('user_id', me.id);
    ids.forEach(i => starred.delete(i)); toast('Removed from starred');
  }
  off(); L.forEach(updateMsg);
}
async function doCopy(L) {
  const t = L.map(m => m.content).filter(Boolean).join('\n');
  if (!t) return;
  try { await copyText(t); toast('Copied'); } catch (e) { toast('Could not copy'); }
  off();
}
function doDelete(L) {
  const ids = L.map(m => m.id), mineAll = L.every(m => m.sender_id === me.id);
  const what = L.length === 1 ? 'this message' : L.length + ' messages';
  const items = [];
  if (mineAll) items.push(['🗑', 'Delete for everyone', async () => {
    const { error } = await db.from('messages').delete().in('id', ids);
    if (error) return alert(error.message);
    ids.forEach(removeMsg); off(); loadChats();
  }, true]);
  items.push(['🗑', 'Delete for me', async () => {
    const { error } = await db.from('hidden_messages').insert(ids.map(id => ({ message_id: id, user_id: me.id })));
    if (error) return alert(error.message);
    ids.forEach(id => hidden.add(id)); ids.forEach(removeMsg); off(); loadChats();
  }, !mineAll]);
  items.push(['✕', 'Cancel', () => {}]);
  waSheet('Delete ' + what + '?', items);
}
function doFwd(L) {
  fwdList = L;
  getFwd = checkList($('fwdList'), allChats().filter(canSendTo).map(c => ({ id: c.id, label: c.username, av: c })));
  $('forward').classList.remove('hidden');
  off();
}
const _fwdSend = $('fwdSend').onclick;
$('fwdSend').onclick = async () => {
  if (!fwdList) return _fwdSend && _fwdSend();
  const ids = getFwd(); if (!ids.length) return;
  const L = fwdList; fwdList = null;
  let fail = 0;
  for (const id of ids) {
    const c = chatByKey(id); if (!c) continue;
    for (const m of L) {
      const row = { ...baseRow(c), content: m.content, media_url: m.media_url, media_type: m.media_type, media_name: m.media_name,
        media_size: m.media_size, lat: m.lat, lng: m.lng, poll: m.poll, forwarded: true };
      const { data, error } = await db.from('messages').insert(row).select().single();
      if (error) { fail++; continue; }
      lastMsg[c.id] = data;
      if (current && current.id === c.id) { msgs[data.id] = data; addMsg(data, { fresh: true }); scrollDown(); }
    }
  }
  $('forward').classList.add('hidden'); renderChats();
  toast(fail ? 'Some messages could not be forwarded' : 'Forwarded');
};
$('fwdCancel').addEventListener('click', () => { fwdList = null; });

function moreItems(L) {
  const one = L.length === 1 ? L[0] : null, out = [];
  if (L.some(m => m.content)) out.push(['Copy', () => doCopy(L)]);
  if (one) {
    out.push([pinned.has(one.id) ? 'Unpin' : 'Pin', () => viaSheet(one, 'sPin')]);
    out.push(['Info', () => viaSheet(one, 'infoBtn')]);
    if (canEdit(one)) out.push([starred.has(one.id) ? 'Remove star' : 'Star', () => doStar(L)]);   // Star lives here while Edit is in the bar
    if (navigator.share && (one.content || one.media_url)) out.push(['Share', async () => {
      off(); try { await navigator.share(one.media_url ? { title: 'Just Us Three', text: one.content || '', url: one.media_url } : { text: one.content }); } catch (e) {}
    }]);
    if (one.media_url) out.push(['Save media', () => {
      off(); const a = el('a'); a.href = one.media_url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.download = one.media_name || '';
      document.body.appendChild(a); a.click(); a.remove();
    }]);
  }
  return out;
}
function toggleMore() {
  if (!more.classList.contains('hidden')) return hideMore();
  const items = moreItems(list());
  if (!items.length) return toast('No more options');
  more.textContent = '';
  items.forEach(([lb, fn]) => { const b = el('button', '', lb); b.type = 'button'; b.onclick = () => { hideMore(); fn(); }; more.appendChild(b); });
  more.classList.remove('hidden');
}

bar.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const a = b.dataset.a, L = list();
  if (a === 'x') return off();
  if (a === 'more') return toggleMore();
  if (!L.length) return off();
  if (a === 'reply') return viaSheet(L[0], 'replyBtn');
  if (a === 'edit') return viaSheet(L[0], 'editBtn');
  if (a === 'star') return doStar(L);
  if (a === 'del') return doDelete(L);
  if (a === 'fwd') return doFwd(L);
});
document.addEventListener('click', e => { if (!more.classList.contains('hidden') && !e.target.closest('#waMore,#waBar')) hideMore(); }, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && selOn) off(); });
window.addEventListener('resize', () => { if (selOn) placeEmo(); });

// Android back button (native.js asks us first): close the menu, then leave selection, then the usual
window.j3WaBack = () => {
  if (!more.classList.contains('hidden')) { hideMore(); return true; }
  if (selOn) { off(); return true; }
  return false;
};
// switching or leaving a chat clears the selection
const _openChat = openChat;
openChat = function (u, j) { off(); return _openChat(u, j); };
const _closeChat = closeChat;
closeChat = function () { off(); return _closeChat(); };

// =====================================================================================
// 3. A steadier app
// =====================================================================================
// While a theme or colour changes, pause every transition/animation for a moment so nothing half-fades or bounces.
let stillT = 0;
function still() {
  const h = document.documentElement; h.classList.add('j3-still');
  cancelAnimationFrame(stillT);
  stillT = requestAnimationFrame(() => { stillT = requestAnimationFrame(() => h.classList.remove('j3-still')); });
}
const _applyTheme = applyTheme;
applyTheme = function (id) { still(); return _applyTheme(id); };
const _setStyle = setStyle;
setStyle = function (p) { still(); return _setStyle(p); };

// Settings used to throw away and rebuild the whole theme grid / colour dots on every tap (which made the card jump
// and the buttons bounce). Now they are built once and just updated.
const _buildThemeGrid = buildThemeGrid;
buildThemeGrid = function () {
  const g = $('themeGrid');
  if (g.children.length !== THEMES.length) return _buildThemeGrid();
  [...g.children].forEach((b, i) => b.classList.toggle('sel', THEMES[i].id === document.body.dataset.theme));
};
const _buildSwatches = buildSwatches;
buildSwatches = function (box, colors, selected, onPick) {
  if (box.children.length !== colors.length) return _buildSwatches(box, colors, selected, onPick);
  [...box.children].forEach((b, i) => {
    b.classList.toggle('sel', colors[i] === selected);
    b.onclick = () => { onPick(colors[i]); buildSwatches(box, colors, colors[i], onPick); };
  });
};

// The chat list used to be rebuilt from scratch on every event (flashing avatars, losing your place).
// Now rows that did not change stay exactly as they are, and only the changed ones are swapped.
function reconcile(listEl, frag) {
  const keyOf2 = n => n.dataset.cid || ('t:' + n.textContent);
  const sigOf = n => n.className + '|' + n.innerHTML;
  const old = new Map();
  [...listEl.children].forEach(n => old.set(keyOf2(n), n));
  const out = [...frag.children].map(n => {
    const k = keyOf2(n), sig = sigOf(n), o = old.get(k);
    if (o && o._sig === sig) { o.onclick = n.onclick; old.delete(k); return o; }
    n._sig = sig; return n;
  });
  let cur = listEl.firstChild;
  out.forEach(n => { if (n === cur) cur = cur.nextSibling; else listEl.insertBefore(n, cur); });
  while (cur) { const nx = cur.nextSibling; cur.remove(); cur = nx; }
}
const _drawChats = drawChats;
drawChats = function () {
  const listEl = $('userList'), nativeRC = listEl.replaceChildren;
  listEl.replaceChildren = function (frag) {
    try { reconcile(listEl, frag); } catch (e) { nativeRC.call(listEl, frag); }
  };
  try { _drawChats(); } finally { delete listEl.replaceChildren; }
};

// When the message area changes height (pin bar, reply bar, a growing text box, the keyboard) and you were at the
// bottom, stay at the bottom instead of letting the newest message slip out of view.
let stick = true;
msgBox.addEventListener('scroll', () => { stick = nearBottom(); }, { passive: true });
if (window.ResizeObserver) new ResizeObserver(() => { if (stick && !loadingOlder) msgBox.scrollTop = msgBox.scrollHeight; }).observe(msgBox);
})();
