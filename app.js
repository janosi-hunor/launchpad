'use strict';

/* ============================================================
   LOOP PAD — a browser launchpad you can sing into.
   ============================================================ */

// ---- Pad layout: 4 rows of 4, mapped to keyboard keys ----
const ROWS = [
  ['1', '2', '3', '4'],
  ['q', 'w', 'e', 'r'],
  ['a', 's', 'd', 'f'],
  ['z', 'x', 'c', 'v'],
];
const KEYS = ROWS.flat();
const ROW_HUE = [193, 320, 145, 35]; // cyan, pink, green, amber — one hue per row

// ---- Audio graph ----
const AC = window.AudioContext || window.webkitAudioContext;
const ac = new AC();
const masterGain = ac.createGain();
masterGain.gain.value = 0.9;
const recDest = ac.createMediaStreamDestination(); // tap for recording the performance
masterGain.connect(ac.destination);
masterGain.connect(recDest);

function ensureAudio() { if (ac.state === 'suspended') ac.resume(); }
window.addEventListener('pointerdown', ensureAudio);
window.addEventListener('keydown', ensureAudio);

// ---- Pad state ----
const pads = KEYS.map((key, i) => {
  const gain = ac.createGain();
  gain.gain.value = 1;
  gain.connect(masterGain);
  return {
    index: i, key,
    name: 'Empty',
    buffer: null,   // AudioBuffer for playback
    blob: null,     // original audio Blob for saving / export
    mime: '',
    loop: false,
    volume: 1,
    gain,
    source: null,   // active looping BufferSource (null when not looping)
    el: null,       // DOM element
  };
});

// ---- DOM refs ----
const grid = document.getElementById('grid');
const banner = document.getElementById('banner');
const recBtn = document.getElementById('rec-session');
const REC_LABEL = '● Record performance';

// =============================================================
//  Playback
// =============================================================
function triggerPad(i) {
  ensureAudio();
  const pad = pads[i];
  if (!pad.buffer) return;

  if (pad.loop) {
    if (pad.source) { stopPadLoop(i); return; } // toggle the loop off
    const src = ac.createBufferSource();
    src.buffer = pad.buffer;
    src.loop = true;
    src.connect(pad.gain);
    src.start();
    pad.source = src;
    pad.el.classList.add('looping');
  } else {
    const src = ac.createBufferSource();
    src.buffer = pad.buffer;
    src.connect(pad.gain);
    src.start();
  }
  flash(pad);
}

function stopPadLoop(i) {
  const pad = pads[i];
  if (pad.source) {
    try { pad.source.stop(); } catch (e) { /* already stopped */ }
    pad.source = null;
  }
  if (pad.el) pad.el.classList.remove('looping');
}

function stopAll() { pads.forEach((_, i) => stopPadLoop(i)); }

function flash(pad) {
  pad.el.classList.remove('hit');
  void pad.el.offsetWidth; // restart the CSS animation
  pad.el.classList.add('hit');
}

// =============================================================
//  Recording a voice sample into a pad
// =============================================================
let recordingPad = null;
let padRecorder = null;
let padStream = null;
let padChunks = [];

async function togglePadRecording(i) {
  if (recordingPad === i) { stopPadRecording(); return; }
  if (recordingPad != null) {
    showBanner('Finish the current pad recording first.', true);
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showBanner('Microphone unavailable. Start the app with start.bat so it runs on localhost.', true);
    return;
  }
  ensureAudio();
  try {
    padStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    showBanner('Microphone blocked (' + err.name + '). Allow mic access in your browser, then try again.', true);
    return;
  }
  padChunks = [];
  padRecorder = new MediaRecorder(padStream);
  padRecorder.ondataavailable = (e) => { if (e.data && e.data.size) padChunks.push(e.data); };
  padRecorder.onstop = async () => {
    const blob = new Blob(padChunks, { type: padRecorder.mimeType || 'audio/webm' });
    padStream.getTracks().forEach((t) => t.stop());
    const idx = recordingPad;
    recordingPad = null; padRecorder = null; padStream = null;
    hideBanner();
    renderAllPads();
    await loadBlobIntoPad(idx, blob);
  };

  recordingPad = i;
  stopPadLoop(i);
  padRecorder.start();
  renderAllPads();
  showBanner('● Recording pad ' + pads[i].key.toUpperCase() +
    ' — press its red button again (or Esc) to stop', false, true);
}

function stopPadRecording() {
  if (padRecorder && padRecorder.state !== 'inactive') padRecorder.stop();
}

async function loadBlobIntoPad(i, blob) {
  const pad = pads[i];
  let buf;
  try {
    buf = await ac.decodeAudioData(await blob.arrayBuffer());
  } catch (err) {
    showBanner('Could not decode that recording. Chrome or Edge work best.', true);
    return;
  }
  pad.buffer = buf;
  pad.blob = blob;
  pad.mime = blob.type || 'audio/webm';
  if (pad.name === 'Empty') pad.name = 'Voice ' + pad.key.toUpperCase();
  renderPad(i);
  savePad(pad);
}

// =============================================================
//  Recording the whole performance
// =============================================================
let sessionRecorder = null;
let sessionChunks = [];
let sessionStart = 0;
let sessionTimer = null;
let sessions = [];

function toggleSessionRecording() {
  if (sessionRecorder) { sessionRecorder.stop(); return; }
  ensureAudio();
  sessionChunks = [];
  sessionRecorder = new MediaRecorder(recDest.stream);
  sessionRecorder.ondataavailable = (e) => { if (e.data && e.data.size) sessionChunks.push(e.data); };
  sessionRecorder.onstop = async () => {
    clearInterval(sessionTimer);
    const blob = new Blob(sessionChunks, { type: sessionRecorder.mimeType || 'audio/webm' });
    sessionRecorder = null;
    recBtn.classList.remove('armed');
    recBtn.textContent = REC_LABEL;
    const name = prompt('Name this recording:', 'Take ' + new Date().toLocaleString());
    if (name === null) return; // cancelled — discard
    const rec = { name: name.trim() || ('Take ' + Date.now()), date: Date.now(), blob };
    try { rec.id = await saveSession(rec); } catch (e) { /* keep in memory anyway */ }
    sessions.unshift(rec);
    renderSessions();
  };
  sessionRecorder.start();
  sessionStart = Date.now();
  recBtn.classList.add('armed');
  sessionTimer = setInterval(() => {
    recBtn.textContent = '■ Stop (' + fmt(Math.floor((Date.now() - sessionStart) / 1000)) + ')';
  }, 250);
}

// =============================================================
//  Persistence — IndexedDB so kits + recordings survive reloads
// =============================================================
let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('looppad', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('kit')) d.createObjectStore('kit', { keyPath: 'key' });
      if (!d.objectStoreNames.contains('sessions')) d.createObjectStore('sessions', { keyPath: 'id', autoIncrement: true });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
function store(name, mode) { return db.transaction(name, mode).objectStore(name); }

function savePad(pad) {
  if (!db || !pad.blob) return;
  store('kit', 'readwrite').put({
    key: pad.key, name: pad.name, loop: pad.loop,
    volume: pad.volume, mime: pad.mime, blob: pad.blob,
  });
}
function deletePadRecord(key) { if (db) store('kit', 'readwrite').delete(key); }

function saveSession(rec) {
  return new Promise((resolve, reject) => {
    const r = store('sessions', 'readwrite').add({ name: rec.name, date: rec.date, blob: rec.blob });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
function deleteSession(id) { if (db) store('sessions', 'readwrite').delete(id); }

function getAll(name) {
  return new Promise((resolve, reject) => {
    const r = store(name, 'readonly').getAll();
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

// =============================================================
//  Default drum kit — synthesised, no external files needed
// =============================================================
function offline(seconds) {
  return new OfflineAudioContext(1, Math.ceil(44100 * seconds), 44100);
}
function noiseBuffer(oc, seconds) {
  const b = oc.createBuffer(1, Math.ceil(oc.sampleRate * seconds), oc.sampleRate);
  const d = b.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return b;
}

function renderKick() {
  const oc = offline(0.5);
  const o = oc.createOscillator(), g = oc.createGain();
  o.frequency.setValueAtTime(150, 0);
  o.frequency.exponentialRampToValueAtTime(45, 0.13);
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(1, 0.005);
  g.gain.exponentialRampToValueAtTime(0.0001, 0.45);
  o.connect(g); g.connect(oc.destination);
  o.start(0); o.stop(0.5);
  return oc.startRendering();
}
function renderSnare() {
  const oc = offline(0.35);
  const n = oc.createBufferSource(); n.buffer = noiseBuffer(oc, 0.35);
  const hp = oc.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 1200;
  const ng = oc.createGain();
  ng.gain.setValueAtTime(1, 0);
  ng.gain.exponentialRampToValueAtTime(0.0001, 0.2);
  n.connect(hp); hp.connect(ng); ng.connect(oc.destination);
  const o = oc.createOscillator(); o.type = 'triangle'; o.frequency.value = 180;
  const og = oc.createGain();
  og.gain.setValueAtTime(0.7, 0);
  og.gain.exponentialRampToValueAtTime(0.0001, 0.12);
  o.connect(og); og.connect(oc.destination);
  n.start(0); o.start(0); o.stop(0.2);
  return oc.startRendering();
}
function renderHat(seconds) {
  const oc = offline(seconds);
  const n = oc.createBufferSource(); n.buffer = noiseBuffer(oc, seconds);
  const hp = oc.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 7000;
  const g = oc.createGain();
  g.gain.setValueAtTime(0.6, 0);
  g.gain.exponentialRampToValueAtTime(0.0001, seconds - 0.01);
  n.connect(hp); hp.connect(g); g.connect(oc.destination);
  n.start(0);
  return oc.startRendering();
}
function renderClap() {
  const oc = offline(0.4);
  const hp = oc.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 1000;
  hp.connect(oc.destination);
  const bursts = [0, 0.012, 0.024, 0.04];
  bursts.forEach((t, idx) => {
    const last = idx === bursts.length - 1;
    const n = oc.createBufferSource(); n.buffer = noiseBuffer(oc, 0.3);
    const g = oc.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(last ? 0.9 : 0.5, t + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, t + (last ? 0.25 : 0.03));
    n.connect(g); g.connect(hp);
    n.start(t);
  });
  return oc.startRendering();
}
function renderTom() {
  const oc = offline(0.5);
  const o = oc.createOscillator(); o.type = 'sine';
  o.frequency.setValueAtTime(220, 0);
  o.frequency.exponentialRampToValueAtTime(80, 0.3);
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(0.9, 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, 0.45);
  o.connect(g); g.connect(oc.destination);
  o.start(0); o.stop(0.5);
  return oc.startRendering();
}
function renderRim() {
  const oc = offline(0.12);
  const o = oc.createOscillator(); o.type = 'square'; o.frequency.value = 440;
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(0.6, 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, 0.06);
  o.connect(g); g.connect(oc.destination);
  o.start(0); o.stop(0.12);
  return oc.startRendering();
}
function renderBass() {
  const oc = offline(0.6);
  const o = oc.createOscillator(); o.type = 'sawtooth'; o.frequency.value = 55;
  const lp = oc.createBiquadFilter(); lp.type = 'lowpass';
  lp.frequency.setValueAtTime(800, 0);
  lp.frequency.exponentialRampToValueAtTime(120, 0.5);
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(0.8, 0.02);
  g.gain.setValueAtTime(0.8, 0.4);
  g.gain.exponentialRampToValueAtTime(0.0001, 0.6);
  o.connect(lp); lp.connect(g); g.connect(oc.destination);
  o.start(0); o.stop(0.6);
  return oc.startRendering();
}

async function loadDrumKit() {
  ensureAudio();
  const occupied = pads.slice(0, 8).some((p) => p.buffer);
  if (occupied && !confirm('This fills the top 8 pads with drum sounds and overwrites what is there. Continue?')) return;
  const defs = [
    ['Kick', renderKick],
    ['Snare', renderSnare],
    ['Hi-hat', () => renderHat(0.12)],
    ['Open hat', () => renderHat(0.4)],
    ['Clap', renderClap],
    ['Tom', renderTom],
    ['Rim', renderRim],
    ['Bass', renderBass],
  ];
  for (let i = 0; i < defs.length; i++) {
    const [name, fn] = defs[i];
    const buf = await fn();
    const pad = pads[i];
    stopPadLoop(i);
    pad.buffer = buf;
    pad.blob = bufferToWav(buf);
    pad.mime = 'audio/wav';
    pad.name = name;
    pad.loop = false;
    renderPad(i);
    savePad(pad);
  }
  showBanner('Drum kit loaded into the top 8 pads. The bottom rows are free for your voice.');
  setTimeout(hideBanner, 4000);
}

// Encode an AudioBuffer to a 16-bit WAV Blob (so synth sounds can be saved/exported).
function bufferToWav(buf) {
  const numCh = buf.numberOfChannels;
  const sr = buf.sampleRate;
  const total = buf.length * numCh * 2 + 44;
  const ab = new ArrayBuffer(total);
  const view = new DataView(ab);
  let p = 0;
  const str = (s) => { for (let i = 0; i < s.length; i++) view.setUint8(p++, s.charCodeAt(i)); };
  const u32 = (v) => { view.setUint32(p, v, true); p += 4; };
  const u16 = (v) => { view.setUint16(p, v, true); p += 2; };
  str('RIFF'); u32(total - 8); str('WAVE');
  str('fmt '); u32(16); u16(1); u16(numCh); u32(sr); u32(sr * numCh * 2); u16(numCh * 2); u16(16);
  str('data'); u32(buf.length * numCh * 2);
  const chans = [];
  for (let c = 0; c < numCh; c++) chans.push(buf.getChannelData(c));
  for (let i = 0; i < buf.length; i++) {
    for (let c = 0; c < numCh; c++) {
      let s = Math.max(-1, Math.min(1, chans[c][i]));
      view.setInt16(p, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      p += 2;
    }
  }
  return new Blob([ab], { type: 'audio/wav' });
}

// =============================================================
//  UI
// =============================================================
function buildGrid() {
  pads.forEach((pad, i) => {
    const el = document.createElement('div');
    el.className = 'pad';
    el.style.setProperty('--hue', ROW_HUE[Math.floor(i / 4)]);
    el.innerHTML =
      '<div class="pad-play">' +
        '<canvas class="wave" width="240" height="128"></canvas>' +
        '<span class="pad-key">' + pad.key.toUpperCase() + '</span>' +
        '<span class="pad-name" title="Double-click to rename">Empty</span>' +
        '<span class="pad-state"></span>' +
      '</div>' +
      '<div class="pad-controls">' +
        '<button class="rec" title="Record your voice into this pad">●</button>' +
        '<button class="loop" title="Loop this pad on/off">∞</button>' +
        '<button class="dl" title="Download this sample as a file">↓</button>' +
        '<button class="clear" title="Clear this pad">✕</button>' +
      '</div>' +
      '<input class="vol" type="range" min="0" max="1.5" step="0.01" value="1" title="Pad volume" />';
    pad.el = el;

    const playEl = el.querySelector('.pad-play');
    playEl.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      triggerPad(i);
    });
    // Suppress the long-press menu and accidental text-selection on touch screens.
    playEl.addEventListener('contextmenu', (e) => e.preventDefault());
    const nameEl = el.querySelector('.pad-name');
    nameEl.addEventListener('pointerdown', (e) => e.stopPropagation());
    nameEl.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      const n = prompt('Pad name:', pad.name);
      if (n && n.trim()) { pad.name = n.trim(); renderPad(i); savePad(pad); }
    });
    el.querySelector('.rec').addEventListener('click', (e) => { e.stopPropagation(); togglePadRecording(i); });
    el.querySelector('.loop').addEventListener('click', (e) => { e.stopPropagation(); toggleLoop(i); });
    el.querySelector('.dl').addEventListener('click', (e) => { e.stopPropagation(); downloadPad(i); });
    el.querySelector('.clear').addEventListener('click', (e) => { e.stopPropagation(); clearPad(i); });
    el.querySelector('.vol').addEventListener('input', (e) => {
      pad.volume = parseFloat(e.target.value);
      pad.gain.gain.value = pad.volume;
    });
    el.querySelector('.vol').addEventListener('change', () => { if (pad.buffer) savePad(pad); });

    grid.appendChild(el);
    renderPad(i);
  });
}

function renderPad(i) {
  const pad = pads[i];
  const el = pad.el;
  if (!el) return;
  el.classList.toggle('has-sound', !!pad.buffer);
  el.classList.toggle('looping', !!pad.source);
  el.classList.toggle('recording', recordingPad === i);

  el.querySelector('.pad-name').textContent = pad.name;
  const state = el.querySelector('.pad-state');
  if (recordingPad === i) state.textContent = '● recording…';
  else if (!pad.buffer) state.textContent = 'empty — press ● to record';
  else state.textContent = (pad.loop ? 'loop · ' : '') + 'key ' + pad.key.toUpperCase();

  el.querySelector('.rec').classList.toggle('on', recordingPad === i);
  el.querySelector('.rec').disabled = recordingPad != null && recordingPad !== i;
  el.querySelector('.loop').classList.toggle('on', pad.loop);
  el.querySelector('.dl').style.display = pad.buffer ? '' : 'none';
  el.querySelector('.clear').disabled = !pad.buffer;
  el.querySelector('.vol').value = pad.volume;
  drawWave(pad);
}

function renderAllPads() { pads.forEach((_, i) => renderPad(i)); }

function drawWave(pad) {
  const c = pad.el.querySelector('.wave');
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  if (!pad.buffer) return;
  const data = pad.buffer.getChannelData(0);
  const step = Math.max(1, Math.floor(data.length / c.width));
  const mid = c.height / 2;
  ctx.fillStyle = 'rgba(255,255,255,0.55)';
  for (let x = 0; x < c.width; x++) {
    let min = 1, max = -1;
    for (let j = 0; j < step; j++) {
      const v = data[x * step + j];
      if (v === undefined) break;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const y1 = mid - max * mid;
    const h = Math.max(1, (max - min) * mid);
    ctx.fillRect(x, y1, 1, h);
  }
}

function toggleLoop(i) {
  const pad = pads[i];
  pad.loop = !pad.loop;
  if (!pad.loop) stopPadLoop(i);
  renderPad(i);
  if (pad.buffer) savePad(pad);
}

function clearPad(i) {
  const pad = pads[i];
  if (pad.buffer && !confirm('Clear "' + pad.name + '"?')) return;
  stopPadLoop(i);
  pad.buffer = null; pad.blob = null; pad.mime = '';
  pad.name = 'Empty'; pad.loop = false;
  renderPad(i);
  deletePadRecord(pad.key);
}

function downloadPad(i) {
  const pad = pads[i];
  if (!pad.blob) return;
  const ext = (pad.mime.indexOf('wav') >= 0) ? 'wav' : 'webm';
  downloadBlob(pad.blob, safeName(pad.name) + '.' + ext);
}

function renderSessions() {
  const list = document.getElementById('session-list');
  list.innerHTML = '';
  if (!sessions.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No recordings yet. Press "Record performance", play, then stop.';
    list.appendChild(li);
    return;
  }
  sessions.forEach((rec) => {
    const li = document.createElement('li');
    const info = document.createElement('div');
    info.className = 's-info';
    const b = document.createElement('b'); b.textContent = rec.name;
    const span = document.createElement('span'); span.textContent = new Date(rec.date).toLocaleString();
    info.appendChild(b); info.appendChild(span);

    const audio = document.createElement('audio');
    audio.controls = true;
    audio.src = URL.createObjectURL(rec.blob);

    const dl = document.createElement('button');
    dl.className = 'mini'; dl.textContent = 'Download';
    dl.onclick = () => downloadBlob(rec.blob, safeName(rec.name) + '.webm');

    const del = document.createElement('button');
    del.className = 'mini danger'; del.textContent = 'Delete';
    del.onclick = () => {
      if (!confirm('Delete this recording?')) return;
      if (rec.id != null) deleteSession(rec.id);
      sessions = sessions.filter((s) => s !== rec);
      renderSessions();
    };

    li.appendChild(info);
    li.appendChild(audio);
    li.appendChild(dl);
    li.appendChild(del);
    list.appendChild(li);
  });
}

// =============================================================
//  Helpers
// =============================================================
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function safeName(s) { return String(s).replace(/[^a-z0-9_-]+/gi, '_') || 'looppad'; }
function fmt(s) {
  const m = Math.floor(s / 60);
  return m + ':' + String(s % 60).padStart(2, '0');
}
function showBanner(msg, isError, isRec) {
  banner.textContent = msg;
  banner.className = 'show' + (isError ? ' error' : '') + (isRec ? ' rec' : '');
}
function hideBanner() { banner.className = ''; }

// =============================================================
//  Keyboard
// =============================================================
window.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
  const k = (e.key || '').toLowerCase();
  if (k === 'escape') {
    if (recordingPad != null) stopPadRecording();
    else stopAll();
    return;
  }
  const i = KEYS.indexOf(k);
  if (i >= 0) { e.preventDefault(); triggerPad(i); }
});

recBtn.addEventListener('click', toggleSessionRecording);
document.getElementById('stop-all').addEventListener('click', stopAll);
document.getElementById('load-kit').addEventListener('click', loadDrumKit);
document.getElementById('master-vol').addEventListener('input', (e) => {
  masterGain.gain.value = parseFloat(e.target.value);
});

// =============================================================
//  Startup — rebuild the saved kit and recordings
// =============================================================
async function init() {
  buildGrid();
  renderSessions();
  try {
    db = await openDB();
  } catch (e) {
    showBanner('Saving is unavailable in this browser; your kit will not persist.', true);
    return;
  }
  try {
    const kit = await getAll('kit');
    for (const rec of kit) {
      const i = KEYS.indexOf(rec.key);
      if (i < 0) continue;
      const pad = pads[i];
      pad.name = rec.name;
      pad.loop = !!rec.loop;
      pad.volume = (typeof rec.volume === 'number') ? rec.volume : 1;
      pad.mime = rec.mime || '';
      pad.blob = rec.blob;
      pad.gain.gain.value = pad.volume;
      try {
        pad.buffer = await ac.decodeAudioData(await rec.blob.arrayBuffer());
      } catch (err) {
        /* leave this pad empty if its sound can't be decoded */
      }
      renderPad(i);
    }
    sessions = (await getAll('sessions')).sort((a, b) => b.date - a.date);
    renderSessions();
  } catch (e) {
    /* ignore load errors — start with an empty kit */
  }
}

init();
