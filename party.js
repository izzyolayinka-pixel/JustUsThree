'use strict';
// ===== Just Us Three · Watch Party =====
// One person (the host) picks a movie file from their own phone/computer. The file is
// NEVER uploaded: the host's <video> plays it locally, video.captureStream() grabs the
// live picture + sound, and that stream is sent peer-to-peer (WebRTC) to everyone else
// in the chat. Signalling (invites, offers, answers, ICE) travels over presenceCh, the
// same Supabase Realtime channel the 1-to-1 calls and typing indicators already use,
// under its own event name: 'party'. Play / pause / seek / subtitles travel over a
// WebRTC data channel, so they cost nothing on Supabase.
//
// Playback engine (host only), tried in this order:
//   1. native    : URL.createObjectURL(file) straight into <video>. Instant.
//   2. sidecar   : picture plays natively but the sound can't be decoded (AC3/DTS/...).
//                  ffmpeg.wasm turns ONLY the audio into AAC; a hidden <audio> plays it
//                  in lock-step with the video and both are captured together.
//   3. remux     : the browser can't open the container/picture at all (AVI, FLV, WMV,
//                  odd codecs). ffmpeg.wasm repacks to MP4 (video copied, audio -> AAC),
//                  and only if that still won't play, re-encodes the picture to H.264.
// Everything lives inside one function so it can't clash with names in your other files.
// It uses these globals from your other files: $ me friends members current blocked online
// presenceCh chatByKey openChat toast nameOf deliver replyTo beep notify ICE.

(function () {

// ---------- settings you may want to change ----------
const FF_VER = '0.12.10';                 // @ffmpeg/ffmpeg (JS side)
const CORE_VER = '0.12.6';                // @ffmpeg/core   (single-threaded wasm, no special headers needed)
const FF_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@${FF_VER}/dist/umd`;
const CORE_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VER}/dist/umd`;
const TRANSCODE_H = 480;                  // last-resort picture re-encode height (small = faster)
const STREAM_LAG = 0.25;                  // seconds the picture trails the data channel (subtitle timing)
const VIDEO_EXT = /\.(mp4|m4v|mkv|webm|avi|mov|flv|wmv|ts|m2ts|mts|mpg|mpeg|3gp|ogv|divx|vob|asf|rmvb)$/i;
const SAFE_COPY = ['h264', 'vp8', 'vp9', 'av1'];   // picture codecs browsers play inside MP4/WebM

// ---------- state ----------
// party = { key, chat, role: 'idle'|'prep'|'host'|'viewer', pid, hostId, hostName, title, mode, file,
//           peers:{uid:{pc,dc,pending,name}}, stream, job, pc, dc, sync, dur, cues, vtt, subsOn, ... }
let party = null;
let blobUrls = [];            // every blob: URL we create, revoked on cleanup
let ffInst = null, ffLogHook = null, ffUrls = [];
let outQ = [], outT = null;   // gentle pacing for signalling messages
let seekDrag = false, quietT = null, tickN = 0, inviteInfo = null, dragDepth = 0;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rid = () => Math.random().toString(36).slice(2, 10);
const extOf = n => ((n || '').match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
const nameNoExt = n => (n || 'Movie').replace(/\.[a-z0-9]+$/i, '');
const trackUrl = u => { blobUrls.push(u); return u; };
const canCapture = () => !!(HTMLMediaElement.prototype.captureStream || HTMLMediaElement.prototype.mozCaptureStream);
function fmtT(s) {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
}
// STUN alone fails on many phone networks (carrier NAT). A TURN relay fixes that. Add ONE of these to config.js:
//   turnApi: 'https://YOURAPP.metered.live/api/v1/turn/credentials?apiKey=YOURKEY'   (free key from metered.ca/tools/openrelay)
//   turn:    [{ urls: 'turn:host:443', username: '..', credential: '..' }]
let iceCache = null;
async function getIce() {
  if (iceCache && Date.now() - iceCache.at < 10 * 60000) return iceCache;
  const base = (typeof ICE !== 'undefined' && ICE.iceServers) || [{ urls: 'stun:stun.l.google.com:19302' }];
  const C = window.J3_CONFIG || {};
  let extra = Array.isArray(C.turn) ? C.turn.slice() : [];
  if (C.turnApi) {
    try {
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 5000);
      const j = await (await fetch(C.turnApi, { signal: ctl.signal })).json();
      clearTimeout(t);
      if (Array.isArray(j)) extra = extra.concat(j);
    } catch (e) { console.warn('[party] could not fetch TURN credentials', e); }
  }
  iceCache = { cfg: { iceServers: [...base, ...extra], iceCandidatePoolSize: 2 }, turn: extra.length > 0, at: Date.now() };
  return iceCache;
}

// ---------- signalling over presenceCh (event name: 'party') ----------
// to = a user id (one person) or 'g:<groupId>' (everyone in that group). Paced so a burst of
// ICE candidates can't trip Supabase's per-second broadcast limit.
function psig(to, payload, now) {
  if (!presenceCh || !me) return;
  const msg = { ...payload, from: me.id, to, pid: payload.pid || (party && party.pid) || null };
  const send = () => presenceCh.send({ type: 'broadcast', event: 'party', payload: msg });
  if (now) return send();
  outQ.push(send);
  if (!outT) outT = setInterval(() => { const f = outQ.shift(); if (f) f(); else { clearInterval(outT); outT = null; } }, 60);
}
const inChat = uid => party && (party.chat.isGroup ? (members[party.chat.gid] || []).some(r => r.user_id === uid) : party.chat.id === uid);

// every signal that reaches us lands here (wired up in extras.js → startRealtime)
function partySignal(p) {
  if (!me || !p || p.from === me.id) return;
  const group = typeof p.to === 'string' && p.to.startsWith('g:');
  let key = null;
  if (group) {
    const g = chatByKey(p.to);
    if (g && (members[g.gid] || []).some(r => r.user_id === p.from)) key = p.to;
  } else if (p.to === me.id) {
    const f = friends.find(x => x.id === p.from);
    if (f && !blocked.has(f.id)) key = p.from;
  }
  if (!key) return;
  switch (p.type) {
    case 'invite': return onInvite(p, key);
    case 'who':
      if (party && party.key === key) { if (party.role === 'host') sendInvite(); else if (party.opener) psig(party.chat.id, { type: 'open', name: me.username }); }
      return;
    case 'open': return onOpen(p, key);
    case 'lobbyend': if (party && party.role === 'idle' && party.lobbyBy === p.from) partyClose(); return;
    case 'end': return onEnd(p);
  }
  // everything below is one-to-one and must belong to the party we are in
  if (!party || party.pid !== p.pid) return;
  if (p.type === 'join') hostAddPeer(p.from, p.name);
  else if (p.type === 'answer') hostAnswer(p);
  else if (p.type === 'bye') { hostDropPeer(p.from); uiWho(); }
  else if (p.type === 'offer') viewerOffer(p);
  else if (p.type === 'ice') addIce(p);
}

// ---------- small UI helpers ----------
function showBox(on) { $('partyBox').classList.toggle('hidden', !on); }
function setRole(role) {
  party.role = role;
  const b = $('partyBox');
  ['idle', 'prep', 'host', 'viewer'].forEach(r => b.classList.toggle(r, r === role));
  b.classList.remove('quiet');
  uiTitle(); uiWho();
  $('partyChangeBtn').classList.toggle('hidden', role === 'prep');
}
function uiTitle() {
  $('partyTitle').textContent = party && party.title ? '🎬 ' + party.title : '🎬 Watch Party';
}
function uiWho() {
  if (!party) return;
  let s = '';
  if (party.role === 'host') {
    const n = Object.values(party.peers).filter(p => p.connected).length;
    s = n ? 'You are hosting · ' + n + ' watching' : 'You are hosting · waiting for friends to join…';
  } else if (party.role === 'viewer') s = 'Hosted by ' + (party.hostName || 'a friend');
  else if (party.role === 'idle') s = party.lobbyBy ? (party.lobbyName || 'A friend') + ' opened this · waiting for a movie (or drop one yourself)' : 'Waiting for a movie…';
  $('partyWho').textContent = s;
}
function busy(text, frac) {
  $('partyBusy').classList.remove('hidden');
  $('partyBusyText').textContent = text;
  const w = $('partyBarWrap');
  if (frac == null) w.classList.add('indet');
  else { w.classList.remove('indet'); $('partyBarFill').style.width = Math.round(Math.max(0, Math.min(1, frac)) * 100) + '%'; }
}
const unbusy = () => $('partyBusy').classList.add('hidden');
function wake() {                     // show controls, hide them again after 3 s while playing
  const b = $('partyBox');
  b.classList.remove('quiet');
  clearTimeout(quietT);
  quietT = setTimeout(() => {
    if (party && (party.role === 'host' || party.role === 'viewer') && isPlaying()) b.classList.add('quiet');
  }, 3000);
}
function isPlaying() {
  if (!party) return false;
  const v = $('partyVid');
  return party.role === 'host' ? (!v.paused && !v.ended) : !!(party.sync && party.sync.playing);
}

// ---------- subtitles: .srt / .vtt -> WebVTT -> cues ----------
function srtToVtt(srt) {
  const txt = srt.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  const body = txt.replace(/(\d{1,2}):(\d{2}):(\d{2}),(\d{1,3})/g, (_, h, m, s, ms) => h.padStart(2, '0') + ':' + m + ':' + s + '.' + ms.padEnd(3, '0'));
  return 'WEBVTT\n\n' + body + '\n';
}
function parseVtt(vtt) {
  const ts = s => {
    const m = s.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/);
    return m ? (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4].padEnd(3, '0')) / 1000 : NaN;
  };
  const cues = [];
  vtt.replace(/\r\n?/g, '\n').split(/\n{2,}/).forEach(block => {
    const lines = block.split('\n');
    const i = lines.findIndex(l => l.includes('-->'));
    if (i < 0) return;
    const [a, rest] = lines[i].split('-->');
    const s = ts(a), e = ts(rest.trim().split(/\s+/)[0]);
    if (isNaN(s) || isNaN(e)) return;
    const t = lines.slice(i + 1).join('\n').replace(/<[^>]+>/g, '').replace(/\{\\an?\d\}/g, '')
      .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
    if (t) cues.push({ s, e, t });
  });
  return cues.sort((x, y) => x.s - y.s);
}
async function readText(file) {             // UTF-8 first, then Windows-1252 (very common for old .srt files)
  const buf = await file.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch (e) { return new TextDecoder('windows-1252').decode(buf); }
}
async function loadSubs(file) {
  if (!party) return;
  try {
    const text = await readText(file);
    const vtt = /^\uFEFF?WEBVTT/.test(text) ? text : srtToVtt(text);
    const cues = parseVtt(vtt);
    if (!cues.length) return toast('No subtitles found in that file');
    party.cues = cues; party.vtt = vtt; party.subsOn = true;
    if (file.name !== 'embedded.srt') { party.userSubs = true; party.subSel = -2; party.subFileName = file.name; }
    uiCC();
    if (party.role === 'host') sendSubs();           // viewers get them too
    toast('Subtitles loaded (' + cues.length + ' lines)');
  } catch (e) { alert('Could not read that subtitle file.'); }
}
function renderSub(t) {
  const box = $('partySub');
  uiCC();
  let txt = '';
  if (party && party.subsOn && party.cues && party.cues.length) {
    const c = party.cues;
    let lo = 0, hi = c.length - 1, idx = -1;          // last cue that starts at or before t
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (c[mid].s <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
    for (let k = idx; k >= 0 && k > idx - 4; k--) if (c[k].e > t) { txt = c[k].t; break; }
  }
  if (box.dataset.t === txt) return;
  box.dataset.t = txt;
  box.textContent = '';
  if (txt) { const s = document.createElement('span'); s.textContent = txt; box.appendChild(s); }
}
function sendSubs(peer) {
  if (!party || !party.vtt) return hostSend({ k: 'nosubs' }, peer);
  const id = rid(), size = 12000, n = Math.ceil(party.vtt.length / size);
  for (let i = 0; i < n; i++) hostSend({ k: 'subs', id, i, n, d: party.vtt.slice(i * size, (i + 1) * size) }, peer);
}

// ---------- ffmpeg.wasm (single-threaded core, loaded from the CDN only when needed) ----------
function loadScript(src) {
  return new Promise((res, rej) => {
    if (window.FFmpegWASM) return res();
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('Could not download the converter. Check your internet.'));
    document.head.appendChild(s);
  });
}
// Browsers refuse to start a Worker from another website's URL, so we download the files
// and hand ffmpeg local blob: copies instead. (The service worker caches them after the first time.)
async function blobUrl(url, type, label) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Download failed (' + res.status + ')');
  const reader = res.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    if (label) busy(label + ' ' + (got / 1048576).toFixed(0) + ' MB', null);
  }
  const u = URL.createObjectURL(new Blob(parts, { type }));
  ffUrls.push(u);
  return u;
}
async function ffLoad() {
  if (ffInst) return ffInst;
  let lastErr = null;
  for (const host of ['https://cdn.jsdelivr.net/npm', 'https://unpkg.com']) {
    try { return await ffLoadFrom(host); }
    catch (e) { lastErr = e; console.warn('[party] converter download failed from', host, e); ffStop(); }
  }
  throw new Error('Could not load the video converter (' + ((lastErr && lastErr.message) || 'network problem') + '). Check your internet and try again.');
}
async function ffLoadFrom(host) {
  const ffBase = host + '/@ffmpeg/ffmpeg@' + FF_VER + '/dist/umd';
  const coreBase = host + '/@ffmpeg/core@' + CORE_VER + '/dist/umd';
  busy('Downloading the video converter (one-time, about 30 MB)…', null);
  await loadScript(ffBase + '/ffmpeg.js');
  let chunk = '814.ffmpeg.js';
  try { const m = (await (await fetch(ffBase + '/ffmpeg.js')).text()).match(/(\d+\.ffmpeg\.js)/); if (m) chunk = m[1]; } catch (e) {}
  const coreURL = await blobUrl(coreBase + '/ffmpeg-core.js', 'text/javascript');
  const wasmURL = await blobUrl(coreBase + '/ffmpeg-core.wasm', 'application/wasm', 'Downloading the video converter…');
  const classWorkerURL = await blobUrl(ffBase + '/' + chunk, 'text/javascript');
  const ff = new window.FFmpegWASM.FFmpeg();
  ff.on('log', e => { if (ffLogHook) ffLogHook(e.message); });
  busy('Starting the converter…', null);
  await ff.load({ coreURL, wasmURL, classWorkerURL });
  ffInst = ff;
  return ff;
}
function ffStop() {                                   // kills the worker and frees its memory
  if (ffInst) { try { ffInst.terminate(); } catch (e) {} ffInst = null; }
  ffLogHook = null;
  ffUrls.forEach(u => URL.revokeObjectURL(u));
  ffUrls = [];
}
// Mount the picked file read-only (WORKERFS) so even a 3 GB movie is read lazily, not copied into memory.
async function ffMount(ff, file) {
  const ext = extOf(file.name) || 'bin';
  const wrapped = new File([file], 'input.' + ext);   // plain ASCII name, no copy
  try {
    await ff.createDir('/in');
    await ff.mount('WORKERFS', { files: [wrapped] }, '/in');
    return { path: '/in/input.' + ext, done: async () => { try { await ff.unmount('/in'); await ff.deleteDir('/in'); } catch (e) {} } };
  } catch (e) {
    if (file.size > 900 * 1048576) throw new Error('This file is too large to convert in the browser.');
    await ff.writeFile('/input.' + ext, new Uint8Array(await file.arrayBuffer()));
    return { path: '/input.' + ext, done: async () => { try { await ff.deleteFile('/input.' + ext); } catch (e) {} } };
  }
}
// ask ffmpeg what is inside the file: duration, picture codec(s), audio codec(s)
async function ffProbe(ff, path) {
  const info = { dur: 0, v: [], a: [], al: [], subs: [] };
  let finished = false;
  ffLogHook = line => {
    if (finished) return;
    if (/^Output #0/.test(line)) { finished = true; return; }
    let m;
    if ((m = line.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/))) info.dur = +m[1] * 3600 + +m[2] * 60 + +m[3];
    if ((m = line.match(/Stream #\d+:\d+.*?: Video: (\w+)/)) && !/attached pic/.test(line)) info.v.push(m[1].toLowerCase());
    if ((m = line.match(/Stream #\d+:\d+.*?: Audio: (\w+)/))) info.a.push(m[1].toLowerCase());
    try {
      if ((m = line.match(/Stream #\d+:\d+(?:\[[^\]]*\])?(?:\((\w+)\))?.*?: Audio: (\w+)(.*)/))) {
        info.al.push({ lang: m[1] || '', codec: m[2].toLowerCase(), ch: (m[3].match(/\b(mono|stereo|5\.1|7\.1)/) || [''])[0] });
      }
      if ((m = line.match(/Stream #\d+:\d+(?:\[[^\]]*\])?(?:\((\w+)\))?.*?: Subtitle: (\w+)/))) {
        const codec = m[2].toLowerCase();
        info.subs.push({ ord: info.subs.length, lang: m[1] || '', codec, text: ['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text', 'subviewer'].includes(codec) });
      }
    } catch (e) {}
  };
  try { await ff.exec(['-i', path, '-t', '0.01', '-f', 'null', '-']); } finally { ffLogHook = null; }
  return info;
}
// ---- audio language + built-in subtitles (extra; every step is guarded) ----
function defaultSub(info) {
  const t = (info.subs || []).filter(s => s.text);
  if (!t.length) return -1;
  return (t.find(s => /^(eng|en)$/i.test(s.lang)) || t[0]).ord;
}
async function pickTracks(info) {
  try {
    if (party && party.want) {                          // chosen in the Tracks panel
      const w = party.want;
      party.curA = Math.max(0, w.a | 0);
      return { a: party.curA, s: w.s === -2 ? defaultSub(info) : w.s };
    }
  } catch (e) {}
  try {
    if (window.j3PickTracks) {
      const r = await window.j3PickTracks(info);
      if (r) return { a: Math.max(0, r.a | 0), s: typeof r.s === 'number' ? r.s : -1 };
    }
  } catch (e) {}
  if (party) party.curA = 0;
  return { a: 0, s: defaultSub(info) };
}
async function extractSubs(ff, m, info, pick) {
  try {
    if (!pick || pick.s < 0 || (party && party.cues && party.cues.length)) return;
    await ffRun(ff, ['-i', m.path, '-map', '0:s:' + pick.s, '-c:s', 'srt', '/sub.srt'], info.dur, 'Reading subtitles…');
    const data = await ff.readFile('/sub.srt');
    try { await ff.deleteFile('/sub.srt'); } catch (e) {}
    if (data && data.length > 20) await loadSubs(new File([data], 'embedded.srt', { type: 'text/plain' }));
  } catch (e) { console.warn('[party] no built-in subtitles', e); }
}
function shiftSubs(sec) {
  if (!party || !party.cues || !party.cues.length) return;
  party.cues = party.cues.map(c => ({ s: Math.max(0, c.s + sec), e: Math.max(0, c.e + sec), t: c.t }));
  const f = x => { const T = Math.round(x * 1000), p2 = (n, w) => String(n).padStart(w, '0');
    return p2(Math.floor(T / 3600000), 2) + ':' + p2(Math.floor(T / 60000) % 60, 2) + ':' + p2(Math.floor(T / 1000) % 60, 2) + '.' + p2(T % 1000, 3); };
  party.vtt = 'WEBVTT\n\n' + party.cues.map(c => f(c.s) + ' --> ' + f(c.e) + '\n' + c.t).join('\n\n') + '\n';
  if (party.role === 'host') sendSubs();
}
window.j3ShiftSubs = shiftSubs;
async function ffRun(ff, args, dur, label) {
  const onP = ({ progress, time }) => {
    const f = dur && time > 0 ? time / 1e6 / dur : progress;
    busy(label + ' ' + Math.round(Math.max(0, Math.min(1, f)) * 100) + '%', f);
  };
  busy(label, null);
  ff.on('progress', onP);
  try { const code = await ff.exec(args); if (code !== 0) throw new Error('The converter could not read this file.'); }
  finally { ff.off('progress', onP); }
}

// ---------- reading subtitles straight out of the movie file (MKV / WebM / MP4 / M4V / MOV) ----------
// No converter download, no network: the file is read in small pieces, only the track list and the
// text-subtitle blocks are decoded, everything else (picture, sound) is skipped.
const CONTAINER_EXT = /\.(mkv|mka|webm|mp4|m4v|mov|3gp)$/i;
const READ_WIN = 2 * 1048576;
class FileWin {
  constructor(file) { this.f = file; this.pos = 0; this.buf = new Uint8Array(0); this.size = file.size; }
  async at(pos, len) {                               // bytes [pos, pos+len) (shorter at the end of the file)
    const end = Math.min(this.size, pos + len);
    if (pos < 0 || pos >= this.size) return new Uint8Array(0);
    if (pos >= this.pos && end <= this.pos + this.buf.length) return this.buf.subarray(pos - this.pos, end - this.pos);
    const stop = Math.min(this.size, pos + Math.max(len, READ_WIN));
    this.buf = new Uint8Array(await this.f.slice(pos, stop).arrayBuffer());
    this.pos = pos;
    return this.buf.subarray(0, end - pos);
  }
}
const u8str = a => new TextDecoder('utf-8').decode(a).replace(/\0+$/, '');
const u8uint = a => { let v = 0; for (let i = 0; i < a.length; i++) v = v * 256 + a[i]; return v; };
const cleanCueText = t => t.replace(/\r\n?/g, '\n').replace(/\{\\[^}]*\}/g, '').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
const assText = raw => {                              // "ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text"
  const t = raw.replace(/\r\n?/g, '\n').split(',').slice(8).join(',');
  if (/\{[^}]*\\p[1-9]/.test(t)) return '';           // drawing commands, not text
  return cleanCueText(t.replace(/\\N/g, '\n').replace(/\\n/g, ' ').replace(/\\h/g, ' '));
};
const vintLen = b => { let l = 1; while (l <= 8 && !(b & (0x100 >> l))) l++; return l; };
function ebmlId(a, o) { if (o >= a.length) return null; const l = vintLen(a[o]); if (l > 4 || o + l > a.length) return null; let id = 0; for (let i = 0; i < l; i++) id = id * 256 + a[o + i]; return [id, l]; }
function ebmlSize(a, o) {
  if (o >= a.length) return null; const l = vintLen(a[o]); if (l > 8 || o + l > a.length) return null;
  let v = a[o] & (0xFF >> l), unk = v === (0xFF >> l);
  for (let i = 1; i < l; i++) { v = v * 256 + a[o + i]; if (a[o + i] !== 0xFF) unk = false; }
  return [unk ? -1 : v, l];
}
function ebmlKids(a, fn) {
  for (let o = 0; o < a.length;) {
    const i = ebmlId(a, o); if (!i) break;
    const s = ebmlSize(a, o + i[1]); if (!s) break;
    const b = o + i[1] + s[1], len = s[0] < 0 ? a.length - b : Math.min(s[0], a.length - b);
    fn(i[0], a.subarray(b, b + len)); o = b + len;
  }
}
const chLabel = n => n === 1 ? 'mono' : n === 2 ? 'stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : n ? n + 'ch' : '';
const SUB_TEXT = { 'S_TEXT/UTF8': 'srt', 'S_TEXT/ASCII': 'srt', 'S_TEXT/ASS': 'ass', 'S_TEXT/SSA': 'ass', 'S_TEXT/WEBVTT': 'vtt', 'D_WEBVTT/SUBTITLES': 'vtt', 'D_WEBVTT/CAPTIONS': 'vtt' };

async function scanMkv(file, onProgress, cancelled) {
  const w = new FileWin(file);
  const H = async pos => {
    const a = await w.at(pos, 16); const i = ebmlId(a, 0); if (!i) return null;
    const s = ebmlSize(a, i[1]); if (!s) return null;
    return { id: i[0], size: s[0], hl: i[1] + s[1] };
  };
  let h = await H(0);
  if (!h || h.id !== 0x1A45DFA3) throw new Error('not matroska');
  let pos = h.hl + h.size;
  h = await H(pos);
  if (!h || h.id !== 0x18538067) throw new Error('no segment');
  pos += h.hl;
  const segEnd = h.size < 0 ? file.size : Math.min(file.size, pos + h.size);
  let scale = 1000000;
  const tracks = [], byNum = {};
  const readBody = async (at, len) => (await w.at(at, len)).slice();
  const emit = (T, startMs, durMs, payload) => {
    let t = T.kind === 'ass' ? assText(u8str(payload))
      : T.kind === 'vtt' ? cleanCueText(u8str(payload).replace(/\r\n?/g, '\n').split('\n').slice(2).join('\n'))   // settings line, id line, then the text
      : cleanCueText(u8str(payload));
    if (!t) return;
    const s = startMs / 1000, e = (durMs > 0 ? startMs + durMs : startMs + 3000) / 1000;
    const last = T.cues[T.cues.length - 1];
    if (last && last.s === s && last.t === t) return;
    T.cues.push({ s, e, t });
  };
  const peek = async (b, size, cts) => {               // Block / SimpleBlock header -> subtitle track + time + text bytes
    const a = await w.at(b, 16); if (!a.length) return null;
    const l = vintLen(a[0]); if (l > 8) return null;
    let tn = a[0] & (0xFF >> l); for (let i = 1; i < l; i++) tn = tn * 256 + a[i];
    const T = byNum[tn]; if (!T || !T.text) return null;
    let rel = (a[l] << 8) | a[l + 1]; if (rel & 0x8000) rel -= 0x10000;
    if ((a[l + 2] >> 1) & 3) return null;              // laced blocks are not used for subtitles
    const data = await readBody(b + l + 3, size - l - 3);
    return { T, ms: (cts + rel) * scale / 1e6, data };
  };
  const cluster = async (bodyAt, size) => {
    const end = size < 0 ? Infinity : Math.min(bodyAt + size, file.size);
    let p = bodyAt, cts = 0;
    while (p < end) {
      const e = await H(p); if (!e) break;
      if (size < 0 && [0x1F43B675, 0x1C53BB6B, 0x1254C367, 0x1043A770, 0x1549A966, 0x1654AE6B].includes(e.id)) return p;
      if (e.size < 0) break;
      const b = p + e.hl;
      if (e.id === 0xE7) cts = u8uint(await w.at(b, e.size));
      else if (e.id === 0xA3) { const r = await peek(b, e.size, cts); if (r) emit(r.T, r.ms, -1, r.data); }
      else if (e.id === 0xA0) {
        let q = b, dur = -1, r = null; const gEnd = b + e.size;
        while (q < gEnd) {
          const c = await H(q); if (!c || c.size < 0) break;
          const cb = q + c.hl;
          if (c.id === 0xA1) r = await peek(cb, c.size, cts);
          else if (c.id === 0x9B) dur = u8uint(await w.at(cb, c.size)) * scale / 1e6;
          q = cb + c.size;
        }
        if (r) emit(r.T, r.ms, dur, r.data);
      }
      p = b + e.size;
    }
    return p;
  };
  let last = 0;
  while (pos < segEnd) {
    if (cancelled && cancelled()) throw new Error('cancelled');
    h = await H(pos); if (!h) break;
    const bodyAt = pos + h.hl;
    if (h.id === 0x1F43B675) {
      pos = await cluster(bodyAt, h.size);
      if (onProgress && Date.now() - last > 300) { last = Date.now(); onProgress(pos / file.size); }
      continue;
    }
    if (h.size < 0) break;
    if (h.id === 0x1549A966 && h.size < 65536) {
      ebmlKids(await readBody(bodyAt, h.size), (id, d) => { if (id === 0x2AD7B1) scale = u8uint(d) || 1000000; });
    } else if (h.id === 0x1654AE6B && h.size < 8388608) {
      ebmlKids(await readBody(bodyAt, h.size), (id, d) => {
        if (id !== 0xAE) return;
        const T = { num: 0, type: 0, codec: '', lang: 'eng', name: '', def: true, forced: false, ch: 0, cues: [] };
        ebmlKids(d, (i2, v) => {
          if (i2 === 0xD7) T.num = u8uint(v); else if (i2 === 0x83) T.type = u8uint(v); else if (i2 === 0x86) T.codec = u8str(v);
          else if (i2 === 0x22B59C) T.lang = u8str(v); else if (i2 === 0x22B59D) T.bcp = u8str(v);
          else if (i2 === 0x536E) T.name = u8str(v); else if (i2 === 0x88) T.def = u8uint(v) === 1;
          else if (i2 === 0x55AA) T.forced = u8uint(v) === 1;
          else if (i2 === 0xE1) ebmlKids(v, (i3, x) => { if (i3 === 0x9F) T.ch = u8uint(x); });
        });
        T.kind = SUB_TEXT[T.codec] || '';
        T.text = T.type === 17 && !!T.kind;
        if (/forced/i.test(T.name)) T.forced = true;
        tracks.push(T); byNum[T.num] = T;
      });
    }
    pos = bodyAt + h.size;
  }
  const lang = T => (T.bcp ? T.bcp.split('-')[0] : T.lang) || 'und';
  return {
    kind: 'mkv',
    audio: tracks.filter(T => T.type === 2).map(T => ({ lang: lang(T), codec: T.codec.replace(/^A_/, '').split(/[\/_]/)[0], ch: chLabel(T.ch), name: T.name, def: T.def })),
    subs: tracks.filter(T => T.type === 17).map(T => ({ lang: lang(T), name: T.name, codec: T.kind || T.codec.replace(/^S_/, ''), text: T.text, def: T.def, forced: T.forced,
      cues: T.text ? T.cues.sort((x, y) => x.s - y.s) : null }))
  };
}

async function scanMp4(file, onProgress, cancelled) {
  const rd = async (at, len) => new Uint8Array(await file.slice(at, at + len).arrayBuffer());
  const dv = a => new DataView(a.buffer, a.byteOffset, a.byteLength);
  const cc = (a, o) => String.fromCharCode(a[o], a[o + 1], a[o + 2], a[o + 3]);
  const boxes = (a, fn) => {
    for (let o = 0; o + 8 <= a.length;) {
      let size = dv(a).getUint32(o), hl = 8;
      if (size === 1 && o + 16 <= a.length) { size = Number(dv(a).getBigUint64(o + 8)); hl = 16; }
      else if (size === 0) size = a.length - o;
      if (size < hl) break;
      fn(cc(a, o + 4), a.subarray(o + hl, Math.min(a.length, o + size)));
      o += size;
    }
  };
  let pos = 0, moov = null;
  while (pos < file.size) {
    const a = await rd(pos, 16); if (a.length < 8) break;
    let size = dv(a).getUint32(0), hl = 8; const type = cc(a, 4);
    if (size === 1 && a.length >= 16) { size = Number(dv(a).getBigUint64(8)); hl = 16; } else if (size === 0) size = file.size - pos;
    if (size < hl) break;
    if (type === 'moov') { if (size > 268435456) throw new Error('moov too big'); moov = await rd(pos + hl, size - hl); break; }
    pos += size;
  }
  if (!moov) throw new Error('no moov');
  const out = { kind: 'mp4', audio: [], subs: [] }, jobs = [];
  boxes(moov, (t, trak) => {
    if (t !== 'trak') return;
    const T = { hdlr: '', lang: 'und', ts: 1000, fmt: '', ch: 0, stts: [], sizes: [], stsc: [], co: [], def: true };
    boxes(trak, (t2, b2) => {
      if (t2 === 'tkhd') T.def = (b2[3] & 1) === 1 || true;
      if (t2 !== 'mdia') return;
      boxes(b2, (t3, b3) => {
        if (t3 === 'mdhd') {
          const v = b3[0], o = v === 1 ? 20 : 12, d = dv(b3);
          T.ts = d.getUint32(o) || 1000;
          const l = d.getUint16(v === 1 ? 32 : 20);
          T.lang = String.fromCharCode(((l >> 10) & 31) + 96, ((l >> 5) & 31) + 96, (l & 31) + 96);
        } else if (t3 === 'hdlr') T.hdlr = cc(b3, 8);
        else if (t3 === 'minf') boxes(b3, (t4, b4) => {
          if (t4 !== 'stbl') return;
          boxes(b4, (t5, b5) => {
            const d = dv(b5);
            if (t5 === 'stsd') { T.fmt = cc(b5, 12); if (b5.length >= 34) T.ch = d.getUint16(32); }
            else if (t5 === 'stts') { for (let i = 0, n = d.getUint32(4); i < n; i++) T.stts.push([d.getUint32(8 + i * 8), d.getUint32(12 + i * 8)]); }
            else if (t5 === 'stsz') {
              const fixed = d.getUint32(4), n = d.getUint32(8);
              for (let i = 0; i < n; i++) T.sizes.push(fixed || d.getUint32(12 + i * 4));
            }
            else if (t5 === 'stsc') { for (let i = 0, n = d.getUint32(4); i < n; i++) T.stsc.push([d.getUint32(8 + i * 12), d.getUint32(12 + i * 12)]); }
            else if (t5 === 'stco') { for (let i = 0, n = d.getUint32(4); i < n; i++) T.co.push(d.getUint32(8 + i * 4)); }
            else if (t5 === 'co64') { for (let i = 0, n = d.getUint32(4); i < n; i++) T.co.push(Number(d.getBigUint64(8 + i * 8))); }
          });
        });
      });
    });
    if (T.hdlr === 'soun') {
      out.audio.push({ lang: T.lang, codec: ({ mp4a: 'AAC', 'ac-3': 'AC3', 'ec-3': 'EAC3', Opus: 'OPUS', fLaC: 'FLAC', alac: 'ALAC', dtsc: 'DTS', dtse: 'DTS' })[T.fmt] || T.fmt.toUpperCase(), ch: chLabel(T.ch), name: '', def: true });
    } else if (['sbtl', 'text', 'subt'].includes(T.hdlr)) {
      const S = { lang: T.lang, name: '', codec: T.fmt === 'tx3g' ? 'tx3g' : T.fmt, text: T.fmt === 'tx3g', def: true, forced: false, cues: null };
      out.subs.push(S);
      if (S.text) jobs.push({ S, T });
    }
  });
  let done = 0;
  for (const { S, T } of jobs) {
    // where every sample lives, and when it is shown
    const offs = []; let si = 0;
    for (let c = 0; c < T.co.length && si < T.sizes.length; c++) {
      let per = 0;
      for (let k = 0; k < T.stsc.length; k++) if (T.stsc[k][0] <= c + 1) per = T.stsc[k][1];
      let off = T.co[c];
      for (let j = 0; j < per && si < T.sizes.length; j++, si++) { offs.push([off, T.sizes[si]]); off += T.sizes[si]; }
    }
    const times = []; let tt = 0;
    for (const [n, dl] of T.stts) for (let i = 0; i < n; i++) { times.push([tt, dl]); tt += dl; }
    const cues = [];
    for (let i = 0; i < offs.length; i += 64) {
      if (cancelled && cancelled()) throw new Error('cancelled');
      const part = await Promise.all(offs.slice(i, i + 64).map(([o, sz]) => sz > 2 ? rd(o, sz) : null));
      part.forEach((a, k) => {
        if (!a) return;
        const len = (a[0] << 8) | a[1]; if (!len || 2 + len > a.length) return;
        const body = a.subarray(2, 2 + len);
        const txt = (body[0] === 0xFE && body[1] === 0xFF) ? new TextDecoder('utf-16be').decode(body.subarray(2)) : u8str(body);
        const tm = times[i + k]; if (!tm) return;
        const t = cleanCueText(txt); if (!t) return;
        cues.push({ s: tm[0] / T.ts, e: (tm[0] + (tm[1] || T.ts * 3)) / T.ts, t });
      });
    }
    S.cues = cues.sort((x, y) => x.s - y.s);
    if (onProgress) onProgress(++done / jobs.length);
  }
  return out;
}

// -> { kind, audio:[{lang,codec,ch,name,def}], subs:[{lang,name,codec,text,def,forced,cues}] }  or null (not a file we can read)
async function readContainerTracks(file, onProgress, cancelled) {
  const a = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (a[0] === 0x1A && a[1] === 0x45 && a[2] === 0xDF && a[3] === 0xA3) return await scanMkv(file, onProgress, cancelled);
  const t = String.fromCharCode(a[4], a[5], a[6], a[7]);
  if (['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(t)) return await scanMp4(file, onProgress, cancelled);
  return null;
}

// ---------- subtitle & audio tracks: automatic, VLC-style ----------
const LANGS = { eng: 'English', en: 'English', fre: 'French', fra: 'French', fr: 'French', spa: 'Spanish', es: 'Spanish', ger: 'German', deu: 'German', de: 'German',
  ita: 'Italian', it: 'Italian', por: 'Portuguese', pt: 'Portuguese', rus: 'Russian', ru: 'Russian', jpn: 'Japanese', ja: 'Japanese', kor: 'Korean', ko: 'Korean',
  chi: 'Chinese', zho: 'Chinese', zh: 'Chinese', ara: 'Arabic', ar: 'Arabic', hin: 'Hindi', hi: 'Hindi', tur: 'Turkish', tr: 'Turkish', dut: 'Dutch', nld: 'Dutch',
  pol: 'Polish', swe: 'Swedish', nor: 'Norwegian', dan: 'Danish', fin: 'Finnish', heb: 'Hebrew', tha: 'Thai', vie: 'Vietnamese', ind: 'Indonesian',
  ell: 'Greek', gre: 'Greek', hun: 'Hungarian', ces: 'Czech', cze: 'Czech', ron: 'Romanian', rum: 'Romanian', ukr: 'Ukrainian', yor: 'Yoruba', hau: 'Hausa', ibo: 'Igbo' };
const langName = c => (!c || /^(und|unk|mis|zxx)$/i.test(c)) ? 'Unknown language' : (LANGS[String(c).toLowerCase()] || String(c).toUpperCase());
const vttTime = x => { const T = Math.round(x * 1000), p2 = (n, w) => String(n).padStart(w, '0');
  return p2(Math.floor(T / 3600000), 2) + ':' + p2(Math.floor(T / 60000) % 60, 2) + ':' + p2(Math.floor(T / 1000) % 60, 2) + '.' + p2(T % 1000, 3); };
const cuesToVtt = cues => 'WEBVTT\n\n' + cues.map(c => vttTime(c.s) + ' --> ' + vttTime(c.e) + '\n' + c.t).join('\n\n') + '\n';

function uiCC() {                                       // CC button: dim = no subtitles, lit = showing, struck through = hidden
  const b = $('partyCC'); if (!b || !party) return;
  b.classList.toggle('has', !!(party.cues && party.cues.length));
  b.classList.toggle('off', !party.subsOn);
}
function useSub(i) {                                    // show built-in track i (instant: every track was read in one pass)
  const t = party && party.mt && party.mt.subs[i];
  if (!t || !t.cues || !t.cues.length) return;
  party.cues = t.cues; party.vtt = cuesToVtt(t.cues);
  party.subsOn = true; party.userSubs = false; party.subSel = i;
  uiCC();
  if (party.role === 'host') sendSubs();                // everybody watching gets the same subtitles
}
function pickInitialSub(p) {
  const mt = p.mt; if (!mt || !mt.subs.length) return;
  const texts = mt.subs.map((t, i) => ({ t, i })).filter(x => x.t.text && x.t.cues && x.t.cues.length);
  if (!texts.length) return toast("This movie's subtitles are picture-based, so they can't be shown. Drop an .srt on the player instead.");
  if (p.userSubs) return;                               // a file the person loaded themselves stays
  if (typeof p.keepSel === 'number' && p.keepSel >= 0 && mt.subs[p.keepSel]) { p.subSel = p.keepSel; return; }
  const pool = texts.filter(x => !x.t.forced).length ? texts.filter(x => !x.t.forced) : texts;
  const best = pool.find(x => /^(eng|en)$/i.test(x.t.lang)) || pool.find(x => x.t.def) || pool[0];
  useSub(best.i);
  toast('Subtitles: ' + langName(best.t.lang) + ' (from the movie)');
}
async function scanFile(file) {
  const p = party;
  if (!p || p.role !== 'host' || p.file !== file || p.scanning || !CONTAINER_EXT.test(file.name)) return;
  const tok = p.scanTok = {};
  const stale = () => party !== p || p.scanTok !== tok;
  p.scanning = true; p.scanPct = 0; uiTracks();
  try {
    const mt = await readContainerTracks(file, f => { p.scanPct = f; const n = $('partyScanNote'); if (n) n.textContent = 'Reading subtitles from the movie… ' + Math.round(f * 100) + '%'; }, stale);
    if (!mt || stale()) return;
    p.mt = mt;
    pickInitialSub(p);
  } catch (e) { if (!stale()) console.warn('[party] could not read tracks', e); }
  finally { if (!stale()) { p.scanning = false; p.scanTok = null; } uiTracks(); }
}
function audioList() {
  if (!party) return [];
  if (party.mt && party.mt.audio.length) return party.mt.audio;
  const i = party.tracks;
  if (i && i.a) return i.a.map((c, k) => { const al = (i.al && i.al.length === i.a.length) ? i.al[k] : null; return { lang: al && al.lang, codec: String(c).toUpperCase(), ch: (al && al.ch) || '', name: '' }; });
  return [];
}
function openTracks() { if (party && party.role === 'host') { renderTracks(); $('partyTracks').classList.remove('hidden'); } }
function closeTracks() { const p = $('partyTracks'); if (p) p.classList.add('hidden'); }
function uiTracks() { const p = $('partyTracks'); if (p && !p.classList.contains('hidden')) renderTracks(); }
function renderTracks() {
  const box = $('partyTracksBody');
  if (!box || !party) return;
  box.textContent = '';
  const add = (cls, txt) => { const d = document.createElement('div'); d.className = cls; d.textContent = txt; box.appendChild(d); return d; };
  const row = (label, on, fn, dis) => {
    const b = document.createElement('button');
    b.className = 'ptrow' + (on ? ' on' : '') + (dis ? ' dis' : '');
    const m = document.createElement('span'); m.className = 'ptmark'; m.textContent = on ? '●' : '○';
    const l = document.createElement('span'); l.textContent = label;
    b.append(m, l);
    if (!dis) b.onclick = fn; else b.disabled = true;
    box.appendChild(b);
  };
  const hasCues = !!(party.cues && party.cues.length);
  add('pthd', 'Subtitles');
  const tg = document.createElement('button');
  tg.className = 'pttoggle' + (party.subsOn && hasCues ? ' on' : '');
  tg.textContent = !hasCues ? 'No subtitles loaded yet' : party.subsOn ? 'Subtitles are ON  ·  tap to turn off' : 'Subtitles are OFF  ·  tap to turn on';
  tg.disabled = !hasCues;
  tg.onclick = () => { party.subsOn = !party.subsOn; uiCC(); renderTracks(); };
  box.appendChild(tg);
  const mt = party.mt;
  if (mt) mt.subs.forEach((t, i) => {
    const nm = langName(t.lang) + (t.name && t.name.toLowerCase() !== langName(t.lang).toLowerCase() ? ' – ' + t.name : '') + (t.forced ? ' (forced)' : '');
    const ok = t.text && t.cues && t.cues.length;
    row(ok ? nm : nm + (t.text ? ' – empty' : " – picture subtitles, can't be shown"), ok && !party.userSubs && party.subSel === i && hasCues, () => useSub(i), !ok);
  });
  if (party.userSubs) row('File: ' + (party.subFileName || 'subtitle file'), true, () => {});
  else if (!mt && hasCues) row('Subtitles from the movie', true, () => {});
  if (party.scanning) add('ptnote', 'Reading subtitles from the movie… ' + Math.round((party.scanPct || 0) * 100) + '%').id = 'partyScanNote';
  else if (!hasCues && !(mt && mt.subs.length)) add('ptnote', 'No built-in subtitles found in this movie. You can load an .srt / .vtt file, or drag one onto the player.');
  const f = document.createElement('button'); f.className = 'ptrow ptfile';
  f.textContent = '📁  Load a subtitle file (.srt / .vtt)';
  f.onclick = () => { closeTracks(); $('partySubFile').click(); };
  box.appendChild(f);
  const au = audioList();
  if (au.length > 1) {
    add('pthd', 'Audio');
    const cur = party.mode === 'native' ? Math.max(0, au.findIndex(a => a.def)) : (party.curA || 0);
    au.forEach((a, i) => {
      row(langName(a.lang) + ' · ' + a.codec + (a.ch ? ' ' + a.ch : '') + (a.name ? ' – ' + a.name : ''), i === cur, () => {
        if (i === cur) return;
        if (!confirm('Changing the audio restarts the movie in compatibility mode. For a long movie this can take a few minutes. Continue?')) return;
        closeTracks();
        const f = party.file;
        const keep = { cues: party.cues, vtt: party.vtt, userSubs: party.userSubs, subSel: party.subSel, subsOn: party.subsOn };
        if (f) partyLoadFile(f, { force: true, audio: i, sub: party.mt ? -1 : -2, keepSubs: keep });
      });
    });
  }
}

// ---------- loading media into the elements ----------
function loadInto(el, url, ms) {
  return new Promise(res => {
    let done = false;
    const fin = ok => {
      if (done) return; done = true; clearTimeout(t);
      el.removeEventListener('loadeddata', good); el.removeEventListener('error', bad);
      res(ok);
    };
    const good = () => fin(true), bad = () => fin(false);
    const t = setTimeout(() => fin(false), ms || 15000);
    el.addEventListener('loadeddata', good); el.addEventListener('error', bad);
    el.srcObject = null; el.src = url; el.load();
  });
}
function hasDecodedAudio(v) {                       // does the browser actually decode this file's sound?
  if (typeof v.webkitAudioDecodedByteCount === 'number') return v.webkitAudioDecodedByteCount > 0;
  if (typeof v.mozHasAudio === 'boolean') return v.mozHasAudio;
  if (v.audioTracks && typeof v.audioTracks.length === 'number') return v.audioTracks.length > 0;
  return true;                                      // cannot tell, so trust it
}
async function audioWorks(v) {
  try { await v.play(); } catch (e) { return true; }
  await sleep(1600);
  const ok = hasDecodedAudio(v);
  v.pause(); v.currentTime = 0;
  return ok;
}
function clearMedia() {
  const v = $('partyVid'), a = $('partyAud');
  [v, a].forEach(el => { try { el.pause(); } catch (e) {} el.srcObject = null; el.removeAttribute('src'); el.load(); });
  v.muted = false;
  blobUrls.forEach(u => URL.revokeObjectURL(u));
  blobUrls = [];
  $('partySub').textContent = ''; $('partySub').dataset.t = '';
}
function stopStream() {
  if (party && party.stream) { party.stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} }); party.stream = null; }
}

// Decide HOW to play this file. Returns 'native' | 'sidecar' | 'remux'
async function prepareMedia(file, job, force) {
  const v = $('partyVid');
  const ext = (extOf(file.name) || 'video').toUpperCase();
  clearMedia();
  if (!force) {
    busy('Opening ' + file.name + '…', null);
    const url = trackUrl(URL.createObjectURL(file));
    const ok = await loadInto(v, url);                 // fast path: ~0.1 s for normal files
    if (job.cancelled) return null;
    if (ok && v.videoWidth > 0) {
      busy('Checking the sound…', null);
      if (await audioWorks(v)) return 'native';
      if (job.cancelled) return null;
      return await buildSidecar(file, job, ext);
    }
  }
  return await buildRemux(file, job, ext);
}
// picture plays, sound doesn't -> make just the audio playable
async function buildSidecar(file, job, ext) {
  const ff = await ffLoad();
  const m = await ffMount(ff, file);
  const info = await ffProbe(ff, m.path);
  if (party) party.tracks = info;
  if (job.cancelled) return null;
  if (!info.a.length) { await m.done(); ffStop(); toast('This file has no audio track'); return 'native'; }
  const pick = await pickTracks(info);
  await ffRun(ff, ['-i', m.path, '-vn', '-map', '0:a:' + pick.a, '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '/audio.m4a'],
    info.dur, 'Preparing ' + ext + ' audio for streaming…');
  const data = await ff.readFile('/audio.m4a');
  await ff.deleteFile('/audio.m4a'); await extractSubs(ff, m, info, pick); await m.done(); ffStop();
  if (job.cancelled) return null;
  const url = trackUrl(URL.createObjectURL(new Blob([data], { type: 'audio/mp4' })));
  if (!(await loadInto($('partyAud'), url))) throw new Error('Could not play the converted audio.');
  const v = $('partyVid');
  v.currentTime = 0;
  return 'sidecar';
}
// container or picture not supported -> repack to MP4 (copy picture), re-encode picture only if needed
async function buildRemux(file, job, ext) {
  const ff = await ffLoad();
  const m = await ffMount(ff, file);
  const info = await ffProbe(ff, m.path);
  if (party) party.tracks = info;
  if (job.cancelled) return null;
  if (!info.v.length) throw new Error('No video found in this file.');
  let copy = SAFE_COPY.includes(info.v[0]);
  const pick = await pickTracks(info);
  const v = $('partyVid');
  for (;;) {
    const args = ['-i', m.path, '-map', '0:v:0', '-map', '0:a:' + pick.a + '?', '-sn'];
    if (copy) args.push('-c:v', 'copy');
    else args.push('-vf', `scale=-2:'min(${TRANSCODE_H},ih)'`, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '27', '-pix_fmt', 'yuv420p');
    args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-movflags', '+faststart', '/out.mp4');
    await ffRun(ff, args, info.dur, copy ? 'Converting ' + ext + ' for streaming…' : 'Re-encoding the video (slow, long movies can take a while)…');
    const data = await ff.readFile('/out.mp4');
    await ff.deleteFile('/out.mp4');
    if (job.cancelled) return null;
    const url = trackUrl(URL.createObjectURL(new Blob([data], { type: 'video/mp4' })));
    busy('Almost ready…', null);
    if ((await loadInto(v, url)) && v.videoWidth > 0) break;
    if (!copy) throw new Error("This video format can't be converted in the browser.");
    copy = false;                                      // copy didn't play -> re-encode the picture
  }
  await extractSubs(ff, m, info, pick);
  await m.done(); ffStop();
  return 'remux';
}

// ---------- host: capture the player and stream it ----------
function grab(el) { return el.captureStream ? el.captureStream() : el.mozCaptureStream ? el.mozCaptureStream() : null; }
function waitTrack(s, kind, ms) {
  const get = () => (kind === 'video' ? s.getVideoTracks() : s.getAudioTracks())[0];
  return new Promise(res => {
    if (get()) return res(get());
    const t = setTimeout(() => { s.removeEventListener('addtrack', on); res(null); }, ms || 2500);
    const on = () => { if (get()) { clearTimeout(t); s.removeEventListener('addtrack', on); res(get()); } };
    s.addEventListener('addtrack', on);
  });
}
async function buildStream(mode) {
  const v = $('partyVid'), a = $('partyAud');
  const vs = grab(v);
  if (!vs) throw new Error("This browser can't share a playing video. Host from Chrome, Edge or Firefox (friends can watch from any browser).");
  let vt = await waitTrack(vs, 'video', 1500);
  if (!vt) {                                           // some browsers only create tracks after the first play
    try { await v.play(); } catch (e) {}
    vt = await waitTrack(vs, 'video', 2000);
    v.pause(); v.currentTime = 0;
  }
  if (!vt) throw new Error('No picture could be captured from this file.');
  const out = new MediaStream([vt]);
  if (mode === 'sidecar') {
    const as = grab(a);
    const at = as && await waitTrack(as, 'audio', 1500);
    if (at) out.addTrack(at);
  } else {
    const at = await waitTrack(vs, 'audio', 800);
    if (at) out.addTrack(at);
  }
  return out;
}

async function partyLoadFile(file, opts) {
  opts = opts || {};
  if (!file || !party) return;
  if (!VIDEO_EXT.test(file.name) && !/^video\//.test(file.type)) return toast("That doesn't look like a video file");
  if (!canCapture()) return alert("This browser can only WATCH parties. To host, open the app in Chrome, Edge or Firefox.");
  if (party.role === 'viewer') {
    if (!confirm('Start your own movie? It replaces what is playing for everyone.')) return;
    viewerDetach(true);
  }
  if (party.role === 'host') hostStop('keep');
  cancelJob();
  party.scanTok = null; party.scanning = false;
  party.want = opts.audio != null ? { a: opts.audio, s: typeof opts.sub === 'number' ? opts.sub : -2 } : null;
  party.tracks = null; party.curA = 0;
  party.mt = null; party.subSel = -1; party.userSubs = false; party.keepSel = undefined;
  if (opts.keepSubs) { const k = opts.keepSubs; party.cues = k.cues; party.vtt = k.vtt; party.userSubs = k.userSubs; party.subSel = k.subSel; party.subsOn = k.subsOn; party.keepSel = k.subSel; }
  closeTracks();
  const job = party.job = { cancelled: false };
  setRole('prep');
  try {
    const mode = await prepareMedia(file, job, opts.force);
    if (job.cancelled || !party) return;
    await hostGo(mode, file);
  } catch (e) {
    if (job.cancelled || !party) return;
    ffStop(); clearMedia(); unbusy(); setRole('idle');
    alert(e.message || 'Could not open that video.');
  }
}
function cancelJob() {
  if (party && party.job) { party.job.cancelled = true; party.job = null; }
}
async function hostGo(mode, file) {
  const v = $('partyVid');
  v.muted = mode === 'sidecar';                        // sidecar: the sound comes from the hidden <audio>
  v.pause(); v.currentTime = 0;
  party.stream = await buildStream(mode);
  party.mode = mode; party.file = file; party.title = nameNoExt(file.name);
  party.pid = rid(); party.peers = {}; party.sync = null;
  party.dur = v.duration || 0;
  setRole('host');
  unbusy();
  $('partyTap').classList.add('hidden');
  sendInvite();
  announce();
  wake();
  toast(mode === 'native' ? 'Ready. Press play when everyone has joined.' : 'Ready (compatibility mode). Press play when everyone has joined.');
  setTimeout(() => { try { scanFile(file); } catch (e) {} }, 300);
}
function sendInvite() {
  if (!party || party.role !== 'host') return;
  psig(party.chat.id, { type: 'invite', title: party.title, name: me.username });
}
async function announce() {                            // one normal chat message, so people who are elsewhere get the usual notification
  if (!party || party.announced === party.title || !current || current.id !== party.key) return;
  party.announced = party.title;
  const keep = replyTo; replyTo = null;
  try { await deliver({ content: '🎬 Watch Party: ' + party.title + '\nOpen this chat to join while it plays.' }); } catch (e) {}
  replyTo = keep;
}
function hostStop(how) {                               // how: 'end' (everyone leaves), 'keep' (changing movie), 'silent'
  if (!party || party.role !== 'host') return;
  if (how !== 'silent') psig(party.chat.id, { type: 'end', keep: how === 'keep' }, true);
  Object.keys(party.peers).forEach(hostDropPeer);
  stopStream(); clearMedia();
  party.pid = null; party.mode = null; party.vtt = null; party.cues = [];
  setRole('idle');
}

// one RTCPeerConnection per viewer, all fed by the same captured tracks
async function hostAddPeer(uid, name) {
  if (!party || party.role !== 'host' || !party.stream || !inChat(uid)) return;
  hostDropPeer(uid);
  const ice = await getIce();
  if (!party || party.role !== 'host' || !party.stream) return;
  hostDropPeer(uid);
  const pc = new RTCPeerConnection(ice.cfg);
  const peer = { pc, dc: null, pending: [], name: name || nameOf(uid), connected: false };
  party.peers[uid] = peer;
  peer.dc = pc.createDataChannel('party');
  peer.dc.onopen = () => { hostSend({ k: 'meta', title: party.title, dur: $('partyVid').duration || 0 }, peer); sendSubs(peer); pushSync(peer); };
  party.stream.getTracks().forEach(t => {
    try { t.contentHint = t.kind === 'video' ? 'motion' : 'music'; } catch (e) {}
    pc.addTrack(t, party.stream);
  });
  pc.onicecandidate = e => { if (e.candidate) psig(uid, { type: 'ice', cand: e.candidate }); };
  pc.onconnectionstatechange = () => {
    if (!party || party.peers[uid] !== peer) return;
    const s = pc.connectionState;
    if (s === 'connected') {
      peer.connected = true;
      uiWho(); applyLimits();
      toast(peer.name + ' joined');
      const v = $('partyVid');
      if (v.paused) v.currentTime = Math.max(0, v.currentTime - 0.001);   // nudge so a paused picture reaches the newcomer
    }
    if (s === 'failed' || s === 'closed') {
      if (!peer.connected) toast(peer.name + " couldn't connect" + (ice.turn ? '.' : ' (their network needs a TURN relay, see setup)'));
      hostDropPeer(uid); uiWho();
    }
    if (s === 'disconnected') setTimeout(() => { if (party && party.peers[uid] === peer && pc.connectionState === 'disconnected') { hostDropPeer(uid); uiWho(); } }, 8000);
  };
  const offer = await pc.createOffer();
  offer.sdp = tuneOpus(offer.sdp);
  await pc.setLocalDescription(offer);
  psig(uid, { type: 'offer', sdp: { type: offer.type, sdp: offer.sdp } });
}
async function hostAnswer(p) {
  const peer = party && party.peers[p.from];
  if (!peer) return;
  try { await peer.pc.setRemoteDescription(p.sdp); } catch (e) { return; }
  for (const c of peer.pending.splice(0)) { try { await peer.pc.addIceCandidate(c); } catch (e) {} }
}
function hostDropPeer(uid) {
  const peer = party && party.peers && party.peers[uid];
  if (!peer) return;
  delete party.peers[uid];
  try { peer.dc && peer.dc.close(); } catch (e) {}
  try { peer.pc.close(); } catch (e) {}
  applyLimits();
}
function applyLimits() {                               // share the host's upload fairly between viewers
  if (!party || party.role !== 'host') return;
  const peers = Object.values(party.peers);
  const n = Math.max(1, peers.length);
  const cap = n <= 1 ? 3.5e6 : n === 2 ? 2.5e6 : 1.6e6;
  const h = $('partyVid').videoHeight;
  const scale = h > 720 ? h / 720 : 1;
  peers.forEach(p => p.pc.getSenders().forEach(s => {
    if (!s.track || s.track.kind !== 'video') return;
    try {
      const prm = s.getParameters();
      if (!prm.encodings || !prm.encodings.length) prm.encodings = [{}];
      prm.encodings[0].maxBitrate = cap;
      prm.encodings[0].scaleResolutionDownBy = scale;
      s.setParameters(prm).catch(() => {});
    } catch (e) {}
  }));
}
const tuneOpus = sdp => sdp.replace(/a=fmtp:\d+ [^\r\n]*useinbandfec=1/g,
  m => /stereo=1/.test(m) ? m : m + ';stereo=1;sprop-stereo=1;maxaveragebitrate=128000');   // proper stereo movie sound
function hostSend(obj, peer) {
  if (!party || !party.peers) return;
  const str = JSON.stringify(obj);
  (peer ? [peer] : Object.values(party.peers)).forEach(p => { if (p.dc && p.dc.readyState === 'open') { try { p.dc.send(str); } catch (e) {} } });
}
function pushSync(peer) {                              // tell viewers where the movie is (play / pause / seek / speed)
  if (!party || party.role !== 'host') return;
  const v = $('partyVid');
  hostSend({ k: 'sync', t: v.currentTime, playing: !v.paused && !v.ended, rate: v.playbackRate, dur: v.duration || 0 }, peer);
}

// ---------- viewer ----------
function onInvite(p, key) {
  const chat = chatByKey(key);
  if (!chat) return;
  if (party && party.key !== key) return;              // we are busy in another chat
  if (party && party.pid === p.pid) return;            // already in this one
  const open = current && current.id === key;
  if (party || open) {
    if (!party) openTheater(chat);
    if (party.role === 'host') hostStop('silent');     // somebody else just took over as host
    else if (party.role === 'viewer') viewerDetach(true);
    cancelJob(); ffStop();
    viewerJoin(p);
  } else {
    inviteInfo = { p, key };
    $('partyInviteText').textContent = '🎬 ' + (p.name || 'A friend') + ' started a Watch Party in ' + chat.username + ': ' + (p.title || 'a movie');
    $('partyInvite').classList.remove('hidden');
    beep(); notify('Watch Party', (p.name || 'A friend') + ' is watching ' + (p.title || 'a movie'));
  }
}
// someone tapped 🎬 and has not picked a movie yet: open the empty theater for everybody right away
function onOpen(p, key) {
  const chat = chatByKey(key);
  if (!chat) return;
  if (party) { if (party.key === key && party.role === 'idle' && !party.lobbyBy) { party.lobbyBy = p.from; party.lobbyName = p.name; uiWho(); } return; }
  if (current && current.id === key) {
    openTheater(chat);
    party.lobbyBy = p.from; party.lobbyName = p.name;
    uiWho();
    toast((p.name || 'A friend') + ' opened a Watch Party');
    beep();
  } else {
    inviteInfo = { p, key };
    $('partyInviteText').textContent = '🎬 ' + (p.name || 'A friend') + ' opened a Watch Party in ' + chat.username;
    $('partyInvite').classList.remove('hidden');
    beep(); notify('Watch Party', (p.name || 'A friend') + ' opened a Watch Party');
  }
}
function onEnd(p) {
  if (!party || party.role !== 'viewer' || party.pid !== p.pid) return;
  viewerDetach(false);
  if (p.keep) { setRole('idle'); busy((party.hostName || 'The host') + ' is picking another movie…', null); $('partyBarWrap').classList.add('indet'); party.waiting = true; }
  else { toast((party.hostName || 'The host') + ' ended the Watch Party'); partyClose(); }
}
function viewerJoin(p) {
  party.pid = p.pid; party.hostId = p.from; party.hostName = p.name || nameOf(p.from); party.title = p.title || 'Movie';
  party.tries = 0; party.connected = false; party.sync = null; party.dur = 0; party.cues = []; party.vtt = null; party.waiting = false;
  clearMedia();
  setRole('viewer');
  busy('Connecting to ' + party.hostName + '…', null);
  joinTry();
}
function joinTry() {
  if (!party || party.role !== 'viewer' || party.connected) return;
  if (party.tries++ >= 3) return busy("Couldn't connect to " + party.hostName + '. Are they still online?', 0);
  psig(party.hostId, { type: 'join', name: me.username });
  clearTimeout(party.joinT);
  party.joinT = setTimeout(joinTry, 10000);
}
async function viewerOffer(p) {
  if (!party || party.role !== 'viewer' || p.from !== party.hostId) return;
  closeViewerPC();
  const ice = await getIce();
  if (!party || party.role !== 'viewer') return;
  closeViewerPC();
  const pc = new RTCPeerConnection(ice.cfg);
  party.pc = pc; party.pendingIce = [];
  clearTimeout(party.slowT);
  party.slowT = setTimeout(() => {
    if (party && party.pc === pc && !party.connected) {
      busy(ice.turn ? 'Still connecting through the relay…' : "Can't connect directly from this network. A TURN relay is needed (see setup).", null);
    }
  }, 15000);
  pc.oniceconnectionstatechange = () => console.log('[party] ice', pc.iceConnectionState);
  pc.onicecandidate = e => { if (e.candidate) psig(party.hostId, { type: 'ice', cand: e.candidate }); };
  pc.ontrack = e => {
    const v = $('partyVid');
    if (v.srcObject !== e.streams[0]) v.srcObject = e.streams[0];
    tryPlay(v);
  };
  pc.ondatachannel = e => { party.dc = e.channel; e.channel.onmessage = ev => viewerMsg(ev.data); };
  pc.onconnectionstatechange = () => {
    if (!party || party.pc !== pc) return;
    const s = pc.connectionState;
    if (s === 'connected') { party.connected = true; party.reconnects = 0; clearTimeout(party.joinT); clearTimeout(party.slowT); unbusy(); wake(); }
    if (s === 'disconnected') setTimeout(() => { if (party && party.pc === pc && pc.connectionState === 'disconnected') pc.onconnectionstatechange = null, viewerRetry(ice); }, 6000);
    if (s === 'failed') viewerRetry(ice);
  };
  try {
    await pc.setRemoteDescription(p.sdp);
    for (const c of party.pendingIce.splice(0)) { try { await pc.addIceCandidate(c); } catch (e) {} }
    const ans = await pc.createAnswer();
    ans.sdp = tuneOpus(ans.sdp);
    await pc.setLocalDescription(ans);
    psig(party.hostId, { type: 'answer', sdp: { type: ans.type, sdp: ans.sdp } });
  } catch (e) { busy('Could not connect. Try joining again.', 0); }
}
function viewerRetry(ice) {
  if (!party || party.role !== 'viewer') return;
  party.connected = false;
  closeViewerPC();
  if ((party.reconnects = (party.reconnects || 0) + 1) > 3) {
    return busy(ice.turn ? "Couldn't connect to " + party.hostName + '. Check both internet connections.' : "Couldn't connect directly. Both phones need a TURN relay (see setup).", 0);
  }
  busy('Connection lost. Reconnecting…', null);
  party.tries = 0;
  joinTry();
}
function addIce(p) {                                   // candidates can arrive before the description, so queue them
  const pc = party.role === 'host' ? (party.peers[p.from] || {}).pc : party.pc;
  const q = party.role === 'host' ? (party.peers[p.from] || {}).pending : party.pendingIce;
  if (!pc || !q) return;
  if (pc.remoteDescription) pc.addIceCandidate(p.cand).catch(() => {});
  else q.push(p.cand);
}
function viewerMsg(raw) {
  let m; try { m = JSON.parse(raw); } catch (e) { return; }
  if (!party || party.role !== 'viewer') return;
  if (m.k === 'meta') { party.title = m.title || party.title; party.dur = m.dur || party.dur; uiTitle(); }
  else if (m.k === 'sync') { party.sync = { t: m.t, playing: !!m.playing, rate: m.rate || 1, at: performance.now() }; if (m.dur) party.dur = m.dur; wake(); }
  else if (m.k === 'nosubs') { party.cues = []; party.vtt = null; }
  else if (m.k === 'subs') {
    if (!party.subBuf || party.subBuf.id !== m.id) party.subBuf = { id: m.id, n: m.n, got: 0, parts: [] };
    const b = party.subBuf;
    if (!b.parts[m.i]) { b.parts[m.i] = m.d; b.got++; }
    if (b.got === b.n) { party.vtt = b.parts.join(''); party.cues = parseVtt(party.vtt); party.subBuf = null; party.subsOn = true; $('partyCC').classList.remove('off'); toast('Subtitles received'); }
  }
}
async function tryPlay(v) {                            // browsers may block sound until a tap: fall back to muted + "tap" button
  try { await v.play(); $('partyTap').classList.add('hidden'); }
  catch (e) {
    v.muted = true;
    try { await v.play(); } catch (e2) {}
    $('partyTap').textContent = '🔊 Tap for sound';
    $('partyTap').classList.remove('hidden');
  }
}
function closeViewerPC() {
  if (!party) return;
  try { party.dc && party.dc.close(); } catch (e) {}
  try { party.pc && party.pc.close(); } catch (e) {}
  party.pc = null; party.dc = null;
}
function viewerDetach(sayBye) {
  if (!party || party.role !== 'viewer') return;
  clearTimeout(party.joinT);
  if (sayBye && party.hostId) psig(party.hostId, { type: 'bye' }, true);
  closeViewerPC();
  $('partyVid').srcObject = null;
  party.connected = false; party.cues = []; party.vtt = null;
}

// ---------- open / close ----------
function newParty(chat) {
  return { key: chat.id, chat, role: 'idle', pid: null, peers: {}, cues: [], subsOn: true, sync: null, dur: 0 };
}
function openTheater(chat) {
  party = newParty(chat);
  showBox(true);
  clearMedia();
  unbusy();
  $('partyTap').classList.add('hidden');
  $('partyCC').classList.remove('off');
  setRole('idle');
  wake();
}
function partyOpen() {                                 // the "🎬 Watch Party" button in the attach menu
  if (!current) return;
  if (party && party.key !== current.id) return alert('Close your current Watch Party first.');
  if (!party) {
    openTheater(current);
    party.opener = true;
    psig(current.id, { type: 'open', name: me.username });   // friends see the theater straight away
    getIce();                                                  // warm up TURN credentials
  }
  $('partyBox').scrollIntoView({ block: 'nearest' });
}
function partyClose() {                                // stop everything: peers, ffmpeg, streams, blob URLs
  if (!party) return;
  if (party.role === 'host') hostStop('end');
  else if (party.role === 'viewer') viewerDetach(true);
  else if (party.opener && party.role === 'idle') psig(party.chat.id, { type: 'lobbyend' }, true);
  cancelJob();
  party.scanTok = null;
  closeTracks();
  ffStop();
  stopStream();
  clearMedia();
  clearTimeout(quietT);
  party = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  $('partyBox').classList.remove('fs', 'quiet');
  $('partyTap').classList.add('hidden');
  unbusy();
  showBox(false);
}
// called from app.js whenever another chat is opened
function partyOnSwitch(u) {
  if (party && party.key !== u.id) { if (party.role !== 'idle') toast('Watch Party closed'); partyClose(); }
  if (!party && presenceCh && (u.isGroup || online.has(u.id))) psig(u.id, { type: 'who' });   // joined late? ask the host to re-invite
}

// ---------- controls ----------
function toggleFs() {
  const box = $('partyBox');
  if (document.fullscreenElement === box || box.classList.contains('fs')) {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    box.classList.remove('fs');
  } else if (box.requestFullscreen) box.requestFullscreen().catch(() => box.classList.add('fs'));
  else box.classList.add('fs');                        // iPhone Safari: fall back to a full-window theater
  wake();
}
document.addEventListener('fullscreenchange', () => { $('partyFs').textContent = document.fullscreenElement ? '✕' : '⛶'; });

function partyTime() {
  const v = $('partyVid');
  if (party.role === 'host') return v.currentTime;
  const s = party.sync;
  if (!s) return 0;
  return Math.max(0, s.t + (s.playing ? (performance.now() - s.at) / 1000 * s.rate : 0) - STREAM_LAG);
}
function tick() {                                      // ~5 times a second: time label, seek bar, subtitles, drift fix, sync
  if (!party || !party.role || party.role === 'idle' || party.role === 'prep') return;
  const v = $('partyVid'), host = party.role === 'host';
  const t = partyTime();
  const dur = host ? (isFinite(v.duration) ? v.duration : 0) : party.dur;
  $('partyPlay').textContent = isPlaying() ? '⏸' : '▶';
  if (!seekDrag) $('partySeek').value = dur ? Math.round(t / dur * 1000) : 0;
  $('partyTime').textContent = fmtT(t) + (dur ? ' / ' + fmtT(dur) : '');
  renderSub(t);
  if (host) {
    if (party.mode === 'sidecar' && !v.paused) {       // keep the hidden audio locked to the picture
      const a = $('partyAud');
      if (Math.abs(a.currentTime - v.currentTime) > 0.25) a.currentTime = v.currentTime;
    }
    if (++tickN % 10 === 0) pushSync();
  }
}
setInterval(tick, 200);

// ---------- wiring (runs once at startup) ----------
(function init() {
  const v = $('partyVid'), a = $('partyAud');
  // sidecar: the <video> is the master, the hidden <audio> follows
  const side = () => party && party.mode === 'sidecar';
  ['play', 'playing'].forEach(ev => v.addEventListener(ev, () => { if (side()) a.play().catch(() => {}); }));
  ['pause', 'waiting'].forEach(ev => v.addEventListener(ev, () => { if (side()) a.pause(); }));
  ['seeking', 'seeked'].forEach(ev => v.addEventListener(ev, () => { if (side()) a.currentTime = v.currentTime; }));
  v.addEventListener('ratechange', () => { if (side()) a.playbackRate = v.playbackRate; });
  // host: every play / pause / seek goes to the viewers right away
  ['play', 'pause', 'seeked', 'ratechange', 'ended', 'playing', 'waiting'].forEach(ev => v.addEventListener(ev, () => { pushSync(); wake(); }));
  // a native file that fails to decode half-way -> quietly redo it with ffmpeg
  v.addEventListener('error', () => {
    if (party && party.role === 'host' && party.mode === 'native' && party.file && v.error) {
      toast('Switching to compatibility mode…');
      partyLoadFile(party.file, { force: true });
    }
  });

  $('amParty').onclick = () => { $('attachMenu').classList.add('hidden'); partyOpen(); };
  $('partyCloseBtn').onclick = partyClose;
  $('partyFs').onclick = toggleFs;
  $('partyChangeBtn').onclick = () => $('partyFile').click();
  $('partyDrop').onclick = () => $('partyFile').click();
  $('partySubBtn').onclick = () => { if (party && party.role === 'host') openTracks(); else $('partySubFile').click(); };
  if ($('partyTracksX')) $('partyTracksX').onclick = closeTracks;
  if ($('partyTracks')) $('partyTracks').onclick = e => { if (e.target === $('partyTracks')) closeTracks(); };
  $('partyFile').onchange = () => { const f = $('partyFile').files[0]; $('partyFile').value = ''; if (f) partyLoadFile(f); };
  $('partySubFile').onchange = () => { const f = $('partySubFile').files[0]; $('partySubFile').value = ''; if (f) loadSubs(f); };
  $('partyCancel').onclick = () => {
    if (!party) return;
    if (party.role === 'prep') { cancelJob(); ffStop(); clearMedia(); unbusy(); setRole('idle'); }
    else partyClose();
  };
  $('partyPlay').onclick = () => { if (party && party.role === 'host') (v.paused ? v.play() : v.pause()); };
  $('partyBack').onclick = () => { if (party && party.role === 'host') v.currentTime = Math.max(0, v.currentTime - 10); };
  $('partyFwd').onclick = () => { if (party && party.role === 'host') v.currentTime = Math.min(v.duration || 0, v.currentTime + 10); };
  $('partySeek').oninput = () => { seekDrag = true; const d = v.duration || 0; if (d) $('partyTime').textContent = fmtT($('partySeek').value / 1000 * d) + ' / ' + fmtT(d); };
  $('partySeek').onchange = () => { seekDrag = false; if (party && party.role === 'host' && v.duration) v.currentTime = $('partySeek').value / 1000 * v.duration; };
  $('partyCC').onclick = () => {
    if (!party) return;
    if (!(party.cues && party.cues.length)) return party.role === 'host' ? openTracks() : toast('No subtitles for this movie yet');
    party.subsOn = !party.subsOn; uiCC();
    toast(party.subsOn ? 'Subtitles on' : 'Subtitles off');
  };
  $('partyVol').oninput = () => { v.volume = +$('partyVol').value; v.muted = false; $('partyMute').textContent = v.volume ? '🔊' : '🔇'; };
  $('partyMute').onclick = () => { v.muted = !v.muted; $('partyMute').textContent = v.muted ? '🔇' : '🔊'; };
  $('partyTap').onclick = () => { v.muted = false; v.play().catch(() => {}); $('partyTap').classList.add('hidden'); $('partyMute').textContent = '🔊'; };
  $('partyStage').addEventListener('pointermove', wake);
  $('partyStage').addEventListener('pointerdown', wake);
  $('partyInviteBtn').onclick = () => {
    $('partyInvite').classList.add('hidden');
    if (!inviteInfo) return;
    const { p, key } = inviteInfo; inviteInfo = null;
    const chat = chatByKey(key);
    if (chat) { openChat(chat); if (p.type === 'open') onOpen(p, key); else onInvite(p, key); }
  };
  $('partyInviteNo').onclick = () => { inviteInfo = null; $('partyInvite').classList.add('hidden'); };

  // drag and drop anywhere on the theater: a video starts a movie, an .srt/.vtt adds subtitles
  const box = $('partyBox');
  box.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; box.classList.add('drag'); });
  box.addEventListener('dragover', e => e.preventDefault());
  box.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; box.classList.remove('drag'); } });
  box.addEventListener('drop', e => {
    e.preventDefault(); dragDepth = 0; box.classList.remove('drag');
    const files = [...(e.dataTransfer ? e.dataTransfer.files : [])];
    const sub = files.find(f => /\.(srt|vtt)$/i.test(f.name));
    const vid = files.find(f => VIDEO_EXT.test(f.name) || /^video\//.test(f.type));
    if (vid) partyLoadFile(vid);
    if (sub) { if (vid) setTimeout(() => loadSubs(sub), 0); else loadSubs(sub); }
  });
  window.addEventListener('pagehide', () => { if (party) partyClose(); });
})();

// the rest of the app calls these three
window.partySignal = partySignal;
window.partyOnSwitch = partyOnSwitch;
window.partyClose = partyClose;
})();
