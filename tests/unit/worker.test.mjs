import test from 'node:test';
import assert from 'node:assert/strict';
import handler, {
  handleRoomRequest, validatePost, validRoomId, shapeGet, RoomDurableObject,
} from '../../worker/index.js';

const ORIGIN = 'https://turnsync-relay.example.workers.dev';

function fakeStore() {
  const map = new Map();
  return {
    map,
    read: async (id) => map.get(id) || null,
    write: async (id, record) => { map.set(id, record); },
    remove: async (id) => { map.delete(id); },
  };
}

function stateFor(roomId = 'AB12CD', revision = 1) {
  return {
    v: 1, roomId, title: '데모', durationSec: 300,
    speakers: [{ id: 'a', name: '김서연' }], current: 0, phase: 'running',
    endsAt: Date.now() + 60000, remainingMs: 60000, extraMs: 0, done: [], autoStart: false,
    revision, updatedAt: Date.now(),
  };
}

test('validRoomId', () => {
  assert.ok(validRoomId('AB12CD'));
  assert.ok(validRoomId('A1B2'));
  assert.ok(!validRoomId('ab12cd'));
  assert.ok(!validRoomId('A'));
  assert.ok(!validRoomId('AB 12CD'));
  assert.ok(!validRoomId(null));
});

test('GET: 없는 방은 404', async () => {
  const store = fakeStore();
  const res = await handleRoomRequest({ method: 'GET', roomId: 'AB12CD', ...store });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { ok: false, error: 'not_found' });
});

test('POST: 방을 만들고 hostKey 로만 갱신한다', async () => {
  const store = fakeStore();
  const hostKey = 'k'.repeat(32);
  const now = Date.now();
  const res = await handleRoomRequest({
    method: 'POST', roomId: 'AB12CD', body: { state: stateFor(), hostKey, hostNow: now }, ...store,
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).revision, 1);

  const again = await handleRoomRequest({
    method: 'POST', roomId: 'AB12CD', body: { state: stateFor('AB12CD', 2), hostKey, hostNow: now + 1000 }, ...store,
  });
  assert.equal(again.status, 200);
  assert.equal((await again.json()).revision, 2);

  const wrong = await handleRoomRequest({
    method: 'POST', roomId: 'AB12CD', body: { state: stateFor('AB12CD', 3), hostKey: 'x'.repeat(32), hostNow: now }, ...store,
  });
  assert.equal(wrong.status, 403);
  assert.deepEqual(await wrong.json(), { ok: false, error: 'forbidden' });
});

test('POST: 방 ID 불일치/잘못된 본문은 400, 오래된 revision 은 409', async () => {
  const store = fakeStore();
  const hostKey = 'k'.repeat(32);
  const mismatch = await handleRoomRequest({
    method: 'POST', roomId: 'AB12CD', body: { state: stateFor('ZZ9999'), hostKey, hostNow: Date.now() }, ...store,
  });
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).error, 'room_mismatch');

  const bad = await handleRoomRequest({ method: 'POST', roomId: 'AB12CD', body: { state: {} }, ...store });
  assert.equal(bad.status, 400);

  await handleRoomRequest({ method: 'POST', roomId: 'AB12CD', body: { state: stateFor('AB12CD', 5), hostKey, hostNow: Date.now() }, ...store });
  const stale = await handleRoomRequest({
    method: 'POST', roomId: 'AB12CD', body: { state: stateFor('AB12CD', 4), hostKey, hostNow: Date.now() }, ...store,
  });
  assert.equal(stale.status, 409);
});

test('GET: 호스트 시계(hostNow)를 시간 경과에 맞춰 돌려준다', async () => {
  const store = fakeStore();
  const hostKey = 'k'.repeat(32);
  const hostNow = Date.now() - 5000; // 호스트 시계가 5초 느리다고 가정
  await handleRoomRequest({ method: 'POST', roomId: 'AB12CD', body: { state: stateFor(), hostKey, hostNow }, ...store });
  const res = await handleRoomRequest({ method: 'GET', roomId: 'AB12CD', ...store });
  const data = await res.json();
  assert.ok(data.ok);
  const drift = Math.abs(data.hostNow - (Date.now() - 5000));
  assert.ok(drift < 1100, `hostNow 는 호스트 시계(현재-5초)와 1초 이내 (${drift}ms)`);
  assert.equal(data.stale, false);
  assert.equal(data.state.speakers[0].name, '김서연');
});

test('DELETE: hostKey 가 맞아야 지운다', async () => {
  const store = fakeStore();
  const hostKey = 'k'.repeat(32);
  await handleRoomRequest({ method: 'POST', roomId: 'AB12CD', body: { state: stateFor(), hostKey, hostNow: Date.now() }, ...store });
  const denied = await handleRoomRequest({ method: 'DELETE', roomId: 'AB12CD', body: { hostKey: 'wrong' }, ...store });
  assert.equal(denied.status, 403);
  const ok = await handleRoomRequest({ method: 'DELETE', roomId: 'AB12CD', body: { hostKey }, ...store });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).deleted, true);
  assert.equal(store.map.size, 0);
});

test('validatePost: hostKey 길이/상태 검증', async () => {
  assert.equal((await validatePost(null)).error, 'bad_body');
  assert.equal((await validatePost({ state: { roomId: 'AB12CD' }, hostKey: 'short' })).error, 'bad_hostkey');
  assert.equal((await validatePost({ state: { roomId: 'ab12cd' }, hostKey: 'k'.repeat(16) })).error, 'bad_state');
  const ok = await validatePost({ state: stateFor('AB12CD', 7), hostKey: 'k'.repeat(16), hostNow: 123 });
  assert.equal(ok.revision, 7);
  assert.equal(ok.hostNow, 123);
});

test('shapeGet: 2분 지나면 stale', () => {
  const record = { state: stateFor(), hostKeyHash: 'x', hostNow: 1000, receivedAt: 1000, revision: 1 };
  const fresh = shapeGet(record, 2000);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.hostNow, 2000);
  const stale = shapeGet(record, 1000 + 121000);
  assert.equal(stale.stale, true);
});

test('Worker entry: CORS preflight 와 health', async () => {
  const preflight = await handler.fetch(new Request(`${ORIGIN}/room/AB12CD`, { method: 'OPTIONS' }), {});
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*');
  assert.match(preflight.headers.get('Access-Control-Allow-Methods'), /POST/);

  const health = await handler.fetch(new Request(`${ORIGIN}/health`), {});
  const data = await health.json();
  assert.equal(data.ok, true);
  assert.equal(data.service, 'turnsync-relay');
  assert.equal(health.headers.get('Access-Control-Allow-Origin'), '*');
});

test('Worker entry: 바인딩이 없으면 메모리 저장으로 동작하고 방 ID 를 대문자로 맞춘다', async () => {
  const env = {};
  const post = await handler.fetch(new Request('https://relay/room/ab12cd', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: stateFor('AB12CD'), hostKey: 'k'.repeat(16), hostNow: Date.now() }),
  }), env);
  assert.equal(post.status, 200);
  const get = await handler.fetch(new Request('https://relay/room/AB12CD'), env);
  assert.equal(get.status, 200);
  const data = await get.json();
  assert.equal(data.ok, true);
  assert.equal(data.state.roomId, 'AB12CD');
  const missing = await handler.fetch(new Request('https://relay/room/ZZZZZZ'), env);
  assert.equal(missing.status, 404);
});

test('Durable Object: 저장/조회/알람 삭제', async () => {
  const map = new Map();
  const storage = {
    get: async (k) => map.get(k) || null,
    put: async (k, v) => { map.set(k, v); },
    delete: async (k) => { map.delete(k); },
    list: async () => Array.from(map.entries()),
    setAlarm: async () => {},
  };
  const obj = new RoomDurableObject({ storage }, {});
  const post = await obj.fetch(new Request('https://relay/room/AB12CD', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: stateFor('AB12CD'), hostKey: 'k'.repeat(16), hostNow: Date.now() }),
  }));
  assert.equal(post.status, 200);
  const get = await obj.fetch(new Request('https://relay/room/AB12CD'));
  const data = await get.json();
  assert.equal(data.ok, true);
  assert.equal(data.state.speakers.length, 1);

  map.set('room:OLD', { state: {}, hostNow: 1, receivedAt: 1, revision: 1, hostKeyHash: 'x' });
  await obj.alarm();
  assert.equal(map.has('room:OLD'), false, '오래된 방은 알람에서 정리');
  assert.equal(map.has('room:AB12CD'), true);
});
