/**
 * app.js — TurnSync 화면과 조작.
 * 상태 변경은 모두 core.js 의 순수 함수로 만들고, 그 결과를 sync 로 발행한다.
 */

import {
  DURATION_PRESETS,
  createState,
  addSpeakers,
  removeSpeaker,
  renameSpeaker,
  moveSpeaker,
  shuffleSpeakers,
  setDuration,
  setTitle,
  setAutoStart,
  start,
  pause,
  toggle,
  extend,
  completeCurrent,
  undoComplete,
  goToSpeaker,
  remainingMs,
  plannedMs,
  currentSpeaker,
  nextSpeaker,
  estimatedEnd,
  normalizeState,
  normalizeRoomId,
  makeRoomCode,
  makeHostKey,
  parseNameList,
  formatClock,
  formatDuration,
  formatTimeOfDay,
  timerTone,
  phaseLabel,
} from './core.js';
import { qrSVG } from './qr.js';
import { RoomSync, STATUS, normalizeWorkerUrl, peerConfigFrom } from './sync.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const STORE = {
  theme: 'turnsync:theme',
  sound: 'turnsync:sound',
  p2p: 'turnsync:p2p',
  worker: 'turnsync:worker',
  peer: 'turnsync:peer',
  recent: 'turnsync:recent',
  room: (id) => `turnsync:room:${id}`,
};

const ICONS = {
  check: '<svg class="icon"><use href="#i-check"/></svg>',
  shuffle: '<svg class="icon"><use href="#i-shuffle"/></svg>',
  copy: '<svg class="icon"><use href="#i-copy"/></svg>',
  up: '<svg class="icon"><use href="#i-up"/></svg>',
  down: '<svg class="icon"><use href="#i-down"/></svg>',
  trash: '<svg class="icon"><use href="#i-trash"/></svg>',
  pencil: '<svg class="icon"><use href="#i-pencil"/></svg>',
};

const app = {
  role: 'host',
  roomId: '',
  hostKey: '',
  state: null,
  sync: null,
  status: { status: 'connecting', label: '연결 중…', peers: 0 },
  theme: 'auto',
  sound: true,
  enableP2P: true,
  workerUrl: '',
  peerConfig: null,
  stageOpen: false,
  editingId: null,
  lastBeepKey: '',
  wakeLock: null,
  startedAt: 0,
};

const els = {};

function cacheEls() {
  const ids = [
    'landing', 'app', 'createForm', 'roomTitle', 'landingPresets', 'joinForm', 'joinCode',
    'brandSub', 'roomChip', 'roomCode', 'statusBadge', 'statusLabel', 'peerCount', 'btnShare', 'btnStage', 'btnStage2',
    'btnTheme', 'btnSettings', 'landingTheme', 'phasePill', 'progressText', 'titleText', 'stageRoom',
    'speakerName', 'nextUp', 'timerBox', 'timer', 'timerUnit', 'progressFill', 'extraTag', 'endEstimate',
    'hostControls', 'btnStart', 'startLabel', 'btnExtend', 'btnComplete', 'btnUndo',
    'participantNote', 'btnRetry', 'presets', 'stageHint', 'queueList', 'queueCount', 'emptyQueue',
    'btnShuffle', 'btnBulk', 'addForm', 'addInput', 'queueHint', 'historyCard', 'historyCount',
    'historyList', 'btnClearHistory', 'tipCard', 'mobileBar', 'mStart', 'mExtend', 'mComplete',
    'stageScreen', 'ssRoom', 'ssPhase', 'ssName', 'ssTimer', 'ssFill', 'ssNext', 'ssStrip', 'ssStart',
    'ssExtend', 'ssComplete', 'ssExit', 'ssControls',
    'shareModal', 'qrBox', 'shareCode', 'shareLink', 'hostLink', 'hostLinkBlock', 'copyLink', 'btnNewRoom',
    'settingsModal', 'workerInput', 'peerInput', 'p2pToggle', 'soundToggle', 'autoStartToggle', 'themeSeg', 'saveSettings',
    'bulkModal', 'bulkInput', 'bulkPreview', 'bulkAdd',
    'confirmModal', 'confirmTitle', 'confirmText', 'confirmOk', 'toastWrap',
  ];
  for (const id of ids) els[id] = document.getElementById(id);
}

// ── 작은 도우미 ─────────────────────────────────────────────────────────
function getStored(key, fallback = '') {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function setStored(key, value) {
  try { localStorage.setItem(key, value); } catch { /* 사파리 프라이빗 모드 등 */ }
}
function removeStored(key) {
  try { localStorage.removeItem(key); } catch { /* noop */ }
}

function nowMs() {
  return app.sync ? app.sync.hostNow() : Date.now();
}

function toast(message, icon = 'check') {
  const node = document.createElement('div');
  node.className = 'toast';
  node.innerHTML = ICONS[icon] || ICONS.check;
  const span = document.createElement('span');
  span.textContent = message;
  node.appendChild(span);
  els.toastWrap.appendChild(node);
  setTimeout(() => {
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), 220);
  }, 2200);
}

function openModal(el) {
  if (!el) return;
  el.hidden = false;
  const focusTarget = el.querySelector('input, textarea, button:not([data-close])');
  setTimeout(() => focusTarget?.focus({ preventScroll: true }), 60);
}

function closeModal(el) {
  if (!el) return;
  el.hidden = true;
}

function closeAllModals() {
  [els.shareModal, els.settingsModal, els.bulkModal, els.confirmModal].forEach(closeModal);
}

// ── 테마 ────────────────────────────────────────────────────────────────
function applyTheme(theme) {
  app.theme = ['auto', 'light', 'dark'].includes(theme) ? theme : 'auto';
  document.documentElement.setAttribute('data-theme', app.theme);
  setStored(STORE.theme, app.theme);
  $$('#themeSeg button').forEach((b) => b.classList.toggle('is-active', b.dataset.themeValue === app.theme));
  const meta = document.querySelector('meta[name="theme-color"]');
  const dark = app.theme === 'dark' || (app.theme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  if (meta) meta.setAttribute('content', dark ? '#0d0f13' : '#f5f3ee');
}

function cycleTheme() {
  const order = ['auto', 'light', 'dark'];
  applyTheme(order[(order.indexOf(app.theme) + 1) % order.length]);
}

// ── 소리 ────────────────────────────────────────────────────────────────
let audioCtx = null;
function beep(kind) {
  if (!app.sound) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const t0 = audioCtx.currentTime;
    const notes = kind === 'over' ? [[880, 0], [660, 0.16], [440, 0.32]] : [[880, 0], [1174, 0.12]];
    for (const [freq, delay] of notes) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + delay);
      gain.gain.exponentialRampToValueAtTime(kind === 'over' ? 0.22 : 0.14, t0 + delay + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + delay + (kind === 'over' ? 0.3 : 0.18));
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t0 + delay);
      osc.stop(t0 + delay + 0.4);
    }
    if (kind === 'over' && navigator.vibrate) navigator.vibrate(180);
  } catch { /* 오디오를 못 쓰는 환경이면 조용히 넘어간다 */ }
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || app.wakeLock) return;
  try {
    app.wakeLock = await navigator.wakeLock.request('screen');
    app.wakeLock.addEventListener('release', () => { app.wakeLock = null; });
  } catch { /* 배터리 절약 모드 등 */ }
}

function releaseWakeLock() {
  try { app.wakeLock?.release(); } catch { /* noop */ }
  app.wakeLock = null;
}

// ── 라우팅 ───────────────────────────────────────────────────────────────
function readQuery() {
  const params = new URLSearchParams(location.search);
  return {
    room: normalizeRoomId(params.get('room') || ''),
    host: params.get('host') || '',
    worker: params.get('worker') || getStored(STORE.worker, ''),
    peer: params.get('peer') || getStored(STORE.peer, ''),
    p2p: params.get('p2p'),
    title: params.get('title') || '',
    min: params.get('min') || '',
  };
}

function savedRoom(roomId) {
  const raw = getStored(STORE.room(roomId), '');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const state = normalizeState(parsed.state);
    if (!state) return null;
    return { state, hostKey: parsed.hostKey || '' };
  } catch {
    return null;
  }
}

function recentRoom() {
  const raw = getStored(STORE.recent, '');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed?.roomId || !parsed?.hostKey) return null;
    return parsed;
  } catch {
    return null;
  }
}

function init() {
  cacheEls();
  applyTheme(getStored(STORE.theme, 'auto'));
  app.sound = getStored(STORE.sound, '1') !== '0';
  app.enableP2P = getStored(STORE.p2p, '1') !== '0';

  const q = readQuery();
  app.workerUrl = normalizeWorkerUrl(q.worker);
  app.peerConfig = peerConfigFrom(q.peer);
  if (q.p2p === '0') app.enableP2P = false;

  if (q.room && !q.host) {
    startParticipant(q.room);
  } else if (q.room && q.host) {
    const saved = savedRoom(q.room);
    const state = saved?.state || createState({ roomId: q.room, title: q.title, durationSec: Number(q.min) * 60 || 300 });
    startHost(q.room, q.host, state);
  } else {
    startLanding(q);
  }

  bindGlobal();
  registerServiceWorker();
  setInterval(tick, 200);
  window.__turnsync = {
    getState: () => app.state,
    getRole: () => app.role,
    getStatus: () => app.status,
    hostNow: () => nowMs(),
    version: 1,
  };
}

function startLanding(q) {
  app.role = 'guest';
  els.landing.hidden = false;
  els.app.hidden = true;
  const recent = recentRoom();
  if (recent) addResumeCard(recent);
  if (q.title) els.roomTitle.value = q.title;
  const minutes = Number(q.min);
  if (DURATION_PRESETS.includes(minutes * 60)) selectPreset(els.landingPresets, minutes * 60);
  if (q.room) {
    els.joinCode.value = q.room;
    toast('방 코드를 확인해 주세요', 'copy');
  }
}

function addResumeCard(recent) {
  if ($('#resumeCard')) return;
  const wrap = document.createElement('div');
  wrap.className = 'join-card';
  wrap.id = 'resumeCard';
  wrap.style.marginTop = '12px';
  const label = document.createElement('label');
  label.textContent = '최근 방';
  const row = document.createElement('div');
  row.className = 'join-row';
  const btn = document.createElement('button');
  btn.className = 'btn btn-ghost';
  btn.type = 'button';
  btn.style.flex = '1';
  btn.innerHTML = `${ICONS.check}<span>${recent.title || '발표'} · ${recent.roomId}</span>`;
  btn.addEventListener('click', () => {
    const saved = savedRoom(recent.roomId);
    if (!saved) { removeStored(STORE.recent); wrap.remove(); return; }
    startHost(recent.roomId, recent.hostKey, saved.state);
    updateUrl({ room: recent.roomId, host: recent.hostKey });
  });
  row.appendChild(btn);
  wrap.append(label, row);
  els.createForm.after(wrap);
}

function updateUrl({ room, host, worker }) {
  const params = new URLSearchParams();
  if (room) params.set('room', room);
  if (host) params.set('host', host);
  if (worker) params.set('worker', worker);
  const url = `${location.pathname}?${params.toString()}`;
  try { history.replaceState(null, '', url); } catch { /* noop */ }
}

// ── 호스트 시작 ──────────────────────────────────────────────────────────
function startHost(roomId, hostKey, state) {
  app.role = 'host';
  app.roomId = roomId;
  app.hostKey = hostKey;
  app.state = state;
  els.landing.hidden = true;
  els.app.hidden = false;
  els.app.dataset.role = 'host';
  document.body.dataset.role = 'host';
  els.brandSub.textContent = '발표순서 · 타이머';
  els.roomCode.textContent = roomId;
  els.participantNote.hidden = true;
  els.queueHint.textContent = '쉼표나 줄바꿈으로 여러 명을 한 번에 넣을 수 있어요.';
  updateUrl({ room: roomId, host: hostKey, worker: app.workerUrl || undefined });
  startSync();
  renderAll();
  document.title = `${state.title || '발표순서'} · TurnSync`;
}

function startParticipant(roomId) {
  app.role = 'participant';
  app.roomId = roomId;
  app.state = null;
  els.landing.hidden = true;
  els.app.hidden = false;
  els.app.dataset.role = 'participant';
  document.body.dataset.role = 'participant';
  els.brandSub.textContent = '참가자 화면';
  els.roomCode.textContent = roomId;
  els.participantNote.hidden = false;
  els.hostControls.hidden = true;
  els.queueHint.textContent = '호스트가 순서를 바꾸면 이 목록도 함께 바뀝니다.';
  els.tipCard.hidden = true;
  startSync();
  renderAll();
  document.title = `참가자 · TurnSync`;
}

function startSync() {
  if (app.sync) app.sync.stop();
  app.sync = new RoomSync({
    roomId: app.roomId,
    role: app.role === 'host' ? 'host' : 'participant',
    hostKey: app.hostKey,
    workerUrl: app.workerUrl,
    enableP2P: app.enableP2P,
    peerConfig: app.peerConfig,
    onState: (state) => {
      app.state = state;
      renderAll();
    },
    onStatus: (status) => {
      app.status = status;
      renderStatus();
    },
  });
  app.sync.start(app.state);
  renderStatus();
}

// ── 상태 변경 ────────────────────────────────────────────────────────────
function mutate(fn) {
  if (app.role !== 'host' || !app.state) return;
  const next = fn(app.state);
  if (!next || next === app.state) { renderAll(); return; }
  app.state = next;
  app.sync?.publish(next);
  saveHost();
  renderAll();
}

function saveHost() {
  if (app.role !== 'host' || !app.state) return;
  try {
    localStorage.setItem(STORE.room(app.roomId), JSON.stringify({ state: app.state, hostKey: app.hostKey, savedAt: Date.now() }));
    localStorage.setItem(STORE.recent, JSON.stringify({
      roomId: app.roomId,
      hostKey: app.hostKey,
      title: app.state.title || '발표',
      at: Date.now(),
    }));
  } catch { /* 저장 공간이 없으면 무시 */ }
}

// ── 렌더 ────────────────────────────────────────────────────────────────
function renderAll() {
  renderStatus();
  renderStage();
  renderQueue();
  renderHistory();
  renderTimer();
  renderStageScreen();
}

function renderStatus() {
  const s = app.status || {};
  const badge = els.statusBadge;
  badge.dataset.status = s.status || 'connecting';
  const label = s.label || '연결 중…';
  const peers = s.peers || 0;
  const compact = window.matchMedia('(max-width: 640px)').matches;
  const shortLabel = { p2p: 'P2P', 'p2p-waiting': 'P2P 대기', relay: '릴레이', local: '로컬', connecting: '연결 중', offline: '끊김' }[s.status] || label;
  const displayLabel = compact ? shortLabel : label;
  if (app.role === 'host' && s.status === 'p2p' && peers > 0) {
    els.statusLabel.textContent = compact ? `${displayLabel} ${peers}` : label;
    els.peerCount.hidden = false;
    els.peerCount.textContent = String(peers);
    badge.title = `참가자 ${peers}명이 P2P로 직접 연결되어 있습니다.`;
  } else if (s.status === 'relay') {
    els.statusLabel.textContent = displayLabel;
    els.peerCount.hidden = true;
    badge.title = app.role === 'host'
      ? '상태를 Cloudflare Worker 릴레이에 올리고 있습니다.'
      : s.relayWaiting ? '호스트가 방을 열면 자동으로 표시됩니다.' : 'Worker 릴레이로 상태를 받고 있습니다.';
  } else {
    els.statusLabel.textContent = displayLabel;
    els.peerCount.hidden = true;
    badge.title = s.status === 'local'
      ? '이 브라우저에만 표시됩니다. 공유하려면 링크를 보내고 참가자가 접속해야 합니다.'
      : s.status === 'p2p-waiting' ? '참가자가 접속하면 P2P로 연결됩니다.' : '연결 상태';
  }
  const retry = els.btnRetry;
  if (retry) retry.hidden = app.role !== 'participant' || s.status !== 'offline';
}

function renderStage() {
  const state = app.state;
  const isHost = app.role === 'host';
  const now = nowMs();

  els.hostControls.hidden = !isHost;
  els.mobileBar.hidden = !isHost;
  els.presets.hidden = !isHost;

  if (!state) {
    els.phasePill.textContent = app.status?.status === 'offline' ? '연결 안 됨' : '호스트를 기다리는 중';
    els.phasePill.dataset.phase = 'idle';
    els.progressText.textContent = '';
    els.speakerName.textContent = '—';
    els.speakerName.dataset.empty = 'true';
    els.nextUp.textContent = app.status?.status === 'offline'
      ? '호스트에 연결하지 못했습니다. 잠시 뒤 다시 시도하거나 새 링크를 받아 주세요.'
      : '호스트가 방을 열면 순서와 타이머가 표시됩니다.';
    els.timer.textContent = '--:--';
    els.timerBox.dataset.tone = 'normal';
    els.progressFill.style.width = '0%';
    els.extraTag.hidden = true;
    els.endEstimate.textContent = '';
    els.queueCount.textContent = '0';
    updateStartButton();
    return;
  }

  const speaker = currentSpeaker(state);
  const next = nextSpeaker(state);
  const total = state.speakers.length;
  els.phasePill.textContent = phaseLabel(state);
  els.phasePill.dataset.phase = state.phase;
  els.progressText.textContent = total ? `${Math.min(state.current + 1, total)} / ${total}` : '0 / 0';
  els.titleText.textContent = state.title || '';
  els.stageRoom.textContent = app.roomId || '······';
  els.speakerName.textContent = state.phase === 'done' && !total ? '발표 종료' : speaker ? speaker.name : '발표자를 추가하세요';
  els.speakerName.dataset.empty = speaker || state.phase === 'done' ? 'false' : 'true';

  if (state.phase === 'done') {
    els.nextUp.textContent = state.done.length ? `모든 발표가 끝났습니다 · ${state.done.length}명` : '모든 발표가 끝났습니다';
  } else if (next) {
    els.nextUp.textContent = '다음: ';
    const strong = document.createElement('strong');
    strong.textContent = next.name;
    els.nextUp.appendChild(strong);
  } else if (speaker) {
    els.nextUp.textContent = '마지막 발표자입니다';
  } else {
    els.nextUp.textContent = '이름을 넣고 시작을 누르면 타이머가 움직입니다';
  }

  els.extraTag.hidden = !state.extraMs;
  if (state.extraMs) els.extraTag.textContent = `+${formatDuration(state.extraMs / 1000)} 추가`;

  els.endEstimate.textContent = state.phase === 'done' || !state.speakers.length
    ? ''
    : `예상 종료 ${formatTimeOfDay(estimatedEnd(state, now))}`;

  $$('#presets button').forEach((b) => b.classList.toggle('is-active', Number(b.dataset.sec) === state.durationSec));
  els.queueCount.textContent = String(total);

  updateStartButton();
  renderTimer();
}

function updateStartButton() {
  const state = app.state;
  const running = state?.phase === 'running';
  const label = running ? '일시정지' : state?.phase === 'done' ? '다시 시작' : '시작';
  if (els.startLabel) els.startLabel.textContent = label;
  if (els.mStart) els.mStart.textContent = running ? '일시정지' : '시작';
  if (els.ssStart) els.ssStart.textContent = running ? '일시정지' : '시작';
  const disabled = !state || !state.speakers.length || state.phase === 'done';
  [els.btnStart, els.mStart].forEach((b) => { if (b) b.disabled = disabled; });
  [els.btnExtend, els.mExtend, els.ssExtend].forEach((b) => { if (b) b.disabled = !state || !state.speakers.length || state.phase === 'done'; });
  [els.btnComplete, els.mComplete, els.ssComplete].forEach((b) => { if (b) b.disabled = !state || !state.speakers.length || state.phase === 'done'; });
  els.btnUndo.hidden = !(app.role === 'host' && state?.done?.length);
}

function renderTimer() {
  const state = app.state;
  if (!state) { renderStageScreen(); return; }
  const now = nowMs();
  const left = remainingMs(state, now);
  const planned = plannedMs(state);
  const tone = timerTone(state, now);
  const text = formatClock(left);
  els.timer.textContent = state.phase === 'done' ? '00:00' : text;
  els.timerBox.dataset.tone = tone;
  els.timerUnit.textContent = tone === 'over' ? '초과' : state.phase === 'paused' ? '일시정지' : '남은 시간';
  const ratio = planned > 0 ? Math.max(0, Math.min(1, left / planned)) : 0;
  const percent = Math.round(ratio * 100);
  els.progressFill.style.width = `${state.phase === 'done' ? 100 : percent}%`;
  const bar = els.progressFill.parentElement;
  if (bar) bar.setAttribute('aria-valuenow', String(percent));

  // 발표 화면 + 소리 알림
  if (els.ssTimer) {
    els.ssTimer.textContent = els.timer.textContent;
    els.ssTimer.dataset.tone = tone;
    els.ssFill.style.width = els.progressFill.style.width;
  }
  checkBeep(left, state);
}

function checkBeep(left, state) {
  if (app.role !== 'host' || state.phase !== 'running') return;
  const key = `${state.revision}:${state.current}`;
  if (left <= 0 && left > -1200 && app.lastBeepKey !== `${key}:0`) {
    app.lastBeepKey = `${key}:0`;
    beep('over');
  } else if (left <= 10000 && left > 9000 && app.lastBeepKey !== `${key}:10`) {
    app.lastBeepKey = `${key}:10`;
    beep('soon');
  }
}

function renderQueue() {
  const state = app.state;
  const list = els.queueList;
  list.textContent = '';
  const speakers = state?.speakers || [];
  els.emptyQueue.hidden = speakers.length > 0 || app.role !== 'host';
  els.addForm.hidden = app.role !== 'host';
  if (!speakers.length) {
    if (app.role === 'participant') {
      els.emptyQueue.hidden = false;
      els.emptyQueue.querySelector('p').textContent = '아직 발표자가 없어요';
      els.emptyQueue.querySelector('span').textContent = '호스트가 명단을 넣으면 여기에 순서가 표시됩니다.';
    }
    return;
  }

  const current = state.current;
  speakers.forEach((speaker, index) => {
    const li = document.createElement('li');
    const status = state.phase === 'done' || index < current ? 'done' : index === current ? 'current' : 'upcoming';
    li.className = 'queue-item';
    li.dataset.status = status;
    li.dataset.id = speaker.id;

    const idx = document.createElement('span');
    idx.className = 'q-index';
    if (status === 'done') idx.innerHTML = ICONS.check;
    else idx.textContent = String(index + 1);
    li.appendChild(idx);

    const main = document.createElement('div');
    main.className = 'q-main';
    if (app.editingId === speaker.id) {
      const input = document.createElement('input');
      input.className = 'q-edit-input';
      input.value = speaker.name;
      input.maxLength = 40;
      input.setAttribute('aria-label', '이름 수정');
      const commit = () => {
        app.editingId = null;
        const value = input.value;
        if (value.trim() && value.trim() !== speaker.name) mutate((s) => renameSpeaker(s, speaker.id, value));
        else renderQueue();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        if (e.key === 'Escape') { app.editingId = null; renderQueue(); }
      });
      input.addEventListener('blur', commit);
      main.appendChild(input);
      setTimeout(() => { input.focus(); input.select(); }, 0);
    } else {
      const nameRow = document.createElement('div');
      nameRow.className = 'q-name-row';
      const name = document.createElement('span');
      name.className = 'q-name';
      name.textContent = speaker.name;
      nameRow.appendChild(name);
      if (index === current + 1 && state.phase !== 'done') {
        const flag = document.createElement('span');
        flag.className = 'q-flag';
        flag.textContent = '다음';
        nameRow.appendChild(flag);
      }
      main.appendChild(nameRow);
    }

    const meta = document.createElement('span');
    meta.className = 'q-meta';
    const bits = [`${formatDuration(state.durationSec)}`];
    if (status === 'current') bits.push(state.phase === 'paused' ? '일시정지' : state.phase === 'running' ? '발표 중' : '대기');
    if (status === 'done') {
      const rec = state.done.find((d) => d.name === speaker.name);
      bits.push(rec ? `완료 · ${formatDuration(rec.usedSec)}` : '완료');
    }
    meta.textContent = bits.join(' · ');
    main.appendChild(meta);
    li.appendChild(main);

    if (app.role === 'host') {
      const actions = document.createElement('div');
      actions.className = 'q-actions';
      actions.appendChild(iconAction('up', '위로', () => mutate((s) => moveSpeaker(s, speaker.id, -1)), index === 0));
      actions.appendChild(iconAction('down', '아래로', () => mutate((s) => moveSpeaker(s, speaker.id, 1)), index === speakers.length - 1));
      actions.appendChild(iconAction('pencil', '이름 수정', () => {
        if (state.phase === 'running' && index === current) { toast('발표 중에는 이름을 바꿀 수 없어요'); return; }
        app.editingId = speaker.id;
        renderQueue();
      }));
      actions.appendChild(iconAction('trash', '삭제', () => {
        if (speaker.name && !confirm(`${speaker.name} 님을 명단에서 뺄까요?`)) return;
        mutate((s) => removeSpeaker(s, speaker.id));
      }));
      li.appendChild(actions);

      if (status !== 'current' && state.phase !== 'running') {
        li.addEventListener('dblclick', () => mutate((s) => goToSpeaker(s, index)));
      }
    }
    list.appendChild(li);
  });
}

function iconAction(kind, label, onClick, disabled = false) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'icon-btn';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.innerHTML = ICONS[kind];
  btn.disabled = Boolean(disabled);
  if (disabled) btn.style.opacity = '0.3';
  btn.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return btn;
}

function renderHistory() {
  const state = app.state;
  const done = state?.done || [];
  els.historyCard.hidden = app.role !== 'host' || !done.length;
  els.historyCount.textContent = String(done.length);
  els.historyList.textContent = '';
  done.slice().reverse().forEach((rec) => {
    const li = document.createElement('li');
    li.className = 'history-item';
    li.innerHTML = ICONS.check;
    const name = document.createElement('span');
    name.className = 'h-name';
    name.textContent = rec.name;
    const time = document.createElement('span');
    time.className = 'h-time';
    time.textContent = formatDuration(rec.usedSec);
    li.append(name, time);
    els.historyList.appendChild(li);
  });
}

function renderStageScreen() {
  if (!app.stageOpen) return;
  const state = app.state;
  els.ssRoom.textContent = app.roomId || '····';
  els.ssControls.hidden = app.role !== 'host';
  if (!state) {
    els.ssName.textContent = '연결 중…';
    els.ssTimer.textContent = '--:--';
    els.ssNext.textContent = '';
    els.ssStrip.textContent = '';
    return;
  }
  const speaker = currentSpeaker(state);
  els.ssPhase.textContent = phaseLabel(state);
  els.ssName.textContent = state.phase === 'done' ? '발표 종료' : speaker?.name || '발표자 없음';
  els.ssName.dataset.empty = speaker || state.phase === 'done' ? 'false' : 'true';
  const next = nextSpeaker(state);
  els.ssNext.textContent = next ? `다음 · ${next.name}` : state.phase === 'done' ? '' : '마지막 발표자';
  els.ssStrip.textContent = '';
  state.speakers.forEach((s, i) => {
    const chip = document.createElement('li');
    chip.className = 'ss-chip';
    if (i < state.current || state.phase === 'done') chip.classList.add('is-done');
    if (i === state.current && state.phase !== 'done') chip.classList.add('is-current');
    chip.textContent = `${i + 1}. ${s.name}`;
    els.ssStrip.appendChild(chip);
  });
}

// ── 타이머 틱 ───────────────────────────────────────────────────────────
function tick() {
  if (els.app.hidden && els.stageScreen.hidden) return;
  renderTimer();
}

// ── 조작 ────────────────────────────────────────────────────────────────
function bindGlobal() {
  // 랜딩
  els.createForm.addEventListener('submit', (e) => {
    e.preventDefault();
    createRoom();
  });
  els.landingPresets.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-sec]');
    if (btn) selectPreset(els.landingPresets, Number(btn.dataset.sec));
  });
  els.joinForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = normalizeRoomId(els.joinCode.value);
    if (code.length < 4) { toast('방 코드를 확인해 주세요'); els.joinCode.focus(); return; }
    location.href = `?room=${encodeURIComponent(code)}${app.workerUrl ? `&worker=${encodeURIComponent(app.workerUrl)}` : ''}`;
  });
  els.landingTheme.addEventListener('click', cycleTheme);
  els.btnTheme.addEventListener('click', cycleTheme);
  els.btnStage.addEventListener('click', openStageScreen);
  els.btnStage2.addEventListener('click', openStageScreen);
  els.stageScreen.addEventListener('mousemove', revealStageControls);
  els.stageScreen.addEventListener('pointerdown', revealStageControls);
  els.stageScreen.addEventListener('touchstart', revealStageControls, { passive: true });
  els.ssExit.addEventListener('click', closeStageScreen);
  els.roomChip.addEventListener('click', () => copyText(`${location.origin}${location.pathname}?room=${app.roomId}`, '방 링크를 복사했습니다'));

  // 순서
  els.addForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const value = els.addInput.value;
    if (!parseNameList(value).length) { els.addInput.focus(); return; }
    mutate((s) => addSpeakers(s, parseNameList(value)));
    els.addInput.value = '';
    els.addInput.focus();
    els.queueList.lastElementChild?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
  els.btnShuffle.addEventListener('click', () => {
    const count = app.state?.speakers.length || 0;
    if (count < 2) { toast('섞을 발표자가 2명 이상 필요해요'); return; }
    mutate((s) => shuffleSpeakers(s));
    $$('.queue-item', els.queueList).forEach((row, i) => {
      row.classList.remove('is-shuffling');
      void row.offsetWidth;
      row.style.animationDelay = `${Math.min(i * 22, 260)}ms`;
      row.classList.add('is-shuffling');
    });
    toast('남은 순서를 섞었습니다', 'shuffle');
  });
  els.btnBulk.addEventListener('click', () => {
    els.bulkInput.value = '';
    els.bulkPreview.textContent = '0명';
    openModal(els.bulkModal);
  });
  els.bulkInput.addEventListener('input', () => {
    els.bulkPreview.textContent = `${parseNameList(els.bulkInput.value).length}명`;
  });
  els.bulkAdd.addEventListener('click', () => {
    const names = parseNameList(els.bulkInput.value);
    if (!names.length) { toast('이름을 한 명 이상 입력해 주세요'); return; }
    mutate((s) => addSpeakers(s, names));
    closeModal(els.bulkModal);
    toast(`${names.length}명을 추가했습니다`);
  });

  // 타이머
  const onStart = () => {
    if (!app.state) return;
    const before = app.state.phase;
    mutate((s) => toggle(s));
    if (before === 'running') releaseWakeLock();
    else { requestWakeLock(); unlockAudio(); }
  };
  [els.btnStart, els.mStart, els.ssStart].forEach((b) => b?.addEventListener('click', onStart));
  [els.btnExtend, els.mExtend, els.ssExtend].forEach((b) => b?.addEventListener('click', () => {
    mutate((s) => extend(s, 60000));
    toast('1분 추가');
  }));
  [els.btnComplete, els.mComplete, els.ssComplete].forEach((b) => b?.addEventListener('click', completeAndNext));
  els.btnUndo.addEventListener('click', () => {
    mutate((s) => undoComplete(s));
    toast('방금 완료를 되돌렸습니다');
  });
  els.presets.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-sec]');
    if (!btn) return;
    mutate((s) => setDuration(s, Number(btn.dataset.sec)));
  });
  els.btnClearHistory.addEventListener('click', () => {
    if (!app.state?.done.length) return;
    if (!confirm('발표 기록을 지울까요?')) return;
    mutate((s) => ({ ...s, done: [], revision: s.revision + 1, updatedAt: Date.now() }));
  });

  // 공유
  els.btnShare.addEventListener('click', openShare);
  els.copyLink.addEventListener('click', () => copyText(els.shareLink.value, '참가자 링크를 복사했습니다'));
  $$('[data-copy-target]').forEach((btn) => btn.addEventListener('click', () => {
    const target = document.getElementById(btn.dataset.copyTarget);
    copyText(target?.textContent || target?.value || '', '복사했습니다');
  }));
  els.btnNewRoom.addEventListener('click', () => {
    closeModal(els.shareModal);
    els.confirmText.textContent = '지금 방의 순서와 타이머가 사라집니다. 새 방을 만들까요?';
    openModal(els.confirmModal);
  });
  els.confirmOk.addEventListener('click', createNewRoom);

  // 설정
  els.btnSettings.addEventListener('click', openSettings);
  els.saveSettings.addEventListener('click', saveSettings);
  $$('#themeSeg button').forEach((b) => b.addEventListener('click', () => applyTheme(b.dataset.themeValue)));

  // 모달 닫기
  $$('.modal').forEach((modal) => {
    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.closest('[data-close]')) closeModal(modal);
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#shareModal').hidden || !$('#settingsModal').hidden || !$('#bulkModal').hidden || !$('#confirmModal').hidden) closeAllModals();
      else if (app.stageOpen) closeStageScreen();
    }
    if (e.key === 'Enter' && e.target === els.joinCode) els.joinForm.requestSubmit();
    keyboardShortcuts(e);
  });

  els.btnRetry.addEventListener('click', async () => {
    await app.sync?.retry();
    toast('다시 연결합니다');
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && app.state?.phase === 'running') requestWakeLock();
  });
  window.addEventListener('beforeunload', () => { if (app.role === 'host') saveHost(); });
  window.addEventListener('resize', () => renderStatus());
}

function keyboardShortcuts(e) {
  if (app.role !== 'host') return;
  const tag = (e.target.tagName || '').toLowerCase();
  if (['input', 'textarea', 'select', 'button', 'a'].includes(tag) || e.target.isContentEditable) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (document.querySelector('.modal:not([hidden])')) return;
  if (e.code === 'Space') { e.preventDefault(); mutate((s) => toggle(s)); unlockAudio(); }
  else if (e.key === '+' || e.key === '=') { mutate((s) => extend(s, 60000)); }
  else if (e.key === 'n' || e.key === 'N') { completeAndNext(); }
  else if (e.key === 'f' || e.key === 'F') { app.stageOpen ? closeStageScreen() : openStageScreen(); }
}

function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    audioCtx.resume?.();
  } catch { /* noop */ }
}

function completeAndNext() {
  if (!app.state?.speakers.length) return;
  const wasLast = app.state.current >= app.state.speakers.length - 1;
  mutate((s) => completeCurrent(s));
  toast(wasLast ? '모든 발표를 마쳤습니다' : '다음 발표자로 넘어갑니다');
  if (wasLast) releaseWakeLock();
}

function selectPreset(container, sec) {
  $$('button[data-sec]', container).forEach((b) => b.classList.toggle('is-active', Number(b.dataset.sec) === sec));
}

function createRoom() {
  const title = els.roomTitle.value.trim();
  const active = $('#landingPresets button.is-active');
  const durationSec = Number(active?.dataset.sec || 300);
  const roomId = makeRoomCode();
  const hostKey = makeHostKey();
  const state = createState({ roomId, title, durationSec });
  startHost(roomId, hostKey, state);
  saveHost();
  toast('방을 만들었습니다. 링크를 공유하세요', 'shuffle');
  setTimeout(openShare, 350);
}

function createNewRoom() {
  closeModal(els.confirmModal);
  if (app.sync) app.sync.stop();
  const duration = app.state?.durationSec || 300;
  const title = app.state?.title || '';
  const roomId = makeRoomCode();
  const hostKey = makeHostKey();
  const state = createState({ roomId, title, durationSec: duration });
  removeStored(STORE.room(app.roomId));
  startHost(roomId, hostKey, state);
  saveHost();
  toast('새 방을 만들었습니다');
  setTimeout(openShare, 300);
}

// ── 공유 ────────────────────────────────────────────────────────────────
function buildLinks() {
  const base = `${location.origin}${location.pathname}`;
  const workerParam = app.workerUrl ? `&worker=${encodeURIComponent(app.workerUrl)}` : '';
  const peerParam = app.peerConfig ? `&peer=${encodeURIComponent(`${app.peerConfig.host}:${app.peerConfig.port}`)}` : '';
  const p2pParam = app.enableP2P ? '' : '&p2p=0';
  return {
    share: `${base}?room=${app.roomId}${workerParam}${peerParam}${p2pParam}`,
    host: `${base}?room=${app.roomId}&host=${app.hostKey}${workerParam}`,
    clean: `${base}?room=${app.roomId}`,
  };
}

function openShare() {
  if (!app.roomId) return;
  const links = buildLinks();
  els.shareCode.textContent = app.roomId;
  els.shareLink.value = links.share;
  els.hostLink.value = links.host;
  els.hostLinkBlock.hidden = app.role !== 'host';
  els.btnNewRoom.hidden = app.role !== 'host';
  const svg = qrSVG(links.share, { scale: 8, quiet: 3, dark: '#111318' })
    || qrSVG(links.clean, { scale: 8, quiet: 3, dark: '#111318' });
  els.qrBox.innerHTML = svg;
  openModal(els.shareModal);
}

async function copyText(text, message = '복사했습니다') {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
    return;
  } catch { /* 클립보드 권한이 없으면 아래로 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.top = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    toast(ok ? message : '복사하지 못했습니다. 길게 눌러 선택해 주세요');
  } catch {
    toast('복사하지 못했습니다. 길게 눌러 선택해 주세요');
  }
}

// ── 설정 ────────────────────────────────────────────────────────────────
function openSettings() {
  els.workerInput.value = app.workerUrl;
  els.peerInput.value = app.peerConfig ? `${app.peerConfig.host}:${app.peerConfig.port}` : '';
  els.p2pToggle.checked = app.enableP2P;
  els.soundToggle.checked = app.sound;
  els.autoStartToggle.checked = Boolean(app.state?.autoStart);
  $$('#themeSeg button').forEach((b) => b.classList.toggle('is-active', b.dataset.themeValue === app.theme));
  openModal(els.settingsModal);
}

function saveSettings() {
  const worker = normalizeWorkerUrl(els.workerInput.value);
  const peer = peerConfigFrom(els.peerInput.value.trim());
  app.workerUrl = worker;
  app.peerConfig = peer;
  app.enableP2P = els.p2pToggle.checked;
  app.sound = els.soundToggle.checked;
  setStored(STORE.worker, worker);
  setStored(STORE.peer, peer ? `${peer.host}:${peer.port}` : '');
  setStored(STORE.sound, app.sound ? '1' : '0');
  setStored(STORE.p2p, app.enableP2P ? '1' : '0');
  if (app.role === 'host' && app.state) mutate((s) => setAutoStart(s, els.autoStartToggle.checked));
  closeModal(els.settingsModal);
  const params = new URLSearchParams(location.search);
  if (worker) params.set('worker', worker); else params.delete('worker');
  if (peer) params.set('peer', `${peer.host}:${peer.port}`); else params.delete('peer');
  if (!app.enableP2P) params.set('p2p', '0'); else params.delete('p2p');
  history.replaceState(null, '', `${location.pathname}?${params.toString()}`);
  startSync();
  toast('설정을 저장했습니다');
}

// ── 발표 화면 ───────────────────────────────────────────────────────────
let stageHideTimer = null;
function revealStageControls() {
  if (!app.stageOpen) return;
  els.stageScreen.classList.add('controls-visible');
  clearTimeout(stageHideTimer);
  stageHideTimer = setTimeout(() => els.stageScreen.classList.remove('controls-visible'), 2600);
}

function openStageScreen() {
  app.stageOpen = true;
  els.stageScreen.hidden = false;
  document.body.dataset.screen = 'stage';
  els.stageScreen.classList.remove('controls-visible');
  renderStageScreen();
  renderTimer();
  requestWakeLock();
  document.documentElement.requestFullscreen?.().catch(() => {});
}

function closeStageScreen() {
  app.stageOpen = false;
  els.stageScreen.hidden = true;
  els.stageScreen.classList.remove('controls-visible');
  clearTimeout(stageHideTimer);
  delete document.body.dataset.screen;
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
}

// ── PWA ────────────────────────────────────────────────────────────────
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol === 'file:') return;
  if (new URLSearchParams(location.search).get('nosw') === '1') return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => { /* 오프라인 캐시는 있으면 좋은 것 */ });
  });
}

init();
