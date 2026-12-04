'use strict';
// ===== Just Us Three · plus6 layer: steadier Watch Party connections + stable reactions (loads LAST; adds only) =====
(() => {
const box = $('partyBox');

// ---------- Watch Party / calls: fewer duplicate servers, and an automatic relay fallback for stubborn networks ----------
const Native = window.RTCPeerConnection;
if (Native) {
  const relayOn = () => ls.get('j3_relay_force', false) || Date.now() < Number(localStorage.getItem('j3_relay_until') || 0);
  const inParty = () => box.classList.contains('host') || box.classList.contains('viewer');
  const isTurn = s => [].concat(s.urls || []).some(u => /^turns?:/i.test(u));
  function Wrapped(cfg, ...rest) {
    let c = cfg;
    try {
      if (c && Array.isArray(c.iceServers)) {
        const seen = new Set();   // the same server listed twice doubles the candidates to send, which slows connecting
        c = { ...c, iceServers: c.iceServers.filter(s => { const k = JSON.stringify([s.urls, s.username, s.credential]); if (seen.has(k)) return false; seen.add(k); return true; }) };
        if (inParty() && relayOn() && c.iceServers.some(isTurn)) c.iceTransportPolicy = 'relay';
      }
    } catch (e) { c = cfg; }
    const pc = new Native(c, ...rest);
    try {
      if (inParty() && !relayOn()) {
        // if both sides swapped details but the connection is still stuck after 9s, use the relay from now on
        setTimeout(() => {
          const s = pc.iceConnectionState;
          if (s === 'checking' || s === 'failed' || s === 'disconnected') localStorage.setItem('j3_relay_until', String(Date.now() + 30 * 60000));
        }, 9000);
      }
    } catch (e) {}
    return pc;
  }
  Wrapped.prototype = Native.prototype;
  Object.setPrototypeOf(Wrapped, Native);
  window.RTCPeerConnection = Wrapped;
}
// manual switch (profile): for a friend whose network never connects
const row = document.createElement('label'); row.className = 'row';
row.innerHTML = '<span>Watch Party: always use relay</span><input type="checkbox" id="relayToggle">';
$('hapToggle').closest('label').before(row);
$('relayToggle').checked = !!ls.get('j3_relay_force', false);
$('relayToggle').onchange = e => { ls.set('j3_relay_force', e.target.checked); toast(e.target.checked ? 'Relay on for the next party' : 'Relay off'); };

// ---------- reactions: one load at a time, results swapped in all at once (fixes 2 / 3 hearts and flicker) ----------
const pend = {};   // my reaction changes that the server has not confirmed yet: id -> emoji or null
let rxBusy = false, rxAgain = false;
loadReactions = async function () {
  if (rxBusy) { rxAgain = true; return; }
  rxBusy = true;
  try {
    do {
      rxAgain = false;
      const ids = visibleIds(), fresh = {};
      if (ids.length) {
        const { data, error } = await db.from('reactions').select('*').in('message_id', ids);
        if (error) break;
        (data || []).forEach(r => { (fresh[r.message_id] = fresh[r.message_id] || []).push(r); });
      }
      Object.keys(pend).forEach(id => {
        const list = (fresh[id] || []).filter(r => r.user_id !== me.id);
        if (pend[id]) list.push({ message_id: Number(id), user_id: me.id, emoji: pend[id] });
        fresh[id] = list;
      });
      reacts = fresh;
      ids.forEach(renderReacts);
    } while (rxAgain);
  } finally { rxBusy = false; }
};
const _react = react;
react = async function (id, emoji) {
  const mine = (reacts[id] || []).find(r => r.user_id === me.id);
  pend[id] = mine && mine.emoji === emoji ? null : emoji;
  try { await _react(id, emoji); } finally { setTimeout(() => { delete pend[id]; }, 1500); }
};
})();
