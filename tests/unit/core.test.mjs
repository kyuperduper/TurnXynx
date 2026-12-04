import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createState, addSpeakers, removeSpeaker, renameSpeaker, moveSpeaker, shuffleSpeakers,
  setDuration, start, pause, toggle, extend, completeCurrent, undoComplete, goToSpeaker,
  remainingMs, estimatedEnd, currentSpeaker, nextSpeaker, normalizeState, serializeState,
  formatClock, formatDuration, parseNameList, makeRoomCode, clampName, timerTone, phaseLabel,
  DURATION_PRESETS, MAX_SPEAKERS,
} from '../../core.js';

const T = 1_700_000_000_000;

function room(names = ['김서연', '박준호', '이하늘'], durationSec = 300) {
  return addSpeakers(createState({ roomId: 'AB12CD', durationSec, now: T }), names, T);
}

test('createState: 기본값과 첫 타이머', () => {
  const s = createState({ roomId: 'ab12cd', durationSec: 300, now: T });
  assert.equal(s.roomId, 'AB12CD');
  assert.equal(s.phase, 'idle');
  assert.equal(s.remainingMs, 300000);
  assert.equal(s.durationSec, 300);
  assert.equal(s.revision, 1);
  assert.equal(s.endsAt, null);
  assert.deepEqual(s.speakers, []);
});

test('DURATION_PRESETS: 1/3/5/10분', () => {
  assert.deepEqual(DURATION_PRESETS, [60, 180, 300, 600]);
});

test('방 코드: 헷갈리는 글자를 쓰지 않고 길이를 지킨다', () => {
  for (let i = 0; i < 200; i += 1) {
    const code = makeRoomCode();
    assert.match(code, /^[2-9A-HJ-NP-Z]{6}$/);
    assert.ok(!/[01IO]/.test(code));
  }
  const fixed = makeRoomCode(() => 0, 6);
  assert.equal(fixed, '222222');
});

test('명단 파싱: 줄바꿈·쉼표·번호·불릿 제거', () => {
  assert.deepEqual(parseNameList('1. 김서연\n2) 박준호\n- 이하늘, 최민지; 정우진'), ['김서연', '박준호', '이하늘', '최민지', '정우진']);
  assert.deepEqual(parseNameList('  \n , '), []);
  assert.equal(clampName('  김   서연  '), '김 서연');
});

test('명단 추가·이름 수정·삭제', () => {
  let s = room();
  assert.equal(s.speakers.length, 3);
  assert.equal(s.revision, 2);
  const id = s.speakers[1].id;
  s = renameSpeaker(s, id, '박준호(발표)');
  assert.equal(s.speakers[1].name, '박준호(발표)');
  s = removeSpeaker(s, id);
  assert.deepEqual(s.speakers.map((x) => x.name), ['김서연', '이하늘']);
  // 현재 발표자를 지우면 타이머가 다음 사람 기준으로 초기화된다
  s = start(s, T);
  s = removeSpeaker(s, s.speakers[0].id);
  assert.equal(s.phase, 'idle');
  assert.equal(s.remainingMs, 300000);
  assert.equal(s.current, 0);
});

test('명단은 최대 인원까지만 받는다', () => {
  let s = createState({ roomId: 'AB12CD' });
  s = addSpeakers(s, Array.from({ length: MAX_SPEAKERS + 30 }, (_, i) => `사람${i}`));
  assert.equal(s.speakers.length, MAX_SPEAKERS);
  s = addSpeakers(s, ['한명더']);
  assert.equal(s.speakers.length, MAX_SPEAKERS);
});

test('순서 이동', () => {
  let s = room();
  const [a, b, c] = s.speakers;
  s = moveSpeaker(s, b.id, -1);
  assert.deepEqual(s.speakers.map((x) => x.name), ['박준호', '김서연', '이하늘']);
  s = moveSpeaker(s, b.id, 1);
  assert.deepEqual(s.speakers.map((x) => x.name), ['김서연', '박준호', '이하늘']);
  // 범위를 벗어나면 그대로
  const before = s;
  assert.equal(moveSpeaker(s, a.id, -1), before);
});

test('섞기: 이미 발표한 사람은 유지하고 남은 순서만 바뀐다', () => {
  let s = room(['A', 'B', 'C', 'D', 'E']);
  s = completeCurrent(start(s, T), T + 1000);
  assert.equal(s.current, 1);
  const seeds = [0.9, 0.1, 0.7, 0.3];
  let i = 0;
  const rng = () => seeds[i++ % seeds.length];
  const shuffled = shuffleSpeakers(s, rng, T);
  assert.equal(shuffled.speakers[0].name, 'A');
  assert.equal(shuffled.speakers[1].name, 'B');
  const tail = shuffled.speakers.slice(2).map((x) => x.name).sort();
  assert.deepEqual(tail, ['C', 'D', 'E']);
  assert.ok(shuffled.revision > s.revision);
});

test('타이머: 시작 → 흐름 → 일시정지 → 재개', () => {
  let s = room(['A', 'B'], 60);
  s = start(s, T);
  assert.equal(s.phase, 'running');
  assert.equal(s.endsAt, T + 60000);
  assert.equal(remainingMs(s, T + 15000), 45000);
  s = pause(s, T + 20000);
  assert.equal(s.phase, 'paused');
  assert.equal(s.remainingMs, 40000);
  assert.equal(s.endsAt, null);
  s = start(s, T + 50000);
  assert.equal(s.endsAt, T + 90000);
  assert.equal(toggle(s, T + 60000).phase, 'paused');
});

test('타이머: 초과 상태와 +1분', () => {
  let s = start(room(['A'], 60), T);
  assert.equal(remainingMs(s, T + 75000), -15000);
  assert.equal(timerTone(s, T + 75000), 'over');
  s = extend(s, 60000, T + 75000);
  assert.equal(remainingMs(s, T + 75000), 45000);
  assert.equal(s.extraMs, 60000);
  s = pause(s, T + 80000);
  assert.equal(remainingMs(s, T + 80000), 40000);
  s = extend(s, 60000, T + 80000);
  assert.equal(remainingMs(s, T + 80000), 100000);
});

test('타이머: 10초 이하 warn', () => {
  const s = start(room(['A'], 60), T);
  assert.equal(timerTone(s, T + 50000), 'soon');
  assert.equal(timerTone(s, T + 49000), 'normal');
});

test('완료 & 다음: 기록, 다음 발표자, 자동 시작 옵션', () => {
  let s = start(room(['A', 'B', 'C'], 60), T);
  s = completeCurrent(s, T + 45000);
  assert.equal(s.current, 1);
  assert.equal(s.phase, 'idle');
  assert.equal(s.remainingMs, 60000);
  assert.equal(s.done.length, 1);
  assert.deepEqual(s.done[0], { name: 'A', plannedSec: 60, usedSec: 45, finishedAt: T + 45000 });
  assert.equal(currentSpeaker(s).name, 'B');
  assert.equal(nextSpeaker(s).name, 'C');

  let auto = start(room(['A', 'B'], 60), T);
  auto = { ...auto, autoStart: true };
  auto = completeCurrent(auto, T + 30000);
  assert.equal(auto.phase, 'running');
  assert.equal(auto.endsAt, T + 30000 + 60000);

  let last = completeCurrent(start(room(['A'], 60), T), T + 61000);
  assert.equal(last.phase, 'done');
  assert.equal(last.done[0].usedSec, 61);
  assert.equal(phaseLabel(last), '발표 종료');
});

test('완료 되돌리기: 시간이 남은 상태로 복귀', () => {
  let s = start(room(['A', 'B'], 60), T);
  s = completeCurrent(s, T + 20000);
  s = undoComplete(s, T + 21000);
  assert.equal(s.current, 0);
  assert.equal(s.phase, 'paused');
  assert.equal(s.done.length, 0);
  assert.equal(s.remainingMs, 40000);
  assert.equal(currentSpeaker(s).name, 'A');
});

test('순서 지정: 해당 발표자로 이동하며 타이머 초기화', () => {
  let s = start(room(['A', 'B', 'C'], 60), T);
  s = goToSpeaker(s, 2, T + 5000);
  assert.equal(currentSpeaker(s).name, 'C');
  assert.equal(s.phase, 'idle');
  assert.equal(s.remainingMs, 60000);
  assert.equal(goToSpeaker(s, 99, T).current, 2);
});

test('발표 시간 변경은 시작 전일 때만 남은 시간을 바꾼다', () => {
  let s = room(['A'], 300);
  s = setDuration(s, 60, T);
  assert.equal(s.durationSec, 60);
  assert.equal(s.remainingMs, 60000);
  s = start(s, T);
  s = setDuration(s, 600, T + 1000);
  assert.equal(s.durationSec, 600);
  assert.equal(s.endsAt, T + 60000, '진행 중에는 endsAt 을 건드리지 않는다');
});

test('예상 종료 시각', () => {
  let s = start(room(['A', 'B', 'C'], 60), T);
  assert.equal(estimatedEnd(s, T + 10000), T + 10000 + 50000 + 2 * 60000);
  s = completeCurrent(s, T + 20000);
  assert.equal(estimatedEnd(s, T + 20000), T + 20000 + 60000 + 60000);
});

test('상태 직렬화/정규화: 잘못된 값은 거부하고 수치는 제한한다', () => {
  const s = room();
  const round = normalizeState(JSON.parse(serializeState(s)));
  assert.equal(round.speakers.length, 3);
  assert.equal(round.roomId, 'AB12CD');

  assert.equal(normalizeState(null), null);
  assert.equal(normalizeState({ v: 99, roomId: 'AB12CD' }), null);
  assert.equal(normalizeState({ v: 1, roomId: '' }), null);
  assert.equal(normalizeState({ v: 1, roomId: 'AB12CD', phase: 'nope', current: 99, durationSec: 999999 }).phase, 'idle');
  const weird = normalizeState({
    v: 1, roomId: 'ab12cd', durationSec: -5, current: 99,
    speakers: [{ id: 'a', name: '  김  ' }, { name: '' }, null],
    phase: 'running', endsAt: 'x', remainingMs: 'y', done: [{ name: 'A', usedSec: -4 }],
  });
  assert.equal(weird.durationSec, 10);
  assert.equal(weird.speakers.length, 3);
  assert.equal(weird.speakers[0].name, '김');
  assert.equal(weird.speakers[1].name, '발표자');
  assert.equal(weird.phase, 'running');
  assert.equal(weird.endsAt, null);
  assert.equal(weird.remainingMs, 10000);
  assert.equal(weird.done[0].usedSec, 0);
  assert.equal(weird.current, 2);
});

test('표시 형식', () => {
  assert.equal(formatClock(0), '00:00');
  assert.equal(formatClock(5000), '00:05');
  assert.equal(formatClock(65000), '01:05');
  assert.equal(formatClock(-12000), '-00:12');
  assert.equal(formatClock(3661000), '1:01:01');
  assert.equal(formatDuration(45), '45초');
  assert.equal(formatDuration(300), '5분');
  assert.equal(formatDuration(305), '5분 5초');
});
