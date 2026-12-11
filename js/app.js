import * as store from './store.js';
import { settings, saveSettings, resetSettings, IS_PHONE } from './settings.js';
import { Recorder, feedAudioFile } from './recorder.js';
import { cleanSegmentText } from './audio-util.js';
import { createEngine, ASR_MODELS, LLM_MODELS } from './engines/index.js';
import { allTemplates, getTemplate, buildMessages, cleanNote, applyCorrections } from './templates.js';
import { crossCheck, highlightHTML } from './crosscheck.js';
import { outlineNote } from './outline.js';

const $ = (id) => document.getElementById(id);
const app = $('app');
const IDLE_LOCK_MS = 5 * 60 * 1000;
const MIN_PASSCODE = 6;

const S = {
  notes: [],
  note: null, // note open in the note or record view
  tab: 'note',
  editing: false,
  busy: null, // 'download' | 'transcribe' | 'write'
  rec: null,
  queue: Promise.resolve(),
  pendingSegs: 0,
  timer: null,
  hiddenAt: 0,
  lastTouch: Date.now(),
  clipDirty: false,
  netLock: null, // null = no service worker control
  session: 0, // bumped on every lock or erase
  locking: false,
  setupMode: false,
};

let engine = null;

// ---------- small helpers ----------

function show(view) {
  app.dataset.view = view;
  window.scrollTo(0, 0);
}

let toastTimer;
function toast(msg, ms = 3200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

const fmtClock = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

function fmtWhen(ts) {
  const d = new Date(ts);
  const today = new Date().toDateString() === d.toDateString();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return today ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

function fmtRemaining(ms) {
  if (ms <= 0) return 'soon';
  const h = ms / 3600000;
  if (h < 1) return `in ${Math.max(1, Math.round(ms / 60000))} min`;
  if (h < 48) return `in ${Math.round(h)} h`;
  return `in ${Math.round(h / 24)} days`;
}


function fillSelect(el, items, value) {
  el.replaceChildren(...items.map(([v, label]) => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    return o;
  }));
  el.value = value;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'paper';
    // Inside an open modal dialog everything else is inert and cannot be selected.
    (document.querySelector('dialog[open]') || document.body).appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.activeElement === ta && document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

// ---------- service worker and offline lock ----------

function swCall(msg) {
  return new Promise((resolve) => {
    const ctl = navigator.serviceWorker?.controller;
    if (!ctl) return resolve(null);
    const ch = new MessageChannel();
    const timer = setTimeout(() => resolve(null), 3000);
    ch.port1.onmessage = (e) => { clearTimeout(timer); resolve(e.data); };
    ctl.postMessage(msg, [ch.port2]);
  });
}

async function initServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    // When an update takes over, restart on the new version as soon as it is safe.
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) return;
      if (!store.isUnlocked()) window.location.reload();
      else toast('An update is ready. It applies the next time the app locks or reloads.', 6000);
    });
    await navigator.serviceWorker.register('sw.js');
    await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(r, 8000))]);
    if (!navigator.serviceWorker.controller) {
      await Promise.race([
        new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true })),
        new Promise((r) => setTimeout(r, 4000)),
      ]);
    }
    // On hosts that cannot send security headers, the service worker adds them,
    // which only takes effect on a page it served. Reload once after first install.
    if (navigator.serviceWorker.controller && !window.crossOriginIsolated && !sessionStorage.getItem('ps-reloaded')) {
      sessionStorage.setItem('ps-reloaded', '1');
      window.location.reload();
      return;
    }
    const st = await swCall({ type: 'netlock-get' });
    S.netLock = st ? st.on : null;
  } catch {
    S.netLock = null;
  }
  renderNetChip();
}

async function setNetLock(on) {
  const st = await swCall({ type: 'netlock-set', on });
  S.netLock = st ? st.on : null;
  renderNetChip();
  return S.netLock;
}

function renderNetChip() {
  const chip = $('net-chip');
  chip.classList.toggle('on', S.netLock === true);
  chip.textContent = S.netLock === true ? 'Offline lock on' : S.netLock === false ? 'Network open' : 'No offline lock';
}

// ---------- install as an app ----------
// iOS has no install prompt a page can trigger, so the steps are shown instead.
// Android and desktop Chromium offer a real prompt through beforeinstallprompt.

const INSTALL_SKIP_KEY = 'pocket-scribe-install-skip';
const LOCAL_DEV = ['localhost', '127.0.0.1'].includes(location.hostname);
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  || (LOCAL_DEV && new URLSearchParams(location.search).has('ios'));
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let installEvent = null;

const canOfferInstall = () => !isStandalone() && (IS_IOS || !!installEvent);

function renderInstall() {
  const showCard = canOfferInstall() && localStorage.getItem(INSTALL_SKIP_KEY) !== '1';
  $('install-card').hidden = !showCard;
  $('install-steps').hidden = !IS_IOS;
  $('install-go').hidden = !installEvent;
  // On first run, install before setting a passcode: the app keeps separate storage.
  $('lock-main').hidden = showCard && S.setupMode;
}

async function promptInstall() {
  if (!installEvent) return;
  installEvent.prompt();
  try { await installEvent.userChoice; } catch { /* dismissed */ }
  installEvent = null;
  renderInstall();
}

// ---------- lock screen ----------

async function showLock() {
  const st = await store.status();
  S.setupMode = !st.initialized;
  $('pass1').value = '';
  $('pass2').value = '';
  $('pass2').hidden = !S.setupMode;
  $('lock-err').textContent = '';
  $('lock-go').textContent = S.setupMode ? 'Set passcode' : 'Unlock';
  $('lock-msg').textContent = S.setupMode ? 'Choose a passcode to encrypt your notes' : 'Enter your passcode';
  $('lock-fine').textContent = S.setupMode
    ? `At least ${MIN_PASSCODE} characters. There is no reset: if you forget it, the notes on this device are erased.`
    : st.failedAttempts
      ? `${st.maxAttempts - st.failedAttempts} tries left before everything is erased.`
      : '';
  $('lock-erase').hidden = S.setupMode;
  renderInstall();
  show('lock');
  if (!$('lock-main').hidden) $('pass1').focus({ preventScroll: true });
}

async function onLockSubmit(e) {
  e.preventDefault();
  const p1 = $('pass1').value;
  $('lock-err').textContent = '';
  if (S.setupMode) {
    if (p1.length < MIN_PASSCODE) { $('lock-err').textContent = `Use at least ${MIN_PASSCODE} characters.`; return; }
    if (p1 !== $('pass2').value) { $('lock-err').textContent = 'The two passcodes do not match.'; return; }
    $('lock-go').disabled = true;
    await store.setup(p1);
    $('lock-go').disabled = false;
    return onUnlocked();
  }
  $('lock-go').disabled = true;
  const res = await store.unlock(p1);
  $('lock-go').disabled = false;
  if (res.ok) return onUnlocked();
  if (res.wiped) { toast('Too many wrong passcodes. Everything was erased.', 6000); return showLock(); }
  $('pass1').value = '';
  $('lock-err').textContent = 'Wrong passcode.';
  $('lock-fine').textContent = `${res.remaining} tries left before everything is erased.`;
}

async function onUnlocked() {
  $('pass1').value = '';
  $('pass2').value = '';
  S.lastTouch = Date.now();
  await store.purgeExpired();
  await swReady; // the engine's worker must start under the service worker so the offline lock covers it
  if (!engine) {
    engine = createEngine();
    engine.info().then((info) => { S.engineInfo = info; }).catch(() => {});
  }
  await goHome();
}

// Remove every trace of patient text from the page and from memory.
function clearScreen() {
  S.session++; // anything still running belongs to the old session and must not save
  S.notes = [];
  S.note = null;
  S.editing = false;
  S.clipDirty = false;
  for (const id of ['note-view', 'rec-text', 'note-list', 'check']) $(id).replaceChildren();
  $('note-edit').value = '';
  $('dict-edit').value = '';
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
}

async function doLock() {
  if (!store.isUnlocked() || S.locking) return;
  S.locking = true;
  show('lock'); // cover the screen first
  try {
    if (S.rec) await endRecording();
    if (S.busy === 'write') { try { await engine.abort(); } catch { /* nothing running */ } }
    try { await S.queue; } catch { /* keep locking */ }
    // Keep edits that were typed but not yet saved.
    try {
      if (S.note && app.dataset.view !== 'home') {
        if (S.editing) S.note.note = $('note-edit').value.trim();
        const dict = $('dict-edit').value.trim();
        if (dict && S.busy !== 'write' && !$('pane-dict').hidden) S.note.transcript = dict;
        if (S.note.transcript.trim()) await store.saveNote(S.note);
      }
    } catch { /* lock regardless */ }
    store.lock();
    clearScreen();
  } finally {
    S.locking = false;
  }
  await showLock();
}

async function eraseEverything() {
  if (!confirm('Erase every note and the passcode on this device? This cannot be undone.')) return;
  if (S.rec) await endRecording();
  if (S.busy === 'write') { try { await engine.abort(); } catch { /* nothing running */ } }
  await store.wipeAll();
  resetSettings();
  clearScreen();
  toast('Everything was erased.');
  await showLock();
}

// ---------- home ----------

const usesAI = () => settings.llmModel !== 'outline';
const modelsOK = () => settings.modelsReady.asr === settings.asrModel && (!usesAI() || settings.modelsReady.llm === settings.llmModel);

// ---------- out-of-memory recovery ----------
// A browser tab that runs out of memory is killed without warning. A marker is
// left in localStorage around every heavy step; finding it at start-up means
// the last attempt crashed, so the app steps down to the next lighter option.

const WORKING_KEY = 'pocket-scribe-working';

async function heavy(what, fn) {
  const model = what === 'asr' ? settings.asrModel : settings.llmModel;
  localStorage.setItem(WORKING_KEY, JSON.stringify({ what, model, at: Date.now() }));
  try {
    return await fn(model);
  } finally {
    localStorage.removeItem(WORKING_KEY);
  }
}

const loadModel = (what, onProgress) => heavy(what, (model) => engine.load(what, model, onProgress, settings.lowMemory));

function recoverFromCrash() {
  let last = null;
  try { last = JSON.parse(localStorage.getItem(WORKING_KEY) || 'null'); } catch { last = null; }
  localStorage.removeItem(WORKING_KEY);
  if (!last) return;
  saveSettings({ lastCrash: `${last.what}:${last.model} at ${new Date(last.at).toISOString()}` });
  if (!IS_PHONE && !settings.lowMemory) return; // on a computer this is usually just a closed tab
  const list = last.what === 'asr' ? ASR_MODELS : LLM_MODELS;
  const key = last.what === 'asr' ? 'asrModel' : 'llmModel';
  const at = list.findIndex((m) => m.key === settings[key]);
  const label = last.what === 'asr' ? 'dictation' : 'note-writing';
  if (at >= 0 && at < list.length - 1 && settings[key] === last.model) {
    const next = list[at + 1];
    saveSettings({ [key]: next.key, modelsReady: { ...settings.modelsReady, [last.what]: null } });
    S.notice = `This phone ran out of memory with the ${list[at].name.toLowerCase()} ${label} option, so the app switched to "${next.name}" (${next.detail}).`;
  } else if (at === list.length - 1) {
    S.notice = `This phone ran out of memory even with the lightest ${label} option. Close other Safari tabs and apps and try again; if it keeps happening, this browser cannot run it and the native app is the way forward.`;
  }
}

async function goHome() {
  S.note = null;
  S.editing = false;
  S.notes = await store.listNotes();
  fillSelect($('tpl-select'), allTemplates().map((t) => [t.id, t.name]), getTemplate(settings.template).id);
  renderSetupCard();
  renderNoteList();
  show('home');
}

function renderSetupCard() {
  const need = !modelsOK();
  $('setup-card').hidden = !need;
  $('btn-record').disabled = need || S.busy === 'download';
  if (!need) return;
  const asr = ASR_MODELS.find((m) => m.key === settings.asrModel) || ASR_MODELS[1];
  const llm = LLM_MODELS.find((m) => m.key === settings.llmModel) || LLM_MODELS[1];
  $('setup-notice').hidden = !S.notice;
  $('setup-notice').textContent = S.notice || '';
  $('setup-text').textContent = usesAI()
    ? `Dictation (${asr.detail}) and note writing (${llm.detail}) run on this device. They download once over Wi-Fi, then the app blocks all network traffic.`
    : `Dictation (${asr.detail}) runs on this device. It downloads once over Wi-Fi, then the app blocks all network traffic. Notes are sorted under headings from your spoken cues ("on exam", "assessment is", "plan is") with no AI model.`;
  $('setup-go').textContent = usesAI() ? 'Download models' : 'Download dictation model';
}

function renderNoteList() {
  const list = $('note-list');
  list.replaceChildren(...S.notes.map((n) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    const top = document.createElement('div');
    top.className = 'top';
    const name = document.createElement('span');
    name.textContent = getTemplate(n.template).name;
    const when = document.createElement('span');
    when.className = 'when';
    when.textContent = fmtWhen(n.createdAt);
    top.append(name, when);
    const prev = document.createElement('div');
    prev.className = 'preview';
    prev.textContent = (n.note || n.transcript || '').slice(0, 160);
    const meta = document.createElement('div');
    meta.className = 'meta';
    if (n.copiedAt) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = 'Copied';
      meta.append(badge);
    }
    meta.append(`Erases ${fmtRemaining(store.expiryFor(n) - Date.now())}`);
    b.append(top, prev, meta);
    b.addEventListener('click', () => openNote(n));
    li.append(b);
    return li;
  }));
  $('note-empty').hidden = S.notes.length > 0;
}

// ---------- models ----------

function progressTo(label) {
  return (p) => {
    $('setup-progress').hidden = false;
    const pct = p.total ? Math.min(100, (p.loaded / p.total) * 100) : 0;
    $('setup-bar').style.width = `${pct.toFixed(1)}%`;
    $('setup-status').textContent = `${label}: ${(p.loaded / 1e6).toFixed(0)} of ${(p.total / 1e6).toFixed(0)} MB`;
  };
}

async function downloadModels() {
  if (S.busy) return;
  S.busy = 'download';
  $('setup-go').disabled = true;
  $('btn-record').disabled = true;
  let wake = null;
  try {
    try { wake = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
    await setNetLock(false);
    $('setup-status').textContent = 'Starting';
    await loadModel('asr', progressTo('Dictation model'));
    saveSettings({ modelsReady: { ...settings.modelsReady, asr: settings.asrModel } });
    if (usesAI()) {
      $('setup-bar').style.width = '0%';
      await loadModel('llm', progressTo('Writing model'));
      saveSettings({ modelsReady: { ...settings.modelsReady, llm: settings.llmModel } });
    }
    await setNetLock(true);
    S.notice = '';
    $('setup-status').textContent = '';
    toast(S.netLock ? 'Ready. Offline lock is on.' : 'Ready.');
  } catch (err) {
    $('setup-status').textContent = `Download failed: ${err.message}`;
    if (S.netLock === false) await setNetLock(true);
  } finally {
    try { await wake?.release(); } catch { /* optional */ }
    S.busy = null;
    $('setup-go').disabled = false;
    $('setup-progress').hidden = true;
    renderSetupCard();
  }
}

function explainLoadError(err) {
  if (S.netLock) return 'The model files are missing from this device. Turn off the offline lock in Settings and download them again.';
  return err.message;
}

// ---------- dictation ----------

function newNote() {
  return { id: crypto.randomUUID(), template: $('tpl-select').value || settings.template, createdAt: Date.now(), updatedAt: Date.now(), transcript: '', note: '', copiedAt: null };
}

function setRecState(text) {
  $('rec-state').textContent = text;
}

function refreshRecState() {
  if (!S.rec) return;
  if (S.rec.paused) setRecState('Paused');
  else setRecState(S.pendingSegs ? 'Listening, transcribing' : 'Listening');
}

function buildMeter() {
  const m = $('rec-meter');
  if (!m.children.length) m.replaceChildren(...Array.from({ length: 24 }, () => document.createElement('i')));
}

function drawLevel(level) {
  const bars = $('rec-meter').children;
  for (let i = 0; i < bars.length - 1; i++) bars[i].style.height = bars[i + 1].style.height;
  bars[bars.length - 1].style.height = `${Math.round(4 + Math.min(1, level * 9) * 38)}px`;
}

function enqueueSegment(samples, sampleRate) {
  const note = S.note;
  const session = S.session;
  S.pendingSegs++;
  refreshRecState();
  S.queue = S.queue.then(async () => {
    try {
      const { text } = await heavy('asr', () => engine.transcribe(samples, sampleRate));
      const clean = applyCorrections(cleanSegmentText(text));
      if (clean && store.isUnlocked() && session === S.session) {
        note.transcript = note.transcript ? `${note.transcript} ${clean}` : clean;
        await store.saveNote(note);
        if (S.note === note) {
          $('rec-text').textContent = note.transcript;
          $('rec-text').scrollTop = $('rec-text').scrollHeight;
        }
      }
    } catch (err) {
      S.recError = err;
    } finally {
      S.pendingSegs--;
      refreshRecState();
    }
  });
}

async function prepareDictation(appendTo) {
  if (!modelsOK()) { toast('Download the on-device models first.'); return false; }
  if (S.busy) return false;
  S.note = appendTo || newNote();
  S.appending = !!appendTo;
  S.startLen = S.note.transcript.length;
  S.recError = null;
  S.queue = Promise.resolve();
  S.pendingSegs = 0;
  saveSettings({ template: S.note.template });
  buildMeter();
  $('rec-text').textContent = S.note.transcript;
  $('rec-timer').textContent = '0:00';
  $('rec-title').textContent = appendTo ? 'Adding dictation' : getTemplate(S.note.template).name;
  $('rec-pause').textContent = 'Pause';
  $('view-record').classList.remove('paused');
  for (const id of ['rec-pause', 'rec-done', 'rec-discard']) $(id).disabled = true;
  show('record');
  setRecState('Loading the dictation model');
  const session = S.session;
  S.busy = 'load';
  try {
    await loadModel('asr', null);
  } catch (err) {
    S.busy = null;
    if (session !== S.session) return false;
    toast(explainLoadError(err), 6000);
    await goHome();
    return false;
  }
  S.busy = null;
  return session === S.session && store.isUnlocked(); // locked while loading: do not start
}

async function startDictation(appendTo = null) {
  if (!(await prepareDictation(appendTo))) return;
  const session = S.session;
  const rec = new Recorder({ onSegment: enqueueSegment, onLevel: drawLevel });
  S.rec = rec;
  try {
    await rec.start();
    if (session !== S.session || !store.isUnlocked()) { await rec.stop(); if (S.rec === rec) S.rec = null; return; }
  } catch (err) {
    S.rec = null;
    if (session !== S.session) return;
    toast(err.name === 'NotAllowedError' ? 'Microphone access was denied. Allow it for this site in Settings.' : `Microphone error: ${err.message}`, 6000);
    return S.appending ? openNote(S.note) : goHome();
  }
  for (const id of ['rec-pause', 'rec-done', 'rec-discard']) $(id).disabled = false;
  refreshRecState();
  S.timer = setInterval(() => { if (S.rec) $('rec-timer').textContent = fmtClock(S.rec.seconds); }, 250);
}

async function endRecording() {
  clearInterval(S.timer);
  const rec = S.rec;
  S.rec = null;
  if (rec) await rec.stop();
}

async function finishDictation() {
  for (const id of ['rec-pause', 'rec-done', 'rec-discard']) $(id).disabled = true;
  setRecState('Finishing the transcription');
  S.busy = 'transcribe';
  await endRecording();
  await S.queue;
  S.busy = null;
  const note = S.note;
  if (S.recError && note.transcript.length === S.startLen) toast(`Transcription failed: ${S.recError.message}`, 6000);
  if (!note.transcript.trim()) {
    if (!S.recError) toast('No speech was detected.');
    await store.deleteNote(note.id);
    return goHome();
  }
  await openNote(note);
  if (note.transcript.length !== S.startLen) await writeNote();
}

async function discardDictation() {
  if (S.note.transcript.length !== S.startLen && !confirm('Discard this dictation?')) return;
  await endRecording();
  try { await S.queue; } catch { /* discarding anyway */ }
  if (S.appending) {
    S.note.transcript = S.note.transcript.slice(0, S.startLen);
    await store.saveNote(S.note);
    return openNote(S.note);
  }
  await store.deleteNote(S.note.id);
  await goHome();
}

function togglePause() {
  if (!S.rec) return;
  S.rec.setPaused(!S.rec.paused);
  $('rec-pause').textContent = S.rec.paused ? 'Resume' : 'Pause';
  $('view-record').classList.toggle('paused', S.rec.paused);
  refreshRecState();
}

// ---------- note view ----------

async function openNote(note) {
  S.note = note;
  S.tab = 'note';
  S.editing = false;
  fillSelect($('note-tpl'), allTemplates().map((t) => [t.id, t.name]), getTemplate(note.template).id);
  renderNote();
  show('note');
}

function renderNote() {
  const note = S.note;
  if (!note) return;
  const tpl = getTemplate(note.template);
  const writing = S.busy === 'write';
  $('note-title').textContent = `${tpl.name}, ${fmtWhen(note.createdAt)}`;
  $('tab-note').setAttribute('aria-selected', String(S.tab === 'note'));
  $('tab-dict').setAttribute('aria-selected', String(S.tab === 'dict'));
  $('pane-note').hidden = S.tab !== 'note';
  $('pane-dict').hidden = S.tab !== 'dict';
  $('note-copy').textContent = S.tab === 'dict' || !note.note ? 'Copy dictation for Haiku' : 'Copy for Haiku';
  $('note-copy').disabled = writing;
  $('note-rewrite').textContent = writing ? 'Stop' : !note.note ? 'Write note' : usesAI() ? 'Rewrite' : 'Re-sort';
  $('note-edit-btn').textContent = S.editing ? 'Save' : 'Edit';
  $('note-edit-btn').disabled = writing || !note.note;
  $('note-tpl').disabled = writing;
  $('note-delete').disabled = writing;
  $('dict-more').disabled = writing;
  $('note-view').hidden = S.editing;
  $('note-edit').hidden = !S.editing;
  if (document.activeElement !== $('dict-edit')) $('dict-edit').value = note.transcript;
  if (writing) { $('check').hidden = true; return; }
  $('note-status').hidden = true;
  if (S.editing) { $('check').hidden = true; return; }
  if (!note.note) {
    $('note-view').textContent = '';
    $('check').hidden = true;
    return;
  }
  const res = crossCheck(note.transcript, note.note, tpl.sections.join(' '));
  $('note-view').innerHTML = highlightHTML(note.note, res.flags);
  renderCheck(res);
}

function uniq(list) {
  return [...new Set(list)];
}

function renderCheck({ flags, missing, negatives, omitted }) {
  const box = $('check');
  const critical = uniq(flags.filter((f) => f.level === 'critical').map((f) => f.raw));
  const fresh = flags.filter((f) => f.level === 'new').length;
  const lines = [];
  const line = (strong, rest) => {
    const p = document.createElement('p');
    const s = document.createElement('strong');
    s.textContent = strong;
    p.append(s, rest);
    lines.push(p);
  };
  if (critical.length) line('In the note but never dictated: ', critical.join(', '));
  if (missing.length) line('Dictated but missing from the note: ', uniq(missing.map((m) => m.raw)).join(', '));
  if (negatives.length) line('Check these negatives survived: ', negatives.join('; '));
  for (const s of omitted) line('Possibly left out: ', `"${s}"`);
  const problems = critical.length + missing.length + negatives.length + omitted.length;
  if (!problems) line('Numbers, sides and negatives match your dictation, and nothing looks left out.', '');
  if (fresh) line('', `${fresh} word${fresh === 1 ? ' is' : 's are'} new wording (dotted underline).`);
  const fine = document.createElement('p');
  fine.className = 'fine';
  fine.textContent = 'This check compares words, not meaning. Read the note before it goes in the chart.';
  lines.push(fine);
  box.classList.toggle('warn', problems > 0);
  box.replaceChildren(...lines);
  box.hidden = false;
}

async function writeNote() {
  const note = S.note;
  if (!note || S.busy) return;
  if (!note.transcript.trim()) { toast('There is no dictation to write from.'); return; }
  const tpl = getTemplate(note.template);
  const session = S.session;
  if (!usesAI()) {
    // No model: sort the dictation under headings by its spoken cues.
    note.note = outlineNote(tpl, note.transcript, { omitEmpty: settings.omitEmptySections });
    note.copiedAt = null;
    S.editing = false;
    S.tab = 'note';
    await store.saveNote(note);
    if (session === S.session && S.note === note) renderNote();
    return;
  }
  S.busy = 'write';
  S.editing = false;
  S.tab = 'note';
  let stream = '';
  renderNote();
  $('note-view').textContent = '';
  $('note-status').hidden = false;
  $('note-status').textContent = 'Loading the writing model';
  try {
    await loadModel('llm', null);
    $('note-status').textContent = 'Writing the note on this device';
    const maxTokens = Math.min(1536, Math.max(300, Math.round(note.transcript.length / 3) + 250));
    const { text } = await heavy('llm', () => engine.write(buildMessages(tpl, note.transcript), {
      maxTokens,
      onToken: (t) => {
        stream += t;
        if (S.note === note) $('note-view').textContent = stream;
      },
    }));
    if (session !== S.session || S.note !== note || !store.isUnlocked()) return;
    note.note = cleanNote(text, tpl);
    note.copiedAt = null;
    await store.saveNote(note);
  } catch (err) {
    if (session === S.session) toast(`Could not write the note: ${explainLoadError(err)}`, 6000);
  } finally {
    S.busy = null;
    if (session === S.session && S.note === note && store.isUnlocked()) renderNote();
  }
}

async function onRewriteClick() {
  if (S.busy === 'write') { await engine.abort(); return; }
  await saveDictEdit();
  await writeNote();
}

async function toggleEdit() {
  const note = S.note;
  if (!S.editing) {
    S.editing = true;
    $('note-edit').value = note.note;
    renderNote();
    $('note-edit').focus();
    return;
  }
  note.note = $('note-edit').value.trim();
  await store.saveNote(note);
  S.editing = false;
  renderNote();
}

async function saveDictEdit() {
  const note = S.note;
  const v = $('dict-edit').value.trim();
  if (!note || v === note.transcript) return;
  note.transcript = v;
  await store.saveNote(note);
}

async function deleteCurrentNote() {
  if (S.busy) return;
  if (!confirm('Delete this note from this device?')) return;
  await store.deleteNote(S.note.id);
  await goHome();
}

async function copyForHaiku() {
  const note = S.note;
  if (S.editing) await toggleEdit();
  await saveDictEdit();
  const text = S.tab === 'dict' || !note.note ? note.transcript : note.note;
  if (!text.trim()) { toast('Nothing to copy yet.'); return; }
  if (!(await copyText(text))) { toast('Copy was blocked. Select the text and copy it by hand.'); return; }
  note.copiedAt = Date.now();
  await store.saveNote(note);
  S.clipDirty = true;
  $('copied-purge').textContent = fmtRemaining(settings.purgeCopiedHours * 3600000);
  $('dlg-copied').showModal();
}

async function clearClipboard() {
  const ok = await copyText(' ');
  S.clipDirty = !ok;
  toast(ok ? 'Clipboard cleared.' : 'Could not clear the clipboard.');
}

// ---------- settings ----------

function parseTemplates(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = /^([^:]{1,40}):\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const sections = m[2].split(';').map((s) => s.trim()).filter(Boolean);
    if (sections.length) out.push({ id: 'custom-' + m[1].trim().toLowerCase().replace(/[^a-z0-9]+/g, '-'), name: m[1].trim(), sections });
  }
  return out;
}

async function deviceReport() {
  const st = await swCall({ type: 'netlock-get' });
  let storage = 'n/a';
  try {
    const e = await navigator.storage.estimate();
    storage = `${Math.round((e.usage || 0) / 1e6)} of ${Math.round((e.quota || 0) / 1e6)} MB`;
  } catch { /* not available */ }
  const info = S.engineInfo;
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const ready = (kind, key) => (settings.modelsReady[kind] === key ? 'ready' : 'not downloaded');
  return [
    `Build: ${st?.version || 'no service worker'}`,
    `Browser: ${navigator.userAgent}`,
    `Home screen app: ${standalone ? 'yes' : 'no'}`,
    `WebGPU: ${info ? (info.webgpu ? `yes${info.f16 ? ' (f16)' : ''}` : 'no') : 'unknown'}`,
    `Isolated: ${window.crossOriginIsolated ? 'yes' : 'no'}; threads: ${navigator.hardwareConcurrency || '?'}; memory hint: ${navigator.deviceMemory || 'n/a'}`,
    `Storage used: ${storage}`,
    `Dictation: ${settings.asrModel} (${ready('asr', settings.asrModel)})`,
    `Writer: ${settings.llmModel}${usesAI() ? ` (${ready('llm', settings.llmModel)})` : ''}`,
    `Offline lock: ${st ? (st.on ? 'on' : 'off') : 'unavailable'}; blocked requests: ${st ? st.blocked : 0}`,
    `Last memory crash: ${settings.lastCrash || 'none recorded'}`,
  ].join('\n');
}

async function openSettings() {
  fillSelect($('set-asr'), ASR_MODELS.map((m) => [m.key, `${m.name} (${m.detail})`]), settings.asrModel);
  fillSelect($('set-llm'), LLM_MODELS.map((m) => [m.key, `${m.name} (${m.detail})`]), settings.llmModel);
  $('set-lowmem').checked = settings.lowMemory;
  $('set-lock').value = String(settings.lockAfterSec);
  $('set-retention').value = String(settings.retentionDays);
  $('set-copied').value = String(settings.purgeCopiedHours);
  $('set-omit').checked = settings.omitEmptySections;
  $('set-corrections').value = settings.corrections;
  $('set-templates').value = (settings.customTemplates || []).map((t) => `${t.name}: ${t.sections.join('; ')}`).join('\n');
  $('set-scheme').value = settings.haikuScheme;
  const st = await swCall({ type: 'netlock-get' });
  S.netLock = st ? st.on : null;
  renderNetChip();
  $('set-netlock').checked = S.netLock === true;
  $('set-netlock').disabled = S.netLock === null;
  $('set-blocked').textContent = st
    ? `${st.blocked} outside request${st.blocked === 1 ? '' : 's'} blocked since the app was installed.`
    : 'The offline lock needs the app to be installed or reloaded once.';
  const info = S.engineInfo;
  $('set-engine').textContent = info
    ? info.kind === 'native' ? 'Using this iPhone\'s built-in speech and language models.'
      : info.webgpu ? 'Models run on this device\'s graphics chip.' : 'This browser has no WebGPU, so models run on the processor and will be slow.'
    : '';
  $('set-install').hidden = !canOfferInstall();
  $('set-report').textContent = await deviceReport();
  $('dlg-settings').showModal();
}

async function closeSettings() {
  const before = `${settings.asrModel}/${settings.llmModel}`;
  saveSettings({
    asrModel: $('set-asr').value,
    llmModel: $('set-llm').value,
    lowMemory: $('set-lowmem').checked,
    lockAfterSec: Number($('set-lock').value),
    retentionDays: Number($('set-retention').value),
    purgeCopiedHours: Number($('set-copied').value),
    omitEmptySections: $('set-omit').checked,
    corrections: $('set-corrections').value,
    customTemplates: parseTemplates($('set-templates').value),
    haikuScheme: $('set-scheme').value.trim() || 'epichaiku://',
  });
  if (S.netLock !== null && $('set-netlock').checked !== S.netLock) await setNetLock($('set-netlock').checked);
  $('dlg-settings').close();
  await store.purgeExpired().catch(() => {});
  if (before !== `${settings.asrModel}/${settings.llmModel}`) S.notice = '';
  if (before !== `${settings.asrModel}/${settings.llmModel}` || app.dataset.view === 'home') await goHome();
}

// ---------- auto-lock ----------

function onVisibility() {
  if (document.hidden) {
    S.hiddenAt = Date.now();
    if (S.rec && !S.rec.paused) togglePause();
    return;
  }
  if (store.isUnlocked() && S.hiddenAt && Date.now() - S.hiddenAt > settings.lockAfterSec * 1000) doLock();
  else if (S.clipDirty && store.isUnlocked() && !$('dlg-copied').open) $('dlg-copied').showModal();
  S.hiddenAt = 0;
}

function idleCheck() {
  if (!store.isUnlocked() || S.rec || S.busy) { S.lastTouch = Date.now(); return; }
  if (Date.now() - S.lastTouch > IDLE_LOCK_MS) doLock();
}

// ---------- wiring ----------

function wire() {
  $('lock-form').addEventListener('submit', onLockSubmit);
  $('lock-erase').addEventListener('click', eraseEverything);
  $('install-go').addEventListener('click', promptInstall);
  $('install-skip').addEventListener('click', () => {
    localStorage.setItem(INSTALL_SKIP_KEY, '1');
    renderInstall();
    $('pass1').focus({ preventScroll: true });
  });
  $('set-install').addEventListener('click', async () => {
    localStorage.removeItem(INSTALL_SKIP_KEY);
    await closeSettings();
    await doLock();
  });
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; renderInstall(); });
  window.addEventListener('appinstalled', () => { installEvent = null; renderInstall(); });
  $('btn-lock').addEventListener('click', doLock);
  $('btn-settings').addEventListener('click', openSettings);
  $('net-chip').addEventListener('click', openSettings);
  $('setup-go').addEventListener('click', downloadModels);
  $('tpl-select').addEventListener('change', () => saveSettings({ template: $('tpl-select').value }));
  $('btn-record').addEventListener('click', () => startDictation());
  $('rec-pause').addEventListener('click', togglePause);
  $('rec-done').addEventListener('click', finishDictation);
  $('rec-discard').addEventListener('click', discardDictation);
  $('note-back').addEventListener('click', async () => {
    if (S.busy === 'write') { toast('Wait for the note to finish, or tap Stop.'); return; }
    if (S.editing) await toggleEdit();
    await saveDictEdit();
    await goHome();
  });
  $('note-delete').addEventListener('click', deleteCurrentNote);
  $('tab-note').addEventListener('click', async () => { await saveDictEdit(); S.tab = 'note'; renderNote(); });
  $('tab-dict').addEventListener('click', () => { S.tab = 'dict'; renderNote(); });
  $('note-rewrite').addEventListener('click', onRewriteClick);
  $('note-edit-btn').addEventListener('click', toggleEdit);
  $('note-tpl').addEventListener('change', async () => {
    S.note.template = $('note-tpl').value;
    saveSettings({ template: S.note.template });
    await store.saveNote(S.note);
    await writeNote();
  });
  $('dict-edit').addEventListener('blur', saveDictEdit);
  $('dict-more').addEventListener('click', async () => { await saveDictEdit(); startDictation(S.note); });
  $('note-copy').addEventListener('click', copyForHaiku);
  $('copied-open').addEventListener('click', () => { window.location.href = settings.haikuScheme; });
  $('copied-clear').addEventListener('click', clearClipboard);
  $('copied-close').addEventListener('click', () => $('dlg-copied').close());
  $('set-close').addEventListener('click', closeSettings);
  $('set-erase').addEventListener('click', eraseEverything);
  $('set-report-copy').addEventListener('click', async () => toast((await copyText($('set-report').textContent)) ? 'Device report copied.' : 'Could not copy.'));
  $('dlg-settings').addEventListener('cancel', (e) => { e.preventDefault(); closeSettings(); });
  document.addEventListener('visibilitychange', onVisibility);
  for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, () => { S.lastTouch = Date.now(); }, { passive: true });
  setInterval(idleCheck, 15000);
  setInterval(() => store.purgeExpired().catch(() => {}), 10 * 60 * 1000);
}

// Test hooks, local development only.
if (['localhost', '127.0.0.1'].includes(location.hostname)) {
  window.__ps = {
    S, store, settings,
    get engine() { return engine; },
    swCall, setNetLock, crossCheck, doLock,
    async dictateFile(url) {
      if (!(await prepareDictation(null))) return null;
      setRecState('Transcribing a test recording');
      const seconds = await feedAudioFile(url, enqueueSegment);
      await finishDictation();
      return { seconds, note: S.note };
    },
  };
}

let swReady = Promise.resolve();

async function boot() {
  wire();
  recoverFromCrash();
  if (IS_PHONE && settings.asrModel === 'small' && settings.modelsReady.asr !== 'small') saveSettings({ asrModel: 'base' });
  swReady = initServiceWorker();
  await store.purgeExpired().catch(() => {});
  await showLock();
}

boot();
