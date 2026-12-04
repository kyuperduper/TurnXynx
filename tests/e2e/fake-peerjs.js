/**
 * E2E 테스트 전용 PeerJS 대역(transport double).
 *
 * 이 샌드박스에서는 WebRTC 데이터 채널이 열리지 않아(ICE checking 에서 멈춤) 실제 P2P 를
 * 브라우저 테스트로 검증할 수 없다. 그래서 테스트 러너가 vendor/peerjs.min.js 요청을
 * 이 파일로 바꿔치기해, 앱의 P2P 코드 경로(핸드셰이크·시계 보정·상태 방송)를 실제
 * 브라우저 두 개에서 그대로 실행한다. 시그널링만 테스트 서버의 /__sig/* 를 쓴다.
 *
 * 프로덕션 코드에는 포함되지 않는다.
 */
(function () {
  const me = Math.random().toString(36).slice(2, 8);
  let counter = 0;
  let selfId = '';
  let handlers = {};
  let since = 0;
  let pollTimer = null;
  const connections = new Map();
  let current = null;

  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    }).catch(() => null);
  }

  class Conn {
    constructor(remoteId, connId) {
      this.peer = remoteId;
      this.connId = connId;
      this.open = false;
      this.handlers = {};
      this.reliable = true;
      this.serialization = 'json';
    }
    on(event, fn) { (this.handlers[event] ||= []).push(fn); }
    emit(event, data) { (this.handlers[event] || []).forEach((fn) => { try { fn(data); } catch (e) { console.error(e); } }); }
    send(data) {
      if (!this.open) return;
      window.__fakePeer.log.push(['tx', this.peer, this.connId, data && data.t]);
      post('/__sig/send', { to: this.peer, payload: { kind: 'data', connId: this.connId, data } });
    }
    close() {
      if (!this.open) return;
      this.open = false;
      post('/__sig/send', { to: this.peer, payload: { kind: 'close', connId: this.connId } });
      this.emit('close');
    }
  }

  function handle(payload) {
    if (!payload) return;
    if (payload.kind === 'connect') {
      const conn = new Conn(payload.from, payload.connId);
      connections.set(payload.connId, conn);
      current?.emit('connection', conn);
      setTimeout(() => {
        if (conn.open) return;
        conn.open = true;
        conn.emit('open');
      }, 80);
      return;
    }
    const conn = connections.get(payload.connId);
    if (!conn) return;
    if (payload.kind === 'data') { window.__fakePeer.log.push(['rx', payload.connId, payload.data && payload.data.t]); conn.emit('data', payload.data); }
    if (payload.kind === 'close' && conn.open) {
      conn.open = false;
      conn.emit('close');
    }
  }

  async function poll() {
    try {
      const res = await fetch(`/__sig/poll?for=${encodeURIComponent(selfId)}&since=${since}`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        since = data.next;
        data.messages.forEach(handle);
      }
    } catch { /* 테스트 서버가 잠깐 없을 수 있다 */ }
    pollTimer = setTimeout(poll, 50);
  }

  window.__fakePeer = { connections, id: () => selfId, log: [], peer: () => current };

  window.Peer = class Peer {
    constructor(id) {
      this.id = id || `test-${me}-${++counter}`;
      this.open = false;
      this.destroyed = false;
      selfId = this.id;
      handlers = {};
      connections.clear();
      current = this;
      poll();
      setTimeout(() => {
        if (this.destroyed) return;
        this.open = true;
        this.emit('open', this.id);
      }, 30);
    }
    on(event, fn) { (handlers[event] ||= []).push(fn); }
    emit(event, data) { (handlers[event] || []).forEach((fn) => { try { fn(data); } catch (e) { console.error(e); } }); }
    connect(remoteId) {
      const connId = `c-${me}-${++counter}`;
      const conn = new Conn(remoteId, connId);
      connections.set(connId, conn);
      post('/__sig/send', { to: remoteId, payload: { kind: 'connect', from: selfId, connId } });
      setTimeout(() => {
        if (conn.open) return;
        conn.open = true;
        conn.emit('open');
      }, 60);
    return conn;
    }
    destroy() {
      this.destroyed = true;
      this.open = false;
      clearTimeout(pollTimer);
      connections.forEach((c) => { c.open = false; });
    }
    reconnect() { this.emit('open', this.id); }
  };
}());
