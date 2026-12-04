/**
 * TurnXynx core — 순수 상태/타이머 로직.
 * DOM·네트워크에 의존하지 않으므로 Node 단위 테스트와 브라우저가 같은 코드를 쓴다.
 *
 * 상태(state)는 항상 새 객체로 반환된다(불변). 모든 변경은 revision 을 올리고
 * updatedAt 을 갱신해 참가자 화면이 "최신 상태"를 판별할 수 있게 한다.
 *
 * 시간 기준: endsAt / updatedAt 은 모두 "호스트 시계"의 epoch ms 다.
 * 참가자는 sync 계층에서 받은 hostNow 로 시계 오프셋을 보정해 남은 시간을 계산한다.
 */

export const STATE_VERSION = 1;
export const DURATION_PRESETS = [60, 180, 300, 600];
export const MAX_SPEAKERS = 200;
export const MAX_HISTORY = 100;
export const MAX_NAME_LEN = 40;
export const MAX_TITLE_LEN = 60;

/** 헷갈리기 쉬운 글자(0/O, 1/I)를 뺀 방 코드 알파벳. */
export const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function makeRoomCode(rng = Math.random, length = 6) {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += CODE_ALPHABET[Math.floor(rng() * CODE_ALPHABET.length) % CODE_ALPHABET.length];
  }
  return out;
}

export function makeHostKey(len = 32) {
  const bytes = new Uint8Array(len / 2);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

let idCounter = 0;
export function makeSpeakerId() {
  idCounter += 1;
  const rand = Math.random().toString(36).slice(2, 7);
  return `s${Date.now().toString(36)}${idCounter.toString(36)}${rand}`;
}

export function normalizeRoomId(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 12);
}

export function cleanRoomId(raw) {
  return normalizeRoomId(raw).replace(/[01IO]/g, '');
}

export function clampName(name) {
  if (typeof name !== 'string') return '';
  return name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LEN);
}

/** 줄바꿈·쉼표·탭·세미콜론으로 구분된 명단을 이름 배열로. 번호/불릿은 제거. */
export function parseNameList(text) {
  if (typeof text !== 'string') return [];
  return text
    .split(/[\n\r,;\t]+/)
    .map((n) => n.replace(/^\s*(?:\d+[.)]\s*|[-*•]\s*)/, ''))
    .map(clampName)
    .filter(Boolean);
}

function touch(state, now) {
  return {
    ...state,
    revision: (state.revision || 0) + 1,
    updatedAt: now,
  };
}

export function createState({ roomId, title = '', durationSec = 300, now = Date.now() } = {}) {
  const dur = clampDuration(durationSec);
  return {
    v: STATE_VERSION,
    roomId: normalizeRoomId(roomId),
    title: typeof title === 'string' ? title.slice(0, MAX_TITLE_LEN) : '',
    durationSec: dur,
    speakers: [],
    current: 0,
    phase: 'idle',
    endsAt: null,
    remainingMs: dur * 1000,
    extraMs: 0,
    done: [],
    autoStart: false,
    revision: 1,
    updatedAt: now,
  };
}

export function clampDuration(sec) {
  const n = Math.round(Number(sec));
  if (!Number.isFinite(n)) return 300;
  return Math.min(3600, Math.max(10, n));
}

export function currentSpeaker(state) {
  if (!state || !state.speakers.length) return null;
  return state.speakers[Math.min(state.current, state.speakers.length - 1)] || null;
}

export function nextSpeaker(state) {
  if (!state || !state.speakers.length) return null;
  return state.speakers[state.current + 1] || null;
}

export function addSpeakers(state, names, now = Date.now()) {
  const list = (Array.isArray(names) ? names : [names]).map(clampName).filter(Boolean);
  if (!list.length) return state;
  const room = MAX_SPEAKERS - state.speakers.length;
  if (room <= 0) return state;
  const added = list.slice(0, room).map((name) => ({ id: makeSpeakerId(), name }));
  const next = touch({ ...state, speakers: [...state.speakers, ...added] }, now);
  // 이름이 없던 방에 처음 추가하면 타이머를 첫 발표자 기본 시간으로 맞춘다.
  if (state.speakers.length === 0 && next.phase === 'idle') {
    next.remainingMs = state.durationSec * 1000;
  }
  if (next.phase === 'done') {
    next.phase = 'idle';
    next.current = Math.min(state.current, next.speakers.length - 1);
  }
  return next;
}

export function removeSpeaker(state, id, now = Date.now()) {
  const index = state.speakers.findIndex((s) => s.id === id);
  if (index < 0) return state;
  const speakers = state.speakers.filter((s) => s.id !== id);
  let current = state.current;
  if (index < current) current -= 1;
  if (index === current && state.phase !== 'running') {
    // 현재 발표자를 지우면 다음 사람 기준으로 타이머를 리셋한다.
    current = Math.min(current, Math.max(0, speakers.length - 1));
  }
  const phase = speakers.length === 0 ? 'idle' : state.phase === 'done' ? 'done' : state.phase;
  const resetTimer = index <= state.current;
  return touch(
    {
      ...state,
      speakers,
      current,
      phase: resetTimer ? 'idle' : phase,
      ...(resetTimer ? { remainingMs: state.durationSec * 1000, endsAt: null, extraMs: 0 } : {}),
    },
    now,
  );
}

export function renameSpeaker(state, id, name, now = Date.now()) {
  const clean = clampName(name);
  if (!clean) return state;
  if (!state.speakers.some((s) => s.id === id)) return state;
  return touch(
    {
      ...state,
      speakers: state.speakers.map((s) => (s.id === id ? { ...s, name: clean } : s)),
    },
    now,
  );
}

export function moveSpeaker(state, id, delta, now = Date.now()) {
  const index = state.speakers.findIndex((s) => s.id === id);
  if (index < 0) return state;
  const target = index + delta;
  if (target < 0 || target >= state.speakers.length) return state;
  const speakers = state.speakers.slice();
  const [item] = speakers.splice(index, 1);
  speakers.splice(target, 0, item);
  let current = state.current;
  if (index === current) current = target;
  else if (index < current && target >= current) current -= 1;
  else if (index > current && target <= current) current += 1;
  return touch({ ...state, speakers, current }, now);
}

/** Fisher–Yates. 이미 발표한 사람은 건드리지 않고 "남은 순서"만 섞는다. */
export function shuffleSpeakers(state, rng = Math.random, now = Date.now()) {
  const head = state.speakers.slice(0, state.current + (state.phase === 'done' ? 0 : 1));
  const tail = state.speakers.slice(head.length);
  for (let i = tail.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [tail[i], tail[j]] = [tail[j], tail[i]];
  }
  return touch({ ...state, speakers: [...head, ...tail] }, now);
}

export function setDuration(state, sec, now = Date.now()) {
  const durationSec = clampDuration(sec);
  const wasFresh = state.phase === 'idle';
  return touch(
    {
      ...state,
      durationSec,
      ...(wasFresh ? { remainingMs: durationSec * 1000 } : {}),
    },
    now,
  );
}

export function setTitle(state, title, now = Date.now()) {
  return touch({ ...state, title: typeof title === 'string' ? title.slice(0, MAX_TITLE_LEN) : '' }, now);
}

export function setAutoStart(state, value, now = Date.now()) {
  return touch({ ...state, autoStart: Boolean(value) }, now);
}

export function remainingMs(state, now = Date.now()) {
  if (!state) return 0;
  if (state.phase === 'running') return (state.endsAt || now) - now;
  if (state.phase === 'done') return 0;
  return Number.isFinite(state.remainingMs) ? state.remainingMs : state.durationSec * 1000;
}

export function isOvertime(state, now = Date.now()) {
  return state?.phase === 'running' && remainingMs(state, now) < 0;
}

export function plannedMs(state) {
  return (state.durationSec * 1000) + (state.extraMs || 0);
}

export function start(state, now = Date.now()) {
  if (!state.speakers.length) return state;
  if (state.phase === 'running') return state;
  let remaining = remainingMs(state, now);
  if (state.phase === 'done') return state;
  if (state.phase === 'idle' && remaining <= 0) remaining = state.durationSec * 1000;
  return touch({ ...state, phase: 'running', endsAt: now + remaining, remainingMs: remaining }, now);
}

export function pause(state, now = Date.now()) {
  if (state.phase !== 'running') return state;
  const remaining = remainingMs(state, now);
  return touch({ ...state, phase: 'paused', remainingMs: remaining, endsAt: null }, now);
}

export function toggle(state, now = Date.now()) {
  return state.phase === 'running' ? pause(state, now) : start(state, now);
}

export function extend(state, ms = 60000, now = Date.now()) {
  if (state.phase === 'done') return state;
  const extraMs = (state.extraMs || 0) + ms;
  if (state.phase === 'running') {
    return touch({ ...state, endsAt: (state.endsAt || now) + ms, extraMs }, now);
  }
  return touch(
    { ...state, remainingMs: Math.max(0, remainingMs(state, now)) + ms, extraMs },
    now,
  );
}

export function completeCurrent(state, now = Date.now(), { autoStart = null } = {}) {
  if (!state.speakers.length || state.phase === 'done') return state;
  const speaker = currentSpeaker(state);
  const leftRaw = remainingMs(state, now);
  const usedSec = Math.max(0, Math.round((plannedMs(state) - leftRaw) / 1000));
  const done = [
    ...state.done,
    { name: speaker ? speaker.name : '발표자', plannedSec: state.durationSec, usedSec, finishedAt: now },
  ].slice(-MAX_HISTORY);
  const nextIndex = state.current + 1;
  const hasNext = nextIndex < state.speakers.length;
  const shouldAuto = autoStart === null ? state.autoStart : Boolean(autoStart);
  const fresh = state.durationSec * 1000;
  const phase = hasNext ? (shouldAuto ? 'running' : 'idle') : 'done';
  return touch(
    {
      ...state,
      done,
      current: hasNext ? nextIndex : state.current,
      phase,
      endsAt: phase === 'running' ? now + fresh : null,
      remainingMs: hasNext ? fresh : 0,
      extraMs: 0,
    },
    now,
  );
}

export function undoComplete(state, now = Date.now()) {
  if (!state.done.length) return state;
  const done = state.done.slice(0, -1);
  const prev = state.done[state.done.length - 1];
  const backIndex = state.phase === 'done' ? state.speakers.length - 1 : Math.max(0, state.current - 1);
  const plannedMsPrev = Math.max(1000, (prev.plannedSec || state.durationSec) * 1000);
  const usedMs = Math.max(0, (prev.usedSec || 0) * 1000);
  return touch(
    {
      ...state,
      done,
      current: backIndex,
      phase: 'paused',
      endsAt: null,
      remainingMs: Math.max(0, plannedMsPrev - usedMs),
      extraMs: 0,
    },
    now,
  );
}

export function goToSpeaker(state, index, now = Date.now()) {
  const i = Math.max(0, Math.min(state.speakers.length - 1, index));
  if (!state.speakers.length) return state;
  return touch(
    {
      ...state,
      current: i,
      phase: 'idle',
      endsAt: null,
      remainingMs: state.durationSec * 1000,
      extraMs: 0,
    },
    now,
  );
}

/** 지금부터 남은 발표를 모두 마쳤을 때의 예상 시각(ms). 현재 발표의 남은 시간 포함. */
export function estimatedEnd(state, now = Date.now()) {
  if (!state) return now;
  if (state.phase === 'done') return now;
  const left = state.phase === 'running' ? Math.max(0, remainingMs(state, now)) : Math.max(0, remainingMs(state, now));
  const queued = Math.max(0, state.speakers.length - state.current - 1) * state.durationSec * 1000;
  return now + left + queued;
}

const PHASES = new Set(['idle', 'running', 'paused', 'done']);

/** 외부(네트워크/localStorage)에서 온 상태를 검증·정규화한다. 잘못된 값이면 null. */
export function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Number(raw.v) !== STATE_VERSION) return null;
  const roomId = normalizeRoomId(raw.roomId);
  if (!roomId) return null;
  const speakers = Array.isArray(raw.speakers)
    ? raw.speakers
        .slice(0, MAX_SPEAKERS)
        .map((s) => ({
          id: typeof s?.id === 'string' ? s.id.slice(0, 24) : makeSpeakerId(),
          name: clampName(s?.name) || '발표자',
        }))
    : [];
  const durationSec = clampDuration(raw.durationSec);
  const current = Math.max(0, Math.min(speakers.length ? speakers.length - 1 : 0, Math.floor(Number(raw.current) || 0)));
  let phase = PHASES.has(raw.phase) ? raw.phase : 'idle';
  if (!speakers.length) phase = 'idle';
  const endsAt = phase === 'running' && Number.isFinite(Number(raw.endsAt)) ? Number(raw.endsAt) : null;
  let remainingValue = Number(raw.remainingMs);
  if (!Number.isFinite(remainingValue)) remainingValue = durationSec * 1000;
  remainingValue = Math.max(-24 * 3600 * 1000, Math.min(24 * 3600 * 1000, remainingValue));
  const done = Array.isArray(raw.done)
    ? raw.done.slice(-MAX_HISTORY).map((d) => ({
        name: clampName(d?.name) || '발표자',
        plannedSec: clampDuration(d?.plannedSec),
        usedSec: Math.max(0, Math.min(24 * 3600, Math.round(Number(d?.usedSec) || 0))),
        finishedAt: Number.isFinite(Number(d?.finishedAt)) ? Number(d.finishedAt) : 0,
      }))
    : [];
  return {
    v: STATE_VERSION,
    roomId,
    title: typeof raw.title === 'string' ? raw.title.slice(0, MAX_TITLE_LEN) : '',
    durationSec,
    speakers,
    current,
    phase,
    endsAt: phase === 'running' ? endsAt : null,
    remainingMs: remainingValue,
    extraMs: Math.max(0, Math.min(3600 * 1000, Number(raw.extraMs) || 0)),
    done,
    autoStart: Boolean(raw.autoStart),
    revision: Math.max(1, Math.floor(Number(raw.revision) || 1)),
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
  };
}

export function serializeState(state) {
  return JSON.stringify(normalizeState(state) || state);
}

export function formatClock(ms) {
  const negative = ms < 0;
  let total = Math.round(Math.abs(ms) / 1000);
  const h = Math.floor(total / 3600);
  total -= h * 3600;
  const m = Math.floor(total / 60);
  const s = total - m * 60;
  const mm = String(m).padStart(2, '0');
  const body = `${mm}:${String(s).padStart(2, '0')}`;
  const withHours = h > 0 ? `${h}:${body}` : body;
  return negative ? `-${withHours}` : withHours;
}

export function formatDuration(sec) {
  const n = Math.max(0, Math.round(sec));
  if (n < 60) return `${n}초`;
  const m = Math.floor(n / 60);
  const s = n % 60;
  return s ? `${m}분 ${s}초` : `${m}분`;
}

export function formatTimeOfDay(ts) {
  try {
    return new Intl.DateTimeFormat('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ts));
  } catch {
    return '';
  }
}

/** 타이머 강조 상태: normal | soon(10초 이하) | over(초과) */
export function timerTone(state, now = Date.now()) {
  if (state.phase === 'running') {
    const left = remainingMs(state, now);
    if (left < 0) return 'over';
    if (left <= 10000) return 'soon';
    return 'normal';
  }
  if (state.phase === 'paused') {
    const left = remainingMs(state, now);
    if (left < 0) return 'over';
    if (left <= 10000) return 'soon';
  }
  return 'normal';
}

export function phaseLabel(state) {
  switch (state.phase) {
    case 'running':
      return '발표 중';
    case 'paused':
      return '일시정지';
    case 'done':
      return '발표 종료';
    default:
      return state.speakers.length ? '시작 전' : '명단을 추가하세요';
  }
}
