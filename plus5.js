'use strict';
// ===== Just Us Three · plus5 layer: subtitle options + audio/subtitle choice (loads AFTER party.js) =====
(() => {
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
const LANG = { eng: 'English', en: 'English', fre: 'French', fra: 'French', fr: 'French', spa: 'Spanish', es: 'Spanish', por: 'Portuguese', pt: 'Portuguese',
  ger: 'German', deu: 'German', de: 'German', ita: 'Italian', it: 'Italian', rus: 'Russian', ru: 'Russian', ara: 'Arabic', ar: 'Arabic', hin: 'Hindi', hi: 'Hindi',
  jpn: 'Japanese', ja: 'Japanese', kor: 'Korean', ko: 'Korean', chi: 'Chinese', zho: 'Chinese', zh: 'Chinese', tur: 'Turkish', dut: 'Dutch', nld: 'Dutch',
  pol: 'Polish', swe: 'Swedish', yor: 'Yoruba', und: 'Unknown' };
const lang = c => LANG[(c || '').toLowerCase()] || (c ? c.toUpperCase() : 'Unknown');
const dialog = build => {
  const o = el('div', 'overlay dim'), c = el('div', 'card');
  o.appendChild(c); build(c, () => o.remove());
  document.body.appendChild(o); return o;
};

// ---------- choose audio language + built-in subtitles (only asked when there is a real choice) ----------
window.j3PickTracks = info => new Promise(res => {
  const al = info.al || [], subs = (info.subs || []).filter(s => s.text);
  if (al.length < 2 && subs.length < 2) return res(null);
  dialog((c, close) => {
    c.appendChild(el('h3', '', 'Choose audio and subtitles'));
    let aSel = null, sSel = null;
    if (al.length > 1) {
      c.appendChild(el('div', 'lab', 'Audio language'));
      aSel = el('select');
      al.forEach((a, i) => { const o = el('option', '', lang(a.lang) + ' · ' + a.codec + (a.ch ? ' · ' + a.ch : '')); o.value = i; aSel.appendChild(o); });
      c.appendChild(aSel);
    }
    const def = (subs.find(s => /^(eng|en)$/i.test(s.lang)) || subs[0] || { ord: -1 }).ord;
    if (subs.length) {
      c.appendChild(el('div', 'lab', 'Subtitles'));
      sSel = el('select');
      const none = el('option', '', 'No subtitles'); none.value = -1; sSel.appendChild(none);
      subs.forEach(s => { const o = el('option', '', lang(s.lang) + ' · ' + s.codec); o.value = s.ord; sSel.appendChild(o); });
      sSel.value = def; c.appendChild(sSel);
    }
    const go = el('button', '', 'Start'); go.type = 'button';
    go.onclick = () => { const r = { a: aSel ? Number(aSel.value) : 0, s: sSel ? Number(sSel.value) : def }; close(); res(r); };
    c.appendChild(go);
  });
});

// ---------- the "Subtitles" button now opens a small menu (the old file picker is the first entry) ----------
const cleanTitle = t => {
  t = (t || '').replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[._]+/g, ' ');
  const y = t.match(/^(.*?)\b((?:19|20)\d{2})\b/);
  t = y && y[1].trim() ? y[1].trim() + ' ' + y[2] : t.replace(/\b(1080p|720p|480p|2160p|4k|bluray|brrip|web-?dl|webrip|hdrip|x26[45]|hevc|aac|dts)\b.*$/i, '');
  return t.trim();
};
const openLink = url => { const a = el('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; document.body.appendChild(a); a.click(); a.remove(); };
let offset = 0;
const SIZES = [['Small', 15], ['Medium', 20], ['Large', 27]];
const setSize = px => { document.documentElement.dataset.subsz = '1'; document.documentElement.style.setProperty('--subsz', px + 'px'); ls.set('j3_subsz', px); };
const savedSz = ls.get('j3_subsz', 0); if (savedSz) setSize(savedSz);
function subMenu() {
  dialog((c, close) => {
    c.appendChild(el('h3', '', 'Subtitles'));
    const btn = (txt, fn) => { const b = el('button', 'secondary', txt); b.type = 'button'; b.onclick = fn; c.appendChild(b); return b; };
    btn('📁 Load a subtitle file (.srt / .vtt)', () => { close(); $('partySubFile').click(); });
    const title = cleanTitle($('partyTitle').textContent), q = encodeURIComponent(title);
    c.appendChild(el('div', 'lab', 'Find subtitles online' + (title ? ' for "' + title + '"' : '')));
    btn('🔎 OpenSubtitles', () => openLink('https://www.opensubtitles.org/en/search2/sublanguageid-eng/moviename-' + q));
    btn('🔎 Search the web', () => openLink('https://www.google.com/search?q=' + q + '+english+subtitles+srt'));
    c.appendChild(el('div', 'lab', 'Download the .srt, come back here and load it.'));
    c.appendChild(el('div', 'lab', 'Timing (if the words come too early or late)'));
    const row = el('div', 'subrow'), v = el('span', 'v', offset ? (offset > 0 ? '+' : '') + offset.toFixed(1) + 's' : '0.0s');
    const nudge = d => () => { if (!window.j3ShiftSubs) return; offset = Math.round((offset + d) * 10) / 10; window.j3ShiftSubs(d); v.textContent = (offset > 0 ? '+' : '') + offset.toFixed(1) + 's'; };
    const m = el('button', 'secondary', '− 0.5s'), p = el('button', 'secondary', '+ 0.5s');
    m.type = p.type = 'button'; m.onclick = nudge(-0.5); p.onclick = nudge(0.5);
    row.append(m, v, p); c.appendChild(row);
    c.appendChild(el('div', 'lab', 'Text size'));
    const sz = el('div', 'subrow');
    SIZES.forEach(([n, px]) => { const b = el('button', 'secondary', n); b.type = 'button'; b.onclick = () => setSize(px); sz.appendChild(b); });
    c.appendChild(sz);
    btn('Close', close);
  });
}
$('partySubBtn').addEventListener('click', e => { e.stopImmediatePropagation(); e.preventDefault(); subMenu(); }, true);
})();
