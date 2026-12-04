import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomSync, STATUS, normalizeWorkerUrl, peerConfigFrom } from '../../sync.js';
import { createState, addSpeakers, start as startTimer } from '../../core.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeConn {
  constructor(peer) {
    this.peer = peer;
    this.open = false;
    this.sent = [];
    this.handlers = {};
  }
  on(event, fn) { (this.handlers[event] ||= []).push(fn); }
  emit(event, data) { (this.handlers[event] || []).forEach((fn) => fn(data)); }
  send(payload) { this.sent.push(payload); }
  close() { this.open = false; this.emit('close'); }
}

class FakePeer {
  constructor(id, options = {}) {
    this.id = id;
    this.options = options;
    this.handlers = {};
    this.destroyed = false;
    FakePeer.last = this;
    this.connectCalls = [];
  }
  on(event, fn) { (this.handlers[event] ||= []).push(fn); }
  emit(event, data) { (this.handlers[event] || []).forEach((fn) => fn(data)); }
  connect(id) {
    this.connectCalls.push(id);
    this.conn = new FakeConn(id);
    return this.conn;
  }
  destroy() { this.destroyed = true; }
  reconnect() { this.reconnected = true; }
}

function makeState(roomId = 'AB12CD') {
  return addSpeakers(createState({ roomId, durationSec: 300, now: Date.now() }), ['김서연', '박준호', '이하늘'], Date.now());
}

test('normalizeWorkerUrl', () => {
  assert.equal(normalizeWorkerUrl('https://relay.example.workers.dev/'), 'https://relay.example.workers.dev');
  assert.equal(normalizeWorkerUrl('relay.example.workers.dev'), 'https://relay.example.workers.dev');
  assert.equal(normalizeWorkerUrl('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');
  assert.equal(normalizeWorkerUrl(''), '');
  assert.equal(normalizeWorkerUrl('ftp://x'), '');
  assert.equal(normalizeWorkerUrl('javascript:alert(1)'), '');
});

test('peerConfigFrom: 호스트:포트와 URL 모두', () => {
  assert.deepEqual(peerConfigFrom('127.0.0.1:9000'), { host: '127.0.0.1', port: 9000, path: '/', secure: true });
  assert.deepEqual(peerConfigFrom('https://peer.example.com/peerjs'), { host: 'peer.example.com', port: 443, path: '/peerjs', secure: true });
  assert.deepEqual(peerConfigFrom('http://localhost:9000/peerjs'), { host: 'localhost', port: 9000, path: '/peerjs', secure: false });
  assert.equal(peerConfigFrom(''), null);
});

test('호스트: 피어가 열리고 참가자가 붙으면 상태를 보내고 P2P 로 표시', async () => {
  const states = [];
  const sync = new RoomSync({
    roomId: 'AB12CD',
    role: 'host',
    hostKey: 'k'.repeat(16),
    peerFactory: (id, opts) => new FakePeer(id, opts),
    onStatus: (s) => states.push(s.status),
  });
  const state = makeState();
  sync.start(state);
  const peer = FakePeer.last;
  assert.equal(peer.id, 'turnsync-AB12CD');
  assert.equal(sync.status, STATUS.CONNECTING);

  peer.emit('open');
  assert.equal(sync.status, STATUS.P2P_WAITING);

  const conn = new FakeConn('turnsync-AB12CD');
  peer.emit('connection', conn);
  conn.open = true;
  conn.emit('open');
  await sleep(5);
  assert.equal(sync.status, STATUS.P2P);
  const sent = conn.sent.at(-1);
  assert.equal(sent.t, 'state');
  assert.equal(sent.state.speakers.length, 3);
  assert.ok(Number.isFinite(sent.hostNow));

  // ping 에 pong 으로 답한다
  conn.sent.length = 0;
  conn.emit('data', { t: 'ping', t0: 1234 });
  assert.equal(conn.sent[0].t, 'pong');
  assert.equal(conn.sent[0].t0, 1234);

  // publish 는 모든 연결로 상태를 방송
  conn.sent.length = 0;
  const next = startTimer(state, Date.now());
  sync.publish(next);
  assert.equal(conn.sent.at(-1).state.phase, 'running');
  sync.stop();
  assert.ok(peer.destroyed);
});

test('참가자: P2P 연결 후 시계 오프셋과 상태를 받는다', async () => {
  const received = [];
  const sync = new RoomSync({
    roomId: 'AB12CD',
    role: 'participant',
    peerFactory: (id) => new FakePeer(id),
    onState: (s) => received.push(s),
  });
  const pending = sync.startParticipant();
  const peer = FakePeer.last;
  peer.emit('open');
  const conn = peer.conn;
  assert.equal(peer.connectCalls[0], 'turnsync-AB12CD');
  conn.open = true;
  conn.emit('open');
  await pending;
  await sleep(10);
  assert.equal(sync.status, STATUS.P2P);
  const hello = conn.sent.find((m) => m.t === 'hello');
  assert.ok(hello);
  const ping = conn.sent.find((m) => m.t === 'ping');
  assert.ok(Number.isFinite(ping.t0));

  const before = Date.now();
  conn.emit('data', { t: 'pong', t0: ping.t0, t1: ping.t0 + 4000 });
  const offset = sync.hostNow() - Date.now();
  assert.ok(offset > 3900 && offset < 4100, `offset ${offset}`);

  conn.emit('data', { t: 'state', state: makeState(), hostNow: before + 4000 });
  assert.equal(received.length, 1);
  assert.equal(received[0].speakers[0].name, '김서연');

  // 더 오래된 revision 은 무시
  conn.emit('data', { t: 'state', state: { ...makeState(), revision: 1 }, hostNow: before });
  assert.equal(received.length, 1);
  sync.stop();
});

test('참가자: P2P 가 3.5초(테스트 40ms) 실패하면 릴레이로 폴백', async () => {
  const state = makeState();
  let polls = 0;
  const sync = new RoomSync({
    roomId: 'AB12CD',
    role: 'participant',
    workerUrl: 'https://relay.example.workers.dev',
    p2pTimeoutMs: 40,
    pollMs: 20,
    peerFactory: () => new FakePeer('p'),
    fetchImpl: async () => {
      polls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, state, hostNow: Date.now() + 1000, serverTime: Date.now() }),
      };
    },
    onState: () => {},
    onStatus: () => {},
  });
  await sync.startParticipant();
  assert.equal(sync.status, STATUS.RELAY);
  await sleep(60);
  assert.ok(polls >= 1);
  assert.equal(sync.state.speakers.length, 3);
  assert.equal(sync.status, STATUS.RELAY);
  sync.stop();
});

test('참가자: 릴레이 404 는 "호스트 대기"로, 연결 실패 3회면 오프라인', async () => {
  const statuses = [];
  const sync = new RoomSync({
    roomId: 'AB12CD',
    role: 'participant',
    workerUrl: 'https://relay.example.workers.dev',
    p2pTimeoutMs: 10,
    pollMs: 10,
    peerFactory: () => new FakePeer('p'),
    fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ ok: false, error: 'not_found' }) }),
    onStatus: (s) => statuses.push(s),
  });
  await sync.startParticipant();
  await sleep(40);
  assert.equal(sync.status, STATUS.RELAY);
  assert.equal(sync.statusDetail.relayWaiting, true);
  sync.stop();

  const failing = new RoomSync({
    roomId: 'AB12CD',
    role: 'participant',
    workerUrl: 'https://relay.example.workers.dev',
    p2pTimeoutMs: 10,
    pollMs: 10,
    failRetryMs: 10,
    peerFactory: () => new FakePeer('p'),
    fetchImpl: async () => { throw new Error('network'); },
    onStatus: () => {},
  });
  await failing.startParticipant();
  await sleep(80);
  assert.equal(failing.status, STATUS.OFFLINE);
  failing.stop();
});

test('호스트: 릴레이 미러 POST 에 hostKey 와 상태를 담는다', async () => {
  const posts = [];
  const sync = new RoomSync({
    roomId: 'AB12CD',
    role: 'host',
    hostKey: 'secret-key-1234',
    workerUrl: 'http://127.0.0.1:8787',
    enableP2P: false,
    peerFactory: () => new FakePeer('p'),
    fetchImpl: async (url, opts) => {
      posts.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    onStatus: () => {},
  });
  const state = makeState();
  sync.start(state);
  await sleep(10);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, 'http://127.0.0.1:8787/room/AB12CD');
  assert.equal(posts[0].body.hostKey, 'secret-key-1234');
  assert.ok(Number.isFinite(posts[0].body.hostNow));
  assert.equal(posts[0].body.state.speakers.length, 3);
  sync.publish(startTimer(state, Date.now()));
  await sleep(10);
  assert.equal(posts.at(-1).body.state.phase, 'running');
  sync.stop();
});

test('전송 계층이 없으면 호스트는 로컬 모드', async () => {
  const sync = new RoomSync({ roomId: 'AB12CD', role: 'host', enableP2P: false, onStatus: () => {} });
  sync.start(makeState());
  await sleep(5);
  assert.equal(sync.status, STATUS.LOCAL);
  sync.stop();
});
