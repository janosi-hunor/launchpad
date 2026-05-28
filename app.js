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

// ---- Tempo / quantization ----
let bpm = 120;
let syncOn = true;
let timeOrigin = null;   // AudioContext time of grid beat 0 — set on first user gesture
function beatDur() { return 60 / bpm; }
function barDur()  { return beatDur() * 4; } // assumes 4/4
function nextBar(t) {
  if (!syncOn || timeOrigin === null) return t;
  const e = t - timeOrigin;
  return timeOrigin + Math.ceil(e / barDur() - 0.0001) * barDur();
}

function ensureAudio() {
  if (ac.state === 'suspended') ac.resume();
  if (timeOrigin === null) timeOrigin = ac.currentTime;
}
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
    source: null,   // active looping BufferSource (free-loop mode, sync off)
    stopScheduled: false, // true while a quantized loop-stop is queued
    // Snap-to-grid loop state (sync on)
    loopActive: false,    // true while scheduleSnap is firing repeats
    snapInterval: 0,      // seconds between re-fires (whole power-of-2 beats)
    snapNext: 0,          // AC time of the next play
    snapCurrent: null,    // most recently scheduled BufferSource
    snapTimer: null,      // setTimeout handle for the next scheduleSnap tick
    el: null,             // DOM element
  };
});

// Snap a sample's loop length to the smallest power-of-2 beats that fits it.
// Picking power-of-2 ensures every pad's interval shares alignment points with every other pad.
function snapInterval(duration, beatDur) {
  if (duration <= 0 || beatDur <= 0) return beatDur || 0.5;
  let n = 1;
  while (n * beatDur < duration) n *= 2;
  return n * beatDur;
}

// Recursively schedule the next play of pad.buffer at pad.snapNext, then sleep until shortly
// before the play AFTER that and recurse. Uses AC's sample-accurate src.start(time) for timing.
function scheduleSnap(pad) {
  if (!pad.loopActive) return;
  // Re-compute the interval each tick so live BPM changes take effect on the next fire.
  pad.snapInterval = snapInterval(pad.buffer.duration, beatDur());
  const src = ac.createBufferSource();
  src.buffer = pad.buffer;
  src.connect(pad.gain);
  src.start(pad.snapNext);
  pad.snapCurrent = src;
  pad.snapNext += pad.snapInterval;
  const delay = Math.max(0, (pad.snapNext - 0.2 - ac.currentTime) * 1000);
  pad.snapTimer = setTimeout(() => scheduleSnap(pad), delay);
}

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
    // ----- Toggle the loop OFF -----
    if (pad.source || pad.loopActive) {
      if (pad.stopScheduled) return;
      pad.stopScheduled = true;
      const stopAt = syncOn ? nextBar(ac.currentTime) : ac.currentTime;

      // Free-loop mode (sync was off when started): stop the back-to-back source.
      if (pad.source) {
        try { pad.source.stop(stopAt); } catch (e) {}
      }
      // Snap-to-grid mode: stop scheduling new repeats; cut/cancel the most-recent queued play.
      if (pad.loopActive) {
        pad.loopActive = false;
        if (pad.snapTimer) { clearTimeout(pad.snapTimer); pad.snapTimer = null; }
        if (pad.snapCurrent) {
          try { pad.snapCurrent.stop(stopAt); } catch (e) {}
        }
      }

      const wait = Math.max(0, (stopAt - ac.currentTime) * 1000);
      const cleanup = () => {
        pad.source = null;
        pad.snapCurrent = null;
        pad.stopScheduled = false;
        pad.el.classList.remove('pending', 'looping');
      };
      if (wait > 30) {
        pad.el.classList.add('pending');
        setTimeout(cleanup, wait);
      } else {
        cleanup();
      }
      return;
    }

    // ----- Toggle the loop ON -----
    const startAt = syncOn ? nextBar(ac.currentTime) : ac.currentTime;
    if (syncOn) {
      // Snap-to-grid: schedule re-triggers on a power-of-2-beat grid so all loops stay locked.
      pad.snapNext = startAt;
      pad.loopActive = true;
      scheduleSnap(pad);
    } else {
      // Free loop (no grid) — sample loops back-to-back at its own rate.
      const src = ac.createBufferSource();
      src.buffer = pad.buffer;
      src.loop = true;
      src.connect(pad.gain);
      src.start(startAt);
      pad.source = src;
    }
    pad.el.classList.add('looping');
    const wait = Math.max(0, (startAt - ac.currentTime) * 1000);
    if (wait > 30) {
      pad.el.classList.add('pending');
      setTimeout(() => pad.el.classList.remove('pending'), wait);
    }
  } else {
    // One-shots fire immediately — quantization only matters for loops.
    const src = ac.createBufferSource();
    src.buffer = pad.buffer;
    src.connect(pad.gain);
    src.start();
  }
  flash(pad);
}

function stopPadLoop(i) {
  const pad = pads[i];
  // Stop free-loop source
  if (pad.source) {
    try { pad.source.stop(); } catch (e) {}
    pad.source = null;
  }
  // Stop snap-to-grid scheduling and cut the latest queued play
  pad.loopActive = false;
  if (pad.snapTimer) { clearTimeout(pad.snapTimer); pad.snapTimer = null; }
  if (pad.snapCurrent) {
    try { pad.snapCurrent.stop(); } catch (e) {}
    pad.snapCurrent = null;
  }
  pad.stopScheduled = false;
  if (pad.el) pad.el.classList.remove('looping', 'pending');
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
let padRecArmTimer = null;   // pending start (waiting for next bar)
let padRecStopTimer = null;  // pending stop (waiting for next bar)

async function togglePadRecording(i) {
  // ----- pressed while THIS pad is the active record target -----
  if (recordingPad === i) {
    // Still armed (waiting for bar to start) — cancel the whole recording.
    if (padRecArmTimer) {
      clearTimeout(padRecArmTimer); padRecArmTimer = null;
      try { padStream.getTracks().forEach((t) => t.stop()); } catch (e) {}
      padStream = null; padRecorder = null;
      pads[i].el.classList.remove('armed');
      recordingPad = null;
      hideBanner(); renderAllPads();
      return;
    }
    if (padRecStopTimer) return; // a stop is already queued
    // Schedule the stop on the next bar (or right now if sync is off).
    const stopAt = syncOn ? nextBar(ac.currentTime) : ac.currentTime;
    const wait = Math.max(0, (stopAt - ac.currentTime) * 1000);
    if (wait > 30) {
      pads[i].el.classList.add('pending');
      showBanner('Stopping at next bar...', false, true);
    }
    padRecStopTimer = setTimeout(() => {
      padRecStopTimer = null;
      if (pads[i].el) pads[i].el.classList.remove('pending');
      stopPadRecording();
    }, wait);
    return;
  }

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

  const startAt = syncOn ? nextBar(ac.currentTime) : ac.currentTime;
  const wait = Math.max(0, (startAt - ac.currentTime) * 1000);
  if (wait > 30) {
    pads[i].el.classList.add('armed');
    renderAllPads();
    showBanner('Armed — recording starts on the next bar (' + Math.round(wait) + ' ms). Tap ● again to cancel.', false, true);
    padRecArmTimer = setTimeout(() => {
      padRecArmTimer = null;
      pads[i].el.classList.remove('armed');
      try { padRecorder.start(); } catch (e) {}
      renderAllPads();
      showBanner('● Recording pad ' + pads[i].key.toUpperCase() + ' — tap ● again (or Esc) to stop on the next bar', false, true);
    }, wait);
  } else {
    padRecorder.start();
    renderAllPads();
    showBanner('● Recording pad ' + pads[i].key.toUpperCase() + ' — tap ● again (or Esc) to stop', false, true);
  }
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
    const r = indexedDB.open('looppad', 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('kit')) d.createObjectStore('kit', { keyPath: 'key' });
      if (!d.objectStoreNames.contains('sessions')) d.createObjectStore('sessions', { keyPath: 'id', autoIncrement: true });
      if (!d.objectStoreNames.contains('presets')) d.createObjectStore('presets', { keyPath: 'name' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
function store(name, mode) { return db.transaction(name, mode).objectStore(name); }

function savePad(pad) {
  if (!db) return;
  if (!pad.blob) { deletePadRecord(pad.key); return; }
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
//  Kit synth library — small helpers + recipes for each sound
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

// Generic drum/percussion: osc with pitch drop + amp envelope.
function drum({ f0, f1, dec, type = 'sine', amp = 1, attack = 0.005 }) {
  const total = dec + 0.05;
  const oc = offline(total);
  const o = oc.createOscillator(); o.type = type;
  o.frequency.setValueAtTime(f0, 0);
  o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), dec * 0.6);
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(amp, attack);
  g.gain.exponentialRampToValueAtTime(0.0001, dec);
  o.connect(g); g.connect(oc.destination);
  o.start(0); o.stop(total);
  return oc.startRendering();
}

// Filtered noise burst with an amp envelope.
function noiseEnv({ hp = 0, lp = 0, dur, dec, amp = 0.6 }) {
  const oc = offline(dur + 0.02);
  const n = oc.createBufferSource(); n.buffer = noiseBuffer(oc, dur);
  const g = oc.createGain();
  g.gain.setValueAtTime(amp, 0);
  g.gain.exponentialRampToValueAtTime(0.0001, dec);
  let last = n;
  if (hp) { const f = oc.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = hp; last.connect(f); last = f; }
  if (lp) { const f = oc.createBiquadFilter(); f.type = 'lowpass';  f.frequency.value = lp; last.connect(f); last = f; }
  last.connect(g); g.connect(oc.destination);
  n.start(0);
  return oc.startRendering();
}

// Plucky synth note: osc + filter envelope + amp envelope.
function pluck(freq, { dur = 0.5, type = 'square', cutoff0 = 3000, cutoff1 = 700, amp = 0.5, Q = 4 } = {}) {
  const oc = offline(dur + 0.02);
  const o = oc.createOscillator(); o.type = type; o.frequency.value = freq;
  const f = oc.createBiquadFilter(); f.type = 'lowpass'; f.Q.value = Q;
  f.frequency.setValueAtTime(cutoff0, 0);
  f.frequency.exponentialRampToValueAtTime(Math.max(50, cutoff1), dur * 0.7);
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(amp, 0.005);
  g.gain.exponentialRampToValueAtTime(0.0001, dur);
  o.connect(f); f.connect(g); g.connect(oc.destination);
  o.start(0); o.stop(dur + 0.01);
  return oc.startRendering();
}

// Sub-bass sine note with hold + release.
function sub(freq, { dur = 0.8, amp = 0.9 } = {}) {
  const oc = offline(dur);
  const o = oc.createOscillator(); o.type = 'sine'; o.frequency.value = freq;
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(amp, 0.01);
  g.gain.setValueAtTime(amp, dur * 0.7);
  g.gain.exponentialRampToValueAtTime(0.0001, dur);
  o.connect(g); g.connect(oc.destination);
  o.start(0); o.stop(dur);
  return oc.startRendering();
}

// Soft sustained chord — multiple notes, slow attack, slight detune.
function chord(freqs, { dur = 1.5, amp = 0.4, type = 'triangle', lp = 2200 } = {}) {
  const oc = offline(dur);
  const filt = oc.createBiquadFilter(); filt.type = 'lowpass'; filt.frequency.value = lp;
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(amp, dur * 0.2);
  g.gain.setValueAtTime(amp, dur * 0.7);
  g.gain.exponentialRampToValueAtTime(0.0001, dur);
  filt.connect(g); g.connect(oc.destination);
  freqs.forEach((f) => {
    const o1 = oc.createOscillator(); o1.type = type; o1.frequency.value = f;
    o1.connect(filt); o1.start(0); o1.stop(dur);
    const o2 = oc.createOscillator(); o2.type = 'sawtooth'; o2.frequency.value = f * 1.006;
    const og = oc.createGain(); og.gain.value = 0.25;
    o2.connect(og); og.connect(filt); o2.start(0); o2.stop(dur);
  });
  return oc.startRendering();
}

// ---- Specific recipes ----
function snareSound() {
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
function hatSound(seconds) {
  const oc = offline(seconds);
  const n = oc.createBufferSource(); n.buffer = noiseBuffer(oc, seconds);
  const hp = oc.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 7000;
  const g = oc.createGain();
  g.gain.setValueAtTime(0.6, 0);
  g.gain.exponentialRampToValueAtTime(0.0001, Math.max(0.02, seconds - 0.01));
  n.connect(hp); hp.connect(g); g.connect(oc.destination);
  n.start(0);
  return oc.startRendering();
}
function clapSound() {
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
function rimSound() {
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
function cowbellSound() {
  const oc = offline(0.4);
  const o1 = oc.createOscillator(); o1.type = 'square'; o1.frequency.value = 800;
  const o2 = oc.createOscillator(); o2.type = 'square'; o2.frequency.value = 540;
  const bp = oc.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 800; bp.Q.value = 2.5;
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(0.5, 0.005);
  g.gain.exponentialRampToValueAtTime(0.0001, 0.32);
  o1.connect(bp); o2.connect(bp); bp.connect(g); g.connect(oc.destination);
  o1.start(0); o2.start(0); o1.stop(0.4); o2.stop(0.4);
  return oc.startRendering();
}
function stabSound(freq) {
  const dur = 0.4;
  const oc = offline(dur);
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(0.5, 0.015);
  g.gain.exponentialRampToValueAtTime(0.0001, dur - 0.01);
  const lp = oc.createBiquadFilter(); lp.type = 'lowpass';
  lp.frequency.setValueAtTime(3500, 0);
  lp.frequency.exponentialRampToValueAtTime(900, 0.25);
  [-7, 0, 4, 7].forEach((semi) => {
    const o = oc.createOscillator(); o.type = 'sawtooth';
    o.frequency.value = freq * Math.pow(2, semi / 12);
    o.connect(lp);
    o.start(0); o.stop(dur);
  });
  lp.connect(g); g.connect(oc.destination);
  return oc.startRendering();
}
function wahSound(freq) {
  const dur = 0.6;
  const oc = offline(dur);
  const o = oc.createOscillator(); o.type = 'sawtooth'; o.frequency.value = freq;
  const f = oc.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 6;
  f.frequency.setValueAtTime(400, 0);
  f.frequency.exponentialRampToValueAtTime(3000, dur * 0.4);
  f.frequency.exponentialRampToValueAtTime(400, dur * 0.95);
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(0.5, 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, dur);
  o.connect(f); f.connect(g); g.connect(oc.destination);
  o.start(0); o.stop(dur);
  return oc.startRendering();
}
function vocalHaSound() {
  const dur = 0.25;
  const oc = offline(dur);
  const o = oc.createOscillator(); o.type = 'sawtooth';
  o.frequency.setValueAtTime(200, 0);
  o.frequency.exponentialRampToValueAtTime(140, dur);
  const formant = oc.createBiquadFilter(); formant.type = 'bandpass';
  formant.frequency.value = 800; formant.Q.value = 7;
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(0.5, 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, dur);
  o.connect(formant); formant.connect(g); g.connect(oc.destination);
  o.start(0); o.stop(dur);
  return oc.startRendering();
}
function snare808Sound() {
  const oc = offline(0.3);
  const n = oc.createBufferSource(); n.buffer = noiseBuffer(oc, 0.3);
  const hp = oc.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 1500;
  const ng = oc.createGain();
  ng.gain.setValueAtTime(0.8, 0);
  ng.gain.exponentialRampToValueAtTime(0.0001, 0.18);
  n.connect(hp); hp.connect(ng); ng.connect(oc.destination);
  const o = oc.createOscillator(); o.type = 'sine'; o.frequency.value = 200;
  const og = oc.createGain();
  og.gain.setValueAtTime(0.6, 0);
  og.gain.exponentialRampToValueAtTime(0.0001, 0.08);
  o.connect(og); og.connect(oc.destination);
  n.start(0); o.start(0); o.stop(0.1);
  return oc.startRendering();
}
function zapSound() {
  const dur = 0.3;
  const oc = offline(dur);
  const o = oc.createOscillator(); o.type = 'square';
  o.frequency.setValueAtTime(2000, 0);
  o.frequency.exponentialRampToValueAtTime(80, dur);
  const g = oc.createGain();
  g.gain.setValueAtTime(0.5, 0);
  g.gain.exponentialRampToValueAtTime(0.0001, dur);
  o.connect(g); g.connect(oc.destination);
  o.start(0); o.stop(dur);
  return oc.startRendering();
}
function glitchSound() {
  const dur = 0.35;
  const oc = offline(dur);
  const n = oc.createBufferSource(); n.buffer = noiseBuffer(oc, dur);
  const f = oc.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 10;
  const steps = [800, 2500, 400, 1800, 700];
  steps.forEach((freq, i) => f.frequency.setValueAtTime(freq, (i / steps.length) * dur));
  const g = oc.createGain();
  g.gain.setValueAtTime(0.6, 0);
  g.gain.exponentialRampToValueAtTime(0.0001, dur);
  n.connect(f); f.connect(g); g.connect(oc.destination);
  n.start(0);
  return oc.startRendering();
}
function riserSound() {
  const dur = 1.2;
  const oc = offline(dur);
  const n = oc.createBufferSource(); n.buffer = noiseBuffer(oc, dur);
  const f = oc.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 7;
  f.frequency.setValueAtTime(200, 0);
  f.frequency.exponentialRampToValueAtTime(8000, dur);
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(0.6, dur * 0.92);
  g.gain.exponentialRampToValueAtTime(0.0001, dur);
  n.connect(f); f.connect(g); g.connect(oc.destination);
  n.start(0);
  return oc.startRendering();
}
function vinylSound(dur) {
  const oc = offline(dur);
  const n = oc.createBufferSource(); n.buffer = noiseBuffer(oc, dur);
  const hp = oc.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 3000;
  const g = oc.createGain(); g.gain.value = 0.1;
  n.connect(hp); hp.connect(g); g.connect(oc.destination);
  // Sprinkle random pops on top
  const popBuf = oc.createBuffer(1, oc.sampleRate * dur, oc.sampleRate);
  const d = popBuf.getChannelData(0);
  for (let i = 0; i < d.length; i++) if (Math.random() < 0.0008) d[i] = (Math.random() - 0.5) * 1.5;
  const ps = oc.createBufferSource(); ps.buffer = popBuf;
  const pg = oc.createGain(); pg.gain.value = 0.5;
  ps.connect(pg); pg.connect(oc.destination);
  n.start(0); ps.start(0);
  return oc.startRendering();
}
function brushSnareSound() {
  const oc = offline(0.4);
  const n = oc.createBufferSource(); n.buffer = noiseBuffer(oc, 0.4);
  const bp = oc.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 4000; bp.Q.value = 2;
  const g = oc.createGain();
  g.gain.setValueAtTime(0.0001, 0);
  g.gain.exponentialRampToValueAtTime(0.4, 0.05);
  g.gain.exponentialRampToValueAtTime(0.0001, 0.3);
  n.connect(bp); bp.connect(g); g.connect(oc.destination);
  n.start(0);
  return oc.startRendering();
}
function rhodesSound(freq) {
  const dur = 1.2;
  const oc = offline(dur);
  const carrier = oc.createOscillator(); carrier.type = 'sine'; carrier.frequency.value = freq;
  const cg = oc.createGain();
  cg.gain.setValueAtTime(0.0001, 0);
  cg.gain.exponentialRampToValueAtTime(0.7, 0.01);
  cg.gain.exponentialRampToValueAtTime(0.0001, dur);
  carrier.connect(cg); cg.connect(oc.destination);
  carrier.start(0); carrier.stop(dur);
  const ot = oc.createOscillator(); ot.type = 'sine'; ot.frequency.value = freq * 4;
  const og = oc.createGain();
  og.gain.setValueAtTime(0.3, 0);
  og.gain.exponentialRampToValueAtTime(0.0001, dur * 0.4);
  ot.connect(og); og.connect(oc.destination);
  ot.start(0); ot.stop(dur * 0.5);
  return oc.startRendering();
}

// =============================================================
//  Built-in kits — each fills all 16 pads
// =============================================================
const BUILTIN_KITS = {
  'Drum': [
    { name: 'Kick',     render: () => drum({ f0: 150, f1: 45, dec: 0.45 }) },
    { name: 'Snare',    render: snareSound },
    { name: 'Hi-hat',   render: () => hatSound(0.12) },
    { name: 'Open hat', render: () => hatSound(0.4) },
    { name: 'Clap',     render: clapSound },
    { name: 'Tom',      render: () => drum({ f0: 220, f1: 80,  dec: 0.45 }) },
    { name: 'Rim',      render: rimSound },
    { name: 'Bass',     render: () => pluck(55, { type: 'sawtooth', dur: 0.6, cutoff0: 800, cutoff1: 120, Q: 1, amp: 0.8 }) },
    { name: 'Sub kick', render: () => drum({ f0: 80,  f1: 40,  dec: 0.55, amp: 1.1 }) },
    { name: 'Lo tom',   render: () => drum({ f0: 160, f1: 60,  dec: 0.55 }) },
    { name: 'Hi tom',   render: () => drum({ f0: 280, f1: 120, dec: 0.35 }) },
    { name: 'Cowbell',  render: cowbellSound },
    { name: 'Crash',    render: () => noiseEnv({ hp: 3500, dur: 1.5, dec: 1.3 }) },
    { name: 'Shaker',   render: () => noiseEnv({ hp: 5000, lp: 9000, dur: 0.18, dec: 0.12 }) },
    { name: 'Clave',    render: () => drum({ f0: 2500, f1: 1500, dec: 0.05, amp: 0.6 }) },
    { name: 'Conga',    render: () => drum({ f0: 260, f1: 130, dec: 0.3 }) },
  ],
  'Funk': [
    { name: 'Punch kick',  render: () => drum({ f0: 130, f1: 40, dec: 0.5 }) },
    { name: 'Tight snare', render: snareSound },
    { name: 'Closed hat',  render: () => hatSound(0.08) },
    { name: 'Open hat',    render: () => hatSound(0.35) },
    { name: 'Clap',        render: clapSound },
    { name: 'Cowbell',     render: cowbellSound },
    { name: 'Conga hi',    render: () => drum({ f0: 300, f1: 160, dec: 0.25 }) },
    { name: 'Conga lo',    render: () => drum({ f0: 200, f1: 100, dec: 0.35 }) },
    { name: 'Slap bass A', render: () => pluck(55,   { type: 'sawtooth', dur: 0.45, cutoff0: 3500, cutoff1: 150, Q: 9, amp: 0.8 }) },
    { name: 'Slap bass D', render: () => pluck(73.4, { type: 'sawtooth', dur: 0.45, cutoff0: 3500, cutoff1: 200, Q: 9, amp: 0.8 }) },
    { name: 'Brass C',     render: () => stabSound(261.6) },
    { name: 'Brass F',     render: () => stabSound(349.2) },
    { name: 'Wah hi',      render: () => wahSound(440) },
    { name: 'Wah lo',      render: () => wahSound(220) },
    { name: 'Vocal "ha"',  render: vocalHaSound },
    { name: 'Tambourine',  render: () => noiseEnv({ hp: 5500, dur: 0.2, dec: 0.15, amp: 0.7 }) },
  ],
  'Electronic': [
    { name: '808 kick',  render: () => drum({ f0: 160, f1: 35, dec: 0.7, amp: 1.1 }) },
    { name: '808 snare', render: snare808Sound },
    { name: '808 hat',   render: () => hatSound(0.1) },
    { name: 'Open hat',  render: () => hatSound(0.45) },
    { name: '808 clap',  render: clapSound },
    { name: '808 tom',   render: () => drum({ f0: 180, f1: 70, dec: 0.5 }) },
    { name: 'Crash',     render: () => noiseEnv({ hp: 3500, dur: 1.6, dec: 1.4 }) },
    { name: 'Zap',       render: zapSound },
    { name: 'Sub C',     render: () => sub(65.4) },
    { name: 'Sub G',     render: () => sub(98) },
    { name: 'Lead C',    render: () => pluck(523.25, { dur: 0.5 }) },
    { name: 'Lead E',    render: () => pluck(659.25, { dur: 0.5 }) },
    { name: 'Pad Cmaj',  render: () => chord([261.6, 329.6, 392],   { dur: 2.0 }) },
    { name: 'Pad Am',    render: () => chord([220,   261.6, 329.6], { dur: 2.0 }) },
    { name: 'Glitch',    render: glitchSound },
    { name: 'Riser',     render: riserSound },
  ],
  'Lo-fi': [
    { name: 'Vinyl loop',  render: () => vinylSound(2.0) },
    { name: 'Soft kick',   render: () => drum({ f0: 120, f1: 50, dec: 0.5, amp: 0.8 }) },
    { name: 'Brush snare', render: brushSnareSound },
    { name: 'Soft hat',    render: () => hatSound(0.1) },
    { name: 'Tape pop',    render: () => drum({ f0: 1500, f1: 800, dec: 0.04, amp: 0.5 }) },
    { name: 'Tape hiss',   render: () => noiseEnv({ hp: 2000, dur: 1.0, dec: 0.9, amp: 0.3 }) },
    { name: 'Snap',        render: () => drum({ f0: 1200, f1: 700, dec: 0.05 }) },
    { name: 'Sub G1',      render: () => sub(49) },
    { name: 'Cmaj7',       render: () => chord([261.6, 329.6, 392, 493.9],     { dur: 2.0, amp: 0.35 }) },
    { name: 'Fmaj7',       render: () => chord([349.2, 440,   523.25, 659.25], { dur: 2.0, amp: 0.35 }) },
    { name: 'G7',          render: () => chord([392,   493.9, 587.3,  698.5],  { dur: 2.0, amp: 0.35 }) },
    { name: 'Am7',         render: () => chord([220,   261.6, 329.6,  392],    { dur: 2.0, amp: 0.35 }) },
    { name: 'Rhodes C',    render: () => rhodesSound(261.6) },
    { name: 'Rhodes E',    render: () => rhodesSound(329.6) },
    { name: 'Rhodes G',    render: () => rhodesSound(392) },
    { name: 'Bass E',      render: () => pluck(82.4, { type: 'sawtooth', dur: 0.5, cutoff0: 1200, cutoff1: 300, Q: 4, amp: 0.7 }) },
  ],
};

// =============================================================
//  Kit loading & saving (built-ins and user presets)
// =============================================================
async function renderBuiltinKit(name) {
  const defs = BUILTIN_KITS[name];
  const padData = [];
  for (let i = 0; i < 16; i++) {
    const def = defs[i];
    if (!def) {
      padData.push({ key: KEYS[i], name: 'Empty', loop: false, volume: 1, mime: '', blob: null });
      continue;
    }
    const buf = await def.render();
    const blob = bufferToWav(buf);
    padData.push({
      key: KEYS[i], name: def.name, loop: false, volume: 1,
      mime: 'audio/wav', blob, buffer: buf,
    });
  }
  return { name, pads: padData };
}

async function loadKit(name) {
  ensureAudio();
  const isBuiltin = !!BUILTIN_KITS[name];
  const occupied = pads.some((p) => p.buffer);
  if (occupied && !confirm('Replace all pads with "' + name + '"? Save the current pads as a kit first if you want to keep them.')) return;
  let preset;
  if (isBuiltin) {
    showBanner('Loading "' + name + '" kit...');
    preset = await renderBuiltinKit(name);
  } else {
    try {
      preset = await new Promise((res, rej) => {
        const r = store('presets', 'readonly').get(name);
        r.onsuccess = () => res(r.result);
        r.onerror  = () => rej(r.error);
      });
    } catch (e) { showBanner('Could not load that kit.', true); return; }
    if (!preset) { showBanner('Kit "' + name + '" not found.', true); return; }
  }
  await applyPreset(preset);
  showBanner('Loaded "' + name + '"');
  setTimeout(hideBanner, 2500);
}

async function applyPreset(preset) {
  for (let i = 0; i < pads.length; i++) {
    stopPadLoop(i);
    const pad = pads[i];
    const rec = (preset.pads || []).find((p) => p && p.key === pad.key);
    if (rec && rec.blob) {
      pad.name = rec.name || 'Pad ' + pad.key.toUpperCase();
      pad.loop = !!rec.loop;
      pad.volume = (typeof rec.volume === 'number') ? rec.volume : 1;
      pad.mime = rec.mime || '';
      pad.blob = rec.blob;
      pad.gain.gain.value = pad.volume;
      if (rec.buffer) {
        pad.buffer = rec.buffer;
      } else {
        try { pad.buffer = await ac.decodeAudioData(await rec.blob.arrayBuffer()); }
        catch (e) { pad.buffer = null; }
      }
    } else {
      pad.buffer = null; pad.blob = null; pad.mime = '';
      pad.name = 'Empty'; pad.loop = false; pad.volume = 1;
      pad.gain.gain.value = 1;
    }
    savePad(pad);
    renderPad(i);
  }
}

async function saveCurrentAsPreset(name) {
  if (!db) return;
  const padData = pads.map((p) => ({
    key: p.key, name: p.name, loop: p.loop, volume: p.volume,
    mime: p.mime, blob: p.blob,
  }));
  await new Promise((res, rej) => {
    const r = store('presets', 'readwrite').put({ name, date: Date.now(), pads: padData });
    r.onsuccess = () => res(); r.onerror = () => rej(r.error);
  });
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
        '<span class="pad-name">Empty</span>' +
        '<span class="pad-state"></span>' +
      '</div>' +
      '<div class="pad-controls">' +
        '<button class="rec" title="Record your voice into this pad">●</button>' +
        '<button class="loop" title="Loop this pad on/off">∞</button>' +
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
    // Pad names are not renameable.
    el.querySelector('.rec').addEventListener('click', (e) => { e.stopPropagation(); togglePadRecording(i); });
    el.querySelector('.loop').addEventListener('click', (e) => { e.stopPropagation(); toggleLoop(i); });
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
  // 'looping' and 'pending' classes are managed by triggerPad / stopPadLoop — don't toggle here.
  el.classList.toggle('recording', recordingPad === i);

  el.querySelector('.pad-name').textContent = pad.name;
  const state = el.querySelector('.pad-state');
  if (recordingPad === i) state.textContent = '● recording…';
  else if (!pad.buffer) state.textContent = 'empty — press ● to record';
  else state.textContent = (pad.loop ? 'loop · ' : '') + 'key ' + pad.key.toUpperCase();

  el.querySelector('.rec').classList.toggle('on', recordingPad === i);
  el.querySelector('.rec').disabled = recordingPad != null && recordingPad !== i;
  el.querySelector('.loop').classList.toggle('on', pad.loop);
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
    if (recordingPad != null) togglePadRecording(recordingPad);
    else stopAll();
    return;
  }
  const i = KEYS.indexOf(k);
  if (i >= 0) { e.preventDefault(); triggerPad(i); }
});

recBtn.addEventListener('click', toggleSessionRecording);
document.getElementById('stop-all').addEventListener('click', stopAll);
document.getElementById('kits-btn').addEventListener('click', openKitSheet);
document.getElementById('master-vol').addEventListener('input', (e) => {
  masterGain.gain.value = parseFloat(e.target.value);
});

// ---- Tempo controls ----
const bpmInput   = document.getElementById('bpm-input');
const tapBtn     = document.getElementById('tap-btn');
const syncToggle = document.getElementById('sync-toggle');
const metroDot   = document.getElementById('metro-dot');

const savedBpm = parseInt(localStorage.getItem('looppad.bpm') || '', 10);
if (savedBpm >= 40 && savedBpm <= 240) bpm = savedBpm;
const savedSync = localStorage.getItem('looppad.sync');
if (savedSync !== null) syncOn = savedSync === '1';
bpmInput.value = bpm;
syncToggle.checked = syncOn;

function setBPM(v) {
  v = Math.max(40, Math.min(240, Math.round(v)));
  bpm = v;
  bpmInput.value = v;
  localStorage.setItem('looppad.bpm', String(v));
}
bpmInput.addEventListener('change', () => setBPM(parseInt(bpmInput.value, 10) || bpm));
bpmInput.addEventListener('input', () => {
  const v = parseInt(bpmInput.value, 10);
  if (v >= 40 && v <= 240) { bpm = v; localStorage.setItem('looppad.bpm', String(v)); }
});
syncToggle.addEventListener('change', () => {
  syncOn = syncToggle.checked;
  localStorage.setItem('looppad.sync', syncOn ? '1' : '0');
});

let tapTimes = [];
function tapTempo() {
  ensureAudio();
  tapBtn.classList.remove('flash'); void tapBtn.offsetWidth; tapBtn.classList.add('flash');
  setTimeout(() => tapBtn.classList.remove('flash'), 90);
  const now = performance.now();
  if (tapTimes.length && (now - tapTimes[tapTimes.length - 1]) > 2000) tapTimes = [];
  tapTimes.push(now);
  if (tapTimes.length >= 2) {
    const recent = tapTimes.slice(-8);
    const intervals = recent.slice(1).map((t, idx) => t - recent[idx]);
    const avg = intervals.reduce((a, b) => a + b, 0) / intervals.length;
    const newBpm = Math.round(60000 / avg);
    if (newBpm >= 40 && newBpm <= 240) setBPM(newBpm);
  }
}
tapBtn.addEventListener('click', tapTempo);
// Pressing space-bar also taps the tempo — handy for setting BPM by ear.
window.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
  if (e.key === ' ') { e.preventDefault(); tapTempo(); }
});

// Metronome — visual beat indicator
let lastBeat = -1;
function metroLoop() {
  requestAnimationFrame(metroLoop);
  if (timeOrigin === null || !metroDot) return;
  const cur = Math.floor((ac.currentTime - timeOrigin) / beatDur());
  if (cur !== lastBeat) {
    lastBeat = cur;
    metroDot.classList.remove('tick', 'down');
    void metroDot.offsetWidth;
    metroDot.classList.add('tick');
    if (((cur % 4) + 4) % 4 === 0) metroDot.classList.add('down');
    setTimeout(() => metroDot.classList.remove('tick', 'down'), 120);
  }
}
requestAnimationFrame(metroLoop);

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

// =============================================================
//  Kit sheet UI — open, list, save, load, delete
// =============================================================
const kitSheet = document.getElementById('kit-sheet');
function openKitSheet() {
  renderKitLists();
  kitSheet.classList.add('show');
  setTimeout(() => document.getElementById('kit-name').focus(), 50);
}
function closeKitSheet() { kitSheet.classList.remove('show'); }
document.getElementById('kit-close').addEventListener('click', closeKitSheet);
kitSheet.querySelector('.sheet-bg').addEventListener('click', closeKitSheet);

document.getElementById('kit-save').addEventListener('click', async () => {
  const inp = document.getElementById('kit-name');
  const name = inp.value.trim();
  if (!name) { inp.focus(); return; }
  if (BUILTIN_KITS[name]) {
    showBanner('That name is reserved for a built-in kit. Choose another.', true);
    return;
  }
  await saveCurrentAsPreset(name);
  inp.value = '';
  showBanner('Saved kit "' + name + '"');
  setTimeout(hideBanner, 2000);
  renderKitLists();
});
document.getElementById('kit-name').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); document.getElementById('kit-save').click(); }
});

async function renderKitLists() {
  const builtinEl = document.getElementById('kit-builtin');
  builtinEl.innerHTML = '';
  Object.keys(BUILTIN_KITS).forEach((name) => {
    const li = document.createElement('li');
    const sp = document.createElement('span'); sp.className = 'k-name'; sp.textContent = name;
    const md = document.createElement('span'); md.className = 'k-desc'; md.textContent = BUILTIN_KITS[name].length + ' sounds';
    const ld = document.createElement('button'); ld.className = 'mini'; ld.textContent = 'Load';
    ld.onclick = async () => { closeKitSheet(); await loadKit(name); };
    li.appendChild(sp); li.appendChild(md); li.appendChild(ld);
    builtinEl.appendChild(li);
  });

  const savedEl = document.getElementById('kit-saved');
  savedEl.innerHTML = '';
  if (!db) {
    savedEl.innerHTML = '<li class="empty">Saving is unavailable in this browser.</li>';
    return;
  }
  let presets = [];
  try { presets = (await getAll('presets')) || []; } catch (e) {}
  presets.sort((a, b) => (b.date || 0) - (a.date || 0));
  if (!presets.length) {
    savedEl.innerHTML = '<li class="empty">No saved kits yet &mdash; type a name above and tap Save.</li>';
    return;
  }
  presets.forEach((p) => {
    const li = document.createElement('li');
    const sp = document.createElement('span'); sp.className = 'k-name'; sp.textContent = p.name;
    const count = (p.pads || []).filter((x) => x && x.blob).length;
    const md = document.createElement('span'); md.className = 'k-desc'; md.textContent = count + ' sounds';
    const ld = document.createElement('button'); ld.className = 'mini'; ld.textContent = 'Load';
    ld.onclick = async () => { closeKitSheet(); await loadKit(p.name); };
    const dl = document.createElement('button'); dl.className = 'mini danger'; dl.textContent = 'Delete';
    dl.onclick = async () => {
      if (!confirm('Delete kit "' + p.name + '"?')) return;
      await new Promise((res, rej) => {
        const r = store('presets', 'readwrite').delete(p.name);
        r.onsuccess = () => res(); r.onerror = () => rej(r.error);
      });
      renderKitLists();
    };
    li.appendChild(sp); li.appendChild(md);
    li.appendChild(ld); li.appendChild(dl);
    savedEl.appendChild(li);
  });
}

init();
